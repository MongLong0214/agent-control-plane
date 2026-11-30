import { mergeBootstrapGenesis, observeApprovedWorkflowChecks } from '../github/github-kernel.ts';
import type { GenesisBundle } from './genesis-bundle.ts';
import { spawn } from "node:child_process";

import { acpError, isAcpError } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { git, type GitResult } from "../git/git.ts";
import type { ApprovedWorkflowChecks, GitHubClient } from "../github/github-kernel.ts";

/**
 * Issue #246 — the GitHub surface the repo factory producer performs its planned operations
 * through.
 *
 * WHY a port rather than calls inside the producer. Three reasons, each measured against this
 * repository rather than taken from a pattern:
 *
 *  1. The producer's refusals have to be proven to refuse *before* anything is written. "Writes
 *     0" is only an assertion if something counts the writes, and a port is the one place every
 *     write passes through. A double of it can count; a `gh` subprocess cannot.
 *  2. This packet may not write to GitHub at all. The production implementation below is
 *     therefore exercised only through an injected client and git runner, and the producer's
 *     own behaviour — ordering, receipts, resume, wrong-target — is exercised against a double
 *     backed by real bare repositories. Neither path needs a network.
 *  3. Reads and writes are separate methods on purpose. The producer judges every write by a
 *     separate read afterwards (Integration §16.2: a command that exited 0 is not evidence the
 *     remote is in the asked-for state), and a port whose write returned "the new state" would
 *     let the write certify itself.
 *
 * The port reads and writes; it never decides. Whether a repository is ours, whether a
 * readback matches, and what a receipt says are all the producer's judgement
 * (`repo-factory-github.ts`).
 *
 * Credential: the owner's own `gh` authentication, never the GitHub App installation token
 * `GitHubAppClient` uses. That App can publish the trusted production gate check; a bootstrap
 * that creates repositories has no business holding it (Repo Factory's `github_port.py` draws
 * the same line), and an installation token cannot create a repository under a user account.
 */

const canonicalLabels = (labels: string[]): string => JSON.stringify([...labels].sort());

export type GitHubVisibility = "public" | "private";

export interface GitHubRepositoryTarget {
  owner: string;
  name: string;
}

/** What GitHub reports for a repository. `visibility` is GitHub's word, not the plan's. */
export interface ObservedRepository {
  nodeId: string;
  /** GitHub's numeric repository id, when its answer carried one: what `repositories/{id}` addresses. */
  id?: number;
  fullName: string;
  visibility: string;
  /** Carries the create marker that lets a retry recognise its own create (RF1043-02). */
  description: string | null;
  defaultBranch: string | null;
  /** #1269 — absent, or a field `null`, where GitHub's answer did not carry it: unknown, never a default. */
  mergeMethods?: MergeMethods<boolean | null>;
}

/** #1269 — the merge methods a repository allows, under GitHub's field names. */
export interface MergeMethods<T = boolean> {
  allow_merge_commit: T;
  allow_squash_merge: T;
  allow_rebase_merge: T;
}

/** #1269 — every repository the port creates allows ordinary merge commits only. */
export const NEW_REPOSITORY_MERGE_METHODS: MergeMethods = { allow_merge_commit: true, allow_squash_merge: false, allow_rebase_merge: false };

export interface ObservedBranch {
  name: string;
  headSha: string;
}

/**
 * Branch protection in the port's own vocabulary — every fact the producer asks for and reads
 * back. Everything else GitHub's protection document carries is neither requested nor judged,
 * and saying so here is the point: a readback compared on fields nobody set fails on defaults,
 * and one compared on fewer fields than were set passes on a weaker protection — which is what
 * leaving `strict` out did (PR #1043 review, RF1043-04): it was requested and never read back.
 * `requiredStatusChecks: null` is "no required checks", GitHub's own representation of that.
 */
export interface BranchProtectionState {
  requiredStatusChecks: { strict: boolean; contexts: string[] } | null;
  enforceAdmins: boolean;
  requiredApprovingReviewCount: number | null;
  allowForcePushes: boolean;
  allowDeletions: boolean;
}

/**
 * Protection as GitHub answered it. A flag GitHub's answer did not carry is `null` — unknown —
 * never the value it was asked for or a default, so it cannot compare equal to a requested one.
 */
export interface ObservedBranchProtection {
  requiredStatusChecks: { strict: boolean | null; contexts: string[] | null } | null;
  enforceAdmins: boolean | null;
  /**
   * `null` here is an answer — GitHub sent no review requirement, or sent it as null — so it
   * cannot also stand for "GitHub sent a review object without a count". That case is
   * `UNOBSERVED`, which equals no requested value (PR #1043 review round 2, RF1043-04).
   */
  requiredApprovingReviewCount: number | null | typeof UNOBSERVED;
  allowForcePushes: boolean | null;
  allowDeletions: boolean | null;
}

/** A field GitHub's answer carried no value for, where `null` already means something else. */
export const UNOBSERVED = "unobserved";

export interface GenesisPull {number:number; headSha:string; baseSha:string; merged:boolean; mergeCommitSha:string|null}

/** #1240 — a milestone a work readback found, from the repository at the recorded node id. */
export interface WorkMilestone { number: number; nodeId: string; title: string; description: string }
/** #1240 — an issue (never a pull request) a work readback found, with the milestone it links. */
export interface WorkIssue { number: number; nodeId: string; title: string; body: string; milestone: { number: number; nodeId: string } | null }
/** #1240 — every milestone and issue of the repository at `repositoryNodeId`, all pages. */
export interface WorkResources { repositoryNodeId: string; milestones: WorkMilestone[]; issues: WorkIssue[] }
/**
 * #1240 — a planned genesis label, milestone or issue a readback did not find as planned: nothing carries
 * its name or marker (`absent`), something does but differs (`differs`), or the issue does not link its
 * planned milestone (`milestone`).
 */
export interface GenesisResourceUnmet { resource: "label" | "milestone" | "issue"; key: string; problem: "absent" | "differs" | "milestone" }

/** A repository's two immutable GitHub identities, as its create was answered with them. */
export interface RepositoryIdentity {
  nodeId: string;
  /** The numeric id: the only one GitHub's REST API addresses a repository by, `repositories/{id}`. */
  id: number;
}

/**
 * A repository addressed by its immutable id alone: each call takes no owner/name and must never be built from
 * a request addressed by one, since a name can be re-pointed between any check and a write, and a readback
 * afterwards cannot undo writing to another repository. A public genesis clears its create marker from the
 * description, then makes the repository public: two requests, in that order, each read back through
 * `observe`, never one request checked afterwards. Answers are returned as GitHub gave them; the caller compares
 * both identities.
 *
 * The production port addresses `repositories/{numericId}`. Proven by the owner on GitHub.com with the `gh`
 * user token (2026-11-30, throwaway repositories since deleted): GET and PATCH of that path read, cleared the
 * description of, and published the repository with that id after it was renamed and a decoy was created at
 * its old name; the decoy stayed private. The branch read under that path was not part of that proof. That
 * PATCH publishes whatever state the repository is in when it lands, so the production port does not publish.
 */
