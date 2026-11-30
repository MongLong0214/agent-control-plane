import { z } from "zod";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { digestOf, sha256 } from "../core/digest.ts";
import type { Clock } from "../core/clock.ts";
import { type Decision, allow, deny, fail } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { PATCH_WITHOUT_PROGRAMS, binaryPaths, changedPaths, diffDigest, git, isClean, readBlob, revParse, treeOf, tryRevParse } from "../git/git.ts";
import { classifyImport } from "../run/task-import.ts";
import { canonical, isWithin } from "../guard/workspace-probe.ts";
import {
  type AddedBlock,
  type BlastRadiusDeclaration,
  type BlastRadiusRepositoryChange,
  classifyBlastRadius,
  isSchemaPath,
  parseAddedBlocks,
  snapshotBlastRadius,
  snapshotBlastRadiusSchema,
} from "./blast-radius.ts";

export const CANDIDATE_SNAPSHOT_SCHEMA_ID = "agent-control-plane.candidate-snapshot.v1";

/**
 * S6-C — what a candidate that is not its checkout's HEAD was built from: the SUCCEEDED task results of
 * the run in this repository, integrated onto the run's pinned base in the order listed (the task
 * graph's dependencies first, then task id), and the HEAD the registered checkout stood at when it was
 * frozen. Freshness compares the checkout with that HEAD, because the integrated commit is checked out
 * nowhere (`verifySnapshotFreshness`).
 */
export const snapshotIntegrationSchema = z
  .object({
    checkoutHead: z.string().regex(/^[0-9a-f]{40}$/),
    tasks: z
      .array(z.object({ taskId: z.string().min(1), commit: z.string().regex(/^[0-9a-f]{40}$/) }).strict())
      .min(1),
  })
  .strict();

export type SnapshotIntegration = z.infer<typeof snapshotIntegrationSchema>;

/**
 * #1232 — a file a SUCCEEDED task imported, as the freeze found it: the candidate head holds a regular
 * file at `path` whose blob is `blob` and whose bytes have exactly the manifest's `size` and `sha256`,
 * the base holds nothing at or below `path`, and its exact extension/signature is recognized while a
 * bounded structural parse places every byte in a parsed structure or zero padding (`classifyImport`;
 * field contents are not interpreted), which git also reads as binary. The CTO PLAN manifest binds the
 * identity of these exact opaque, potentially active bytes, not a review of their content; parsing does
 * not attest their safety, passivity or non-executability. Its patch is left out of
 * `diffDigest`, so its bytes are never materialised for the freeze or the review; the head and tree
 * digests still fix it exactly. Text is never bound: it stays in the patch and is reviewed as such.
 */
export const snapshotImportSchema = z
  .object({
    path: z.string().min(1),
    size: z.number().int().nonnegative(),
    sha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    blob: z.string().regex(/^[0-9a-f]{40}$/),
    taskId: z.string().min(1),
    /** The recognized, structurally checked container type; not a full-format or byte-safety attestation. */
    type: z.string().min(1),
  })
  .strict();

export type SnapshotImport = z.infer<typeof snapshotImportSchema>;

/**
 * #1232, review E3-3 — a file a SUCCEEDED task declared as an import that the freeze did not bind, with
 * the manifest's size and sha256 and the reason: the inspection refused its bytes, or the candidate does
 * not hold them as a new regular file, or git does not read them as binary. It stays in the patch like
 * any other change, and the reviewer reads this reason with it. A text import is reviewed as text and
 * is not listed.
 */
export const snapshotRefusedImportSchema = z
  .object({
    path: z.string().min(1),
    size: z.number().int().nonnegative(),
    sha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    taskId: z.string().min(1),
    reason: z.string().min(1),
  })
  .strict();

export type SnapshotRefusedImport = z.infer<typeof snapshotRefusedImportSchema>;

