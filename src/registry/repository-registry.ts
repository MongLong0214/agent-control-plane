import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

import type { Clock } from "../core/clock.ts";
import { allow, deny, fail, isAcpError, type Decision } from "../core/errors.ts";
import { newRepositoryId, normalizeRemoteIdentity } from "../core/ids.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { AuditLog } from "../db/audit.ts";
import { bootstrapReservationsHolding } from "../bootstrap/bootstrap-applications.ts";
import type { Db } from "../db/database.ts";
import { git, mergeBase, remoteUrl, toplevel, tryRevParse, withoutRepositoryPrograms } from "../git/git.ts";
import { canonical, isWithin } from "../guard/workspace-probe.ts";
import { residentWorkerCheckoutPath } from "../core/resident-allocation-paths.ts";
import type { ProjectRegistry } from "./project-registry.ts";

export interface RepositoryRecord {
  repositoryId: string;
  identity: string;
  checkoutPath: string;
  projectId: string | null;
  repositoryRole: string | null;
  trustClass: "OWNER_TRUSTED" | "UNTRUSTED";
  activeManifestDigest: string | null;
  observedRemoteUrl: string | null;
  /** Trusted accepted head; schema migration will split this from the latest observation. */
  lastObservedHead: string | null;
  lastObservedAt: string | null;
  driftState: "UNKNOWN" | "IN_SYNC" | "DRIFTED";
  registration: "REGISTERED" | "TEMPORARY";
  temporaryForRun: string | null;
  createdAt: string;
}

/** A live filesystem reading. Unlike `observe`, this has no registry side effect. */
export interface RepositoryInspection {
  repositoryId: string;
  checkoutPath: string;
  acceptedHead: string | null;
  observedHead: string | null;
  branch: string | null;
  observedAt: string;
  clean: boolean;
  driftState: RepositoryRecord["driftState"];
  /**
   * #1255 G-5 — what `driftState` was decided on, every one that held: the registry already recorded
   * DRIFTED, HEAD could not be read, HEAD is not the accepted head, or the checkout has uncommitted
   * changes. Empty exactly when `driftState` is IN_SYNC.
   */
  driftCauses: RepositoryDriftCause[];
}

export type RepositoryDriftCause = "REGISTRY_RECORDED_DRIFTED" | "HEAD_UNREADABLE" | "HEAD_NOT_ACCEPTED_HEAD" | "UNCOMMITTED_CHANGES";

/**
 * PRD §9.2 / Integration §11 — the machine-local binding SSOT.
 *
 * Absolute checkout paths exist here and nowhere else. A committed manifest that
 * carries one is rejected upstream by `assertPortableManifest`; this registry is where
 * the local truth is allowed to live.
 */

/**
 * Whether git itself said this path is not in a work tree.
 *
 * Two spellings, because `rev-parse` uses both depending on which sub-question it was asked, and
 * a reader that knows only one of them turns the other into a probe failure — the safe direction,
 * but still a wrong answer. Nothing else counts: git exits 128 for *every* fatal, so the code
 * cannot carry this distinction.
 */
const namesNoWorkTree = (message: string): boolean =>
  /not a git repository/iu.test(message) || /must be run in a work tree/iu.test(message);

/**
 * The work tree root, or the refusal that says why there is no answer.
 *
 * `toplevel` can end two ways that are not the same claim: git answering "this is not a work
 * tree", and git never answering at all — its bound reached, its binary missing, its output
 * overflowed. The blanket `.catch(() => null)` this replaces read both as the first, so a
 * `GIT_TIMEOUT` on a real work tree came back as `NOT_FOUND`, *"path is not inside a git work
 * tree"* — a positive statement about the filesystem that was false.
 *
 * No test caught it because before `git()` had a bound the same call **hung** instead: the bound
 * is what turned a hang into a wrong answer, at a site the bound's own commit did not touch. A
 * probe that could not run must not be readable as its subject answering (#859).
 */