export interface RepositoryByIdPort {
  /** The repository with this id, whatever name points at it now; null when none is. */
  observe(repository: RepositoryIdentity): Promise<ObservedRepository | null>;
  /** A branch of the repository with this id; null when it has none by that name. */
  observeBranch(repository: RepositoryIdentity, branch: string): Promise<ObservedBranch | null>;
  /** Sets the description empty, and nothing else. GitHub then reads it as null. Returns GitHub's answer. */
  clearDescription(repository: RepositoryIdentity): Promise<ObservedRepository>;
  /**
   * Makes the repository public only while its default branch and that branch's head are exactly `expected`,
   * checked and applied by GitHub as one step; otherwise it changes nothing. Returns GitHub's answer.
   *
   * The production port does not have it: a re-read before a publish only sees what already changed, and no
   * mechanism is proven here that holds the default-branch setting and the branch's head until the change lands
   * (REST PATCH has no precondition). Without it a public genesis stops PUBLISH_STATE_UNENFORCED before its create.
   */
  publishIfUnchanged?(repository: RepositoryIdentity, expected: { defaultBranch: string; head: string }): Promise<ObservedRepository>;
}

export interface GitHubWritePort {
  observeRepository(target: GitHubRepositoryTarget): Promise<ObservedRepository | null>;
  /**
   * Returns GitHub's response to the create. The producer still re-reads it separately.
   * `description` carries the producer's create marker, recorded before the call. `autoInit` is the
   * create's initialization option, sent as stated: `true` only for a create-only plan (#246 C5),
   * whose default branch GitHub then initializes; absent, the request states `auto_init: false`.
   */
  createRepository(
    target: GitHubRepositoryTarget,
    visibility: GitHubVisibility,
    description: string,
    autoInit?: boolean,
  ): Promise<ObservedRepository>;
  /**
   * Public genesis only: the repository addressed by its immutable id (`RepositoryByIdPort`). A port without
   * it makes a public genesis stop PUBLISH_UNBOUND before its create, with no GitHub request sent.
   */
  repositoryById?: RepositoryByIdPort;
  observeGenesisPull?(target:GitHubRepositoryTarget, marker:string):Promise<GenesisPull|null>;
  openGenesisPull?(target:GitHubRepositoryTarget, marker:string):Promise<void>;
  mergeGenesisPull?(target:GitHubRepositoryTarget, pull:GenesisPull, workflows:readonly {path:string;checkName:string;approvedDigest:string}[]):Promise<void>;
  observeGenesisCi?(target:GitHubRepositoryTarget,head:string,workflows:readonly {path:string;checkName:string;approvedDigest:string}[]):Promise<boolean>;
  /** One observation, without polling: pending leaves genesis-merge incomplete for the next drive. */
  observeGenesisPostMergeCi?(target:GitHubRepositoryTarget,head:string,workflows:readonly {path:string;checkName:string;approvedDigest:string}[],requiredChecks:readonly string[]):Promise<ApprovedWorkflowChecks>;
  createBranch?(target: GitHubRepositoryTarget, branch: string, head: string): Promise<void>;
  /**
   * A planned label GitHub already holds under its name, in any case, with another name, color or
   * description is PATCHed to the planned ones only when `reconcileExistingLabels` is true: the producer's
   * judgement that this operation created the repository, so the label is GitHub's own
   * initialization (autoInit's default labels). Otherwise it is thrown as a
   * `GenesisLabelConflict` and nothing is written for it.
   */
  ensureGenesisResources?(target: GitHubRepositoryTarget, bundle: Pick<GenesisBundle, 'labels' | 'milestones' | 'issues'>, options?: { reconcileExistingLabels?: boolean }): Promise<void>;
  /**
   * #1240 — with `repositoryNodeId`, the readback is the repository's at that node id, read before and
   * after the lists, and every listed milestone and issue must name that repository (an answer naming
   * another is thrown, never matched); an issue's milestone is judged by the milestone's node id. A
   * readback that answers null pushes each planned item it did not find as planned onto `unmet`.
   */
  observeGenesisResources?(target: GitHubRepositoryTarget, bundle: Pick<GenesisBundle, 'labels' | 'milestones' | 'issues'>, options?: { repositoryNodeId?: string; unmet?: GenesisResourceUnmet[] }): Promise<Record<string, unknown> | null>;
  /**
   * #1240 — a readback for a STANDARD_WORK run's work units: every milestone and issue (pull requests
   * excluded) on every page, the repository read at `repositoryNodeId` before and after the lists, and
   * every item naming that repository; an answer naming another is thrown, never returned. The port
   * reports; `WorkScopeTracking` decides what to adopt, reuse or create.
   */
  observeWorkResources?(target: GitHubRepositoryTarget, repositoryNodeId: string): Promise<WorkResources>;
  /**
   * #1365 — one issue by number on the repository at `repositoryNodeId`, as a GET answers it: null on a 404
   * or when the number is a pull request; an answer naming another repository is thrown, never returned.
   */
  observeWorkIssue?(target: GitHubRepositoryTarget, repositoryNodeId: string, number: number): Promise<WorkIssue | null>;
  /** #1365 — one milestone by number on the repository at `repositoryNodeId`, as a GET answers it: null on a 404. */
  observeWorkMilestone?(target: GitHubRepositoryTarget, repositoryNodeId: string, number: number): Promise<WorkMilestone | null>;
  /** #1240 — creates exactly this milestone on the repository at `repositoryNodeId`, and answers GitHub's milestone. */
  createWorkMilestone?(target: GitHubRepositoryTarget, repositoryNodeId: string, milestone: { title: string; description: string }): Promise<WorkMilestone>;
  /** #1240 — creates exactly this issue in that milestone on the repository at `repositoryNodeId`, and answers GitHub's issue. */
  createWorkIssue?(target: GitHubRepositoryTarget, repositoryNodeId: string, issue: { title: string; body: string; milestone: number }): Promise<WorkIssue>;
  observeBranch(target: GitHubRepositoryTarget, branch: string): Promise<ObservedBranch | null>;
  pushBranch(target: GitHubRepositoryTarget, branch: string, checkoutPath: string, commitSha: string): Promise<void>;
  /** A read: brings an already-pushed commit into a fresh local checkout on resume. */
  fetchBranch(target: GitHubRepositoryTarget, branch: string, checkoutPath: string): Promise<void>;
  setDefaultBranch(target: GitHubRepositoryTarget, branch: string): Promise<void>;
  observeBranchProtection(target: GitHubRepositoryTarget, branch: string): Promise<ObservedBranchProtection | null>;
  protectBranch(target: GitHubRepositoryTarget, branch: string, desired: BranchProtectionState): Promise<void>;
}