export const snapshotRepositorySchema = z
  .object({
    identity: z.string().min(1),
    repositoryRole: z.string().min(1),
    baseBranch: z.string().min(1),
    baseHead: z.string().regex(/^[0-9a-f]{40}$/),
    /** Present when `baseHead` is a run-recorded immutable task pin, not the live `baseBranch` ref. */
    baseHeadPinned: z.literal(true).optional(),
    /**
     * The branch the candidate was required to be cut from, not the mutable PR
     * target. These remain optional only so pre-lineage snapshot artifacts can be
     * parsed; every snapshot built after this field was introduced writes both.
     */
    sourceBranch: z.string().min(1).nullable().optional(),
    sourceHead: z.string().regex(/^[0-9a-f]{40}$/).nullable().optional(),
    candidateHead: z.string().regex(/^[0-9a-f]{40}$/),
    treeDigest: z.string().min(1),
    diffDigest: z.string().min(1),
    worktreeId: z.string().nullable(),
    manifestDigest: z.string().nullable(),
    touchedPaths: z.array(z.string()),
    /**
     * Present only on an integrated candidate (S6-C). A candidate that is its checkout's HEAD leaves
     * the key out, so its digest is exactly what it was before the field existed.
     */
    integration: snapshotIntegrationSchema.optional(),
    /**
     * #1232 — present only when a SUCCEEDED task's imported files are in the candidate byte for byte;
     * every other snapshot leaves the key out, so its digest is what it was before the field existed.
     */
    imports: z.array(snapshotImportSchema).optional(),
    /** #1232 — present only when a declared import is not bound; see `snapshotRefusedImportSchema`. */
    refusedImports: z.array(snapshotRefusedImportSchema).optional(),
  })
  .strict()
  .superRefine((repository, ctx) => {
    const hasSourceBranch = repository.sourceBranch != null;
    const hasSourceHead = repository.sourceHead != null;
    if (hasSourceBranch !== hasSourceHead) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "sourceBranch and sourceHead must be recorded together",
        path: hasSourceBranch ? ["sourceHead"] : ["sourceBranch"],
      });
    }
  });

/**
 * Issue #246 PR-C slice C2 — what a project-less PROJECT_BOOTSTRAP candidate is: its run's PLAN, the
 * manifest that PLAN carries and the outputs it plans, each by digest. A bootstrap run joins no
 * repository, so without this every re-plan froze the same empty candidate under the same digest,
 * and a review of one plan answered for the next.
 */
export const snapshotBootstrapPlanSchema = z
  .object({
    planDigest: z.string().min(1),
    projectManifestDigest: z.string().min(1),
    plannedOutputsDigest: z.string().min(1),
  })
  .strict();

export type SnapshotBootstrapPlan = z.infer<typeof snapshotBootstrapPlanSchema>;

/**
 * Issue #246 B2-a — what a CONTRACT_CHANGE candidate changes: its run's PLAN, the manifest that PLAN
 * carries and the base it changes (the run's pinned manifest), each by digest. Present only on a
 * CONTRACT_CHANGE candidate, with or without repositories.
 */
export const snapshotContractChangeSchema = z.union([
  z
    .object({
      planDigest: z.string().min(1),
      manifestDigest: z.string().min(1),
      baseManifestDigest: z.string().min(1),
    })
    .strict(),
  // #512 (v45) — a first activation of an operator-registered NULL project changes no base: the base
  // is null only together with `firstActivation` and the digest of the exact workflow revisions.
  z
    .object({
      planDigest: z.string().min(1),
      manifestDigest: z.string().min(1),
      baseManifestDigest: z.null(),
      firstActivation: z.literal(true),
      workflowRevisionsDigest: z.string().min(1),
    })
    .strict(),
]);

export type SnapshotContractChange = z.infer<typeof snapshotContractChangeSchema>;

/**
 * A CONTRACT_CHANGE candidate's canonical CTO identity baseline, as ACP's own tables held it at the
 * freeze: the project's canonical session entitlement rows and its ACTIVE PRIMARY_CTO binding with the
 * session the bound actor ran on (null when there is none). Part of the candidate's identity, so a
 * changed entitlement or binding is a different candidate and is reviewed again.
 */
export const snapshotCanonicalCtoIdentitySchema = z
  .object({
    canonicalSessionEntitlements: z.array(z.object({
      sessionUuid: z.string().min(1),
      buzzActorId: z.string().min(1),
      buzzAddress: z.string().min(1),
      revision: z.number().int(),
      revokedAt: z.string().nullable(),
    }).strict()),
    primaryCtoBinding: z.object({
      assignmentId: z.string().min(1),
      roleKey: z.string().min(1),
      actorId: z.string().min(1),
      sessionId: z.string().min(1),
      sessionIncarnation: z.string().min(1),
      bindingGeneration: z.number().int(),
      createdAt: z.string().min(1),
      currentSession: z.object({
        sessionId: z.string().min(1),
        incarnation: z.string().min(1),
        lifecycle: z.string().min(1),
        buzzActorId: z.string().nullable(),
        buzzAddress: z.string().nullable(),
      }).strict().nullable(),
    }).strict().nullable(),
  })
  .strict();

export type SnapshotCanonicalCtoIdentity = z.infer<typeof snapshotCanonicalCtoIdentitySchema>;

const SNAPSHOT_DIGEST = z.string().regex(/^sha256:[0-9a-f]{64}$/);
/**
 * The private review evidence a STANDARD_WORK or CONTRACT_CHANGE candidate was frozen with
 * (review/standard-review-evidence.ts): digests only. The bundle's bytes stay in the run's private HANDOFF artifacts.
 */