const toplevelOrRefusal = async (path: string): Promise<Decision<string>> => {
  let root: string;
  try {
    root = await toplevel(path);
  } catch (err) {
    // Narrow on purpose: an `AcpError` is `git()`'s own verdict, and which verdict decides what
    // this function may claim.
    if (!isAcpError(err)) throw err;
    // Only git's own non-membership answer establishes non-membership — the rule
    // `probeWorktree` (src/guard/workspace-probe.ts) already applies to this same question, and
    // the one this site got wrong twice.
    //
    // The first repair keyed on "the evidence carries a numeric exitCode", on the belief that
    // `git()` produced one exactly when a process ran and answered. A merge-gate review disproved
    // both halves: `git()` was synthesizing `1` for a child killed by an external signal, and
    // `rev-parse` exits **128** for every fatal — `fatal: detected dubious ownership in repository
    // at '…'` is 128 on a path that *is* a work tree, which a checkout made by another uid
    // produces routinely. So an exit code is a shape, not an answer.
    //
    // git's own words are the answer. Everything else — dubious ownership, EACCES, a missing
    // binary, a signal, a timeout — is a probe that did not complete and refuses as one.
    // Read from the message, not from evidence. `git()` puts git's stderr in the refusal's message
    // for the exit-code shape and deliberately keeps it out of evidence — evidence is persisted
    // into audit rows, and raw error text is a wider surface than the named fields this module
    // already records.
    if (namesNoWorkTree(err.message)) {
      return deny(ReasonCode.NOT_FOUND, "path is not inside a git work tree", { path });
    }
    return deny(
      err.reasonCode,
      "the git work-tree probe did not complete, so whether this path is inside a work tree is unknown",
      { path, probe: "rev-parse --show-toplevel" },
    );
  }
  if (root.length === 0) {
    return deny(ReasonCode.NOT_FOUND, "path is not inside a git work tree", { path });
  }
  return allow(ReasonCode.OK, root);
};

/** Branch, HEAD and worktree entries must come from the same bounded Git reading. */
const checkoutSnapshot = async (path: string): Promise<{ head: string | null; branch: string | null; clean: boolean }> => {
  const programs = await withoutRepositoryPrograms(path);
  const { stdout } = await git(path, [
    ...programs, "status", "--porcelain=v2", "--branch", "--untracked-files=all", "--ignore-submodules=dirty",
  ]);
  const lines = stdout.split("\n").filter((line) => line.length > 0);
  const oid = lines.find((line) => line.startsWith("# branch.oid "))?.slice("# branch.oid ".length);
  const head = oid === "(initial)" ? null : oid;
  const branch = lines.find((line) => line.startsWith("# branch.head "))?.slice("# branch.head ".length);
  if (head === undefined || branch === undefined) throw new Error("git status omitted branch headers");
  const attached = branch === "(detached)" ? null : branch;
  if (attached !== null && head !== null) {
    // git status reads the branch name and the HEAD commit separately, so a checkout switched during
    // the call can report a branch with another branch's commit (#1187 r3). The branch ref itself must
    // name the observed commit; otherwise the observation is incoherent and nothing is acknowledged.
    const ref = await git(path, [...programs, "rev-parse", "--verify", "--quiet", `refs/heads/${attached}^{commit}`])
      .then((result) => result.stdout.trim(), () => null);
    if (ref !== head) return { head, branch: null, clean: false };
  }
  return {
    head,
    branch: attached,
    clean: head !== null && !lines.some((line) => !line.startsWith("# ")),
  };
};