export interface ParsedGitHubIdentity {
  owner: string;
  name: string;
  ref: string | null;
}

/**
 * `github:<owner>/<name>` or `github:<owner>/<name>#<ref>`. The host prefix is required — an
 * `owner/name` alone leaves which forge it names to an agreement outside the string — and it is
 * the same shape `assertPortableManifest` requires of a manifest remote, which is what lets a
 * produced identity match an approved manifest at all.
 */
const GITHUB_IDENTITY = /^github:([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)(?:#([A-Za-z0-9._/-]+))?$/;

export const parseGitHubIdentity = (identity: string): ParsedGitHubIdentity | null => {
  const match = GITHUB_IDENTITY.exec(identity);
  if (match === null) return null;
  const owner = match[1];
  const name = match[2];
  if (owner === undefined) return null;
  if (name === undefined) return null;
  if (name === ".") return null;
  if (name === "..") return null;
  const ref = match[3] ?? null;
  if (ref !== null) {
    if (ref.includes("..")) return null;
    if (ref.startsWith("/")) return null;
    if (ref.endsWith("/")) return null;
  }
  return { owner, name, ref };
};

/** GitHub names are case-insensitive; a receipt still records GitHub's own spelling. */
export const sameGitHubName = (left: string, right: string): boolean => left.toLowerCase() === right.toLowerCase();

const statusOf = (error: unknown): number | null => {
  if (!isAcpError(error)) return null;
  const status = (error.evidence as { status?: unknown }).status;
  return typeof status === "number" ? status : null;
};

/** FIX-1147-R1 — the value `requestOutcome` carries on a request that may have run with no answer heard. */
export const REQUEST_OUTCOME_UNKNOWN = "unknown";

/**
 * FIX-1147-R1 — whether a port failure is the port's mark of a request that may have run and was
 * never answered (`spawnGh` refusing a body `gh` did not take). Read from the failure's structured
 * evidence only: a message is cut short by whoever reports it and can lose the very word.
 */
export const requestOutcomeUnknown = (error: unknown): boolean => {
  if (!isAcpError(error)) return false;
  const outcome = (error.evidence as { requestOutcome?: unknown } | undefined)?.requestOutcome;
  return outcome === REQUEST_OUTCOME_UNKNOWN;
};

/**
 * Whether a failure is a write refused before its request started — the bootstrap attempt's authority check
 * (`requestNotSent: true` in its evidence) — so nothing reached GitHub. Read from structured evidence only, as
 * `requestOutcomeUnknown` is.
 */
export const requestNotSent = (error: unknown): boolean =>
  isAcpError(error) && (error.evidence as { requestNotSent?: unknown } | undefined)?.requestNotSent === true;

/**
 * A planned genesis label that GitHub holds under the same name with another color or description,
 * on a repository the producer did not judge its own. ACP refuses it; GitHub refused nothing.
 */
export interface GenesisLabelConflict {
  name: string;
  observed: { name: string; color: string; description: string };
  desired: { name: string; color: string; description: string };
}

const labelState = (value: unknown): value is { name: string; color: string; description: string } =>
  typeof value === "object" && value !== null && typeof (value as { name?: unknown }).name === "string" &&
  typeof (value as { color?: unknown }).color === "string" && typeof (value as { description?: unknown }).description === "string";

/** GitHub label names are case-insensitive, and a label color is the same hex in either case. */
const sameIgnoringCase = (left: string, right: string): boolean => left.toLowerCase() === right.toLowerCase();

/** The port's label conflict, read from the failure's structured evidence only, as `requestOutcomeUnknown` is. */
export const genesisLabelConflictOf = (error: unknown): GenesisLabelConflict | null => {
  if (!isAcpError(error)) return null;
  const conflict = (error.evidence as { genesisLabelConflict?: unknown } | undefined)?.genesisLabelConflict;
  if (typeof conflict !== "object" || conflict === null) return null;
  const { name, observed, desired } = conflict as Record<string, unknown>;
  return typeof name === "string" && labelState(observed) && labelState(desired) ? { name, observed, desired } : null;
};

/** A 404 is "absent". Every other failure — including an unreadable one — propagates. */
const absentOn404 = async <T>(read: () => Promise<T>): Promise<T | null> => {
  try {
    return await read();
  } catch (error) {
    if (statusOf(error) === 404) return null;
    throw error;
  }
};

interface RepositoryDocument {
  id?: unknown;
  node_id?: unknown;
  full_name?: unknown;
  visibility?: unknown;
  private?: unknown;
  description?: unknown;
  default_branch?: unknown;
  allow_merge_commit?: unknown;
  allow_squash_merge?: unknown;
  allow_rebase_merge?: unknown;
}

/**
 * #246 C5, review C5I-R1-03 — a provider identity this port reports: non-empty printable ASCII with no
 * whitespace, as every GitHub node id is. An empty or malformed one is no identity at all, so it can
 * neither attribute a repository nor be recorded as the one a create was answered with.
 */
export const isGitHubNodeId = (value: unknown): value is string =>
  typeof value === "string" ? /^[\x21-\x7e]{1,256}$/.test(value) : false;

/** A full commit id: 40 hex digits (SHA-1) or 64 (SHA-256). */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const repositoryFrom = (document: RepositoryDocument, path: string): ObservedRepository => {
  const nodeId = document.node_id;
  const fullName = document.full_name;
  // Review C5I-R1-03 — checked here, before any caller can record or accept the answer: an answer
  // with no valid identity throws, and the caller keeps the request it answered in doubt.
  if (!isGitHubNodeId(nodeId)) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "GitHub's repository answer carries no valid node id", { path });
  }
  if (typeof fullName !== "string") {
    throw acpError(ReasonCode.INTERNAL_ERROR, "GitHub's repository answer carries no full name", { path });
  }
  if (!/^[^/\s]+\/[^/\s]+$/.test(fullName)) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "GitHub's repository answer carries no owner/name full name", { path });
  }
  // `visibility` is the field; `private` is the older one GitHub still sends. Neither is
  // invented when both are missing — an unknown visibility cannot match an approved one.
  const visibility =
    typeof document.visibility === "string"
      ? document.visibility
      : typeof document.private === "boolean"
        ? document.private ? "private" : "public"
        : "unknown";
  const defaultBranch = typeof document.default_branch === "string" ? document.default_branch : null;
  const description = typeof document.description === "string" ? document.description : null;
  const flag = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);
  const mergeMethods = {
    allow_merge_commit: flag(document.allow_merge_commit),
    allow_squash_merge: flag(document.allow_squash_merge),
    allow_rebase_merge: flag(document.allow_rebase_merge),
  };
  const id = typeof document.id === "number" && Number.isSafeInteger(document.id) && document.id > 0 ? document.id : undefined;
  return { nodeId, ...(id === undefined ? {} : { id }), fullName, visibility, description, defaultBranch, mergeMethods };
};