export const snapshotReviewEvidenceSchema = z
  .object({
    digest: SNAPSHOT_DIGEST,
    bundleSha256: SNAPSHOT_DIGEST,
    candidateDigest: SNAPSHOT_DIGEST,
    attachmentDigest: SNAPSHOT_DIGEST,
  })
  .strict();
export type SnapshotReviewEvidence = z.infer<typeof snapshotReviewEvidenceSchema>;

/**
 * #1457 — what earlier runs of the project did on the paths this candidate touches, read at the freeze
 * (`verify/path-history.ts`). A post-merge failure is attributed to every path its run's latest candidate
 * touched (`postMergeAttribution`), not to the path that failed.
 */
export const snapshotPathHistorySchema = z
  .object({
    entries: z.array(z.object({
      repository: z.string().min(1),
      path: z.string().min(1),
      returnedRuns: z.number().int().nonnegative(),
      postMergeBlockedRuns: z.number().int().nonnegative(),
    }).strict()).min(1),
    omitted: z.number().int().nonnegative(),
    postMergeAttribution: z.literal("RUN"),
  })
  .strict();
export type SnapshotPathHistory = z.infer<typeof snapshotPathHistorySchema>;

export const candidateSnapshotSchema = z
  .object({
    schema: z.literal(CANDIDATE_SNAPSHOT_SCHEMA_ID),
    runId: z.string().min(1),
    contractDigest: z.string().min(1),
    // An empty snapshot is reserved for an administrative run with no participating
    // repositories. Ordinary candidate construction still rejects an empty input below;
    // keeping the schema able to represent the explicit no-op case lets that fact be
    // persisted and re-read by the CEO gate and daemon finalizer.
    repositories: z.array(snapshotRepositorySchema),
    /** Present only on a project-less bootstrap candidate; every other snapshot omits the key. */
    bootstrapPlan: snapshotBootstrapPlanSchema.optional(),
    /** Present only on a CONTRACT_CHANGE candidate; every other snapshot omits the key. */
    contractChange: snapshotContractChangeSchema.optional(),
    /** Present only on a CONTRACT_CHANGE candidate of a project; every other snapshot omits the key. */
    canonicalCtoIdentity: snapshotCanonicalCtoIdentitySchema.optional(),
    /** Present only on a STANDARD_WORK or CONTRACT_CHANGE candidate frozen with CEO-attached review evidence. */
    reviewEvidence: snapshotReviewEvidenceSchema.optional(),
    /** #1453 — present only on a WIDE or IRREVERSIBLE candidate; absent is CONTAINED (`snapshot/blast-radius.ts`). */
    blastRadius: snapshotBlastRadiusSchema.optional(),
    /** Present only when a touched path has history in earlier runs; every other snapshot omits the key. */
    pathHistory: snapshotPathHistorySchema.optional(),
    createdAt: z.string().min(1),
  })
  .strict()
  .superRefine((snapshot, ctx) => {
    if (snapshot.reviewEvidence !== undefined && snapshot.bootstrapPlan !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "only a STANDARD_WORK or CONTRACT_CHANGE candidate carries review evidence",
        path: ["reviewEvidence"],
      });
    }
    if (snapshot.bootstrapPlan !== undefined && snapshot.contractChange !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "a candidate is a bootstrap plan or a contract change, never both",
        path: ["contractChange"],
      });
    }
    if (snapshot.canonicalCtoIdentity !== undefined && snapshot.contractChange === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "only a contract change candidate carries a canonical CTO identity baseline",
        path: ["canonicalCtoIdentity"],
      });
    }
    for (const duplicate of duplicateRepositoryRoles(snapshot.repositories)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `repositoryRole '${duplicate.repositoryRole}' maps to multiple candidate repositories`,
        path: ["repositories"],
      });
    }
  });

export type SnapshotRepository = z.infer<typeof snapshotRepositorySchema>;

/**
 * S6-C — the HEAD a frozen repository's registered checkout must stand at for its candidate to be
 * fresh: the candidate itself, or, for an integrated candidate, the HEAD the checkout stood at when it
 * was frozen (the integrated commit is checked out nowhere). Every reader that holds the live checkout
 * to a frozen candidate asks this, never `candidateHead` directly, so they cannot disagree.
 */
export const expectedCheckoutHead = (repository: Pick<SnapshotRepository, "candidateHead" | "integration">): string =>
  repository.integration?.checkoutHead ?? repository.candidateHead;
export type CandidateSnapshot = z.infer<typeof candidateSnapshotSchema>;

