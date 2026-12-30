import type { Clock } from "../core/clock.ts";
import { type Decision, allow, deny, fail } from "../core/errors.ts";
import { newProjectId } from "../core/ids.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import { type Activity, type Availability, Role } from "../domain/types.ts";

export interface ProjectRecord {
  projectId: string;
  name: string;
  activeManifestDigest: string | null;
  /** PRD §5.1 — derived from primary CTO binding presence, never stored. */
  activity: Activity;
  availability: Availability;
  suspended: boolean;
  buzzAddress: string | null;
  retiredAt: string | null;
  supersedesProjectId: string | null;
  createdAt: string;
}

/**
 * PRD §9.1 — a project record carries identity and an activation reference. It is not
 * a copy of the manifest: the portable contract lives in `manifests`, addressed by its
 * canonical digest, and the project points at whichever digest is currently active.
 */
export class ProjectRegistry {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly audit: AuditLog,
  ) {}

  /** Read-only preflight, repeated under registration's write transaction to close competing claims. */
  validatePredecessor(projectId: string, supersedesProjectId: string | undefined): Decision<void> {
    if (supersedesProjectId === undefined) return allow(ReasonCode.OK, undefined);
    const evidence = { projectId, supersedesProjectId };
    if (supersedesProjectId === projectId) {
      return deny(ReasonCode.PROJECT_PREDECESSOR_SELF, "a project cannot supersede itself", evidence);
    }
    const predecessor = this.get(supersedesProjectId);
    if (!predecessor) {
      return deny(ReasonCode.PROJECT_PREDECESSOR_NOT_FOUND, "the named predecessor is not registered", evidence);
    }
    if (predecessor.retiredAt === null) {
      return deny(ReasonCode.PROJECT_PREDECESSOR_NOT_RETIRED, "the named predecessor is not retired", evidence);
    }
    const claimant = this.db.get<{ project_id: string }>(
      `SELECT project_id FROM projects WHERE supersedes_project_id = ? AND project_id <> ? ORDER BY project_id LIMIT 1`,
      [supersedesProjectId, projectId],
    );
    if (claimant) {
      return deny(ReasonCode.PROJECT_PREDECESSOR_ALREADY_SUPERSEDED, "another project already claims the predecessor", { ...evidence, claimedBy: claimant.project_id });
    }
    const existing = this.get(projectId);
    if (existing && existing.supersedesProjectId !== supersedesProjectId) {
      return deny(ReasonCode.PROJECT_PREDECESSOR_LINK_CONFLICT, "an existing project's predecessor link cannot be overwritten", evidence);
    }
    return allow(ReasonCode.OK, undefined);
  }

  register(input: {
    name: string;
    projectId?: string;
    supersedesProjectId?: string;
  }): Decision<ProjectRecord> {
    // Keep the legacy path unchanged; explicit claims validate and register under one write lock.
    return input.supersedesProjectId === undefined
      ? this.registerProject(input)
      : this.db.txDecision(() => this.registerProject(input));
  }

  private registerProject(input: {
    name: string;
    projectId?: string;
    supersedesProjectId?: string;
  }): Decision<ProjectRecord> {
    const projectId = input.projectId ?? newProjectId();
    const predecessorCheck = this.validatePredecessor(projectId, input.supersedesProjectId);
    if (!predecessorCheck.allowed) return predecessorCheck;
    const existing = this.get(projectId);
    if (existing) {
      // The explicit link was revalidated under the write lock, excluding this row as a claimant.
      // A retry returns the original registration without auditing it again.
      if (input.supersedesProjectId !== undefined) {
        return allow(ReasonCode.OK, existing);
      }
      return deny(ReasonCode.CONFLICT, "project already registered", { projectId });
    }
    this.db.run(
      `INSERT INTO projects (project_id, name, active_manifest_digest, created_at, supersedes_project_id) VALUES (?, ?, ?, ?, ?)`,
      [projectId, input.name, null, this.clock.nowIso(), input.supersedesProjectId ?? null],
    );
    this.audit.record({
      kind: "PROJECT_REGISTERED",
      projectId,
      evidence: { name: input.name, activeManifestDigest: null },
    });
    return allow(ReasonCode.OK, this.get(projectId)!);
  }

  get(projectId: string): ProjectRecord | null {
    const row = this.db.get<RawProject>(`SELECT * FROM projects WHERE project_id = ?`, [projectId]);
    return row ? this.hydrate(row) : null;
  }

  require(projectId: string): ProjectRecord {
    return this.get(projectId) ?? fail(ReasonCode.NOT_FOUND, "unknown project", { projectId });
  }

  list(): ProjectRecord[] {
    return this.db
      .all<RawProject>(`SELECT * FROM projects ORDER BY created_at, project_id`)
      .map((row) => this.hydrate(row));
  }

  setAvailability(projectId: string, availability: Availability, reason: string): void {
    this.db.run(`UPDATE projects SET availability = ? WHERE project_id = ?`, [
      availability,
      projectId,
    ]);
    this.audit.record({
      kind: "PROJECT_AVAILABILITY",
      projectId,
      evidence: { availability, reason },
    });
  }

  setSuspended(
    projectId: string,
    suspended: boolean,
    ownerApproved: boolean,
    approval?: { approvedBy: string; source: "agentcpd-state" },
  ): Decision<void> {
    if (!suspended && this.get(projectId)?.retiredAt) return deny(ReasonCode.CONFLICT,"retired project cannot resume",{projectId});
    if (suspended && !ownerApproved) {
      // §10.4 — a capacity-driven project suspend is an owner gate, not a CEO call.
      return deny(
        ReasonCode.HUMAN_GATE_REQUIRED,
        "project suspend requires owner approval",
        { projectId },
      );
    }
    this.db.run(`UPDATE projects SET suspended = ? WHERE project_id = ?`, [
      suspended ? 1 : 0,
      projectId,
    ]);
    this.audit.record({
      kind: suspended ? "PROJECT_SUSPENDED" : "PROJECT_RESUMED",
      projectId,
      evidence: { ownerApproved, ...approval },
    });
    return allow(ReasonCode.OK, undefined);
  }

  private hydrate(row: RawProject): ProjectRecord {
    const bound = this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM assignments
        WHERE project_id = ? AND role = ? AND status = 'ACTIVE'`,
      [row.project_id, Role.PRIMARY_CTO],
    );
    return {
      projectId: row.project_id,
      name: row.name,
      activeManifestDigest: row.active_manifest_digest,
      activity: (bound?.n ?? 0) > 0 ? "ACTIVE" : "INACTIVE",
      availability: row.availability,
      suspended: row.suspended === 1,
      buzzAddress: row.buzz_address,
      retiredAt: row.retired_at,
      supersedesProjectId: row.supersedes_project_id,
      createdAt: row.created_at,
    };
  }
}

interface RawProject {
  buzz_address: string | null;
  retired_at: string | null;
  supersedes_project_id: string | null;
  project_id: string;
  name: string;
  active_manifest_digest: string | null;
  availability: Availability;
  suspended: number;
  created_at: string;
}