interface ProtectionDocument {
  required_status_checks?: { strict?: unknown; contexts?: unknown } | null;
  enforce_admins?: { enabled?: unknown } | null;
  required_pull_request_reviews?: { required_approving_review_count?: unknown } | null;
  allow_force_pushes?: { enabled?: unknown } | null;
  allow_deletions?: { enabled?: unknown } | null;
}

/** A flag GitHub did not report is unknown (`null`), never "off". */
const enabled = (flag: { enabled?: unknown } | null | undefined): boolean | null =>
  typeof flag?.enabled === "boolean" ? flag.enabled : null;

/** Every context, as strings, or unobserved — never a filtered subset that reads as the whole. */
const contextsFrom = (contexts: unknown): string[] | null => {
  if (!Array.isArray(contexts)) return null;
  const strings = contexts.filter((context): context is string => typeof context === "string");
  return strings.length === contexts.length ? strings.sort() : null;
};

/**
 * Four answers kept apart, because collapsing any two certifies a fact GitHub did not state:
 * a requirement object that is absent or null means the requirement is off; one that is present
 * says what it holds; a present one without the field asked about is unobserved. GitHub omits
 * `required_status_checks` and `required_pull_request_reviews` when they are off, so their
 * absence is an answer; a missing field inside them, or a missing always-present flag, is not.
 */
const protectionFrom = (document: ProtectionDocument): ObservedBranchProtection => {
  const checks = document.required_status_checks;
  const reviews = document.required_pull_request_reviews;
  const reviewCount = reviews == null ? null : reviews.required_approving_review_count;
  return {
    requiredStatusChecks:
      checks == null
        ? null
        : {
            strict: typeof checks.strict === "boolean" ? checks.strict : null,
            contexts: contextsFrom(checks.contexts),
          },
    enforceAdmins: enabled(document.enforce_admins),
    requiredApprovingReviewCount:
      reviews == null ? null : typeof reviewCount === "number" ? reviewCount : UNOBSERVED,
    allowForcePushes: enabled(document.allow_force_pushes),
    allowDeletions: enabled(document.allow_deletions),
  };
};

export type GitRunner = (cwd: string, args: readonly string[]) => Promise<GitResult>;

export interface GitHubApiWritePortOptions {
  client: GitHubClient;
  /** Defaults to this repository's bounded, argv-only `git()`. */
  git?: GitRunner;
}

/**
 * Pushes and fetches authenticate through `gh` and nothing else. The empty `credential.helper=`
 * clears every helper configured above this invocation first; without it a keychain helper
 * holding a different account answers first, and the API would create the repository as one
 * account while git pushed to it as another.
 */
const GH_CREDENTIAL = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"] as const;

const remoteUrl = (target: GitHubRepositoryTarget): string =>
  `https://${GITHUB_HOST}/${target.owner}/${target.name}.git`;

const repoPath = (target: GitHubRepositoryTarget): string => `repos/${target.owner}/${target.name}`;

/** The numeric id alone, never a name: `repositories/{id}`. */
const byIdPath = (repository: RepositoryIdentity): string => {
  if (!Number.isSafeInteger(repository.id) || repository.id <= 0) {
    throw acpError(ReasonCode.INVALID_ARGUMENT, "a repository is addressed by id only with GitHub's numeric repository id", { nodeId: repository.nodeId });
  }
  return `repositories/${repository.id}`;
};

interface BranchDocument {
  name?: unknown;
  commit?: { sha?: unknown } | null;
}

/** A branch answer: its full head and the name it says it describes, never filled in from the request. */
const branchFrom = (document: BranchDocument, path: string): ObservedBranch => {
  const sha = document.commit?.sha;
  if (typeof sha !== "string") {
    throw acpError(ReasonCode.INTERNAL_ERROR, "GitHub's branch answer carries no head", { path });
  }
  // Review C5I-R1-03 — the head is an identity the producer records and compares; an empty or
  // partial one is no head.
  if (!COMMIT_ID.test(sha)) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "GitHub's branch answer carries no full commit id", { path });
  }
  // Not filled in from the request (RF1043-04): an answer that does not say which branch it
  // describes is not a readback of the branch that was asked about.
  if (typeof document.name !== "string") {
    throw acpError(ReasonCode.INTERNAL_ERROR, "GitHub's branch answer names no branch", { path });
  }
  return { name: document.name, headSha: sha };
};

const LIST_PAGE = 100;
const LIST_PAGE_BOUND = 100;

interface ListedMilestone { number: number; node_id: string; title: string; description: string | null; url?: unknown }
interface ListedIssue {
  number: number;
  node_id: string;
  title: string;
  body: string | null;
  labels: Array<{ name: string }>;
  milestone: { number: number; node_id: string; url?: unknown } | null;
  repository_url?: unknown;
  pull_request?: unknown;
}

/** An API URL names `/repos/<full name>` exactly, in GitHub's case-insensitive spelling, then `rest`. */
const namesRepository = (url: unknown, fullName: string, rest: string): boolean =>
  typeof url === "string" && url.toLowerCase().endsWith(`/repos/${fullName.toLowerCase()}${rest}`);

const foreign = (what: string, fullName: string, url: unknown): never => {
  throw acpError(ReasonCode.RESOURCE_COLLISION, `${what} in GitHub's answer belongs to another repository than ${fullName}: ${String(url)}`, {
    refusal: "FOREIGN_REPOSITORY_RESPONSE", repository: fullName, url: typeof url === "string" ? url : null,
  });
};

/** #1240 — a listed milestone is the repository's own, or the answer is refused. */
const ownMilestone = (fullName: string, milestone: ListedMilestone): ListedMilestone =>
  namesRepository(milestone.url, fullName, `/milestones/${milestone.number}`) ? milestone : foreign(`milestone ${milestone.number}`, fullName, milestone.url);

const workMilestoneOf = (m: ListedMilestone): WorkMilestone => ({ number: m.number, nodeId: m.node_id, title: m.title, description: m.description ?? "" });
const workIssueOf = (i: ListedIssue): WorkIssue => ({
  number: i.number, nodeId: i.node_id, title: i.title, body: i.body ?? "",
  milestone: i.milestone == null ? null : { number: i.milestone.number, nodeId: i.milestone.node_id },
});