export interface SnapshotRepositoryInput {
  identity: string;
  repositoryRole: string;
  checkoutPath: string;
  baseBranch: string;
  baseRef?: string;
  /** The base ref is an exact run-recorded commit; freshness must not re-resolve `baseBranch`. */
  baseHeadPinned?: true;
  /** Required branch origin, resolved to its exact SHA as part of the freeze. */
  sourceBranch?: string | null;
  /** The exact origin SHA selected by freeze; this ref is never re-resolved here. */
  sourceHead?: string | null;
  candidateRef?: string;
  worktreeId?: string | null;
  manifestDigest?: string | null;
  /** S6-C — given with `candidateRef` naming the integrated commit; see `snapshotIntegrationSchema`. */
  integration?: SnapshotIntegration;
  /** #1232 — the import manifests of this repository's SUCCEEDED tasks; see `snapshotImportSchema`. */
  imports?: ReadonlyArray<{ taskId: string; path: string; size: number; sha256: string }>;
}

/** A verification command must resolve to exactly one repository identity. */
export const duplicateRepositoryRoles = (
  repositories: readonly Readonly<{ identity: string; repositoryRole: string }>[],
): Array<{ repositoryRole: string; identities: string[] }> => {
  const identitiesByRole = new Map<string, string[]>();
  for (const repository of repositories) {
    const identities = identitiesByRole.get(repository.repositoryRole) ?? [];
    identities.push(repository.identity);
    identitiesByRole.set(repository.repositoryRole, identities);
  }
  return [...identitiesByRole.entries()]
    .filter(([, identities]) => identities.length > 1)
    .map(([repositoryRole, identities]) => ({
      repositoryRole,
      identities: [...new Set(identities)].sort(),
    }));
};

/**
 * PRD §16.1/§16.2 — freeze every participating repository, then verify.
 *
 * The digest deliberately excludes `createdAt`: identity is the exact content of the
 * candidate, so re-freezing an unchanged candidate must produce the same digest,
 * while any moved head, tree, pinned manifest, or frozen source lineage must produce
 * a different one.
 *
 * A bootstrap candidate's PLAN, manifest and planned outputs are part of its identity (#246 C2):
 * a re-plan is a different candidate. A snapshot without `bootstrapPlan` digests exactly the four
 * fields it always did — the key is left out, not set to null — so no existing digest moves. The
 * same holds for a CONTRACT_CHANGE candidate's `contractChange` (#246 B2-a) and its canonical CTO
 * identity baseline (`canonicalCtoIdentity`), and a STANDARD_WORK or CONTRACT_CHANGE candidate's private review evidence
 * (`reviewEvidence`): a candidate frozen with other evidence is a different candidate, reviewed again. So
 * does the touched paths' history (`pathHistory`, #1457), and its lane (`blastRadius`, #1453), which verification,
 * review and the gate then share through this digest.
 */
export const candidateSnapshotDigest = (snapshot: CandidateSnapshot): string =>
  digestOf({
    schema: snapshot.schema,
    runId: snapshot.runId,
    contractDigest: snapshot.contractDigest,
    repositories: snapshot.repositories,
    ...(snapshot.bootstrapPlan === undefined ? {} : { bootstrapPlan: snapshot.bootstrapPlan }),
    ...(snapshot.contractChange === undefined ? {} : { contractChange: snapshot.contractChange }),
    ...(snapshot.canonicalCtoIdentity === undefined ? {} : { canonicalCtoIdentity: snapshot.canonicalCtoIdentity }),
    ...(snapshot.reviewEvidence === undefined ? {} : { reviewEvidence: snapshot.reviewEvidence }),
    ...(snapshot.blastRadius === undefined ? {} : { blastRadius: snapshot.blastRadius }),
    ...(snapshot.pathHistory === undefined ? {} : { pathHistory: snapshot.pathHistory }),
  });

/** #1453 — what the lane is classified from besides the candidate: the manifest's declarations and the run's text. */
export interface BlastRadiusInput {
  declared?: BlastRadiusDeclaration | undefined;
  /** The run's stated destructive actions (`deriveHumanGate`). */
  textItems: readonly string[];
}

/**
 * #1453 — what one repository's candidate changes, as the classifier reads it: its deleted paths (renames not
 * detected), and the added lines, read one path at a time with no context, of each schema path and of each other
 * changed text file whose content at the candidate head holds one of the words a destructive statement starts with.
 * A search git cannot answer reads every other changed path. A repository whose candidate changes no path deletes
 * none either, so git is not asked (#1540): a freeze across many participating repositories reads only those that change.
 */