export class RepositoryRegistry {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly audit: AuditLog,
    private readonly projects: ProjectRegistry,
  ) {}

  async register(input: {
    checkoutPath: string;
    projectId?: string | null;
    repositoryRole?: string;
    activeManifestDigest?: string | null;
    trustClass?: "OWNER_TRUSTED" | "UNTRUSTED";
    identity?: string;
    /**
     * The caller's preconditions, asked again in the transaction that inserts a new row, after every await
     * here: another writer can break them meanwhile. A denial is returned and nothing is written. Not asked
     * when the registration already exists.
     */
    guard?: () => Decision<void>;
  }): Promise<Decision<RepositoryRecord>> {
    const path = canonical(input.checkoutPath);
    const rootDecision = await toplevelOrRefusal(path);
    if (!rootDecision.allowed) return rootDecision as Decision<RepositoryRecord>;
    const root = rootDecision.value;

    const observedRemote = await remoteUrl(root);
    const observedIdentity = observedRemote ? normalizeRemoteIdentity(observedRemote) : null;
    // A declared identity may *name* a checkout that has no remote, but it may never
    // contradict one that does: evidence would then describe a different repository from
    // the one being read and tested (CP-HI-06).
    if (input.identity && observedIdentity && input.identity !== observedIdentity) {
      return deny(
        ReasonCode.REPOSITORY_IDENTITY_MISMATCH,
        "declared repository identity does not match the checkout's remote",
        { declared: input.identity, observed: observedIdentity, path: canonical(root) },
      );
    }
    const identity = input.identity ?? observedIdentity ?? `local:${root}`;

    const rootPath = canonical(root);
    const existing = this.byIdentity(identity);
    const existingAtPath = this.byCheckoutPath(rootPath);
    if (existingAtPath && existingAtPath.identity !== identity) {
      return deny(
        ReasonCode.REPOSITORY_CHECKOUT_ALREADY_REGISTERED,
        "canonical checkout path is already bound to a different repository identity",
        {
          checkoutPath: rootPath,
          requestedIdentity: identity,
          existingIdentity: existingAtPath.identity,
        },
      );
    }
    // Re-registering the same checkout under the same identity is idempotent: a retried
    // bootstrap or activation must not fail because a previous attempt got this far.
    // A *different* path for a registered identity is still a conflict. #1227 — a resident's clone
    // whose repository the daemon moved to the clone's dedicated worker checkout is the same binding:
    // a retried activation names the clone, and gets the registration as it stands.
    if (
      existing &&
      existing.registration === "REGISTERED" &&
      existing.checkoutPath !== rootPath &&
      existing.checkoutPath !== residentWorkerCheckoutPath(rootPath, existing.repositoryId)
    ) {
      return deny(ReasonCode.CONFLICT, "repository identity already registered", {
        identity,
        existingPath: existing.checkoutPath,
        requestedPath: rootPath,
      });
    }

    if (existing?.registration === "TEMPORARY") {
      return deny(
        ReasonCode.TEMPORARY_REPOSITORY_SCOPE_VIOLATION,
        "a run-scoped temporary repository cannot be promoted by re-registration",
        { identity, temporaryForRun: existing.temporaryForRun },
      );
    }

    if (existing && hasBindingChange(existing, input)) {
      return deny(
        ReasonCode.REPOSITORY_BINDING_CHANGE_REQUIRES_ACTIVATION,
        "re-registration may not change project, manifest, role, or trust binding",
        { identity, repositoryId: existing.repositoryId },
      );
    }

    if (existing) {
      // Registration retries are deliberately observationally inert. In particular, a
      // retry cannot turn a DRIFTED checkout into IN_SYNC or detach its project binding.
      this.audit.record({
        kind: "REPOSITORY_REGISTERED",
        projectId: existing.projectId,
        evidence: { identity, checkoutPath: existing.checkoutPath, role: existing.repositoryRole, idempotent: true },
      });
      return allow(ReasonCode.OK, existing);
    }

    // #246 C3 — an identity a bootstrap run reserved is bound into that run's project alone, which only
    // its activation registers; every other binding of it is refused, whatever the reservation's phase.
    const reserved = this.reservedForAnother(identity, input.projectId ?? null);
    if (!reserved.allowed) return reserved as Decision<RepositoryRecord>;

    const record: RepositoryRecord = {
      repositoryId: newRepositoryId(),
      identity,
      checkoutPath: rootPath,
      projectId: input.projectId ?? null,
      repositoryRole: input.repositoryRole ?? "primary",
      trustClass: input.trustClass ?? "OWNER_TRUSTED",
      activeManifestDigest: input.activeManifestDigest ?? null,
      observedRemoteUrl: observedRemote,
      lastObservedHead: await tryRevParse(root, "HEAD"),
      lastObservedAt: this.clock.nowIso(),
      driftState: "IN_SYNC",
      registration: "REGISTERED",
      temporaryForRun: null,
      createdAt: this.clock.nowIso(),
    };

    const insert = (): Decision<RepositoryRecord> => {
      this.db.run(
        `INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role,
                                   trust_class, active_manifest_digest, observed_remote_url,
                                   last_observed_head, last_observed_at, drift_state, registration, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'IN_SYNC', 'REGISTERED', ?)`,
        [
          record.repositoryId, record.identity, record.checkoutPath, record.projectId,
          record.repositoryRole, record.trustClass, record.activeManifestDigest,
          record.observedRemoteUrl, record.lastObservedHead, record.lastObservedAt, record.createdAt,
        ],
      );

      this.audit.record({
        kind: "REPOSITORY_REGISTERED",
        projectId: record.projectId,
        evidence: { identity, checkoutPath: record.checkoutPath, role: record.repositoryRole },
      });
      return allow(ReasonCode.OK, record);
    };
    const guard = input.guard;
    if (guard === undefined) return insert();
    return this.db.txDecision(() => {
      const held = guard();
      return held.allowed ? insert() : (held as Decision<RepositoryRecord>);
    });
  }

  /**
   * #246 C3 — whether a bootstrap reservation holds `identity` for a project other than `projectId`.
   * A reservation's identity is bound only into the project the same reservation holds, which only
   * that run's activation registers (`ProjectRegistry.register` refuses everyone else).
   */
  private reservedForAnother(identity: string, projectId: string | null): Decision<void> {
    const reservedBy = bootstrapReservationsHolding(this.db, { repositoryIdentity: identity })
      .filter((reservation) => reservation.repositoryIdentity === identity && reservation.projectId !== projectId);
    if (reservedBy.length === 0) return allow(ReasonCode.OK, undefined);
    return deny(ReasonCode.BOOTSTRAP_APPLICATION_RESERVED, "the repository identity is reserved by a bootstrap run", {
      identity,
      projectId,
      reservedBy: reservedBy.map((reservation) => ({ runId: reservation.runId, phase: reservation.phase })),
    });
  }

  /**
   * PRD §16.3 — an unregistered local repository can be touched by a run. It gets a
   * run-scoped temporary identity and binding, and is deliberately *not* promoted to an
   * active project.
   */
  async registerTemporary(
    checkoutPath: string,
    runId: string,
  ): Promise<Decision<RepositoryRecord>> {
    const path = canonical(checkoutPath);
    const rootDecision = await toplevelOrRefusal(path);
    if (!rootDecision.allowed) return rootDecision as Decision<RepositoryRecord>;
    const root = rootDecision.value;

    const observedRemote = await remoteUrl(root);
    const identity = observedRemote
      ? normalizeRemoteIdentity(observedRemote)
      : `local:${canonical(root)}`;

    const rootPath = canonical(root);
    const existing = this.byIdentity(identity);
    const existingAtPath = this.byCheckoutPath(rootPath);
    if (existingAtPath && existingAtPath.identity !== identity) {
      return deny(
        ReasonCode.REPOSITORY_CHECKOUT_ALREADY_REGISTERED,
        "canonical checkout path is already bound to a different repository identity",
        { checkoutPath: rootPath, requestedIdentity: identity, existingIdentity: existingAtPath.identity },
      );
    }
    if (existing) return this.assertRunScope(existing.repositoryId, runId);
    // #246 C3 — a run-scoped temporary binding of an identity a bootstrap run reserved is refused.
    const reserved = this.reservedForAnother(identity, null);
    if (!reserved.allowed) return reserved as Decision<RepositoryRecord>;

    const repositoryId = newRepositoryId();
    this.db.run(
      `INSERT INTO repositories (repository_id, identity, checkout_path, trust_class,
                                 observed_remote_url, last_observed_head, last_observed_at,
                                 drift_state, registration, temporary_for_run, created_at)
       VALUES (?, ?, ?, 'OWNER_TRUSTED', ?, ?, ?, 'IN_SYNC', 'TEMPORARY', ?, ?)`,
      [
        repositoryId, identity, rootPath, observedRemote,
        await tryRevParse(root, "HEAD"), this.clock.nowIso(), runId, this.clock.nowIso(),
      ],
    );
    this.audit.record({
      kind: "REPOSITORY_TEMPORARY_BINDING",
      runId,
      evidence: { identity, checkoutPath: rootPath },
    });
    return allow(ReasonCode.OK, this.byIdentity(identity)!);
  }

  /** Accept clean default-branch descendants; all other observations retain the baseline. */
  async observe(repositoryId: string): Promise<RepositoryRecord | null> {
    const record = this.byId(repositoryId);
    if (!record) return null;
    let inspection: RepositoryInspection;
    try {
      inspection = (await this.inspect(repositoryId))!;
      const manifest = record.projectId ? this.projects.activeManifest(record.projectId) : null;
      const defaultBranch = manifest?.manifest.branchProfile.defaultBranch;
      const onDefaultBranch = defaultBranch !== undefined && inspection.branch !== null && inspection.branch === defaultBranch;
      if (defaultBranch && inspection.observedHead && !onDefaultBranch) inspection.driftState = "DRIFTED";
      if (onDefaultBranch && inspection.clean && inspection.observedHead) {
        const unchanged = inspection.observedHead === record.lastObservedHead;
        const descendant = record.registration === "REGISTERED" && !unchanged && record.lastObservedHead &&
          await mergeBase(record.checkoutPath, record.lastObservedHead, inspection.observedHead) === record.lastObservedHead;
        if (unchanged || descendant) {
          // Recheck one coherent snapshot after the awaited ancestry probe. Repeating separate
          // branch/status/HEAD probes can reproduce the same combination that never existed.
          const latest = await checkoutSnapshot(record.checkoutPath);
          if (latest.branch === defaultBranch && latest.clean && latest.head === inspection.observedHead &&
              this.byId(repositoryId)?.lastObservedHead === record.lastObservedHead &&
              this.projects.get(record.projectId!)?.activeManifestDigest === manifest?.digest) {
            if (descendant) {
              this.acknowledgeHead(repositoryId, inspection.observedHead);
              return this.byId(repositoryId);
            }
            inspection.driftState = "IN_SYNC";
          } else {
            inspection.driftState = "DRIFTED";
          }
        }
      }
    } catch {
      this.db.run(`UPDATE repositories SET last_observed_at = ?, drift_state = 'UNKNOWN' WHERE repository_id = ?`,
        [this.clock.nowIso(), repositoryId]);
      return this.byId(repositoryId);
    }

    this.db.run(
      `UPDATE repositories SET last_observed_at = ?, drift_state = ?
        WHERE repository_id = ?`,
      [inspection.observedAt, inspection.driftState, repositoryId],
    );
    return this.byId(repositoryId);
  }

  /** Doctor-safe repository read: inspect the checkout without mutating registry evidence. */
  async inspect(repositoryId: string): Promise<RepositoryInspection | null> {
    const record = this.byId(repositoryId);
    if (!record) return null;

    const { head: observedHead, branch, clean } = await checkoutSnapshot(record.checkoutPath);
    const driftState: RepositoryRecord["driftState"] =
      record.driftState === "DRIFTED"
        ? "DRIFTED"
        : observedHead === null
        ? "UNKNOWN"
        : observedHead === record.lastObservedHead && clean
          ? "IN_SYNC"
          : "DRIFTED";
    const driftCauses: RepositoryDriftCause[] = [
      ...(record.driftState === "DRIFTED" ? ["REGISTRY_RECORDED_DRIFTED" as const] : []),
      ...(observedHead === null ? ["HEAD_UNREADABLE" as const] : []),
      ...(observedHead !== null && observedHead !== record.lastObservedHead ? ["HEAD_NOT_ACCEPTED_HEAD" as const] : []),
      ...(observedHead !== null && !clean ? ["UNCOMMITTED_CHANGES" as const] : []),
    ];
    return {
      repositoryId,
      checkoutPath: record.checkoutPath,
      acceptedHead: record.lastObservedHead,
      observedHead,
      branch,
      observedAt: this.clock.nowIso(),
      clean,
      driftState,
      driftCauses,
    };
  }

  /**
   * Read-only, synchronous diagnostic view used by Doctor. A passive probe must never
   * accept a new baseline: maintenance calls `observe` to accept safe descendants.
   */
  observed(identity: string): {
    baselineHead: string | null;
    currentHead: string | null;
    drift: "CLEAN" | "DRIFTED" | "UNKNOWN";
  } {
    const record = this.byIdentity(identity);
    if (!record) {
      return { baselineHead: null, currentHead: null, drift: "UNKNOWN" };
    }

    const currentHead = gitHead(record.checkoutPath);
    const clean = currentHead !== null && gitClean(record.checkoutPath);
    const drift =
      record.driftState === "DRIFTED" ||
      currentHead === null
        ? currentHead === null ? "UNKNOWN" : "DRIFTED"
        : currentHead === record.lastObservedHead && clean
          ? "CLEAN"
          : "DRIFTED";
    return { baselineHead: record.lastObservedHead, currentHead, drift };
  }

  /** Accept the current head as the new baseline after a legitimate managed change. */
  acknowledgeHead(repositoryId: string, head: string): void {
    this.db.run(
      `UPDATE repositories SET last_observed_head = ?, last_observed_at = ?, drift_state = 'IN_SYNC'
        WHERE repository_id = ?`,
      [head, this.clock.nowIso(), repositoryId],
    );
  }

  /** Enforces the §16.3 relation wherever a repository is attached to a run. */
  assertRunScope(repositoryId: string, runId: string): Decision<RepositoryRecord> {
    const record = this.byId(repositoryId);
    if (!record) return deny(ReasonCode.NOT_FOUND, "unknown repository", { repositoryId, runId });
    if (record.registration === "TEMPORARY" && record.temporaryForRun !== runId) {
      return deny(
        ReasonCode.TEMPORARY_REPOSITORY_SCOPE_VIOLATION,
        "temporary repository binding belongs to another run",
        { repositoryId, requestedRunId: runId, temporaryForRun: record.temporaryForRun },
      );
    }
    return allow(ReasonCode.OK, record);
  }

  byId(repositoryId: string): RepositoryRecord | null {
    const row = this.db.get<RawRepository>(`SELECT * FROM repositories WHERE repository_id = ?`, [
      repositoryId,
    ]);
    return row ? hydrate(row) : null;
  }

  byIdentity(identity: string): RepositoryRecord | null {
    const row = this.db.get<RawRepository>(`SELECT * FROM repositories WHERE identity = ? AND retired_at IS NULL`, [
      identity,
    ]);
    return row ? hydrate(row) : null;
  }

  byCheckoutPath(checkoutPath: string): RepositoryRecord | null {
    const row = this.db.get<RawRepository>(`SELECT * FROM repositories WHERE checkout_path = ? AND retired_at IS NULL`, [
      canonical(checkoutPath),
    ]);
    return row ? hydrate(row) : null;
  }

  requireByIdentity(identity: string): RepositoryRecord {
    return (
      this.byIdentity(identity) ??
      fail(ReasonCode.NOT_FOUND, "unknown repository identity", { identity })
    );
  }

  byProject(projectId: string): RepositoryRecord[] {
    return this.db
      .all<RawRepository>(`SELECT * FROM repositories WHERE project_id = ? AND retired_at IS NULL ORDER BY created_at, repository_id`, [
        projectId,
      ])
      .map(hydrate);
  }

  list(): RepositoryRecord[] {
    return this.db
      .all<RawRepository>(`SELECT * FROM repositories ORDER BY created_at, repository_id`)
      .map(hydrate);
  }

  /** Longest-prefix match, so a nested checkout resolves to the innermost repository. */
  resolvePath(path: string): RepositoryRecord | null {
    const target = canonical(resolve(path));
    return (
      this.list()
        .filter((repo) => isWithin(repo.checkoutPath, target))
        .sort((a, b) => b.checkoutPath.length - a.checkoutPath.length)[0] ?? null
    );
  }
}