/** #1240 — a listed issue, and the milestone it links, are the repository's own, or the answer is refused. */
const ownIssue = (fullName: string, issue: ListedIssue): ListedIssue => {
  if (!namesRepository(issue.repository_url, fullName, "")) foreign(`issue ${issue.number}`, fullName, issue.repository_url);
  if (issue.milestone != null && !namesRepository(issue.milestone.url, fullName, `/milestones/${issue.milestone.number}`)) {
    foreign(`issue ${issue.number}'s milestone`, fullName, issue.milestone.url);
  }
  return issue;
};

export const createGitHubApiWritePort = (options: GitHubApiWritePortOptions): GitHubWritePort => {
  const { client } = options;
  const runGit: GitRunner = options.git ?? ((cwd, args) => git(cwd, args, { allowFailure: true }));
  const gitOrThrow = async (cwd: string, args: readonly string[], what: string): Promise<void> => {
    const result = await runGit(cwd, args);
    if (result.exitCode !== 0) {
      throw acpError(ReasonCode.INTERNAL_ERROR, `${what} failed: ${result.stderr.trim().slice(0, 300)}`, {
        exitCode: result.exitCode,
      });
    }
  };
  const branchPath = (target: GitHubRepositoryTarget, branch: string): string =>
    `${repoPath(target)}/branches/${encodeURIComponent(branch)}`;
  /** #1240 — every page of a GitHub list, bounded; a list that does not end is refused, never cut short. */
  const listAll = async <T>(path: string): Promise<T[]> => {
    const all: T[] = [];
    for (let page = 1; page <= LIST_PAGE_BOUND; page += 1) {
      const rows = await client.request<unknown>("GET", `${path}&per_page=${LIST_PAGE}&page=${page}`);
      if (!Array.isArray(rows)) throw acpError(ReasonCode.INTERNAL_ERROR, "GitHub's list answer is not a list", { path, page });
      all.push(...(rows as T[]));
      if (rows.length < LIST_PAGE) return all;
    }
    throw acpError(ReasonCode.INTERNAL_ERROR, "GitHub's list did not end within its page bound", { path, pages: LIST_PAGE_BOUND });
  };
  /** #1240 — the repository at the name is the one at the recorded node id; its GitHub-spelled full name. */
  const identified = async (target: GitHubRepositoryTarget, repositoryNodeId: string): Promise<string> => {
    const observed = repositoryFrom(await client.request<RepositoryDocument>("GET", repoPath(target)), repoPath(target));
    if (observed.nodeId !== repositoryNodeId) {
      throw acpError(ReasonCode.RESOURCE_COLLISION, `${target.owner}/${target.name} is not the repository at the recorded node id ${repositoryNodeId}; GitHub answers ${observed.nodeId}`, {
        refusal: "WRONG_REPOSITORY", recordedNodeId: repositoryNodeId, observedNodeId: observed.nodeId,
      });
    }
    return observed.fullName;
  };

  return {
    observeRepository: (target) =>
      absentOn404(async () =>
        repositoryFrom(await client.request<RepositoryDocument>("GET", repoPath(target)), repoPath(target)),
      ),

    async createRepository(target, visibility, description, autoInit = false) {
      // The endpoint decides the owner, so it is chosen from what GitHub says the owner is —
      // never assumed. `POST user/repos` creates under whoever is authenticated, whatever the
      // plan named; that is the user/organization confusion this refuses rather than risks.
      const owner = await client.request<{ type?: unknown }>("GET", `users/${target.owner}`);
      let path: string;
      if (owner.type === "Organization") {
        path = `orgs/${target.owner}/repos`;
      } else {
        const me = await client.request<{ login?: unknown }>("GET", "user");
        const login = typeof me.login === "string" ? me.login : null;
        if (login === null ? true : !sameGitHubName(login, target.owner)) {
          throw acpError(
            ReasonCode.WRITE_TARGET_RESOURCE_MISMATCH,
            `refusing to create ${target.owner}/${target.name}: the owner is a user account and the authenticated account is ${login ?? "unknown"}`,
            { owner: target.owner, authenticated: login },
          );
        }
        path = "user/repos";
      }
      const created = await client.request<RepositoryDocument>("POST", path, {
        name: target.name,
        description,
        private: visibility === "private",
        visibility,
        auto_init: autoInit,
        // https://docs.github.com/en/rest/repos/repos — both create endpoints take these (default true); GET repos/{owner}/{repo} returns them.
        ...NEW_REPOSITORY_MERGE_METHODS,
      });
      return repositoryFrom(created, path);
    },

    repositoryById: {
      observe: (repository) =>
        absentOn404(async () => repositoryFrom(await client.request<RepositoryDocument>("GET", byIdPath(repository)), byIdPath(repository))),
      observeBranch: (repository, branch) =>
        absentOn404(async () => branchFrom(await client.request<BranchDocument>("GET", `${byIdPath(repository)}/branches/${encodeURIComponent(branch)}`), `${byIdPath(repository)}/branches/${branch}`)),
      // One field: never the clear and a publish in one request. No `publishIfUnchanged`: see its interface.
      clearDescription: async (repository) =>
        repositoryFrom(await client.request<RepositoryDocument>("PATCH", byIdPath(repository), { description: "" }), byIdPath(repository)),
    },

    observeBranch: (target, branch) =>
      absentOn404(async () => branchFrom(await client.request<BranchDocument>("GET", branchPath(target, branch)), branchPath(target, branch))),

    async pushBranch(target, branch, checkoutPath, commitSha) {
      await gitOrThrow(
        checkoutPath,
        [...GH_CREDENTIAL, "push", remoteUrl(target), `${commitSha}:refs/heads/${branch}`],
        `git push to ${target.owner}/${target.name}`,
      );
    },

    async fetchBranch(target, branch, checkoutPath) {
      await gitOrThrow(
        checkoutPath,
        [...GH_CREDENTIAL, "fetch", remoteUrl(target), `refs/heads/${branch}`],
        `git fetch from ${target.owner}/${target.name}`,
      );
    },

    async observeGenesisPull(target,marker) {
      const pulls = await client.request<Array<{number:number;body:string;head:{ref:string;sha:string;repo:{full_name:string}};base:{ref:string;sha:string};merged_at:string|null}>>("GET",`${repoPath(target)}/pulls?state=all&head=${encodeURIComponent(target.owner+":genesis")}&base=main&per_page=100`);
      const matches = pulls.filter(p => p.body?.includes(marker));
      if (matches.length > 1 || pulls.some(p => !p.body?.includes(marker))) throw new Error("ambiguous genesis PR");
      const p = matches[0]; if (!p) return null;
      const detail = await client.request<{state:string;merged:boolean;merge_commit_sha:string|null}>("GET",`${repoPath(target)}/pulls/${p.number}`);
      if (p.head.ref !== "genesis" || p.base.ref !== "main" || p.head.repo.full_name.toLowerCase() !== `${target.owner}/${target.name}`.toLowerCase() || (detail.state !== "open" && !detail.merged)) throw new Error("genesis PR identity/state drift");
      let baseSha = p.base.sha;
      if (detail.merged) {
        const commit = await client.request<{parents:Array<{sha:string}>}>("GET",`${repoPath(target)}/git/commits/${detail.merge_commit_sha}`);
        if (commit.parents.length !== 2 || commit.parents[1]?.sha !== p.head.sha) throw new Error("genesis requires merge commit");
        baseSha = commit.parents[0]!.sha;
      }
      return {number:p.number,headSha:p.head.sha,baseSha,merged:detail.merged,mergeCommitSha:detail.merged ? detail.merge_commit_sha : null};
    },
    async openGenesisPull(target,marker) {
      await client.request("POST",`${repoPath(target)}/pulls`,{head:"genesis",base:"main",title:"Bootstrap genesis",body:marker});
    },
    async mergeGenesisPull(target,pull,workflows) {
      await mergeBootstrapGenesis(client,{owner:target.owner,repo:target.name,pullNumber:pull.number,headSha:pull.headSha,baseSha:pull.baseSha,workflows});
    },
    async observeGenesisCi(target,head,workflows) {
      // The same suite -> Actions run -> workflow path -> exact-head digest proof the kernel's merges
      // use: a successful check of the right name proves nothing until the approved workflow made it.
      for (let attempt = 0; attempt < 30; attempt++) {
        const checks = await observeApprovedWorkflowChecks(client,{root:repoPath(target),owner:target.owner,repo:target.name,head,workflows});
        if (checks.state === 'success') return true;
        if (checks.state === 'refused') return false;
        if (attempt < 29) await new Promise(resolve => setTimeout(resolve,1000));
      }
      return false;
    },
    async observeGenesisPostMergeCi(target,head,workflows,requiredChecks) {
      return observeApprovedWorkflowChecks(client,{root:repoPath(target),owner:target.owner,repo:target.name,head,workflows,requiredChecks});
    },
    async createBranch(target, branch, head) {
      await client.request("POST", `${repoPath(target)}/git/refs`, { ref: `refs/heads/${branch}`, sha: head });
    },
    async ensureGenesisResources(target, bundle, options) {
      const labels = await client.request<Array<{name:string;color:string;description:string|null}>>("GET", `${repoPath(target)}/labels?per_page=100`);
      for (const label of bundle.labels) {
        // GitHub refuses a second label whose name differs only in case, so one is found that way.
        const existing = labels.find(l => sameIgnoringCase(l.name, label.name));
        if (!existing) await client.request("POST", `${repoPath(target)}/labels`, label);
        else if (existing.name !== label.name || !sameIgnoringCase(existing.color, label.color) || (existing.description ?? '') !== label.description) {
          if (options?.reconcileExistingLabels !== true) {
            const conflict: GenesisLabelConflict = {name:label.name,observed:{name:existing.name,color:existing.color,description:existing.description ?? ''},desired:{name:label.name,color:label.color,description:label.description}};
            throw acpError(ReasonCode.BOOTSTRAP_CONTRACT_DRIFT, `genesis label ${label.name} exists as ${existing.name} with another name, color or description`, { genesisLabelConflict: conflict });
          }
          await client.request("PATCH", `${repoPath(target)}/labels/${encodeURIComponent(existing.name)}`, {new_name:label.name,color:label.color,description:label.description});
        }
      }
      // #1240 — every page: a marker that sits on page two is still found, so it is never created twice.
      const milestones = await listAll<ListedMilestone>(`${repoPath(target)}/milestones?state=all`);
      const numbers = new Map<string,number>();
      for (const milestone of bundle.milestones) {
        const description = `${milestone.description}\n<!-- acp-genesis:${milestone.key} -->`;
        let existing = milestones.find(m => m.description === description);
        if (existing && existing.title !== milestone.title) throw new Error('genesis milestone conflict');
        existing ??= await client.request<ListedMilestone>("POST", `${repoPath(target)}/milestones`, {title:milestone.title,description});
        numbers.set(milestone.key,existing.number);
      }
      const issues = await listAll<ListedIssue>(`${repoPath(target)}/issues?state=all`);
      for (const issue of bundle.issues) {
        const body = `${issue.body}\n<!-- acp-genesis:${issue.key} -->`;
        const existing = issues.find(i => i.body === body);
        if (existing && existing.title !== issue.title) throw new Error('genesis issue conflict');
        if (!existing) await client.request("POST", `${repoPath(target)}/issues`, {title:issue.title,body,labels:issue.labels,...(issue.milestoneKey === null ? {} : {milestone:numbers.get(issue.milestoneKey)})});
      }
    },
    async observeGenesisResources(target, bundle, options) {
      const repositoryNodeId = options?.repositoryNodeId;
      const fullName = repositoryNodeId === undefined ? null : await identified(target, repositoryNodeId);
      const labels = await client.request<Array<{name:string;color:string;description:string}>>("GET", `${repoPath(target)}/labels?per_page=100`);
      const milestones = await listAll<ListedMilestone>(`${repoPath(target)}/milestones?state=all`);
      const listed = await listAll<ListedIssue>(`${repoPath(target)}/issues?state=all`);
      if (fullName !== null) {
        // The lists were read between two reads of the repository at the receipted node id, and each item
        // names that repository: an answer about another repository is not this one's readback.
        milestones.forEach(m => ownMilestone(fullName, m));
        listed.forEach(i => ownIssue(fullName, i));
        await identified(target, repositoryNodeId!);
      }
      const issues = fullName === null ? listed : listed.filter(i => i.pull_request === undefined);
      const markedMilestone = (key: string) => milestones.find(m => (m.description ?? "").endsWith(`<!-- acp-genesis:${key} -->`));
      // With the repository bound, a link is the milestone's node id; a number alone can name another one.
      const linked = (x: ListedIssue, key: string): boolean => fullName === null
        ? x.milestone?.number === markedMilestone(key)?.number
        : x.milestone != null && x.milestone.node_id === markedMilestone(key)?.node_id;
      // #1240 — each planned item not found as planned is named, so a failed readback says what is unmet.
      const unmet: GenesisResourceUnmet[] = [];
      for (const l of bundle.labels) {
        if (labels.some(x => x.name === l.name && sameIgnoringCase(x.color, l.color) && (x.description ?? '') === l.description)) continue;
        unmet.push({ resource: "label", key: l.name, problem: labels.some(x => sameIgnoringCase(x.name, l.name)) ? "differs" : "absent" });
      }
      for (const m of bundle.milestones) {
        if (milestones.some(x => x.title === m.title && x.description === `${m.description}\n<!-- acp-genesis:${m.key} -->`)) continue;
        unmet.push({ resource: "milestone", key: m.key, problem: markedMilestone(m.key) ? "differs" : "absent" });
      }
      for (const i of bundle.issues) {
        const marked = issues.filter(x => (x.body ?? "").endsWith(`<!-- acp-genesis:${i.key} -->`));
        const same = marked.filter(x => x.title === i.title && x.body === `${i.body}\n<!-- acp-genesis:${i.key} -->` && canonicalLabels(x.labels.map(l => l.name)) === canonicalLabels(i.labels));
        if (same.some(x => i.milestoneKey === null ? x.milestone === null : linked(x, i.milestoneKey))) continue;
        unmet.push({ resource: "issue", key: i.key, problem: same.length > 0 ? "milestone" : marked.length > 0 ? "differs" : "absent" });
      }
      if (unmet.length > 0) {
        options?.unmet?.push(...unmet);
        return null;
      }
      return { labels:bundle.labels, milestones:bundle.milestones, issues:bundle.issues };
    },
    async observeWorkResources(target, repositoryNodeId) {
      const fullName = await identified(target, repositoryNodeId);
      const milestones = (await listAll<ListedMilestone>(`${repoPath(target)}/milestones?state=all`)).map(m => ownMilestone(fullName, m));
      const issues = (await listAll<ListedIssue>(`${repoPath(target)}/issues?state=all`)).map(i => ownIssue(fullName, i));
      await identified(target, repositoryNodeId);
      return {
        repositoryNodeId,
        milestones: milestones.map(workMilestoneOf),
        issues: issues.filter(i => i.pull_request === undefined).map(workIssueOf),
      };
    },
    async observeWorkIssue(target, repositoryNodeId, number) {
      const fullName = await identified(target, repositoryNodeId);
      const issue = await absentOn404(() => client.request<ListedIssue>("GET", `${repoPath(target)}/issues/${number}`));
      return issue === null || ownIssue(fullName, issue).pull_request !== undefined ? null : workIssueOf(issue);
    },
    async observeWorkMilestone(target, repositoryNodeId, number) {
      const fullName = await identified(target, repositoryNodeId);
      const milestone = await absentOn404(() => client.request<ListedMilestone>("GET", `${repoPath(target)}/milestones/${number}`));
      return milestone === null ? null : workMilestoneOf(ownMilestone(fullName, milestone));
    },
    async createWorkMilestone(target, repositoryNodeId, milestone) {
      const fullName = await identified(target, repositoryNodeId);
      return workMilestoneOf(ownMilestone(fullName, await client.request<ListedMilestone>("POST", `${repoPath(target)}/milestones`, { title: milestone.title, description: milestone.description })));
    },
    async createWorkIssue(target, repositoryNodeId, issue) {
      const fullName = await identified(target, repositoryNodeId);
      return workIssueOf(ownIssue(fullName, await client.request<ListedIssue>("POST", `${repoPath(target)}/issues`, { title: issue.title, body: issue.body, milestone: issue.milestone })));
    },
    async setDefaultBranch(target, branch) {
      await client.request("PATCH", repoPath(target), { default_branch: branch });
    },

    observeBranchProtection: (target, branch) =>
      absentOn404(async () =>
        protectionFrom(await client.request<ProtectionDocument>("GET", `${branchPath(target, branch)}/protection`)),
      ),

    async protectBranch(target, branch, desired) {
      await client.request("PUT", `${branchPath(target, branch)}/protection`, {
        required_status_checks:
          desired.requiredStatusChecks === null
            ? null
            : { strict: desired.requiredStatusChecks.strict, contexts: [...desired.requiredStatusChecks.contexts] },
        enforce_admins: desired.enforceAdmins,
        required_pull_request_reviews:
          desired.requiredApprovingReviewCount === null
            ? null
            : { required_approving_review_count: desired.requiredApprovingReviewCount },
        restrictions: null,
        allow_force_pushes: desired.allowForcePushes,
        allow_deletions: desired.allowDeletions,
      });
    },
  };
};