const blastRadiusChangeOf = async (
  checkoutPath: string,
  repository: Pick<SnapshotRepository, "repositoryRole" | "baseHead" | "candidateHead" | "touchedPaths">,
  declared: BlastRadiusDeclaration | undefined,
): Promise<BlastRadiusRepositoryChange> => {
  if (repository.touchedPaths.length === 0) {
    return { repositoryRole: repository.repositoryRole, touchedPaths: repository.touchedPaths, deletedPaths: [], addedLines: {} };
  }
  const range = `${repository.baseHead}..${repository.candidateHead}`;
  const deleted = await git(checkoutPath, ["diff", "--name-only", "--no-renames", "--diff-filter=D", ...PATCH_WITHOUT_PROGRAMS, range]);
  const deletedPaths = deleted.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  const schema = repository.touchedPaths.filter((touched) => isSchemaPath(declared, repository.repositoryRole, touched));
  const skipped = new Set([...schema, ...deletedPaths]);
  const others = repository.touchedPaths.filter((touched) => !skipped.has(touched));
  let mayHoldSql: string[] = [];
  if (others.length > 0) {
    const found = await git(checkoutPath, [
      "--no-replace-objects", "grep", "-z", "-l", "-I", "-i", "-w", "-e", "drop", "-e", "truncate", "-e", "delete",
      repository.candidateHead, "--", ...others.map((path) => `:(top,literal)${path}`),
    ], { allowFailure: true });
    const prefix = `${repository.candidateHead}:`;
    mayHoldSql = found.exitCode === 0
      ? found.stdout.split("\0").filter((entry) => entry.startsWith(prefix)).map((entry) => entry.slice(prefix.length))
      : found.exitCode === 1 ? [] : others;
  }
  const addedLines: Record<string, AddedBlock[]> = {};
  for (const path of [...schema, ...mayHoldSql]) {
    const patch = await git(checkoutPath, ["diff", "--no-color", "--no-renames", "-U0", ...PATCH_WITHOUT_PROGRAMS, range, "--", `:(top,literal)${path}`]);
    addedLines[path] = parseAddedBlocks(patch.stdout);
  }
  return {
    repositoryRole: repository.repositoryRole,
    touchedPaths: repository.touchedPaths,
    deletedPaths,
    addedLines,
  };
};

/**
 * #1232 — opaque, potentially active imports the CTO PLAN manifest authorized and the candidate holds
 * byte for byte (`snapshotImportSchema`), read one blob at a time. Anything whose path, digest, size or
 * selected container checks differ is not bound and stays in the patch like any other change, and its
 * reason is kept (`snapshotRefusedImportSchema`) so review reads why, not only a patch (review E3-3).
 */
const importsAtCandidate = async (
  checkoutPath: string,
  baseHead: string,
  candidateHead: string,
  declared: NonNullable<SnapshotRepositoryInput["imports"]>,
): Promise<{ imports: SnapshotImport[]; refusedImports: SnapshotRefusedImport[] }> => {
  const bound = new Map<string, SnapshotImport>();
  const refused = new Map<string, SnapshotRefusedImport>();
  const refuse = (entry: (typeof declared)[number], reason: string): void => {
    if (!refused.has(entry.path)) refused.set(entry.path, { path: entry.path, size: entry.size, sha256: entry.sha256, taskId: entry.taskId, reason });
  };
  for (const entry of declared) {
    if (bound.has(entry.path)) continue;
    const atHead = await git(checkoutPath, ["--no-replace-objects", "ls-tree", "-z", "--full-tree", candidateHead, "--", entry.path], { allowFailure: true });
    const record = atHead.exitCode === 0 ? atHead.stdout.split("\0").find((line) => line.endsWith(`\t${entry.path}`)) : undefined;
    const blob = record === undefined ? undefined : /^100644 blob ([0-9a-f]{40})\t/.exec(record)?.[1];
    if (blob === undefined) {
      refuse(entry, "the candidate does not hold a regular non-executable file (mode 100644) at the path");
      continue;
    }
    // Nothing at or below the path at the base: leaving it out of the patch hides no other change.
    const atBase = await git(checkoutPath, ["--no-replace-objects", "ls-tree", "-r", "-z", "--name-only", "--full-tree", baseHead, "--", entry.path], { allowFailure: true });
    if (atBase.exitCode !== 0 || atBase.stdout.length > 0) {
      refuse(entry, "the base already holds the path or a path below it");
      continue;
    }
    const bytes = await readBlob(checkoutPath, blob);
    if (bytes === null || bytes.length !== entry.size || sha256(bytes) !== entry.sha256) {
      refuse(entry, "the candidate's bytes at the path are not the manifest's size and sha256");
      continue;
    }
    const content = classifyImport(entry.path, bytes);
    // Text is reviewed as the patch it is; only a refusal is a reason review must read.
    if (content.kind === "refused") refuse(entry, content.why);
    if (content.kind !== "data") continue;
    bound.set(entry.path, { path: entry.path, size: entry.size, sha256: entry.sha256, blob, taskId: entry.taskId, type: content.type });
    refused.delete(entry.path);
  }
  // Git's own decision for each path, attributes included: only what git also reads as binary is bound.
  const binary = await binaryPaths(checkoutPath, baseHead, candidateHead, [...bound.keys()]);
  for (const entry of bound.values()) {
    if (binary.has(entry.path)) continue;
    bound.delete(entry.path);
    refused.set(entry.path, { path: entry.path, size: entry.size, sha256: entry.sha256, taskId: entry.taskId, reason: "git does not read the path as binary (its attributes), so its patch is shown as text" });
  }
  const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { imports: [...bound.values()].sort(byPath), refusedImports: [...refused.values()].sort(byPath) };
};

