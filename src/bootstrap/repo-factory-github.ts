import { genesisBundleSchema } from './genesis-bundle.ts';
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  type Stats,
} from "node:fs";
import { dirname } from "node:path";
import { githubLedgerPath } from "../core/repo-factory-paths.ts";

import { z } from "zod";

import type { Clock } from "../core/clock.ts";
import { canonicalJson, digestOf } from "../core/digest.ts";
import { type Decision, type Evidence, allow, deny, isAcpError } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { git, tryRevParse } from "../git/git.ts";
import {
  genesisLabelConflictOf,
  isGitHubNodeId,
  NEW_REPOSITORY_MERGE_METHODS,
  parseGitHubIdentity,
  REQUEST_OUTCOME_UNKNOWN,
  requestNotSent,
  requestOutcomeUnknown,
  type RepositoryIdentity,
  sameGitHubName,
  type BranchProtectionState,
  type GenesisResourceUnmet,
  type GitHubRepositoryTarget,
  type GitHubVisibility,
  type GitHubWritePort,
  type MergeMethods,
  UNOBSERVED,
  type ObservedBranchProtection,
  type ObservedRepository,
} from "./github-write-port.ts";
import type { ExternalWriteReceipt } from "./repo-factory-result.ts";
import { frameRecord, writeWholeSync } from "./whole-write.ts";

/**
 * Issue #246 — the repo factory producer's GitHub half: which planned operations may run, in
 * what order, how each is judged after it runs, and what is left behind when one fails.
 *
 * Receipts are GitHub's answers, never the plan's. Every receipt below is built from a read
 * taken *after* the write (`observe*`), and the result contract's `afterStateDigest` is the
 * digest of exactly that read. The one field copied from the plan is `resourceIdentity`, and
 * only because activation matches receipts to planned operations by it; the readback is what
 * establishes that the identity is true — a repository whose `full_name` is not the planned
 * one is refused, not receipted. A receipt that restated the plan would verify that the plan
 * agrees with itself, which `verified: true` must never mean (Integration §16.2).
 *
 * Partial failure: no rollback. Every write that succeeded before the failure is in the
 * ledger with its readback, the failure is reported with exactly those receipts, and a retry
 * resumes from the ledger. Rolling back was rejected on three grounds: deleting a repository
 * needs a broader credential (`delete_repo`) than creating one, so the rollback would hold
 * more authority than the operation it undoes; a public repository is observable — cloned,
 * indexed, forked — the moment it exists, so deleting it does not restore the prior state, it
 * adds a second fact; and a rollback can itself fail halfway, leaving a state no receipt
 * describes. Integration §16.4 says the same thing from the other side: report what finished,
 * what failed and where to resume, and never claim an atomicity that was not had.
 *
 * Resume is by node id, not by name. A same-named repository is ours only if the ledger
 * holds a receipt for this operation whose recorded node id equals the one GitHub reports
 * now. Absent a receipt it is someone else's (`WRONG_TARGET`), and with a receipt whose node
 * id differs the name was reused (`WRONG_TARGET` again) — either way nothing is written.
 *
 * A write GitHub accepted but whose answer was lost is not a write that never happened (PR #1043
 * review, RF1043-02). So every write is recorded twice outside the verified receipts: as a
 * pending intent before the call — carrying what will identify it afterwards — and, where GitHub
 * answers with an identity, again with that answer. A retry reconciles a pending write against
 * GitHub before anything else: a create by the node id its response named; a push by the commit
 * it pushed; a setting or protection by whether GitHub already holds the requested state. A
 * pending write that GitHub shows no trace of is sent again only on C3's proof that it never was
 * (#246 C5, review C5I-R1-02); without it, it stays in doubt. One whose outcome the ledger cannot
 * settle — a create whose response never arrived, with a repository now at the name — is refused
 * with `indeterminate: true`, rather than adopted by the marker the create put in the repository's
 * description: that marker is public once the repository exists, so a replacement can carry it
 * (PR #1043 review round 2, RF1043-06). It is reported as advisory evidence only. Nothing here
 * weakens the wrong-target refusal: adoption needs a GitHub node id or commit this operation
 * itself recorded.
 *
 * This file avoids `&&`/`||` on purpose: every refusal is its own branch with its own
 * evidence, so a reader — and `verify-refusal-operands-are-watched.mjs` — sees one decision
 * per condition rather than a chain whose failing link the evidence cannot name.
 */

export const GITHUB_LEDGER_SCHEMA_ID = "acp.repo-factory.github-ledger.v2";

const branchProtectionStateSchema = z
  .object({
    /** `strict` is requested, so it is read back and compared (RF1043-04); `null` is no checks. */
    requiredStatusChecks: z
      .object({ strict: z.boolean(), contexts: z.array(z.string().min(1)).min(1) })
      .strict()
      .nullable(),
    enforceAdmins: z.boolean(),
    requiredApprovingReviewCount: z.number().int().min(0).max(6).nullable(),
    allowForcePushes: z.boolean(),
    allowDeletions: z.boolean(),
  })
  .strict();

const operationIdentity = {
  operationId: z.string().min(1),
  resourceIdentity: z.string().min(1),
};

/**
 * The operations this producer can perform *and verify*. A resource type outside this union
 * fails the plan schema before anything runs: an operation nobody implements is not a plan
 * that ran, and receipting it would be a fabricated write.
 */
export const githubOperationSchema = z.discriminatedUnion("resourceType", [
  z
    .object({
      ...operationIdentity,
      resourceType: z.literal("repository"),
      desiredState: z
        .object({
          visibility: z.enum(["public", "private"]),
          /**
           * #246 C5 — `true` makes the plan create-only: the create asks GitHub to initialize the
           * repository, the initialized default branch and its head are read back, and nothing is
           * pushed. Absent or `false`, the create asks for no initialization and the plan must push
           * the bootstrap commit. Optional with no default, so a plan without it keeps its digest.
           */
          autoInit: z.boolean().optional(),
        })
        .strict(),
    })
    .strict(),
  /** Pushes the bootstrap commit this producer made to `<identity>#<defaultBranch>`. */
  z.object({ ...operationIdentity, resourceType: z.literal("branch"), desiredState: z.object({fromBranch:z.literal("main")}).strict().optional() }).strict(),
  z.object({ ...operationIdentity, resourceType: z.literal("genesis-bootstrap"), desiredState: z.object({action:z.enum(["open","verify","merge"])}).strict() }).strict(),
  z.object({ ...operationIdentity, resourceType: z.literal("genesis-resources"), desiredState: genesisBundleSchema.pick({labels:true,milestones:true,issues:true}) }).strict(),
  /** `<identity>#default-branch` — the repository's default branch setting. */
  z
    .object({
      ...operationIdentity,
      resourceType: z.literal("setting"),
      desiredState: z.object({ defaultBranch: z.string().min(1) }).strict(),
    })
    .strict(),
  z
    .object({
      ...operationIdentity,
      resourceType: z.literal("branch-protection"),
      desiredState: branchProtectionStateSchema,
    })
    .strict(),
]);

export type GitHubOperation = z.infer<typeof githubOperationSchema>;

/** Repo Factory's public six-operation contract; ACP inserts its bootstrap steps at submission. */
export const genesisRepositoryOperations = (identity:string, checks:readonly string[]):GitHubOperation[] => {
  const protection:BranchProtectionState={requiredStatusChecks:{strict:true,contexts:[...checks].sort()},enforceAdmins:true,requiredApprovingReviewCount:null,allowForcePushes:false,allowDeletions:false};
  return [
    {operationId:"create-repository",resourceType:"repository",resourceIdentity:identity,desiredState:{visibility:"public",autoInit:true}},
    {operationId:"protect-main",resourceType:"branch-protection",resourceIdentity:identity+"#main",desiredState:protection},
    {operationId:"push-genesis-branch",resourceType:"branch",resourceIdentity:identity+"#genesis"},
    {operationId:"create-dev",resourceType:"branch",resourceIdentity:identity+"#dev"},
    {operationId:"protect-dev",resourceType:"branch-protection",resourceIdentity:identity+"#dev",desiredState:protection},
    {operationId:"set-default-branch",resourceType:"setting",resourceIdentity:identity+"#default-branch",desiredState:{defaultBranch:"dev"}},
  ];
};

/**
 * #246 C5 — whether a plan's create is create-only (`autoInit: true`): GitHub makes the default
 * branch's first commit, and the plan pushes nothing. Only the approved plan's own create says so;
 * every relaxation of the pushed-head checks below is gated on it, and on nothing else.
 */
export const isCreateOnlyPlan = (operations: readonly GitHubOperation[]): boolean =>
  !isGenesisPlan(operations) && operations.some((operation) => (operation.resourceType === "repository" ? operation.desiredState.autoInit === true : false));

export const isGenesisPlan = (operations: readonly GitHubOperation[]): boolean => operations.some(o => o.resourceType === "branch" && parseGitHubIdentity(o.resourceIdentity)?.ref === "genesis");

/**
 * What the owner approved, supplied by the caller rather than read from the plan. A plan that
 * asserted its own approval would be indistinguishable from one that approved itself.
 * `approvedOperations` is the approved PLAN artifact's own `githubOperations` — the exact
 * triples `BootstrapActivation` later matches receipts against — so the producer refuses to
 * perform anything activation would refuse to accept.
 */
export const githubWriteAuthoritySchema = z
  .object({
    owner: z.string().min(1),
    visibility: z.enum(["public", "private"]),
    approvedOperations: z.array(
      z
        .object({
          operationId: z.string().min(1),
          resourceType: z.string().min(1),
          resourceIdentity: z.string().min(1),
        })
        .strict(),
    ),
  })
  .strict();

export type GitHubWriteAuthority = z.infer<typeof githubWriteAuthoritySchema>;

export interface GitHubExecutionPlan {
  target: GitHubRepositoryTarget;
  /** `github:<owner>/<name>` exactly as planned — the identity activation matches on. */
  repositoryIdentity: string;
  visibility: GitHubVisibility;
  operations: GitHubOperation[];
  /** #246 C5 — GitHub initializes the default branch; nothing is pushed (`isCreateOnlyPlan`). */
  createOnly: boolean;
  /** The push of the bootstrap commit; null exactly when the plan is create-only. */
  pushOperationId: string | null;
}

const refuse = <T>(reasonCode: ReasonCode, refusal: string, message: string, evidence: Evidence = {}): Decision<T> =>
  deny(reasonCode, message, { refusal, ...evidence });

/**
 * Every check that needs no GitHub call, run before the first one. A refusal here has made no
 * read and no write, local or remote.
 */