interface RawRepository {
  repository_id: string;
  identity: string;
  checkout_path: string;
  project_id: string | null;
  repository_role: string | null;
  trust_class: RepositoryRecord["trustClass"];
  active_manifest_digest: string | null;
  observed_remote_url: string | null;
  last_observed_head: string | null;
  last_observed_at: string | null;
  drift_state: RepositoryRecord["driftState"];
  registration: RepositoryRecord["registration"];
  temporary_for_run: string | null;
  created_at: string;
}

/** Existing bindings change only through their owning activation workflow. */
const hasBindingChange = (
  existing: RepositoryRecord,
  input: {
    projectId?: string | null;
    repositoryRole?: string;
    activeManifestDigest?: string | null;
    trustClass?: "OWNER_TRUSTED" | "UNTRUSTED";
  },
): boolean =>
  (input.projectId !== undefined && input.projectId !== existing.projectId) ||
  (input.repositoryRole !== undefined && input.repositoryRole !== existing.repositoryRole) ||
  (input.activeManifestDigest !== undefined && input.activeManifestDigest !== existing.activeManifestDigest) ||
  (input.trustClass !== undefined && input.trustClass !== existing.trustClass);

const hydrate = (row: RawRepository): RepositoryRecord => ({
  repositoryId: row.repository_id,
  identity: row.identity,
  checkoutPath: row.checkout_path,
  projectId: row.project_id,
  repositoryRole: row.repository_role,
  trustClass: row.trust_class,
  activeManifestDigest: row.active_manifest_digest,
  observedRemoteUrl: row.observed_remote_url,
  lastObservedHead: row.last_observed_head,
  lastObservedAt: row.last_observed_at,
  driftState: row.drift_state,
  registration: row.registration,
  temporaryForRun: row.temporary_for_run,
  createdAt: row.created_at,
});

const gitHead = (checkoutPath: string): string | null => {
  try {
    const head = execFileSync("git", ["-C", checkoutPath, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      // Bounded: the catch below already reads a failure as "no head", so an unbounded wait was
      // the one outcome this function had no answer for (#859).
      timeout: 10_000,
    }).trim();
    return head || null;
  } catch {
    return null;
  }
};

const gitClean = (checkoutPath: string): boolean => {
  try {
    return execFileSync("git", ["-C", checkoutPath, "status", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    }).trim().length === 0;
  } catch {
    return false;
  }
};
