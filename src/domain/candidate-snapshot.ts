import { z } from "zod";

import { digestOf } from "../core/digest.ts";
import { snapshotBlastRadiusSchema } from "./blast-radius.ts";

/** The frozen candidate's schema and digest: what is stored, read back and compared; building one is `snapshot/candidate-snapshot.ts`. */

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
    /** #1453 — present only on a WIDE or IRREVERSIBLE candidate; absent is CONTAINED (`domain/blast-radius.ts`). */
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