export interface GhRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type GhRunner = (args: readonly string[], stdin: string | null) => Promise<GhRunResult>;

const GH_TIMEOUT_MS = 120_000;

/**
 * The only host this port addresses. A `github:` identity means github.com, and so does every git
 * URL `remoteUrl` builds; the REST half has to mean the same host, or a `GH_HOST` in the
 * environment sends observations, the create and the node-id checks to one server while the
 * push lands on a same-named repository on another (PR #1043 review, RF1043-05).
 */
export const GITHUB_HOST = "github.com";

/**
 * The environment a `gh` child gets: the parent's, without `GH_HOST`. `--hostname` already
 * names the host on every call; dropping the variable as well means no `gh` behaviour that
 * consults it — a pager, an alias, a future subcommand — can route this port elsewhere.
 */
export const ghChildEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const child: NodeJS.ProcessEnv = { ...env };
  delete child["GH_HOST"];
  return child;
};
const GH_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/**
 * `gh` as a child: argv only, no shell, a time bound, and the body on stdin rather than argv so
 * nothing in it is ever parsed as a flag. The environment is inherited — less `GH_HOST`, see
 * `ghChildEnv` — because `gh` reads its own authentication from it; nothing here reads, logs or
 * forwards a credential.
 *
 * FIX-STDIN-SIBLINGS — the body's delivery is part of the answer. A `gh` that exits, or shuts its
 * stdin, before reading the body closes the pipe under the write, which fails with EPIPE; an `error`
 * event nobody hears is an uncaught exception, and `src` has no handler for one, so the daemon
 * (`control-plane.ts` → `createBootstrapGitHubWritePort`) would end. So the stdin listeners go on
 * before anything is written, and the call settles only once both the child and its stdin have
 * closed (Node destroys a child's stdin when the child exits, so the second follows the first).
 *
 * A body `gh` did not take is refused with no HTTP status and `requestOutcome: "unknown"`, never
 * answered and never retried. `gh api --input -` streams stdin as the request body, so `gh` can be
 * acting while the body is still being written, and nothing here sees when it does: a stdin error is
 * not evidence that GitHub saw no request, and an exit 0 beside one is not an answer about this body.
 * The missing status is the port's existing mark of an unheard request (`transportOutcome`), and
 * `requestOutcome` says it may have run; the producer keeps both as structured evidence in its
 * refusal (`requestOutcomeUnknown`, FIX-1147-R1), and its pending intent for the request in doubt.
 */