export const buildCandidateSnapshot = async (
  params: {
    runId: string;
    contractDigest: string;
    repositories: readonly SnapshotRepositoryInput[];
    contractChange?: SnapshotContractChange;
    canonicalCtoIdentity?: SnapshotCanonicalCtoIdentity;
    reviewEvidence?: SnapshotReviewEvidence;
    blastRadius?: BlastRadiusInput;
  },
  clock: Clock,
): Promise<CandidateSnapshot> => {
  if (params.repositories.length === 0) {
    fail(ReasonCode.EVIDENCE_MISSING, "no repositories");
  }
  const duplicateRoles = duplicateRepositoryRoles(params.repositories);
  if (duplicateRoles.length > 0) {
    fail(ReasonCode.VERIFICATION_GAP, "candidate maps a repository role to more than one identity", {
      duplicateRoles,
    });
  }

  const repositories: SnapshotRepository[] = [];
  for (const input of params.repositories) {
    await assertWorktreeBinding(input);
    const baseHead = await revParse(input.checkoutPath, input.baseRef ?? input.baseBranch);
    const sourceBranch = input.sourceBranch ?? null;
    const sourceHead = input.sourceHead ?? null;
    if ((sourceBranch === null) !== (sourceHead === null)) {
      fail(ReasonCode.INVALID_ARGUMENT, "sourceBranch and sourceHead must be supplied together", {
        identity: input.identity,
        sourceBranch,
        sourceHead,
      });
    }
    const candidateHead = await revParse(input.checkoutPath, input.candidateRef ?? "HEAD");
    const { imports, refusedImports } = await importsAtCandidate(input.checkoutPath, baseHead, candidateHead, input.imports ?? []);
    repositories.push({
      identity: input.identity,
      repositoryRole: input.repositoryRole,
      baseBranch: input.baseBranch,
      baseHead,
      ...(input.baseHeadPinned === true ? { baseHeadPinned: true as const } : {}),
      sourceBranch,
      sourceHead,
      candidateHead,
      treeDigest: `git-tree:${await treeOf(input.checkoutPath, candidateHead)}`,
      diffDigest: await diffDigest(input.checkoutPath, baseHead, candidateHead, imports.map((entry) => entry.path)),
      worktreeId: input.worktreeId ?? null,
      manifestDigest: input.manifestDigest ?? null,
      touchedPaths: await changedPaths(input.checkoutPath, baseHead, candidateHead),
      ...(input.integration === undefined ? {} : { integration: input.integration }),
      ...(imports.length === 0 ? {} : { imports }),
      ...(refusedImports.length === 0 ? {} : { refusedImports }),
    });
  }

  // Deterministic ordering so repository iteration order cannot change the digest.
  repositories.sort((a, b) => (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0));

  const changes: BlastRadiusRepositoryChange[] = [];
  if (params.blastRadius !== undefined) {
    for (const repository of repositories) {
      const checkoutPath = params.repositories.find((input) => input.identity === repository.identity)!.checkoutPath;
      changes.push(await blastRadiusChangeOf(checkoutPath, repository, params.blastRadius.declared));
    }
  }
  const blastRadius = params.blastRadius === undefined ? undefined
    : snapshotBlastRadius(classifyBlastRadius({ repositories: changes, declared: params.blastRadius.declared, textItems: params.blastRadius.textItems }));

  return candidateSnapshotSchema.parse({
    schema: CANDIDATE_SNAPSHOT_SCHEMA_ID,
    runId: params.runId,
    contractDigest: params.contractDigest,
    repositories,
    ...(params.contractChange === undefined ? {} : { contractChange: params.contractChange }),
    ...(params.canonicalCtoIdentity === undefined ? {} : { canonicalCtoIdentity: params.canonicalCtoIdentity }),
    ...(params.reviewEvidence === undefined ? {} : { reviewEvidence: params.reviewEvidence }),
    ...(blastRadius === undefined ? {} : { blastRadius }),
    createdAt: clock.nowIso(),
  });
};

/**
 * Builds the candidate proof for a run whose repository participation set is empty.
 * This is intentionally separate from ordinary candidate construction: source work still
 * needs at least one repository, while a contract/administrative run can have a real,
 * digest-bound candidate that says there is nothing to merge.
 */