export const preflightGitHubOperations = (
  plan: { defaultBranch: string; githubOperations: readonly GitHubOperation[] },
  authorityInput: unknown,
): Decision<GitHubExecutionPlan> => {
  const parsedAuthority = githubWriteAuthoritySchema.safeParse(authorityInput);
  if (!parsedAuthority.success) {
    return deny(ReasonCode.INVALID_ARGUMENT, "GitHub write authority failed validation", {
      issues: parsedAuthority.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }
  const authority = parsedAuthority.data;
  const operations = [...plan.githubOperations];

  const operationIds = new Set<string>();
  const resources = new Set<string>();
  for (const operation of operations) {
    const resource = `${operation.resourceType} ${operation.resourceIdentity}`;
    if (operationIds.has(operation.operationId)) {
      return refuse(ReasonCode.BOOTSTRAP_CONTRACT_DRIFT, "DUPLICATE_OPERATION", "the plan names one operation id twice", {
        operationId: operation.operationId,
      });
    }
    if (resources.has(resource)) {
      return refuse(ReasonCode.BOOTSTRAP_CONTRACT_DRIFT, "DUPLICATE_OPERATION", "the plan writes one resource twice", {
        operationId: operation.operationId,
        resource,
      });
    }
    operationIds.add(operation.operationId);
    resources.add(resource);
  }

  // Both directions. An operation the approval does not cover is a write nobody approved; an
  // approved operation the plan never performs leaves activation a planned operation with no
  // receipt (`COVERAGE_INCOMPLETE`), so refusing it here costs nothing that was not lost anyway.
  const approvedIds = new Set<string>();
  for (const approved of authority.approvedOperations) {
    if (approvedIds.has(approved.operationId)) {
      return refuse(ReasonCode.BOOTSTRAP_CONTRACT_DRIFT, "DUPLICATE_OPERATION", "the approval names one operation id twice", {
        operationId: approved.operationId,
      });
    }
    approvedIds.add(approved.operationId);
  }
  for (const operation of operations) {
    const approved = authority.approvedOperations.find((candidate) => candidate.operationId === operation.operationId);
    const notInPlan = (detail: string): Decision<GitHubExecutionPlan> =>
      refuse(
        ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
        "OPERATION_NOT_IN_PLAN",
        `${operation.operationId} is not an operation of the approved plan: ${detail}`,
        { operationId: operation.operationId, planned: operation.resourceType + " " + operation.resourceIdentity },
      );
    if (approved === undefined) return notInPlan("no approved operation has this id");
    if (approved.resourceType !== operation.resourceType) return notInPlan(`approved as ${approved.resourceType}`);
    if (approved.resourceIdentity !== operation.resourceIdentity) {
      return notInPlan(`approved for ${approved.resourceIdentity}`);
    }
  }
  for (const approved of authority.approvedOperations) {
    if (!operationIds.has(approved.operationId)) {
      return refuse(
        ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
        "APPROVED_OPERATION_NOT_PLANNED",
        `${approved.operationId} is approved and the plan would never perform it`,
        { operationId: approved.operationId },
      );
    }
  }

  const shape = (message: string, evidence: Evidence = {}): Decision<GitHubExecutionPlan> =>
    refuse(ReasonCode.BOOTSTRAP_CONTRACT_DRIFT, "UNSUPPORTED_PLAN_SHAPE", message, evidence);

  const first = operations[0];
  if (first === undefined) return shape("a GitHub plan with no operation has nothing to perform");
  if (first.resourceType !== "repository") {
    return shape("the first GitHub operation must create the repository every later operation targets", {
      operationId: first.operationId,
    });
  }
  const repository = parseGitHubIdentity(first.resourceIdentity);
  if (repository === null) {
    return shape("the repository identity is not github:<owner>/<name>", { resourceIdentity: first.resourceIdentity });
  }
  if (repository.ref !== null) {
    return shape("the repository identity names a ref", { resourceIdentity: first.resourceIdentity });
  }
  const ownerMismatch = (operationId: string, plannedOwner: string): Decision<GitHubExecutionPlan> =>
    refuse(
      ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
      "OWNER_MISMATCH",
      `${operationId} targets owner ${plannedOwner}, and the approval covers ${authority.owner}`,
      { operationId, plannedOwner, approvedOwner: authority.owner },
    );
  if (!sameGitHubName(repository.owner, authority.owner)) return ownerMismatch(first.operationId, repository.owner);
  if (first.desiredState.visibility !== authority.visibility) {
    return refuse(
      ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
      "VISIBILITY_MISMATCH",
      `the plan would create a ${first.desiredState.visibility} repository, and the approval covers ${authority.visibility}`,
      { operationId: first.operationId, planned: first.desiredState.visibility, approved: authority.visibility },
    );
  }

  // #246 C5 — a create-only create leaves the default branch existing, at the commit GitHub made;
  // otherwise the branch exists only once the plan's push has run.
  const genesis = isGenesisPlan(operations);
  const createOnly = isCreateOnlyPlan(operations);
  if (genesis) {
    const refs = operations.map(o => `${o.resourceType}:${parseGitHubIdentity(o.resourceIdentity)?.ref ?? ""}`);
    const expected = ["repository:","branch-protection:main","branch:genesis","genesis-bootstrap:genesis-open","genesis-bootstrap:genesis-verify","genesis-bootstrap:genesis-merge","branch:dev","branch-protection:dev","setting:default-branch","genesis-resources:genesis-labels","genesis-resources:genesis-milestones","genesis-resources:genesis-issues"];
    if (canonicalJson(refs) !== canonicalJson(expected) || first.desiredState.autoInit !== true || first.desiredState.visibility !== "public" || plan.defaultBranch !== "dev") return shape("genesis requires autoInit PUBLIC main, protection, genesis PR open/verify/merge, dev, protection, default dev, resources in order");
    const protections = operations.filter(o => o.resourceType === "branch-protection");
    if (protections.some(o => o.desiredState.allowForcePushes || o.desiredState.allowDeletions || !o.desiredState.enforceAdmins || !o.desiredState.requiredStatusChecks?.strict || !o.desiredState.requiredStatusChecks.contexts.length)) return shape("genesis protection cannot be bypassed");
  }
  let pushIndex = createOnly || genesis ? 0 : -1;
  let pushOperationId: string | null = null;
  for (const [index, operation] of operations.entries()) {
    if (index === 0) continue;
    const parsed = parseGitHubIdentity(operation.resourceIdentity);
    if (parsed === null) {
      return shape("an operation identity is not github:<owner>/<name>#<ref>", { operationId: operation.operationId });
    }
    if (!sameGitHubName(parsed.owner, authority.owner)) return ownerMismatch(operation.operationId, parsed.owner);
    if (`github:${parsed.owner}/${parsed.name}` !== first.resourceIdentity) {
      return refuse(
        ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
        "REPOSITORY_MISMATCH",
        `${operation.operationId} targets a repository other than the one this plan creates`,
        { operationId: operation.operationId, repository: first.resourceIdentity },
      );
    }
    if (operation.resourceType === "repository") {
      return shape("a plan creates exactly one repository", { operationId: operation.operationId });
    }
    if (operation.resourceType === "branch") {
      if (createOnly) {
        return shape(
          "a create-only plan pushes nothing: its default branch is the one GitHub initialized, and a push to it would be a direct push to the default branch",
          { operationId: operation.operationId },
        );
      }
      if (operation.desiredState?.fromBranch === "main" || (genesis && parsed.ref === "dev")) {
        if (pushOperationId === null || parsed.ref !== "dev") return shape("dev must be created after the genesis push");
        continue;
      }
      if (pushOperationId !== null) {
        return shape("a plan pushes the bootstrap commit once", { operationId: operation.operationId });
      }
      if (parsed.ref !== plan.defaultBranch && parsed.ref !== (genesis ? "genesis" : "main")) {
        return shape("the bootstrap commit is pushed to the plan's default branch only", {
          operationId: operation.operationId,
          ref: parsed.ref,
          defaultBranch: plan.defaultBranch,
        });
      }
      pushIndex = index;
      pushOperationId = operation.operationId;
      continue;
    }
    if (operation.resourceType === "setting") {
      if (parsed.ref !== "default-branch") {
        return shape("the only setting this producer writes is default-branch", { operationId: operation.operationId });
      }
      if (operation.desiredState.defaultBranch !== plan.defaultBranch) {
        return shape("the default-branch setting must name the plan's default branch", {
          operationId: operation.operationId,
        });
      }
      if (pushIndex === -1) {
        return shape("a default branch can only be set after the branch exists", { operationId: operation.operationId });
      }
      continue;
    }
    if (operation.resourceType === "genesis-resources" || operation.resourceType === "genesis-bootstrap") continue;
    // branch-protection — the last member of the union.
    if (parsed.ref !== plan.defaultBranch && parsed.ref !== "main") {
      return shape("branch protection is applied to the plan's default branch only", {
        operationId: operation.operationId,
      });
    }
    if (pushIndex === -1) {
      return shape("a branch can only be protected after it exists", { operationId: operation.operationId });
    }
  }
  // A repository with no pushed commit would make the result report a verified exact head in
  // `github:<owner>/<name>` that GitHub does not have — unless GitHub made that commit itself, which a
  // create-only create reads back before anything is reported (`applyGitHubOperations`).
  if (pushOperationId === null) {
    if (!createOnly) {
      return shape("a GitHub-provisioned repository must receive the bootstrap commit", {
        repository: first.resourceIdentity,
      });
    }
  }

  return allow(ReasonCode.OK, {
    target: { owner: repository.owner, name: repository.name },
    repositoryIdentity: first.resourceIdentity,
    visibility: authority.visibility,
    operations,
    createOnly,
    pushOperationId,
  });
};

const receiptCommon = {
  operationId: z.string().min(1),
  resourceIdentity: z.string().min(1),
  /** The repository's node id when this receipt was last verified — what resume compares. */
  repositoryNodeId: z.string().min(1),
  preexisting: z.boolean(),
  beforeStateDigest: z.string().nullable(),
  createdAt: z.string().min(1),
  rereadAt: z.string().min(1),
};

/** Protection as GitHub answered it: a flag its answer did not carry is `null`, never a default. */
const observedProtectionSchema = z
  .object({
    requiredStatusChecks: z
      .object({ strict: z.boolean().nullable(), contexts: z.array(z.string()).nullable() })
      .strict()
      .nullable(),
    enforceAdmins: z.boolean().nullable(),
    requiredApprovingReviewCount: z.union([z.number().int(), z.null(), z.literal(UNOBSERVED)]),
    allowForcePushes: z.boolean().nullable(),
    allowDeletions: z.boolean().nullable(),
  })
  .strict();

/** A receipt in the ledger: the readback GitHub gave, in full, not a digest of it. */
export const githubOperationReceiptSchema = z.discriminatedUnion("resourceType", [
  z
    .object({
      ...receiptCommon,
      resourceType: z.literal("repository"),
      observed: z
        .object({
          nodeId: z.string().min(1),
          fullName: z.string().min(1),
          visibility: z.string().min(1),
          /**
           * #246 C5 — a create-only create's receipt only: the default branch GitHub initialized and
           * that branch's head, as read back after the create. Absent from every other receipt, so the
           * digest of a push-mode receipt is what it was.
           */
          defaultBranch: z.string().min(1).optional(),
          initializedHead: z.string().min(1).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...receiptCommon,
      resourceType: z.literal("branch"),
      observed: z.object({ name: z.string().min(1), headSha: z.string().min(1) }).strict(),
    })
    .strict(),
  z
    .object({
      ...receiptCommon,
      resourceType: z.literal("setting"),
      observed: z.object({ defaultBranch: z.string().min(1) }).strict(),
    })
    .strict(),
  z.object({ ...receiptCommon, resourceType: z.literal("genesis-bootstrap"), observed: z.object({number:z.number().int().positive(),headSha:z.string(),baseSha:z.string(),merged:z.boolean(),mergeCommitSha:z.string().nullable(),postMergeVerification:z.object({headSha:z.string(),checkNames:z.array(z.string()),workflowsDigest:z.string(),conclusion:z.literal("success")}).strict().optional()}).strict() }).strict(),
  z.object({ ...receiptCommon, resourceType: z.literal("genesis-resources"), observed: z.record(z.unknown()) }).strict(),
  z
    .object({ ...receiptCommon, resourceType: z.literal("branch-protection"), observed: observedProtectionSchema })
    .strict(),
]);

export type GitHubOperationReceipt = z.infer<typeof githubOperationReceiptSchema>;

/**
 * A write started and not yet receipted (RF1043-02). Recorded before the call, and again with
 * GitHub's answer when one arrives, so a retry can tell its own write from someone else's.
 */
export const pendingWriteSchema = z
  .object({
    operationId: z.string().min(1),
    resourceType: z.enum(["repository", "branch", "setting", "branch-protection", "genesis-resources", "genesis-bootstrap"]),
    resourceIdentity: z.string().min(1),
    /** When the write was first attempted — the receipt's `createdAt` if it is adopted. */
    attemptedAt: z.string().min(1),
    preexisting: z.boolean(),
    beforeStateDigest: z.string().nullable(),
    /** repository: the description its create request carried. */
    marker: z.string().min(1).nullable(),
    /** repository: the node id GitHub's create response named, once one arrived. */
    respondedNodeId: z.string().min(1).nullable(),
    /**
     * Public genesis — repository: the numeric id the same answer named, recorded with the node id. Writes by id
     * address it (`repositories/{id}`), and every readback by id must show both. Optional: absent elsewhere.
     */
    respondedRepositoryId: z.number().int().positive().optional(),
    /** branch: the commit the push sent. */
    pushedHead: z.string().min(1).nullable(),
    /**
     * #1269 — repository: the merge methods GitHub's read of this create showed otherwise than asked.
     * Optional, so a ledger stored before it still parses; once recorded, every later drive stops on it.
     */
    mergeMethodsRefused: z
      .object({
        fields: z.array(z.enum(["allow_merge_commit", "allow_squash_merge", "allow_rebase_merge"])).min(1),
        observed: z
          .object({ allow_merge_commit: z.boolean().nullable(), allow_squash_merge: z.boolean().nullable(), allow_rebase_merge: z.boolean().nullable() })
          .strict()
          .nullable(),
      })
      .strict()
      .optional(),
    /**
     * Public genesis — repository: the ID-bound clear of this create's marker from the description, and
     * then the ID-bound publish, of the node id this create was answered with, each recorded before it is
     * sent. Once recorded neither is sent again: a readback by that id that does not show it done stops in
     * doubt, the repository private. Optional, so a ledger stored before them still parses.
     */
    descriptionClearRequested: z.object({ nodeId: z.string().min(1), requestedAt: z.string().min(1) }).strict().optional(),
    publishRequested: z.object({ nodeId: z.string().min(1), requestedAt: z.string().min(1) }).strict().optional(),
  })
  .strict();

export type PendingWrite = z.infer<typeof pendingWriteSchema>;

const ledgerSchema = z
  .object({
    schema: z.literal(GITHUB_LEDGER_SCHEMA_ID),
    bootstrapOperationId: z.string().min(1),
    requestDigest: z.string().min(1),
    receipts: z.array(githubOperationReceiptSchema),
    pending: z.array(pendingWriteSchema),
  })
  .strict();

export type GitHubLedger = z.infer<typeof ledgerSchema>;

export interface LedgerOwner {
  bootstrapOperationId: string;
  requestDigest: string;
}

export interface LedgerState {
  receipts: ReadonlyMap<string, GitHubOperationReceipt>;
  pending: ReadonlyMap<string, PendingWrite>;
}

export { githubLedgerPath };

const unsafeFile = <T>(path: string, message: string): Decision<T> =>
  refuse(ReasonCode.WRITE_TARGET_OUTSIDE_RUN_SCOPE, "LEDGER_UNSAFE", message, { ledgerPath: path });

const corruptFile = <T>(path: string, message: string, evidence: Evidence = {}): Decision<T> =>
  refuse(ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT, "LEDGER_CORRUPT", message, { ledgerPath: path, ...evidence });

/**
 * Reads the ledger file: absent is `null`; a symlink, a non-file, another account's file or one
 * writable by others is a refusal, because acting on it would treat someone else's record as
 * ours. Ownership is not provenance: every ledger entry is re-checked against GitHub before it is
 * acted on, which is why the ledger, unlike a stored result, can be trusted this far.
 */
const readOwnFile = (path: string): Decision<unknown> => {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return allow(ReasonCode.OK, null);
    return corruptFile(path, "a GitHub ledger file could not be inspected", { message: (error as Error).message });
  }
  if (stat.isSymbolicLink()) return unsafeFile(path, "a GitHub ledger file is a symlink");
  if (!stat.isFile()) return unsafeFile(path, "a GitHub ledger file is not a regular file");
  if (typeof process.getuid !== "function") {
    return unsafeFile(path, "ownership verification is not supported on this platform");
  }
  if (stat.uid !== process.getuid()) return unsafeFile(path, "a GitHub ledger file is owned by another account");
  if ((stat.mode & 0o022) !== 0) return unsafeFile(path, "a GitHub ledger file is writable by another user or group");
  try {
    return allow(ReasonCode.OK, JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    return corruptFile(path, "a GitHub ledger file is not readable JSON", { message: (error as Error).message });
  }
};

/**
 * Reads the receipts and pending writes a previous attempt left. Anything that cannot be proven
 * to be this operation's own record is a refusal.
 */
export const readGitHubLedger = (
  path: string,
  owner: LedgerOwner,
  operations: readonly GitHubOperation[],
): Decision<LedgerState> => {
  const raw = readOwnFile(path);
  if (!raw.allowed) return raw as Decision<LedgerState>;
  if (raw.value === null) return allow(ReasonCode.OK, { receipts: new Map(), pending: new Map() });
  const parsed = ledgerSchema.safeParse(raw.value);
  if (!parsed.success) {
    return corruptFile(path, "the GitHub receipt ledger failed validation", {
      issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }
  const ledger = parsed.data;
  const foreign = (field: string): Decision<LedgerState> =>
    refuse(
      ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
      "LEDGER_FOREIGN",
      `the GitHub receipt ledger belongs to a different ${field}; resuming from it would adopt another operation's writes`,
      { ledgerPath: path, field },
    );
  if (ledger.bootstrapOperationId !== owner.bootstrapOperationId) return foreign("bootstrap operation");
  if (ledger.requestDigest !== owner.requestDigest) return foreign("request");

  const planned = (entry: { operationId: string; resourceType: string; resourceIdentity: string }): Decision<void> => {
    const operation = operations.find((candidate) => candidate.operationId === entry.operationId);
    const notInPlan = (): Decision<void> =>
      refuse(
        ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
        "OPERATION_NOT_IN_PLAN",
        `the GitHub receipt ledger records ${entry.operationId}, which this plan does not contain as written`,
        { ledgerPath: path, operationId: entry.operationId },
      );
    if (operation === undefined) return notInPlan();
    if (operation.resourceType !== entry.resourceType) return notInPlan();
    if (operation.resourceIdentity !== entry.resourceIdentity) return notInPlan();
    return allow(ReasonCode.OK, undefined);
  };
  const receipts = new Map<string, GitHubOperationReceipt>();
  for (const receipt of ledger.receipts) {
    if (receipts.has(receipt.operationId)) {
      return corruptFile(path, "the GitHub receipt ledger holds two receipts for one operation", {
        operationId: receipt.operationId,
      });
    }
    const inPlan = planned(receipt);
    if (!inPlan.allowed) return inPlan as Decision<LedgerState>;
    receipts.set(receipt.operationId, receipt);
  }
  const pending = new Map<string, PendingWrite>();
  for (const entry of ledger.pending) {
    // A receipt and its pending write are replaced in one atomic ledger write; both at once is
    // a ledger this producer did not write.
    if (receipts.has(entry.operationId)) {
      return corruptFile(path, "the GitHub receipt ledger holds a receipt and a pending write for one operation", {
        operationId: entry.operationId,
      });
    }
    if (pending.has(entry.operationId)) {
      return corruptFile(path, "the GitHub receipt ledger holds two pending writes for one operation", {
        operationId: entry.operationId,
      });
    }
    const inPlan = planned(entry);
    if (!inPlan.allowed) return inPlan as Decision<LedgerState>;
    pending.set(entry.operationId, entry);
  }
  return allow(ReasonCode.OK, { receipts, pending });
};

/**
 * Atomic and durable: write a scratch file, fsync it, rename it over the target, fsync the
 * directory. A crash mid-write leaves the previous version whole, so the resume point the
 * ledger exists to keep is never the thing a crash destroys. The scratch file is written whole or
 * not renamed at all (#246 C3, review 1076-R4): a short write throws before the rename, and the
 * request the ledger was being written for is not sent.
 */
const writeOwnFile = (path: string, content: unknown): void => {
  const scratch = `${path}.partial`;
  const descriptor = openSync(scratch, "w", 0o600);
  try {
    writeWholeSync(descriptor, frameRecord(content));
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(scratch, path);
  const directory = openSync(dirname(path), "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
};

export const writeGitHubLedger = (path: string, ledger: GitHubLedger): void => writeOwnFile(path, ledger);

/** The result contract's view of a ledger receipt: identity fields plus the readback's digest. */
export const toExternalWriteReceipt = (receipt: GitHubOperationReceipt, owner: LedgerOwner): ExternalWriteReceipt => ({
  bootstrapOperationId: owner.bootstrapOperationId,
  requestDigest: owner.requestDigest,
  operationId: receipt.operationId,
  resourceType: receipt.resourceType,
  resourceIdentity: receipt.resourceIdentity,
  preexisting: receipt.preexisting,
  beforeStateDigest: receipt.beforeStateDigest,
  afterStateDigest: digestOf(receipt.observed),
  createdAt: receipt.createdAt,
  rereadAt: receipt.rereadAt,
  verified: true,
});

export interface ApplyGitHubOperationsInput {
  execution: GitHubExecutionPlan;
  port: GitHubWritePort;
  checkoutPath: string;
  defaultBranch: string;
  prior: LedgerState;
  /** Persists receipts and pending writes together; called before and after every write. */
  record: (state: { receipts: GitHubOperationReceipt[]; pending: PendingWrite[] }) => void;
  ledgerPath: string;
  clock: Clock;
  /** Mints the marker a create puts in the repository's description. */
  newMarker?: () => string;
  /**
   * #246 C5, review C5I-R1-02 — whether a pending intent GitHub does not show settled is proven never
   * sent: C3's withheld records of exactly that intent (`withheldUnsent` over `readWithheldIntent`).
   * Without that proof the request stays in doubt and is not sent again, whichever step made it
   * (`unresolvedPending`).
   */
  provenUnsent: (intent: PendingWrite) => boolean;
  /**
   * Records, durably, that the exemption `provenUnsent` found has been used, before the request it
   * allows can start; throws when it cannot, and then nothing is sent. C3's one-time consumption: a
   * request sent on the exemption that goes unanswered is in doubt from then on.
   */
  consumeExemption: (intent: PendingWrite) => void;
  /**
   * Issue #246 C2, review round 1 (RF-REVIEW-01) — whether the tree at `head` is exactly the approved
   * files. The commit this run makes is asked before this function is called at all, so a first push
   * sends only an approved tree. A head GitHub already holds — a resumed push's receipted head, or a
   * lost push's recorded one — was not, so it is asked once it is checked out, before any later
   * operation writes on its strength.
   */
  approvedTree: (head: string) => Promise<Decision<void>>;
  /**
   * Review round 3 (RF-REVIEW-01) — the commit this run made and checked with `approvedTree` before
   * calling this function: the only commit a first push sends, by its id. The checkout's HEAD is never
   * read back to choose what to push: every GitHub call before the push is awaited, and anything
   * that moves HEAD meanwhile would otherwise be pushed unchecked. Null exactly for a create-only
   * plan (#246 C5), which makes no commit: its head is the one GitHub initialized, read back by the
   * create's own step.
   */
  validatedHead: string | null;
  prepareGenesis?: (parent:string) => Promise<Decision<string>>;
  verifyGenesis?: (head:string) => Promise<Decision<void>>;
  ciWorkflows?: readonly {path:string;checkName:string;approvedDigest:string}[];
  postMergeCommands?: readonly string[];
}

export interface AppliedGitHubOperations {
  /** This attempt's receipts, in plan order — written now, adopted from a pending write, or resumed. */
  receipts: GitHubOperationReceipt[];
  written: string[];
  adopted: string[];
  resumed: string[];
  /**
   * The head GitHub holds once the push step is done, as its receipt read it back: `validatedHead`
   * when this attempt pushed it, or the receipted or recorded head a retry fetched and checked. For a
   * create-only plan, the initialized head the create's receipt read back and this run checked out.
   */
  publishedHead: string;
}

type Step = { receipt: GitHubOperationReceipt; outcome: "written" | "adopted" | "resumed" };

type ComparableProtection = BranchProtectionState | ObservedBranchProtection;

/** Order-free over contexts, and nothing else: every requested field takes part. */
const normalizedProtection = (state: ComparableProtection): ObservedBranchProtection => ({
  requiredStatusChecks:
    state.requiredStatusChecks === null
      ? null
      : {
          strict: state.requiredStatusChecks.strict,
          contexts: state.requiredStatusChecks.contexts === null ? null : [...state.requiredStatusChecks.contexts].sort(),
        },
  enforceAdmins: state.enforceAdmins,
  requiredApprovingReviewCount: state.requiredApprovingReviewCount,
  allowForcePushes: state.allowForcePushes,
  allowDeletions: state.allowDeletions,
});

const sameProtection = (observed: ObservedBranchProtection, desired: BranchProtectionState): boolean =>
  canonicalJson(normalizedProtection(observed)) === canonicalJson(normalizedProtection(desired));

/**
 * What a refusal keeps of a failure: its message, cut short, and the structure that classifies it.
 * FIX-1147-R1 — a request the port marks as possibly run with no answer heard keeps that mark,
 * `status: null` and `requestOutcome: "unknown"`, as values; nothing reads it back out of the message,
 * which the cut can shorten past the very word.
 */
const describeFailure = (error: unknown): Evidence => {
  const message = error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300);
  if (!isAcpError(error)) return { message };
  const status = (error.evidence as { status?: unknown }).status;
  if (requestOutcomeUnknown(error)) {
    return { message, status: typeof status === "number" ? status : null, requestOutcome: REQUEST_OUTCOME_UNKNOWN };
  }
  return typeof status === "number" ? { message, status } : { message };
};

/**
 * Public genesis: the repository a create was answered with, read by the two ids the ledger recorded with that
 * answer — never by the name, which may now resolve to another repository — so a refusal reports what that
 * repository really is, and whether a clear or publish this operation sent landed. A read only; empty when the
 * port reads nothing by id or the ledger holds no numeric id.
 */
export const readRecordedRepository = async (port: GitHubWritePort, intent: PendingWrite | undefined): Promise<Evidence> => {
  const byId = port.repositoryById;
  if (byId === undefined || intent === undefined || intent.respondedNodeId === null || intent.respondedRepositoryId === undefined) return {};
  const recorded = { descriptionClearRequested: intent.descriptionClearRequested ?? null, publishRequested: intent.publishRequested ?? null };
  try {
    const read = await byId.observe({ nodeId: intent.respondedNodeId, id: intent.respondedRepositoryId });
    return {
      ...recorded,
      recordedRepository:
        read === null
          ? null
          : { nodeId: read.nodeId, id: read.id ?? null, fullName: read.fullName, visibility: read.visibility, description: read.description, defaultBranch: read.defaultBranch },
    };
  } catch (error) {
    return { ...recorded, recordedRepository: "unread", recordedRepositoryRead: describeFailure(error) };
  }
};

export const applyGitHubOperations = async (
  input: ApplyGitHubOperationsInput,
): Promise<Decision<AppliedGitHubOperations>> => {
  const { execution, port, clock } = input;
  const target = execution.target;
  const newMarker = input.newMarker ?? (() => `repo-factory:${randomUUID()}`);
  const receipts = new Map(input.prior.receipts);
  const pending = new Map(input.prior.pending);
  const completed: GitHubOperationReceipt[] = [];
  const written: string[] = [];
  const adopted: string[] = [];
  const resumed: string[] = [];
  let repositoryNodeId: string | null = null;
  /** This attempt's repository receipt: whether this operation created the repository is read from it. */
  let repositoryReceipt: Extract<GitHubOperationReceipt, { resourceType: "repository" }> | null = null;
  // Every successful attempt has exactly one branch receipt (`preflightGitHubOperations` requires the
  // push), which sets this to the head GitHub holds — or, create-only, exactly one repository receipt
  // carrying the initialized head, which sets it instead.
  let publishedHead = input.validatedHead;

  const persist = (): void => input.record({ receipts: [...receipts.values()], pending: [...pending.values()] });
  /** Before a write, and again with GitHub's answer: what a retry reconciles against. */
  const begin = (entry: PendingWrite): void => {
    pending.set(entry.operationId, entry);
    persist();
  };

  /**
   * Every failure stops here, carrying exactly what this attempt completed. `resumable` says
   * whether retrying the same operation can make progress without a person: a remote that
   * refused or did not answer can be retried; a wrong target or a drifted resource cannot, and
   * neither can a request that may have run with its outcome unknown (FIX-1147-R1).
   */
  const stop = <T>(
    reasonCode: ReasonCode,
    refusal: string,
    message: string,
    failedOperationId: string | null,
    evidence: Evidence,
    resumable: boolean,
  ): Decision<T> =>
    deny(reasonCode, message, {
      refusal,
      failedOperationId,
      completedOperationIds: completed.map((receipt) => receipt.operationId),
      completedReceipts: [...completed],
      pendingOperationIds: [...pending.keys()],
      ledgerPath: input.ledgerPath,
      rollback: "none",
      resumable,
      ...evidence,
    });

  const remote = async <T>(operationId: string | null, call: () => Promise<T>): Promise<Decision<T>> => {
    try {
      return allow(ReasonCode.OK, await call());
    } catch (error) {
      // FIX-1147-R1 — a request the port says may have run, unanswered (a create, setting or
      // protection body `gh` did not take), is no refusal and no retry: it is kept in doubt, as an
      // unidentified create answer is. Its pending intent stays in the ledger, and only the reconciliation
      // every later attempt makes first (`unresolvedPending`, the runner's pending check) decides it.
      if (requestOutcomeUnknown(error)) {
        return stop(
          ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT,
          "REQUEST_OUTCOME_UNKNOWN",
          `${operationId ?? "the final readback"}'s request may have reached GitHub, and no answer to it was heard; it is not retried, and any intent it left pending stays in the ledger, reconciled against GitHub before anything is sent again`,
          operationId,
          { indeterminate: true, remote: describeFailure(error) },
          false,
        );
      }
      // ACP's own refusal, not GitHub's: a planned label GitHub holds differently on a repository this
      // operation did not create. Retrying cannot change it; a person resolves the label.
      const labelConflict = genesisLabelConflictOf(error);
      if (labelConflict !== null) {
        return stop(
          ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
          "GENESIS_LABEL_CONFLICT",
          `${target.owner}/${target.name} holds label ${labelConflict.observed.name} with another name, color or description than the plan's ${labelConflict.name}, and this operation did not create the repository, so it is not repainted`,
          operationId,
          { label: labelConflict.name, observed: labelConflict.observed, desired: labelConflict.desired },
          false,
        );
      }
      return stop(
        ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT,
        "REMOTE_REFUSED",
        `${operationId ?? "the final readback"} was refused by GitHub or did not answer`,
        operationId,
        { remote: describeFailure(error) },
        true,
      );
    }
  };

  const readbackOf = (observed: ObservedRepository) => ({
    nodeId: observed.nodeId,
    fullName: observed.fullName,
    visibility: observed.visibility,
  });

  /**
   * A public genesis creates its repository private and publishes that node, by its id, only once its
   * readback shows it on `main` at a parentless head (`publishById` below), so an initialization that does
   * not match is never left public. The plan and the approval still say public.
   */
  const privateFirst = isGenesisPlan(execution.operations) && execution.visibility === "public";

  /**
   * The repository GitHub reports must be the planned one, at the approved visibility — or, `unpublished`,
   * at one a public genesis's repository may show before its receipt.
   */
  const judgeRepository = (observed: ObservedRepository, operationId: string | null, unpublished?: readonly string[]): Decision<void> => {
    if (!sameGitHubName(observed.fullName, `${target.owner}/${target.name}`)) {
      return stop(
        ReasonCode.RESOURCE_COLLISION,
        "WRONG_TARGET",
        `GitHub reports ${observed.fullName}, and the plan targets ${target.owner}/${target.name}`,
        operationId,
        { observed: readbackOf(observed) },
        false,
      );
    }
    if (unpublished === undefined ? observed.visibility !== execution.visibility : !unpublished.includes(observed.visibility)) {
      return stop(
        ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
        "VISIBILITY_MISMATCH",
        unpublished === undefined
          ? `GitHub reports ${observed.fullName} as ${observed.visibility}, and the approval covers ${execution.visibility}`
          : `GitHub reports ${observed.fullName} as ${observed.visibility}; before this operation's publish is read back it may only be ${unpublished.join(" or ")}`,
        operationId,
        unpublished === undefined ? { observed: readbackOf(observed) } : { observed: readbackOf(observed), accepted: [...unpublished] },
        false,
      );
    }
    return allow(ReasonCode.OK, undefined);
  };

  /**
   * Public genesis: private until this operation has asked to publish it; after that, public too, since
   * a publish whose answer was lost may have landed.
   */
  const unpublishedVisibilities = (intent: PendingWrite | undefined): readonly string[] | undefined =>
    !privateFirst ? undefined : intent?.publishRequested === undefined ? ["private"] : ["private", "public"];

  /**
   * #1269 — a repository this operation's create made allows ordinary merge commits only, as the create
   * asked, judged on GitHub's read of it. A receipted repository is not judged again. A field the read
   * did not carry, or carries otherwise, refuses by name; nothing is PATCHed, deleted or created again.
   * The refusal is recorded with the pending create, so it stands whatever GitHub shows later.
   */
  const judgeMergeMethods = (observed: ObservedRepository, intent: PendingWrite): Decision<void> => {
    const fields = (Object.keys(NEW_REPOSITORY_MERGE_METHODS) as (keyof MergeMethods)[]).filter(
      (field) => observed.mergeMethods?.[field] !== NEW_REPOSITORY_MERGE_METHODS[field],
    );
    if (fields.length === 0) return allow(ReasonCode.OK, undefined);
    const refused = { fields, observed: observed.mergeMethods ?? null };
    begin({ ...intent, mergeMethodsRefused: refused });
    return mergeMethodsRefusal(intent.operationId, refused);
  };

  const mergeMethodsRefusal = <T>(operationId: string, refused: NonNullable<PendingWrite["mergeMethodsRefused"]>): Decision<T> =>
    stop(
      ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
      "MERGE_METHODS_MISMATCH",
      `GitHub reported ${target.owner}/${target.name} with ${refused.fields.map((field) => `${field} ${String(refused.observed?.[field] ?? "absent")}`).join(", ")}, and its create asked for merge commits only`,
      operationId,
      { fields: refused.fields, observed: refused.observed, desired: NEW_REPOSITORY_MERGE_METHODS },
      false,
    );

  /** Before any later operation: the repository at this name is still the one we receipted. */
  const confirmRepository = async (operationId: string | null): Promise<Decision<ObservedRepository>> => {
    const observed = await remote(operationId, () => port.observeRepository(target));
    if (!observed.allowed) return observed;
    if (observed.value === null) {
      return stop(
        ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
        "RESUMED_RESOURCE_ABSENT",
        `${target.owner}/${target.name} has a verified receipt and is absent from GitHub`,
        operationId,
        { recordedNodeId: repositoryNodeId },
        false,
      );
    }
    if (observed.value.nodeId !== repositoryNodeId) {
      return stop(
        ReasonCode.RESOURCE_COLLISION,
        "WRONG_TARGET",
        `${target.owner}/${target.name} is not the repository this operation created; the name was reused`,
        operationId,
        { recordedNodeId: repositoryNodeId, observedNodeId: observed.value.nodeId },
        false,
      );
    }
    const judged = judgeRepository(observed.value, operationId);
    if (!judged.allowed) return judged as Decision<ObservedRepository>;
    return allow(ReasonCode.OK, observed.value);
  };

  /**
   * #246 C5, review C5I-R1-02 — the one pending judgement every step makes before it would send a
   * request again, the same one the runner makes before any attempt (review 1076-R1-03). A request an
   * earlier call began and never saw answered may still land: a client that gave up proves nothing
   * about the server, and GitHub not showing its effect now proves nothing about a request still in
   * flight. A step adopts an effect GitHub does show; anything else is sent again only on C3's proof
   * that exactly this intent was never sent (`provenUnsent`), and then as a new request, under a new
   * begin time for a create or a push, under the same intent for a setting or a protection. The proof is
   * used once: its consumption is recorded before the request can start (`consumeExemption`), so a
   * request sent on it that goes unanswered is in doubt from then on, even one begun at the same time.
   * Without the proof it stays in doubt: null when the step may send, the refusal otherwise.
   */
  const unresolvedPending = (pendingWrite: PendingWrite | undefined): Decision<Step> | null => {
    if (pendingWrite === undefined) return null;
    if (input.provenUnsent(pendingWrite)) {
      try {
        input.consumeExemption(pendingWrite);
      } catch (error) {
        return stop(
          ReasonCode.BOOTSTRAP_APPLICATION_IN_PROGRESS,
          "WITHHELD_EXEMPTION_UNCONSUMED",
          `the exemption of ${pendingWrite.operationId}'s withheld request could not be recorded as consumed, so the request is not sent`,
          pendingWrite.operationId,
          { indeterminate: true, resourceType: pendingWrite.resourceType, remote: describeFailure(error) },
          false,
        );
      }
      return null;
    }
    return stop(
      ReasonCode.BOOTSTRAP_APPLICATION_IN_PROGRESS,
      "UNCONFIRMED_PENDING_REQUEST",
      `${pendingWrite.operationId}'s ${pendingWrite.resourceType} request was sent and never answered, and nothing proves it was not; it is not sent again, and the operation stays in doubt`,
      pendingWrite.operationId,
      { indeterminate: true, resourceType: pendingWrite.resourceType, attemptedAt: pendingWrite.attemptedAt },
      false,
    );
  };

  const corruptPrior = (operationId: string): Decision<Step> =>
    stop(
      ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT,
      "LEDGER_CORRUPT",
      `the ledger's receipt for ${operationId} is not of the planned resource type`,
      operationId,
      {},
      false,
    );

  /** A branch answer must describe the branch asked about; the port never fills the name in. */
  const sameBranch = (observedName: string, branch: string, operationId: string): Decision<void> =>
    observedName === branch
      ? allow(ReasonCode.OK, undefined)
      : stop(
          ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT,
          "REREAD_MISMATCH",
          `GitHub answered for branch ${observedName} when asked about ${branch}`,
          operationId,
          { observedName, branch },
          false,
        );

  /** Public genesis: both ids the create was answered with, as the ledger recorded them; null when either is missing. */
  const identityOf = (intent: PendingWrite | undefined): RepositoryIdentity | null =>
    intent?.respondedNodeId == null || intent.respondedRepositoryId === undefined ? null : { nodeId: intent.respondedNodeId, id: intent.respondedRepositoryId };

  /** Both identities, as an answer by id must show them. */
  const sameIdentity = (observed: ObservedRepository, identity: RepositoryIdentity): boolean => observed.nodeId === identity.nodeId && observed.id === identity.id;

  /**
   * Public genesis: the name no longer resolves to the node id this operation's create was answered with. What
   * this operation left uncertain on that repository — a clear or a publish it sent — is resolved by reading the
   * recorded node id, never the name, and the refusal carries what GitHub shows there. Nothing is written.
   */
  const recordedById = async (intent: PendingWrite | undefined): Promise<Evidence> => (privateFirst ? readRecordedRepository(port, intent) : {});

  const repositoryStep = async (operation: Extract<GitHubOperation, { resourceType: "repository" }>): Promise<Decision<Step>> => {
    const id = operation.operationId;
    const prior = input.prior.receipts.get(id);
    const pendingWrite = pending.get(id);
    // #1269 — a create refused on its merge methods stays refused: nothing is read, adopted or written again.
    if (pendingWrite?.mergeMethodsRefused !== undefined) return mergeMethodsRefusal(id, pendingWrite.mergeMethodsRefused);
    const observed = await remote(id, () => port.observeRepository(target));
    if (!observed.allowed) return observed as Decision<Step>;
    if (prior !== undefined) {
      if (prior.resourceType !== "repository") return corruptPrior(id);
      if (observed.value === null) {
        return stop(
          ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
          "RESUMED_RESOURCE_ABSENT",
          `${target.owner}/${target.name} has a verified receipt and is absent from GitHub; it is not recreated under a name that was ours`,
          id,
          { recordedNodeId: prior.observed.nodeId },
          false,
        );
      }
      if (observed.value.nodeId !== prior.observed.nodeId) {
        return stop(
          ReasonCode.RESOURCE_COLLISION,
          "WRONG_TARGET",
          `${target.owner}/${target.name} exists but is not the repository this operation created; the name was reused`,
          id,
          { recordedNodeId: prior.observed.nodeId, observedNodeId: observed.value.nodeId },
          false,
        );
      }
      const judged = judgeRepository(observed.value, id);
      if (!judged.allowed) return judged as Decision<Step>;
      return allow(ReasonCode.OK, {
        receipt: { ...prior, observed: readbackOf(observed.value), rereadAt: clock.nowIso() },
        outcome: "resumed",
      });
    }

    if (observed.value !== null) {
      // Ours only by a GitHub identity this operation persisted before this read: the node id
      // GitHub's create response named. The marker cannot stand in for it (PR #1043 review round
      // 2, RF1043-06): it lives in the repository's public description, so a replacement created
      // after ours can carry it too.
      if (pendingWrite === undefined) {
        return stop(
          ReasonCode.RESOURCE_COLLISION,
          "WRONG_TARGET",
          `${target.owner}/${target.name} already exists and carries no receipt from this bootstrap operation; it is not adopted, overwritten or renamed`,
          id,
          { observedNodeId: observed.value.nodeId, observed: readbackOf(observed.value) },
          false,
        );
      }
      if (pendingWrite.respondedNodeId === null) {
        // The create was sent and its answer never recorded: it may have landed, and the repository
        // at this name may be it or a later one. That is reported, not resolved.
        return stop(
          ReasonCode.RESOURCE_COLLISION,
          "WRONG_TARGET",
          `${target.owner}/${target.name} exists, and this operation's create recorded no GitHub identity to tell whether it is that create; it is not adopted on the strength of a public description`,
          id,
          {
            indeterminate: true,
            observedNodeId: observed.value.nodeId,
            observed: readbackOf(observed.value),
            // Advisory, for whoever resolves this by hand — never authority.
            markerMatches: observed.value.description === pendingWrite.marker,
          },
          false,
        );
      }
      if (observed.value.nodeId !== pendingWrite.respondedNodeId) {
        return stop(
          ReasonCode.RESOURCE_COLLISION,
          "WRONG_TARGET",
          `${target.owner}/${target.name} is not the repository this operation's create was answered with`,
          id,
          {
            indeterminate: false,
            recordedNodeId: pendingWrite.respondedNodeId,
            observedNodeId: observed.value.nodeId,
            observed: readbackOf(observed.value),
            ...(await recordedById(pendingWrite)),
          },
          false,
        );
      }
      const judged = judgeRepository(observed.value, id, unpublishedVisibilities(pendingWrite));
      if (!judged.allowed) return judged as Decision<Step>;
      const merges = judgeMergeMethods(observed.value, pendingWrite);
      if (!merges.allowed) return merges as Decision<Step>;
      return allow(ReasonCode.OK, {
        receipt: {
          operationId: id,
          resourceType: "repository",
          resourceIdentity: operation.resourceIdentity,
          repositoryNodeId: observed.value.nodeId,
          preexisting: false,
          beforeStateDigest: null,
          observed: readbackOf(observed.value),
          createdAt: pendingWrite.attemptedAt,
          rereadAt: clock.nowIso(),
        },
        outcome: "adopted",
      });
    }
    if (pendingWrite === undefined ? false : pendingWrite.respondedNodeId !== null) {
      return stop(
        ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
        "RESUMED_RESOURCE_ABSENT",
        `GitHub answered this operation's create and ${target.owner}/${target.name} is now absent; it is not created again under a name that was ours`,
        id,
        { recordedNodeId: pendingWrite?.respondedNodeId ?? null, ...(await recordedById(pendingWrite)) },
        false,
      );
    }
    // A create sent and never answered, with no repository at the name: in doubt unless proven unsent.
    const createInDoubt = unresolvedPending(pendingWrite);
    if (createInDoubt !== null) return createInDoubt;

    const createdAt = clock.nowIso();
    const marker = pendingWrite?.marker ?? newMarker();
    const intent: PendingWrite = {
      operationId: id,
      resourceType: "repository",
      resourceIdentity: operation.resourceIdentity,
      attemptedAt: createdAt,
      preexisting: false,
      beforeStateDigest: null,
      marker,
      respondedNodeId: null,
      pushedHead: null,
    };
    begin(intent);
    // The initialization option is always stated, never left to the port's default (#246 C5).
    const created = await remote(id, () => port.createRepository(target, privateFirst ? "private" : execution.visibility, marker, operation.desiredState.autoInit === true));
    if (!created.allowed) return created as Decision<Step>;
    // Review C5I-R1-03 — an answer that names no valid repository identity is not an answer: the create
    // may still have landed, so it is neither recorded as the create's identity nor accepted, and the
    // intent stays pending with no answer, in doubt, never sent again.
    if (!isGitHubNodeId(created.value.nodeId)) {
      return stop(
        ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT,
        "UNIDENTIFIED_CREATE_ANSWER",
        `GitHub's answer to ${id}'s create names no valid repository identity; the create may have landed, and it is not accepted or sent again`,
        id,
        { indeterminate: true },
        false,
      );
    }
    const answered: PendingWrite = {
      ...intent,
      respondedNodeId: created.value.nodeId,
      ...(privateFirst && created.value.id !== undefined ? { respondedRepositoryId: created.value.id } : {}),
    };
    begin(answered);
    const createdJudged = judgeRepository(created.value, id, unpublishedVisibilities(answered));
    if (!createdJudged.allowed) return createdJudged as Decision<Step>;
    const reread = await remote(id, () => port.observeRepository(target));
    if (!reread.allowed) return reread as Decision<Step>;
    if (reread.value === null) {
      return stop(
        ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT,
        "REREAD_MISMATCH",
        `${target.owner}/${target.name} is absent when re-read after a create GitHub accepted`,
        id,
        { created: readbackOf(created.value) },
        false,
      );
    }
    if (reread.value.nodeId !== created.value.nodeId) {
      return stop(
        ReasonCode.RESOURCE_COLLISION,
        "WRONG_TARGET",
        "the repository re-read after the create is not the one the create returned",
        id,
        { createdNodeId: created.value.nodeId, observedNodeId: reread.value.nodeId },
        false,
      );
    }
    const rereadJudged = judgeRepository(reread.value, id, unpublishedVisibilities(answered));
    if (!rereadJudged.allowed) return rereadJudged as Decision<Step>;
    const rereadMerges = judgeMergeMethods(reread.value, answered);
    if (!rereadMerges.allowed) return rereadMerges as Decision<Step>;
    return allow(ReasonCode.OK, {
      receipt: {
        operationId: id,
        resourceType: "repository",
        resourceIdentity: operation.resourceIdentity,
        repositoryNodeId: reread.value.nodeId,
        preexisting: false,
        beforeStateDigest: null,
        observed: readbackOf(reread.value),
        createdAt,
        rereadAt: clock.nowIso(),
      },
      outcome: "written",
    });
  };

  /**
   * Public genesis on a port that addresses no repository by its id (production): publishing would need a write
   * by name, so the run stops here, never a success, the repository private if it exists at all.
   */
  const publishUnbound = (id: string, evidence: Evidence): Decision<Step> =>
    stop(
      ReasonCode.BOOTSTRAP_APPLICATION_NOT_AVAILABLE,
      "PUBLISH_UNBOUND",
      `a public genesis is published only by writes bound to its repository's id, and this GitHub port has none, so nothing is ${evidence["stoppedBefore"] === "create-repository" ? "created" : "cleared or published"}`,
      id,
      evidence,
      false,
    );

  /**
   * Public genesis on a port whose publish cannot be held to the verified default branch and root as it lands
   * (production: no such GitHub mechanism is proven). Blocked, never a success: nothing is created or written.
   */
  const publishStateUnenforced = (id: string): Decision<Step> =>
    stop(
      ReasonCode.BOOTSTRAP_APPLICATION_NOT_AVAILABLE,
      "PUBLISH_STATE_UNENFORCED",
      "a public genesis is published only while its default branch and that branch's root are held as verified, and this GitHub port has no publish that GitHub applies on that condition, so nothing is created",
      id,
      { stoppedBefore: "create-repository", visibility: execution.visibility },
      false,
    );

  /**
   * Public genesis — the repository this operation created private, read back at the node id its create was
   * answered with (in the ledger since that answer), on `main`, at a parentless head, is published by that id
   * in two requests, in order: the create marker cleared from its description, read back empty by the id; then
   * its visibility made public, read back public by the id. A port that addresses no repository by its id
   * (production) never gets here: the step stops PUBLISH_UNBOUND before the create. Each request is recorded with the pending create before it is sent and never sent again; a lost
   * answer is recovered by reading the same id back, and a readback that does not show it done stops in doubt,
   * unpublished. Nothing is deleted or created again.
   */
  const publishById = async (
    id: string,
    unpublished: ObservedRepository,
    verified: { defaultBranch: string; initializedHead: string },
  ): Promise<Decision<ObservedRepository>> => {
    const nodeId = unpublished.nodeId;
    const intentNow = (): PendingWrite | undefined => pending.get(id);
    if (intentNow()?.respondedNodeId !== nodeId) {
      return stop(
        ReasonCode.RESOURCE_COLLISION,
        "WRONG_TARGET",
        `${target.owner}/${target.name} reads as ${nodeId}, and this operation's create was answered with ${intentNow()?.respondedNodeId ?? "no identity"}`,
        id,
        { recordedNodeId: intentNow()?.respondedNodeId ?? null, observedNodeId: nodeId },
        false,
      );
    }
    const byId = port.repositoryById;
    // Refused before the create (`initializedRepositoryStep`); kept so the id-bound calls below never go without one.
    if (byId === undefined) return publishUnbound(id, { repository: readbackOf(unpublished), ...verified, stoppedBefore: "clear-description" }) as Decision<ObservedRepository>;
    // Both ids, as the ledger recorded them with the create's answer: a create answered with no numeric id
    // cannot be addressed by id, and is not addressed by name instead.
    const identity = identityOf(intentNow());
    if (identity === null) {
      return publishUnbound(id, { repository: readbackOf(unpublished), ...verified, stoppedBefore: "clear-description", recordedRepositoryId: null }) as Decision<ObservedRepository>;
    }
    if (unpublished.id !== undefined && unpublished.id !== identity.id) {
      return stop(
        ReasonCode.RESOURCE_COLLISION,
        "WRONG_TARGET",
        `${target.owner}/${target.name} reads as repository ${unpublished.id}, and this operation's create was answered with ${identity.id}`,
        id,
        { recordedNodeId: identity.nodeId, recordedRepositoryId: identity.id, observedNodeId: nodeId, observedRepositoryId: unpublished.id },
        false,
      );
    }
    const inDoubt = (refusal: string, message: string, more: Evidence): Decision<ObservedRepository> =>
      stop(ReasonCode.BOOTSTRAP_APPLICATION_IN_PROGRESS, refusal, message, id, { indeterminate: true, repositoryNodeId: nodeId, ...more }, false);
    /**
     * By the id, never the name, one consistent readback: the repository read, then its default branch's head, then
     * the repository again — both repository reads the planned one by both ids, at a visibility it may show now, with
     * the verified default branch, and the head between them the verified root. Made before each write and after it,
     * so the one before the publish is what the publish is sent on. A drift seen after the publish says so, and the
     * visibility is never changed back.
     */
    const readById = async (when: string, afterPublish = false): Promise<Decision<ObservedRepository>> => {
      const drifted = (message: string, seen: ObservedRepository, more: Evidence): Decision<ObservedRepository> => {
        const published = afterPublish && seen.visibility === "public";
        return stop(
          ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
          "RESUMED_RESOURCE_DRIFTED",
          published
            ? `${message}; it was published before this was seen, and its visibility is not changed back`
            : afterPublish
              ? `${message}, after a publish it does not show; nothing is sent again`
              : `${message}; nothing more is written`,
          id,
          { ...verified, ...more, repository: readbackOf(seen), publishSent: afterPublish, published },
          false,
        );
      };
      const readRepository = async (): Promise<Decision<ObservedRepository>> => {
        const read = await remote(id, () => byId.observe(identity));
        if (!read.allowed) return read;
        if (read.value === null) {
          return stop(ReasonCode.BOOTSTRAP_CONTRACT_DRIFT, "RESUMED_RESOURCE_ABSENT", `no repository is at ${identity.id} (${nodeId}) ${when}`, id, { recordedNodeId: nodeId, recordedRepositoryId: identity.id }, false);
        }
        if (!sameIdentity(read.value, identity)) {
          return stop(
            ReasonCode.RESOURCE_COLLISION,
            "WRONG_TARGET",
            `GitHub answered a read of ${identity.id} (${nodeId}) for ${read.value.id ?? "no numeric id"} (${read.value.nodeId})`,
            id,
            { recordedNodeId: nodeId, recordedRepositoryId: identity.id, observedNodeId: read.value.nodeId, observedRepositoryId: read.value.id ?? null },
            false,
          );
        }
        const judged = judgeRepository(read.value, id, unpublishedVisibilities(intentNow()));
        if (!judged.allowed) return judged as Decision<ObservedRepository>;
        if (read.value.defaultBranch !== verified.defaultBranch) {
          return drifted(`${nodeId}'s default branch is ${read.value.defaultBranch ?? "unset"} ${when}, and the verified one is ${verified.defaultBranch}`, read.value, {
            observedDefaultBranch: read.value.defaultBranch,
          });
        }
        return allow(ReasonCode.OK, read.value);
      };
      const before = await readRepository();
      if (!before.allowed) return before;
      const head = await remote(id, () => byId.observeBranch(identity, verified.defaultBranch));
      if (!head.allowed) return head as Decision<ObservedRepository>;
      if (head.value !== null) {
        const named = sameBranch(head.value.name, verified.defaultBranch, id);
        if (!named.allowed) return named as Decision<ObservedRepository>;
      }
      if (head.value?.headSha !== verified.initializedHead) {
        return drifted(`${nodeId}'s ${verified.defaultBranch} is not at the verified root ${verified.initializedHead} ${when}`, before.value, {
          observedHead: head.value?.headSha ?? null,
        });
      }
      // Again, after the head: a default branch changed while the head was read is caught here.
      return readRepository();
    };
    type Sent = { sent: true; evidence: Evidence } | { sent: false; refused: unknown };
    /**
     * One request, sent once: its answer is kept only to be compared; what counts is the readback. A request the
     * attempt's authority refused before it started (`requestNotSent`) is reported as not sent.
     */
    const send = async (request: () => Promise<ObservedRepository>): Promise<Decision<Sent>> => {
      try {
        const answered = await request();
        if (sameIdentity(answered, identity)) return allow(ReasonCode.OK, { sent: true, evidence: {} });
        return stop(
          ReasonCode.RESOURCE_COLLISION,
          "WRONG_TARGET",
          `GitHub answered a write to ${identity.id} (${nodeId}) for ${answered.id ?? "no numeric id"} (${answered.nodeId})`,
          id,
          { recordedNodeId: nodeId, recordedRepositoryId: identity.id, observedNodeId: answered.nodeId, observedRepositoryId: answered.id ?? null },
          false,
        );
      } catch (error) {
        if (requestNotSent(error)) return allow(ReasonCode.OK, { sent: false, refused: error });
        return allow(ReasonCode.OK, { sent: true, evidence: { remote: describeFailure(error) } });
      }
    };
    /**
     * A recorded clear or publish whose request was refused before it started: the record is taken back, in the
     * ledger, so a CONFIRM that holds authority sends it; a crash before that leaves it recorded, and in doubt.
     */
    const withdraw = (key: "descriptionClearRequested" | "publishRequested", refused: unknown): Decision<ObservedRepository> => {
      const intent: PendingWrite = { ...intentNow()! };
      delete intent[key];
      begin(intent);
      return stop(
        ReasonCode.BOOTSTRAP_APPLICATION_IN_PROGRESS,
        "REQUEST_WITHHELD",
        `${key === "publishRequested" ? "the publish" : "the description clear"} of ${nodeId} was refused before it was sent; it is not recorded as sent, and a CONFIRM that holds authority sends it`,
        id,
        { repositoryNodeId: nodeId, refused: describeFailure(refused) },
        true,
      );
    };
    const described = (repository: ObservedRepository): boolean => repository.description !== null && repository.description !== "";

    let current = await readById("before its description is cleared");
    if (!current.allowed) return current;
    // The clear is its own request, sent once even when the description already reads empty; one the ledger
    // records is never sent again, and is done only when the readback by the id shows it empty.
    const recordedClear = intentNow()?.descriptionClearRequested;
    if (recordedClear !== undefined || intentNow()?.publishRequested !== undefined) {
      if (described(current.value)) {
        return inDoubt("DESCRIPTION_CLEAR_UNCONFIRMED", `${nodeId} still has a description after a clear this operation sent; it is not sent again, and the repository is not published`, {
          descriptionClearRequested: recordedClear ?? null,
        });
      }
    } else {
      const requested = { nodeId, requestedAt: clock.nowIso() };
      begin({ ...intentNow()!, descriptionClearRequested: requested });
      const cleared = await send(() => byId.clearDescription(identity));
      if (!cleared.allowed) return cleared as Decision<ObservedRepository>;
      if (!cleared.value.sent) return withdraw("descriptionClearRequested", cleared.value.refused);
      current = await readById("after its description was cleared");
      if (!current.allowed) return current;
      if (described(current.value)) {
        return inDoubt("DESCRIPTION_CLEAR_UNCONFIRMED", `${nodeId} still has a description after its clear; it is not sent again, and the repository is not published`, {
          descriptionClearRequested: requested,
          ...cleared.value.evidence,
        });
      }
    }
    // Public only after this operation asked (`unpublishedVisibilities`): its earlier publish landed.
    if (current.value.visibility === "public") return allow(ReasonCode.OK, current.value);
    const recordedPublish = intentNow()?.publishRequested;
    if (recordedPublish !== undefined) {
      return inDoubt("PUBLICATION_UNCONFIRMED", `${nodeId} reads ${current.value.visibility} after a publish this operation sent; it is not sent again, and the repository stays private`, {
        publishRequested: recordedPublish,
      });
    }
    // Sent on the consistent readback just made, and applied by GitHub only while it still holds: the re-reads
    // find drift that already happened, the condition keeps it from happening under the publish.
    const publishIfUnchanged = byId.publishIfUnchanged;
    if (publishIfUnchanged === undefined) return publishStateUnenforced(id) as Decision<ObservedRepository>;
    const requested = { nodeId, requestedAt: clock.nowIso() };
    begin({ ...intentNow()!, publishRequested: requested });
    const published = await send(() => publishIfUnchanged.call(byId, identity, { defaultBranch: verified.defaultBranch, head: verified.initializedHead }));
    if (!published.allowed) return published as Decision<ObservedRepository>;
    if (!published.value.sent) return withdraw("publishRequested", published.value.refused);
    const after = await readById("after its publish", true);
    if (!after.allowed) return after;
    if (after.value.visibility !== "public") {
      return inDoubt("PUBLICATION_UNCONFIRMED", `${nodeId} reads ${after.value.visibility} after its publish; it is not sent again, and the repository stays as GitHub shows it`, {
        publishRequested: requested,
        ...published.value.evidence,
      });
    }
    return allow(ReasonCode.OK, after.value);
  };

  /**
   * #246 C5 — a create-only create's step: the create judged exactly as `repositoryStep` judges any
   * create (written, adopted only by the node id its own response named, or resumed from its receipt
   * by node id), then its initialized default branch and head read back and added to the receipt.
   *
   * The head is never assumed from the plan or from GitHub's documented behaviour. The repository
   * must still be the one this operation created, by node id; it must report the plan's default
   * branch; that branch must exist; its head is fetched into this run's checkout and must be a commit
   * with no parent — the commit GitHub's initialization made, not one pushed on top of it; and on a
   * resume it must still be the head the receipt recorded. This is the one place a head this producer
   * did not make is accepted, and only for a plan whose approved create asked for the initialization.
   *
   * Limit (review C5I-R1-01): a same-account forged bootstrap ledger can make a preexisting repository
   * pass the create-only readback. A resumed receipt is a ledger file, and the ledger's ownership and
   * mode checks say only that this account wrote it, not that this operation's create made what it
   * names; a receipt naming a preexisting repository's node id and head reads back as this one.
   */
  const initializedRepositoryStep = async (
    operation: Extract<GitHubOperation, { resourceType: "repository" }>,
  ): Promise<Decision<Step>> => {
    const id = operation.operationId;
    const genesis = isGenesisPlan(execution.operations);
    const branch = genesis ? "main" : input.defaultBranch;
    // Public genesis: a port that cannot write by id could never publish what it created, so with no receipt
    // nothing is created or read — the refusal comes before the first GitHub request.
    if (privateFirst && !input.prior.receipts.has(id) && port.repositoryById === undefined) {
      return publishUnbound(id, { stoppedBefore: "create-repository", visibility: execution.visibility });
    }
    // Nor one that cannot hold the verified default branch and root while the publish lands: a re-read before it
    // only sees what already changed. Nothing is created that could only be published in an unenforced state.
    if (privateFirst && !input.prior.receipts.has(id) && port.repositoryById?.publishIfUnchanged === undefined) {
      return publishStateUnenforced(id);
    }
    const created = await repositoryStep(operation);
    if (!created.allowed) return created;
    const { receipt, outcome } = created.value;
    if (receipt.resourceType !== "repository") return corruptPrior(id);
    let receiptedHead: string | null = null;
    if (outcome === "resumed") {
      const prior = input.prior.receipts.get(id);
      const recorded = prior?.resourceType === "repository" ? prior.observed.initializedHead : undefined;
      if (recorded === undefined) {
        return stop(
          ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT,
          "LEDGER_CORRUPT",
          `the ledger's receipt for ${id} records no initialized head, and this plan's create asked for one`,
          id,
          {},
          false,
        );
      }
      receiptedHead = recorded;
    }
    const unobserved = (message: string, evidence: Evidence): Decision<Step> =>
      stop(ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT, "INITIALIZED_HEAD_UNOBSERVED", message, id, evidence, true);
    const localFailure = (message: string, evidence: Evidence): Decision<Step> =>
      stop(ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT, "LOCAL_CHECKOUT_FAILED", message, id, evidence, true);

    const observed = await remote(id, () => port.observeRepository(target));
    if (!observed.allowed) return observed as Decision<Step>;
    if (observed.value === null) {
      return stop(
        ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
        "RESUMED_RESOURCE_ABSENT",
        `${target.owner}/${target.name} is absent from GitHub after this operation's create`,
        id,
        { recordedNodeId: receipt.observed.nodeId, ...(outcome === "resumed" ? {} : await recordedById(pending.get(id))) },
        false,
      );
    }
    if (observed.value.nodeId !== receipt.observed.nodeId) {
      return stop(
        ReasonCode.RESOURCE_COLLISION,
        "WRONG_TARGET",
        `${target.owner}/${target.name} is not the repository this operation created; the name was reused`,
        id,
        { recordedNodeId: receipt.observed.nodeId, observedNodeId: observed.value.nodeId, ...(outcome === "resumed" ? {} : await recordedById(pending.get(id))) },
        false,
      );
    }
    // A resumed receipt was written after the publish was read back; anything else is still unpublished.
    const unpublished = outcome === "resumed" ? undefined : unpublishedVisibilities(pending.get(id));
    const judged = judgeRepository(observed.value, id, unpublished);
    if (!judged.allowed) return judged as Decision<Step>;
    /** Public genesis: what a refusal before the publish leaves — this node, as GitHub reports it, private. */
    const keptUnpublished: Evidence = unpublished === undefined ? {} : { repository: readbackOf(observed.value) };
    const reportedDefault = observed.value.defaultBranch;
    if (reportedDefault === null) {
      return unobserved(`GitHub reports no default branch for ${target.owner}/${target.name} after a create that asked it to initialize one`, {
        planned: branch,
      });
    }
    if (reportedDefault !== branch && !(genesis && reportedDefault === "dev" && receiptedHead)) {
      return stop(
        ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
        "INITIALIZED_BRANCH_MISMATCH",
        `GitHub initialized ${reportedDefault} as the default branch, and the plan's default branch is ${branch}`,
        id,
        { observed: reportedDefault, planned: branch, ...keptUnpublished },
        false,
      );
    }
    const head = await remote(id, () => port.observeBranch(target, branch));
    if (!head.allowed) return head as Decision<Step>;
    if (head.value === null) {
      return unobserved(`${branch} is absent from ${target.owner}/${target.name}, which GitHub reports as its default branch`, { branch });
    }
    const named = sameBranch(head.value.name, branch, id);
    if (!named.allowed) return named as Decision<Step>;
    const initializedHead = genesis && receiptedHead ? receiptedHead : head.value.headSha;
    if (receiptedHead !== null) {
      if (initializedHead !== receiptedHead) {
        return stop(
          ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
          "RESUMED_RESOURCE_DRIFTED",
          `${branch} has moved since this operation's create initialized it`,
          id,
          { recordedHead: receiptedHead, observedHead: initializedHead },
          false,
        );
      }
    }

    // The checkout is fresh on every attempt; the commit GitHub made is brought into it.
    const fetched = await remote(id, () => port.fetchBranch(target, branch, input.checkoutPath));
    if (!fetched.allowed) return fetched as Decision<Step>;
    // Public genesis: what was fetched is the head just read, or the branch moved in between — the checkout is
    // never reset back to an older head, whose parents would say nothing about the branch GitHub now holds. A
    // resumed receipt's recorded head is the exception, read back above against the receipt rather than the
    // branch's tip. Other plans are unchanged: their port may fetch without writing FETCH_HEAD.
    if (receiptedHead === null && privateFirst) {
      const tip = await tryRevParse(input.checkoutPath, "FETCH_HEAD");
      if (tip !== initializedHead) {
        return stop(
          ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
          "RESUMED_RESOURCE_DRIFTED",
          `${branch} moved from ${initializedHead} to ${tip ?? "an unreadable head"} while its initialized head was fetched`,
          id,
          { readHead: initializedHead, fetchedHead: tip, ...keptUnpublished },
          false,
        );
      }
    }
    const reset = await git(input.checkoutPath, ["reset", "-q", "--hard", initializedHead], { allowFailure: true });
    if (reset.exitCode !== 0) {
      return localFailure("the initialized commit could not be checked out locally", { stderr: reset.stderr });
    }
    const local = await tryRevParse(input.checkoutPath, "HEAD");
    if (local !== initializedHead) {
      return localFailure("the local checkout is not at the initialized commit", { head: local, initialized: initializedHead });
    }
    // Read unreplaced, as `producedTreeDrift` reads a tree: a replacement ref changes what a local read
    // of a commit returns and nothing GitHub holds.
    const listed = await git(input.checkoutPath, ["--no-replace-objects", "rev-list", "--max-count=1", "--parents", initializedHead], {
      allowFailure: true,
    });
    if (listed.exitCode !== 0) {
      return localFailure("the initialized commit's parents could not be read", { stderr: listed.stderr });
    }
    const parents = listed.stdout.trim().split(/\s+/).slice(1);
    if (parents.length > 0) {
      return stop(
        ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
        "INITIALIZED_HEAD_HAS_PARENT",
        `${branch}'s head has a parent, so it is not the commit GitHub's initialization made`,
        id,
        { head: initializedHead, parents, ...keptUnpublished },
        false,
      );
    }
    let final = observed.value;
    if (unpublished !== undefined) {
      const published = await publishById(id, observed.value, { defaultBranch: branch, initializedHead });
      if (!published.allowed) return published as Decision<Step>;
      // `publishById` read the same id back public, on the verified branch at the verified root: only now the receipt.
      final = published.value;
    }
    return allow(ReasonCode.OK, {
      receipt: { ...receipt, observed: { ...readbackOf(final), defaultBranch: branch, initializedHead } },
      outcome,
    });
  };

  const branchStep = async (operation: Extract<GitHubOperation, { resourceType: "branch" }>): Promise<Decision<Step>> => {
    const id = operation.operationId;
    const branch = parseGitHubIdentity(operation.resourceIdentity)!.ref!;
    const repository = await confirmRepository(id);
    if (!repository.allowed) return repository as Decision<Step>;
    const prior = input.prior.receipts.get(id);
    const pendingWrite = pending.get(id);
    const observed = await remote(id, () => port.observeBranch(target, branch));
    if (!observed.allowed) return observed as Decision<Step>;
    const localFailure = (message: string, evidence: Evidence): Decision<Step> =>
      stop(ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT, "LOCAL_CHECKOUT_FAILED", message, id, evidence, true);
    /** The checkout is fresh on every attempt; the commit GitHub already holds is brought into it. */
    const checkOut = async (head: string): Promise<Decision<void>> => {
      const fetched = await remote(id, () => port.fetchBranch(target, branch, input.checkoutPath));
      if (!fetched.allowed) return fetched as Decision<void>;
      const reset = await git(input.checkoutPath, ["reset", "-q", "--hard", head], { allowFailure: true });
      if (reset.exitCode !== 0) {
        return localFailure("the pushed commit could not be checked out locally", { stderr: reset.stderr }) as Decision<void>;
      }
      const local = await tryRevParse(input.checkoutPath, "HEAD");
      if (local !== head) {
        return localFailure("the local checkout is not at the pushed commit", { head: local, pushed: head }) as Decision<void>;
      }
      // The pushed head is what the setting and the protection after it are applied to, and what the
      // result reports; one that is not the approved files stops here, before either is written
      // (RF-REVIEW-01). The tree check's own evidence — its refusal and the differing paths — is kept.
      if (isGenesisPlan(execution.operations) && branch === "genesis") {
        const initial = completed.find(r => r.resourceType === "repository");
        const parents = (await git(input.checkoutPath,["--no-replace-objects","rev-list","--max-count=1","--parents",head])).stdout.trim().split(/\s+/).slice(1);
        if (initial?.resourceType !== "repository" || parents.length !== 1 || parents[0] !== initial.observed.initializedHead) return localFailure("genesis parent must be autoInit head",{}) as Decision<void>;
      }
      const approved = await input.approvedTree(head);
      if (!approved.allowed) {
        return stop(approved.reasonCode, "PUSHED_HEAD_NOT_APPROVED", approved.message, id, approved.evidence, false);
      }
      return allow(ReasonCode.OK, undefined);
    };
    if (prior !== undefined) {
      if (prior.resourceType !== "branch") return corruptPrior(id);
      if (observed.value === null) {
        return stop(
          ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
          "RESUMED_RESOURCE_ABSENT",
          `${branch} has a verified push receipt and is absent from GitHub`,
          id,
          { recordedHead: prior.observed.headSha },
          false,
        );
      }
      const named = sameBranch(observed.value.name, branch, id);
      if (!named.allowed) return named as Decision<Step>;
      if (observed.value.headSha !== prior.observed.headSha) {
        return stop(
          ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
          "RESUMED_RESOURCE_DRIFTED",
          `${branch} has moved since this operation pushed it`,
          id,
          { recordedHead: prior.observed.headSha, observedHead: observed.value.headSha },
          false,
        );
      }
      const checkedOut = await checkOut(prior.observed.headSha);
      if (!checkedOut.allowed) return checkedOut as Decision<Step>;
      return allow(ReasonCode.OK, {
        receipt: {
          ...prior,
          repositoryNodeId: repository.value.nodeId,
          observed: { name: observed.value.name, headSha: observed.value.headSha },
          rereadAt: clock.nowIso(),
        },
        outcome: "resumed",
      });
    }
    if (observed.value !== null) {
      const named = sameBranch(observed.value.name, branch, id);
      if (!named.allowed) return named as Decision<Step>;
      const recordedHead = pendingWrite === undefined ? null : pendingWrite.pushedHead;
      if (recordedHead !== observed.value.headSha) {
        return stop(
          ReasonCode.RESOURCE_COLLISION,
          "UNRECEIPTED_RESOURCE",
          `${branch} already exists on ${target.owner}/${target.name} at a commit this bootstrap operation did not push`,
          id,
          { observedHead: observed.value.headSha, recordedHead },
          false,
        );
      }
      // The commit this operation recorded before its push is the one GitHub holds: the push
      // landed and only its answer was lost.
      const checkedOut = await checkOut(recordedHead);
      if (!checkedOut.allowed) return checkedOut as Decision<Step>;
      return allow(ReasonCode.OK, {
        receipt: {
          operationId: id,
          resourceType: "branch",
          resourceIdentity: operation.resourceIdentity,
          repositoryNodeId: repository.value.nodeId,
          preexisting: false,
          beforeStateDigest: null,
          observed: { name: observed.value.name, headSha: observed.value.headSha },
          createdAt: pendingWrite?.attemptedAt ?? clock.nowIso(),
          rereadAt: clock.nowIso(),
        },
        outcome: "adopted",
      });
    }
    // A push sent and never answered, with no branch on GitHub: in doubt unless proven unsent.
    const pushInDoubt = unresolvedPending(pendingWrite);
    if (pushInDoubt !== null) return pushInDoubt;
    // The checked commit, by its id — not a HEAD read now, after the awaited calls above (RF-REVIEW-01).
    let localHead = input.validatedHead;
    if (isGenesisPlan(execution.operations)) {
      if (branch === "genesis") {
        const initial = completed.find(r => r.resourceType === "repository");
        const parent = initial?.resourceType === "repository" ? initial.observed.initializedHead : undefined;
        if (!parent || !input.prepareGenesis) return localFailure("genesis preparation unavailable",{});
        const prepared = await input.prepareGenesis(parent);
        if (!prepared.allowed) return prepared as Decision<Step>;
        localHead = prepared.value;
      } else {
        const main = await port.observeBranch(target,"main");
        if (!main || !completed.some(r => r.resourceType === "genesis-bootstrap" && r.resourceIdentity.endsWith("#genesis-merge") && r.observed.mergeCommitSha === main.headSha)) return localFailure("dev requires receipted merged main",{});
        localHead = main.headSha;
      }
    }
    if (localHead === null) {
      // A create-only plan makes no commit, and `preflightGitHubOperations` refuses its push.
      return localFailure("a push needs the commit this run made and checked, and this run made none", {});
    }
    const createdAt = clock.nowIso();
    begin({
      operationId: id,
      resourceType: "branch",
      resourceIdentity: operation.resourceIdentity,
      attemptedAt: createdAt,
      preexisting: false,
      beforeStateDigest: null,
      marker: null,
      respondedNodeId: null,
      pushedHead: localHead,
    });
    const pushed = await remote(id, () => operation.desiredState?.fromBranch || (isGenesisPlan(execution.operations) && branch === "dev")
      ? (port.createBranch ? port.createBranch(target,branch,localHead) : Promise.reject(new Error("branch creation port unavailable")))
      : port.pushBranch(target, branch, input.checkoutPath, localHead));
    if (!pushed.allowed) return pushed as Decision<Step>;
    const reread = await remote(id, () => port.observeBranch(target, branch));
    if (!reread.allowed) return reread as Decision<Step>;
    if (reread.value === null) {
      return stop(
        ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT,
        "REREAD_MISMATCH",
        `${branch} is absent when re-read after a push git accepted`,
        id,
        { pushed: localHead },
        true,
      );
    }
    const named = sameBranch(reread.value.name, branch, id);
    if (!named.allowed) return named as Decision<Step>;
    if (reread.value.headSha !== localHead) {
      return stop(
        ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT,
        "REREAD_MISMATCH",
        `GitHub reports ${branch} at a different commit than the one pushed`,
        id,
        { pushed: localHead, observedHead: reread.value.headSha },
        false,
      );
    }
    if (isGenesisPlan(execution.operations) && branch === "dev") { const checked = await checkOut(localHead); if (!checked.allowed) return checked as Decision<Step>; }
    return allow(ReasonCode.OK, {
      receipt: {
        operationId: id,
        resourceType: "branch",
        resourceIdentity: operation.resourceIdentity,
        repositoryNodeId: repository.value.nodeId,
        preexisting: false,
        beforeStateDigest: null,
        observed: { name: reread.value.name, headSha: reread.value.headSha },
        createdAt,
        rereadAt: clock.nowIso(),
      },
      outcome: "written",
    });
  };

  const settingStep = async (operation: Extract<GitHubOperation, { resourceType: "setting" }>): Promise<Decision<Step>> => {
    const id = operation.operationId;
    const desired = operation.desiredState.defaultBranch;
    const repository = await confirmRepository(id);
    if (!repository.allowed) return repository as Decision<Step>;
    const prior = input.prior.receipts.get(id);
    const pendingWrite = pending.get(id);
    if (prior !== undefined) {
      if (prior.resourceType !== "setting") return corruptPrior(id);
      if (repository.value.defaultBranch !== desired) {
        return stop(
          ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
          "RESUMED_RESOURCE_DRIFTED",
          `the default branch is no longer ${desired}`,
          id,
          { observed: repository.value.defaultBranch },
          false,
        );
      }
      return allow(ReasonCode.OK, {
        receipt: { ...prior, observed: { defaultBranch: desired }, rereadAt: clock.nowIso() },
        outcome: "resumed",
      });
    }
    if (pendingWrite !== undefined) {
      // A setting this operation already sent: if GitHub holds it, the write landed and only the
      // read after it was lost. On the repository its node id proves ours, that is the receipt.
      if (repository.value.defaultBranch === desired) {
        return allow(ReasonCode.OK, {
          receipt: {
            operationId: id,
            resourceType: "setting",
            resourceIdentity: operation.resourceIdentity,
            repositoryNodeId: repository.value.nodeId,
            preexisting: pendingWrite.preexisting,
            beforeStateDigest: pendingWrite.beforeStateDigest,
            observed: { defaultBranch: desired },
            createdAt: pendingWrite.attemptedAt,
            rereadAt: clock.nowIso(),
          },
          outcome: "adopted",
        });
      }
    }
    // A setting sent and never answered, which GitHub does not show: in doubt unless proven unsent.
    const settingInDoubt = unresolvedPending(pendingWrite);
    if (settingInDoubt !== null) return settingInDoubt;
    const createdAt = pendingWrite?.attemptedAt ?? clock.nowIso();
    const intent: PendingWrite = pendingWrite ?? {
      operationId: id,
      resourceType: "setting",
      resourceIdentity: operation.resourceIdentity,
      attemptedAt: createdAt,
      preexisting: true,
      beforeStateDigest: digestOf({ defaultBranch: repository.value.defaultBranch }),
      marker: null,
      respondedNodeId: null,
      pushedHead: null,
    };
    begin(intent);
    const set = await remote(id, () => port.setDefaultBranch(target, desired));
    if (!set.allowed) return set as Decision<Step>;
    const reread = await confirmRepository(id);
    if (!reread.allowed) return reread as Decision<Step>;
    const observedDefault = reread.value.defaultBranch;
    if (observedDefault !== desired) {
      return stop(
        ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT,
        "REREAD_MISMATCH",
        `GitHub reports the default branch as ${observedDefault ?? "unset"} after setting it to ${desired}`,
        id,
        { requested: desired, observed: observedDefault },
        false,
      );
    }
    return allow(ReasonCode.OK, {
      receipt: {
        operationId: id,
        resourceType: "setting",
        resourceIdentity: operation.resourceIdentity,
        repositoryNodeId: reread.value.nodeId,
        preexisting: intent.preexisting,
        beforeStateDigest: intent.beforeStateDigest,
        observed: { defaultBranch: observedDefault },
        createdAt,
        rereadAt: clock.nowIso(),
      },
      outcome: "written",
    });
  };

  const protectionStep = async (
    operation: Extract<GitHubOperation, { resourceType: "branch-protection" }>,
  ): Promise<Decision<Step>> => {
    const id = operation.operationId;
    const branch = parseGitHubIdentity(operation.resourceIdentity)!.ref!;
    const desired = operation.desiredState;
    const repository = await confirmRepository(id);
    if (!repository.allowed) return repository as Decision<Step>;
    const prior = input.prior.receipts.get(id);
    const pendingWrite = pending.get(id);
    const current = await remote(id, () => port.observeBranchProtection(target, branch));
    if (!current.allowed) return current as Decision<Step>;
    if (prior !== undefined) {
      if (prior.resourceType !== "branch-protection") return corruptPrior(id);
      if (current.value === null) {
        return stop(
          ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
          "RESUMED_RESOURCE_ABSENT",
          `${branch} has a verified protection receipt and is unprotected on GitHub`,
          id,
          {},
          false,
        );
      }
      if (!sameProtection(current.value, desired)) {
        return stop(
          ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,
          "RESUMED_RESOURCE_DRIFTED",
          `${branch}'s protection is no longer the approved one`,
          id,
          { requested: normalizedProtection(desired), observed: normalizedProtection(current.value) },
          false,
        );
      }
      return allow(ReasonCode.OK, {
        receipt: { ...prior, observed: normalizedProtection(current.value), rereadAt: clock.nowIso() },
        outcome: "resumed",
      });
    }
    if (pendingWrite !== undefined) {
      if (current.value === null ? false : sameProtection(current.value, desired)) {
        return allow(ReasonCode.OK, {
          receipt: {
            operationId: id,
            resourceType: "branch-protection",
            resourceIdentity: operation.resourceIdentity,
            repositoryNodeId: repository.value.nodeId,
            preexisting: pendingWrite.preexisting,
            beforeStateDigest: pendingWrite.beforeStateDigest,
            observed: normalizedProtection(current.value ?? desired),
            createdAt: pendingWrite.attemptedAt,
            rereadAt: clock.nowIso(),
          },
          outcome: "adopted",
        });
      }
    }
    // A protection sent and never answered, which GitHub does not show as approved: in doubt unless
    // proven unsent.
    const protectionInDoubt = unresolvedPending(pendingWrite);
    if (protectionInDoubt !== null) return protectionInDoubt;
    const before = current.value;
    const intent: PendingWrite = pendingWrite ?? {
      operationId: id,
      resourceType: "branch-protection",
      resourceIdentity: operation.resourceIdentity,
      attemptedAt: clock.nowIso(),
      preexisting: before !== null,
      beforeStateDigest: before === null ? null : digestOf(normalizedProtection(before)),
      marker: null,
      respondedNodeId: null,
      pushedHead: null,
    };
    begin(intent);
    const protectedNow = await remote(id, () => port.protectBranch(target, branch, desired));
    if (!protectedNow.allowed) return protectedNow as Decision<Step>;
    const reread = await remote(id, () => port.observeBranchProtection(target, branch));
    if (!reread.allowed) return reread as Decision<Step>;
    if (reread.value === null) {
      return stop(
        ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT,
        "REREAD_MISMATCH",
        `${branch} is unprotected when re-read after a protection GitHub accepted`,
        id,
        {},
        true,
      );
    }
    if (!sameProtection(reread.value, desired)) {
      return stop(
        ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT,
        "REREAD_MISMATCH",
        `GitHub holds a different protection on ${branch} than the one requested`,
        id,
        { requested: normalizedProtection(desired), observed: normalizedProtection(reread.value) },
        false,
      );
    }
    return allow(ReasonCode.OK, {
      receipt: {
        operationId: id,
        resourceType: "branch-protection",
        resourceIdentity: operation.resourceIdentity,
        repositoryNodeId: repository.value.nodeId,
        preexisting: intent.preexisting,
        beforeStateDigest: intent.beforeStateDigest,
        observed: normalizedProtection(reread.value),
        createdAt: intent.attemptedAt,
        rereadAt: clock.nowIso(),
      },
      outcome: "written",
    });
  };

  const resourcesStep = async (operation: Extract<GitHubOperation,{resourceType:"genesis-resources"}>): Promise<Decision<Step>> => {
    const id = operation.operationId;
    const repository = await confirmRepository(id); if (!repository.allowed) return repository as Decision<Step>;
    if (!port.observeGenesisResources || !port.ensureGenesisResources) return stop(ReasonCode.VERIFICATION_GAP,"GENESIS_RESOURCES_UNSUPPORTED","GitHub port cannot provision genesis resources",id,{},false);
    const prior = input.prior.receipts.get(id);
    // #1240 — the readback is bound to the repository confirmRepository just matched to its receipted node id.
    // A failed readback names each planned item it did not find as planned.
    const unmet: GenesisResourceUnmet[] = [];
    const readback = () => { unmet.length = 0; return remote(id,() => port.observeGenesisResources!(target,operation.desiredState,{repositoryNodeId:repository.value.nodeId,unmet})); };
    let observed = await readback();
    if (!observed.allowed) return observed as Decision<Step>;
    if (prior && (observed.value === null || digestOf(observed.value) !== digestOf(prior.observed))) return stop(ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,"RESUMED_RESOURCE_DRIFTED","genesis resources drifted",id,{unmet},false);
    const intent = pending.get(id) ?? {operationId:id,resourceType:operation.resourceType,resourceIdentity:operation.resourceIdentity,attemptedAt:clock.nowIso(),preexisting:false,beforeStateDigest:null,marker:null,respondedNodeId:null,pushedHead:null};
    // A same-named label is repainted only on a repository this operation created, as its receipt says
    // and confirmRepository still observes: there it is GitHub's autoInit default label, never someone's.
    const reconcileExistingLabels = repositoryReceipt !== null && repositoryReceipt.preexisting === false && repositoryReceipt.repositoryNodeId === repository.value.nodeId;
    if (!observed.value) {
      begin(intent);
      const written = await remote(id,() => port.ensureGenesisResources!(target,operation.desiredState,{reconcileExistingLabels})); if (!written.allowed) return written as Decision<Step>;
      observed = await readback();
    }
    if (!observed.allowed) return observed as Decision<Step>;
    if (!observed.value) return stop(ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT,"REREAD_MISMATCH","genesis resource readback failed",id,{unmet},true);
    return allow(ReasonCode.OK,{receipt:{operationId:id,resourceType:"genesis-resources",resourceIdentity:operation.resourceIdentity,repositoryNodeId:repository.value.nodeId,preexisting:false,beforeStateDigest:null,createdAt:prior?.createdAt ?? intent.attemptedAt,rereadAt:clock.nowIso(),observed:observed.value},outcome:prior ? "resumed" : "written"});
  };

  const genesisBootstrapStep = async (operation:Extract<GitHubOperation,{resourceType:"genesis-bootstrap"}>):Promise<Decision<Step>> => {
    const id = operation.operationId;
    const repository = await confirmRepository(id); if (!repository.allowed) return repository as Decision<Step>;
    if (!port.observeGenesisPull || !port.openGenesisPull || !port.mergeGenesisPull || !port.observeGenesisCi || !input.verifyGenesis || !input.ciWorkflows?.length) return stop(ReasonCode.VERIFICATION_GAP,"GENESIS_PR_UNSUPPORTED","genesis PR verification/merge port unavailable",id,{},false);
    const marker = `<!-- acp-genesis:${digestOf({repository:execution.repositoryIdentity,operations:execution.operations})} -->`;
    const prior = input.prior.receipts.get(id);
    const initial = completed.find(r => r.resourceType === "repository");
    const pushed = completed.find(r => r.resourceType === "branch" && r.resourceIdentity.endsWith("#genesis"));
    const base = initial?.resourceType === "repository" ? initial.observed.initializedHead : undefined;
    const head = pushed?.resourceType === "branch" ? pushed.observed.headSha : undefined;
    if (!base || !head || (prior && prior.resourceType !== "genesis-bootstrap")) return corruptPrior(id);
    let read = await remote(id,() => port.observeGenesisPull!(target,marker));
    if (!read.allowed) return read as Decision<Step>;
    if (operation.desiredState.action === "open" && !read.value) {
      if (prior) return stop(ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,"RESUMED_RESOURCE_ABSENT","genesis PR disappeared",id,{},false);
      const doubtful = unresolvedPending(pending.get(id)); if (doubtful) return doubtful;
      begin({operationId:id,resourceType:operation.resourceType,resourceIdentity:operation.resourceIdentity,attemptedAt:clock.nowIso(),preexisting:false,beforeStateDigest:null,marker,respondedNodeId:null,pushedHead:head});
      const opened = await remote(id,() => port.openGenesisPull!(target,marker)); if (!opened.allowed) return opened as Decision<Step>;
      read = await remote(id,() => port.observeGenesisPull!(target,marker)); if (!read.allowed) return read as Decision<Step>;
    }
    let pull: (NonNullable<typeof read.value> & {postMergeVerification?: {headSha:string;checkNames:string[];workflowsDigest:string;conclusion:"success"}}) | null = read.value;
    if (!pull || pull.headSha !== head || pull.baseSha !== base || (prior?.resourceType === "genesis-bootstrap" && prior.observed.number !== pull.number)) return stop(ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,"GENESIS_PR_DRIFT","genesis PR head/base/identity readback refused",id,{},false);
    if (operation.desiredState.action === "verify") {
      // Reverify even on resume: a receipt cannot make later red CI green.
      receipts.delete(id);
      begin({operationId:id,resourceType:operation.resourceType,resourceIdentity:operation.resourceIdentity,attemptedAt:clock.nowIso(),preexisting:false,beforeStateDigest:null,marker,respondedNodeId:null,pushedHead:head});
      const local = await input.verifyGenesis(head); if (!local.allowed) return local as Decision<Step>;
      const ci = await remote(id,() => port.observeGenesisCi!(target,head,input.ciWorkflows!)); if (!ci.allowed) return ci as Decision<Step>;
      if (!ci.value) return stop(ReasonCode.VERIFICATION_GAP,"GENESIS_PR_CI_REFUSED","required CI failed or is incomplete at genesis PR head",id,{head},true);
      const reread = await remote(id,() => port.observeGenesisPull!(target,marker)); if (!reread.allowed) return reread as Decision<Step>;
      if (!reread.value || reread.value.headSha !== head || reread.value.baseSha !== base) return stop(ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,"GENESIS_PR_DRIFT","genesis PR moved during verification",id,{},false);
      pull = reread.value;
    }
    if (operation.desiredState.action === "merge") {
      if (!completed.some(r => r.resourceType === "genesis-bootstrap" && r.resourceIdentity.endsWith("#genesis-verify") && r.observed.headSha === head)) return corruptPrior(id);
      if (!pull.merged) {
        if (prior) return stop(ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,"GENESIS_MERGE_DRIFT","receipted merge disappeared",id,{},false);
        const doubtful = unresolvedPending(pending.get(id)); if (doubtful) return doubtful;
        begin({operationId:id,resourceType:operation.resourceType,resourceIdentity:operation.resourceIdentity,attemptedAt:clock.nowIso(),preexisting:false,beforeStateDigest:null,marker,respondedNodeId:null,pushedHead:head});
      }
      if (pull.merged) {
        const currentMain = await remote(id,() => port.observeBranch(target,"main"));
        if (!currentMain.allowed) return currentMain as Decision<Step>;
        if (currentMain.value?.headSha !== pull.mergeCommitSha) return stop(ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,"GENESIS_MERGE_DRIFT","main no longer points at the genesis merge",id,{},false);
      }
      // Kernel reconciles an already merged PR without sending another merge.
      const merged = await remote(id,() => port.mergeGenesisPull!(target,pull!,input.ciWorkflows!)); if (!merged.allowed) return merged as Decision<Step>;
      const reread = await remote(id,() => port.observeGenesisPull!(target,marker)); if (!reread.allowed) return reread as Decision<Step>;
      const main = await remote(id,() => port.observeBranch(target,"main")); if (!main.allowed) return main as Decision<Step>;
      if (!reread.value?.merged || !reread.value.mergeCommitSha || reread.value.headSha !== head || reread.value.baseSha !== base || main.value?.headSha !== reread.value.mergeCommitSha || (prior?.resourceType === "genesis-bootstrap" && prior.observed.mergeCommitSha !== reread.value.mergeCommitSha)) return stop(ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,"GENESIS_MERGE_DRIFT","genesis merge readback refused",id,{},false);
      pull = reread.value;
      // Completion of genesis-merge is the activation gate: a PASS at H cannot stand in for M.
      // Re-observe on every drive, including a receipted retry, before any later operation.
      receipts.delete(id);
      persist();
      const mergeHead = pull.mergeCommitSha!;
      const checkNames = [...new Set([...input.ciWorkflows!.map(w => w.checkName), ...(input.postMergeCommands ?? [])])];
      if (!port.observeGenesisPostMergeCi) return stop(ReasonCode.VERIFICATION_GAP,"GENESIS_POST_MERGE_CI_REFUSED","merged-main CI observation unavailable",id,{head:mergeHead},false);
      const ci = await remote(id,() => port.observeGenesisPostMergeCi!(target,mergeHead,input.ciWorkflows!,checkNames));
      if (!ci.allowed || !ci.value || !["success","pending"].includes(ci.value.state)) return stop(ReasonCode.VERIFICATION_GAP,"GENESIS_POST_MERGE_CI_REFUSED","required approved-workflow CI refused at exact merge SHA",id,{head:mergeHead},false);
      if (ci.value.state !== "success") return stop(ReasonCode.VERIFICATION_GAP,"GENESIS_POST_MERGE_CI_PENDING","required CI is pending at exact merge SHA; re-drive this step",id,{head:mergeHead},true);
      const currentMain = await remote(id,() => port.observeBranch(target,"main"));
      if (!currentMain.allowed) return currentMain as Decision<Step>;
      if (currentMain.value?.headSha !== mergeHead) return stop(ReasonCode.BOOTSTRAP_CONTRACT_DRIFT,"GENESIS_MERGE_DRIFT","main moved during merged-main verification",id,{head:mergeHead},false);
      pull = {...pull,postMergeVerification:{headSha:mergeHead,checkNames,workflowsDigest:digestOf(input.ciWorkflows),conclusion:"success"}};
    }
    if (prior?.resourceType === "genesis-bootstrap" && operation.desiredState.action === "open") {
      return allow(ReasonCode.OK,{receipt:{...prior,rereadAt:clock.nowIso()},outcome:"resumed"});
    }
    return allow(ReasonCode.OK,{receipt:{operationId:id,resourceType:"genesis-bootstrap",resourceIdentity:operation.resourceIdentity,repositoryNodeId:repository.value.nodeId,preexisting:false,beforeStateDigest:null,createdAt:prior?.createdAt ?? pending.get(id)?.attemptedAt ?? clock.nowIso(),rereadAt:clock.nowIso(),observed:pull},outcome:prior ? "resumed" : "written"});
  };

  for (const operation of execution.operations) {
    const step: Decision<Step> =
      operation.resourceType === "repository"
        ? execution.createOnly || isGenesisPlan(execution.operations)
          ? await initializedRepositoryStep(operation)
          : await repositoryStep(operation)
        : operation.resourceType === "branch"
          ? await branchStep(operation)
          : operation.resourceType === "setting"
            ? await settingStep(operation)
            : operation.resourceType === "genesis-bootstrap" ? await genesisBootstrapStep(operation) : operation.resourceType === "genesis-resources" ? await resourcesStep(operation) : await protectionStep(operation);
    if (!step.allowed) return step as Decision<AppliedGitHubOperations>;
    const { receipt, outcome } = step.value;
    if (receipt.resourceType === "repository") {
      repositoryReceipt = receipt;
      repositoryNodeId = receipt.observed.nodeId;
      if (execution.createOnly) publishedHead = receipt.observed.initializedHead ?? null;
    }
    if (receipt.resourceType === "branch") publishedHead = receipt.observed.headSha;
    completed.push(receipt);
    if (outcome === "resumed") {
      if (pending.has(receipt.operationId) || !receipts.has(receipt.operationId)) {pending.delete(receipt.operationId);receipts.set(receipt.operationId,receipt);persist();}
      resumed.push(receipt.operationId);
      continue;
    }
    // The receipt replaces its pending write in one atomic ledger write.
    pending.delete(receipt.operationId);
    receipts.set(receipt.operationId, receipt);
    persist();
    if (outcome === "written") written.push(receipt.operationId);
    else adopted.push(receipt.operationId);
  }

  // The result states a default branch; it is stated only after GitHub says so. With no
  // `setting` operation planned, nothing above has read it — GitHub's own first-push default is
  // a behaviour, not a receipt.
  const final = await confirmRepository(null);
  if (!final.allowed) return final as Decision<AppliedGitHubOperations>;
  if (final.value.defaultBranch !== input.defaultBranch) {
    return stop(
      ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT,
      "REREAD_MISMATCH",
      `GitHub reports the default branch as ${final.value.defaultBranch ?? "unset"}, and the result would report ${input.defaultBranch}`,
      null,
      { observed: final.value.defaultBranch, reported: input.defaultBranch },
      false,
    );
  }
  if (publishedHead === null) {
    // Neither a push nor an initialization receipted a head: there is nothing to report.
    return stop(
      ReasonCode.BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT,
      "INITIALIZED_HEAD_UNOBSERVED",
      "no head was pushed or read back, so the result would report one GitHub was never shown to hold",
      null,
      {},
      false,
    );
  }
  return allow(ReasonCode.OK, { receipts: completed, written, adopted, resumed, publishedHead });
};