const spawnGh: GhRunner = (args, stdin) =>
  new Promise((resolvePromise, reject) => {
    const child = spawn("gh", [...args], {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: GH_TIMEOUT_MS,
      env: ghChildEnv(process.env),
    });
    let stdout = "";
    let stderr = "";
    let overflow = false;
    let stdinError: NodeJS.ErrnoException | undefined;
    let stdinFinished = false;
    let stdinClosed = false;
    let ended: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > GH_MAX_OUTPUT_BYTES) {
        overflow = true;
        child.kill("SIGTERM");
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const settle = (): void => {
      if (ended === undefined || !stdinClosed) return;
      const { code, signal } = ended;
      if (overflow) {
        reject(acpError(ReasonCode.INTERNAL_ERROR, "gh produced more output than this client reads", { args }));
        return;
      }
      if (code === null) {
        // Killed — by the time bound or anything else — is not GitHub answering.
        reject(acpError(ReasonCode.INTERNAL_ERROR, `gh ${args.join(" ")} did not answer`, { signal }));
        return;
      }
      // A body not handed over in full is refused even beside exit 0; any stdin error is, body or not.
      if (stdinError !== undefined || (stdin !== null && !stdinFinished)) {
        const inputBytes = stdin === null ? 0 : Buffer.byteLength(stdin, "utf8");
        const how =
          stdinError === undefined
            ? "its stdin closed before the body was handed over"
            : `writing its stdin failed with ${stdinError.code ?? stdinError.message}`;
        reject(
          acpError(
            ReasonCode.INTERNAL_ERROR,
            `gh ${args.join(" ")} did not take its ${inputBytes}-byte body (${how}), so whether GitHub acted on the request is unknown: ${stderr.trim().slice(0, 300)}`,
            {
              status: null,
              requestOutcome: REQUEST_OUTCOME_UNKNOWN,
              inputBytes,
              stdinError: stdinError === undefined ? null : (stdinError.code ?? stdinError.message),
              stdinFinished,
              exitCode: code,
              signal,
            },
          ),
        );
        return;
      }
      resolvePromise({ exitCode: code, stdout, stderr });
    };
    // Before any write: a stdin error nobody hears would end the process.
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      stdinError ??= error;
    });
    child.stdin.once("finish", () => {
      stdinFinished = true;
    });
    child.stdin.once("close", () => {
      stdinClosed = true;
      settle();
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      ended = { code, signal };
      settle();
    });
    // No body, no chunk: an empty write can never be what fails.
    if (stdin === null) child.stdin.end();
    else child.stdin.end(stdin);
  });