export const buildNoRepositoryCandidateSnapshot = (
  params: {
    runId: string;
    contractDigest: string;
    bootstrapPlan?: SnapshotBootstrapPlan;
    contractChange?: SnapshotContractChange;
    canonicalCtoIdentity?: SnapshotCanonicalCtoIdentity;
    reviewEvidence?: SnapshotReviewEvidence;
    /** #1453 — with no repository only the run's text can place it in a lane. */
    blastRadius?: BlastRadiusInput;
  },
  clock: Clock,
): CandidateSnapshot => {
  const blastRadius = params.blastRadius === undefined ? undefined
    : snapshotBlastRadius(classifyBlastRadius({ repositories: [], textItems: params.blastRadius.textItems }));
  return candidateSnapshotSchema.parse({
    schema: CANDIDATE_SNAPSHOT_SCHEMA_ID,
    runId: params.runId,
    contractDigest: params.contractDigest,
    repositories: [],
    ...(params.bootstrapPlan === undefined ? {} : { bootstrapPlan: params.bootstrapPlan }),
    ...(params.contractChange === undefined ? {} : { contractChange: params.contractChange }),
    ...(params.canonicalCtoIdentity === undefined ? {} : { canonicalCtoIdentity: params.canonicalCtoIdentity }),
    ...(params.reviewEvidence === undefined ? {} : { reviewEvidence: params.reviewEvidence }),
    ...(blastRadius === undefined ? {} : { blastRadius }),
    createdAt: clock.nowIso(),
  });
};

export interface FreshnessProbe {
  identity: string;
  checkoutPath: string;
  /**
   * #1227 — the resident's clone, when `checkoutPath` is that resident's worker clone
   * (`residentBaseClone`): the base branch is read there as the current base. Only read. Without
   * one, a pinned candidate's current base is read in `checkoutPath`.
   */
  residentClone?: string | null;
  /**
   * Manifest digest currently active for this repository. §16.2 stales the snapshot when
   * the manifest changes, not only when the candidate head moves.
   */
  activeManifestDigest?: string | null;
}

/**
 * CP-HI-06 — re-reads every frozen repository and reports the exact drift. If one
 * head, tree or manifest moved, the whole snapshot is stale and every piece of
 * evidence bound to it must be discarded, not partially reused.
 */
export const verifySnapshotFreshness = async (
  snapshot: CandidateSnapshot,
  probes: readonly FreshnessProbe[],
): Promise<Decision<CandidateSnapshot>> => {
  const drift: Array<Record<string, unknown>> = [];

  for (const repo of snapshot.repositories) {
    const probe = probes.find((p) => p.identity === repo.identity);
    if (!probe) {
      drift.push({ identity: repo.identity, reason: "repository no longer bound to a checkout" });
      continue;
    }
    // Compare the checkout's *current* tip against the frozen candidate. Resolving
    // the recorded sha would always succeed — the commit still exists after the
    // branch moves on — and would report a moved head as fresh. An integrated candidate
    // (S6-C) is checked out nowhere, so its checkout is held to the HEAD it stood at
    // when frozen; a later turn moves that HEAD, and so stales the candidate.
    const expectedHead = expectedCheckoutHead(repo);
    const head = await tryRevParse(probe.checkoutPath, "HEAD");
    if (head !== expectedHead) {
      drift.push({ identity: repo.identity, expectedHead, observedHead: head });
      continue;
    }
    const tree = `git-tree:${await treeOf(probe.checkoutPath, repo.candidateHead)}`;
    if (tree !== repo.treeDigest) {
      drift.push({ identity: repo.identity, expectedTree: repo.treeDigest, observedTree: tree });
      continue;
    }
    // A branch-derived base must not move. A run-recorded task pin is immutable instead: the worker
    // clone's base branch may intentionally remain older, but the exact pinned object must stay readable.
    const base = await tryRevParse(probe.checkoutPath, repo.baseHeadPinned === true ? repo.baseHead : repo.baseBranch);
    if (base !== repo.baseHead) {
      drift.push({
        identity: repo.identity,
        ...(repo.baseHeadPinned === true ? { reason: "pinned base commit is no longer readable" } : { baseBranch: repo.baseBranch }),
        expectedBaseHead: repo.baseHead,
        observedBaseHead: base,
      });
      continue;
    }
    // #1227 review r2/r3 (PR #1256, D-P2) — readable is not current: a pinned candidate is held to the
    // base branch as it stands now, read where the run's base pin read it (`task-write-target.ts`): a
    // resident's base branch in its clone, since the resident's worker clone keeps its own where the
    // clone was made, and otherwise the registered checkout's. Read only (no ref, no FETCH_HEAD);
    // pinned or not, a candidate whose base is no longer that commit is stale.
    const currentBaseAt = probe.residentClone || (repo.baseHeadPinned === true ? probe.checkoutPath : null);
    if (currentBaseAt) {
      const current = await tryRevParse(currentBaseAt, `refs/heads/${repo.baseBranch}`);
      if (current !== repo.baseHead) {
        drift.push({
          identity: repo.identity,
          reason: probe.residentClone
            ? "the resident's base branch no longer names the candidate's base"
            : "the base branch no longer names the candidate's pinned base",
          baseBranch: repo.baseBranch,
          expectedBaseHead: repo.baseHead,
          observedBaseHead: current,
        });
        continue;
      }
    }
    // The frozen source SHA, not the moving source branch ref, is the lineage evidence.
    // Advancing that branch after freeze must therefore not rewrite or stale a candidate.
    // And a contract change is drift too: the candidate would be judged by a different bar.
    if (
      probe.activeManifestDigest !== undefined &&
      (probe.activeManifestDigest ?? null) !== repo.manifestDigest
    ) {
      drift.push({
        identity: repo.identity,
        expectedManifestDigest: repo.manifestDigest,
        observedManifestDigest: probe.activeManifestDigest ?? null,
      });
      continue;
    }
    // Uncommitted edits change the source the evidence was produced from, so they
    // invalidate the snapshot just as a moved head does (§16.2).
    if (!(await isClean(probe.checkoutPath))) {
      drift.push({ identity: repo.identity, reason: "working tree has uncommitted changes" });
    }
  }

  if (drift.length > 0) {
    return deny(ReasonCode.SNAPSHOT_STALE, "candidate snapshot no longer matches the repositories", {
      snapshotDigest: candidateSnapshotDigest(snapshot),
      drift,
    });
  }

  return allow(ReasonCode.OK, snapshot, { snapshotDigest: candidateSnapshotDigest(snapshot) });
};