/** `gh: Not Found (HTTP 404)` — the status `gh api` prints on a refused request. */
const HTTP_STATUS = /\(HTTP (\d{3})\)/;

/** The status line `gh api --include` prints first: `HTTP/2.0 422 Unprocessable Entity`. */
const STATUS_LINE = /^HTTP\/\d+(?:\.\d+)?[ \t]+(\d{3})(?:[ \t]|\r?$)/;
const REQUEST_ID_HEADER = "x-github-request-id";
const REQUEST_ID = /^[\x21-\x7e]{1,128}$/;
/** The escape `gh` colours a header name with when colour is forced. */
const ANSI_COLOUR = /\x1b\[[0-9;]*m/g;

/** What a response head says, reduced to the status and GitHub's request id: no other header is kept. */
interface ResponseHead {
  status: number;
  requestId: string | null;
}

/**
 * #1344 — `gh api --include` prints GitHub's status line, its headers and a blank line, then the
 * body. The status is read from that head, never from the body: on an error whose body is empty or
 * cut short, `gh` reports only "unexpected end of JSON input" and the `(HTTP nnn)` it would otherwise
 * print is lost. Output that does not open with a status line has no head, and is all body.
 */
const splitResponse = (stdout: string): { head: ResponseHead | null; body: string } => {
  const statusLine = STATUS_LINE.exec(stdout);
  if (statusLine === null) return { head: null, body: stdout };
  const lines = stdout.split("\n");
  let requestId: string | null = null;
  let end = 1;
  for (; end < lines.length; end += 1) {
    const line = lines[end]!.replace(ANSI_COLOUR, "").replace(/\r$/, "");
    if (line === "") break;
    const colon = line.indexOf(":");
    if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === REQUEST_ID_HEADER) {
      const value = line.slice(colon + 1).trim();
      requestId = REQUEST_ID.test(value) ? value : null;
    }
  }
  return { head: { status: Number(statusLine[1]), requestId }, body: lines.slice(end + 1).join("\n") };
};

/**
 * `GitHubClient` over `gh api`. A failure carries GitHub's HTTP status in its evidence when
 * one arrived (`status: null` when none did), the same distinction `transportOutcome` in the
 * GitHub kernel reads: a 404 is an answer, a dropped connection is not, and `absentOn404` above
 * must never read the second as the first.
 *
 * #1344 — a write asks `gh` for the response head (`--include`), so its status is GitHub's status
 * line, and a refusal with an empty or truncated body keeps it: a definite 4xx stays definite. Of
 * the headers only GitHub's request id is kept. A body after a head that does not parse throws with
 * the head's status and request id; for a 2xx that is no refusal (`definitelyNotCreated` reads only a
 * 4xx), since the resource may exist. A read keeps the plain output it always had.
 */
export class GhCliGitHubClient implements GitHubClient {
  constructor(private readonly run: GhRunner = spawnGh) {}

  async request<T>(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const args = ["api", "--hostname", GITHUB_HOST, "--method", method, path];
    const include = method !== "GET";
    if (include) args.push("--include");
    let stdin: string | null = null;
    if (body !== undefined) {
      args.push("--input", "-");
      stdin = JSON.stringify(body);
    }
    const result = await this.run(args, stdin);
    const { head, body: answer } = include ? splitResponse(result.stdout) : { head: null, body: result.stdout };
    if (result.exitCode !== 0) {
      const match = HTTP_STATUS.exec(result.stderr);
      const status = head?.status ?? (match?.[1] === undefined ? null : Number(match[1]));
      throw acpError(
        status === 404 ? ReasonCode.NOT_FOUND : ReasonCode.INTERNAL_ERROR,
        `gh api ${method} ${path} failed: ${result.stderr.trim().slice(0, 300)}`,
        { status, method, path, ...(head?.requestId ? { requestId: head.requestId } : {}) },
      );
    }
    const text = answer.trim();
    if (!text) return null as T;
    if (head === null) return JSON.parse(text) as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      // The head is GitHub's answer even when the body after it is cut short: it keeps its status and
      // request id. The body is not quoted. A 2xx here is no refusal — the resource may exist.
      throw acpError(
        ReasonCode.INTERNAL_ERROR,
        `gh api ${method} ${path} answered HTTP ${head.status} with a body that does not parse`,
        { status: head.status, method, path, ...(head.requestId ? { requestId: head.requestId } : {}) },
      );
    }
  }
}