/** Every file touched by the candidate, across every repository (blind-review coverage). */
export const snapshotCoverageTargets = (
  snapshot: CandidateSnapshot,
): Array<{ identity: string; path: string }> =>
  snapshot.repositories.flatMap((repo) =>
    repo.touchedPaths.map((path) => ({ identity: repo.identity, path })),
  );

/**
 * A worktree id is Git's metadata directory name, not an advisory label supplied by a
 * worker. The gitdir marker is written by Git itself and points back to the linked
 * checkout, which lets the snapshot bind the recorded id to the exact tree it reads.
 */
const assertWorktreeBinding = async (input: SnapshotRepositoryInput): Promise<void> => {
  if (input.worktreeId == null) return;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(input.worktreeId)) {
    fail(ReasonCode.INVALID_ARGUMENT, "worktreeId is not a Git worktree metadata id", {
      worktreeId: input.worktreeId,
    });
  }

  const checkout = canonical(input.checkoutPath);
  const commonDirResult = await git(input.checkoutPath, ["rev-parse", "--git-common-dir"]);
  const commonDir = canonical(resolve(input.checkoutPath, commonDirResult.stdout.trim()));
  const metadataRoot = canonical(join(commonDir, "worktrees"));
  const marker = canonical(join(metadataRoot, input.worktreeId, "gitdir"));
  if (!isWithin(metadataRoot, marker) || !existsSync(marker)) {
    fail(ReasonCode.SNAPSHOT_STALE, "recorded worktree metadata is missing", {
      worktreeId: input.worktreeId,
      checkoutPath: checkout,
    });
  }

  const gitFile = readFileSync(marker, "utf8").trim();
  const recordedCheckout = canonical(dirname(gitFile));
  if (recordedCheckout !== checkout) {
    fail(ReasonCode.SNAPSHOT_STALE, "recorded worktree does not match the checkout", {
      worktreeId: input.worktreeId,
      checkoutPath: checkout,
      recordedCheckout,
    });
  }

  const symbolicHead = await git(input.checkoutPath, ["symbolic-ref", "-q", "HEAD"], {
    allowFailure: true,
  });
  if (symbolicHead.exitCode === 0) {
    fail(ReasonCode.SNAPSHOT_STALE, "recorded candidate worktree is not detached", {
      worktreeId: input.worktreeId,
      checkoutPath: checkout,
      symbolicHead: symbolicHead.stdout.trim(),
    });
  }
  // `-q` makes exit **1** git's answer "HEAD is not a symbolic ref", which is what detached means
  // here. Every other nonzero is a fatal — git uses 128 for all of them, `dubious ownership`
  // included — and reading those as "detached" let this assertion *pass* having observed nothing.
  // That is the worse direction than a wrong refusal: it certifies the property it was asked to
  // check. Found by a merge-gate review as a sibling of the same class in `git()`.
  if (symbolicHead.exitCode !== 1) {
    fail(ReasonCode.SNAPSHOT_STALE, "the candidate worktree's HEAD could not be read", {
      worktreeId: input.worktreeId,
      checkoutPath: checkout,
      exitCode: symbolicHead.exitCode,
    });
  }
};
