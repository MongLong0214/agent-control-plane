import Database from "better-sqlite3";
import { existsSync, fstatSync, lstatSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { acpError, fail, isAcpError, type Decision } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { backgroundWorkCancelled } from "../core/background-work.ts";
import {
  isIngressClaimAuthority,
  isIngressDeleteAuthority,
  type IngressClaimAuthority,
  type IngressDeleteAuthority,
} from "../ingress/ingress-guard.ts";
import { SingleInstanceLock } from "../daemon/single-instance.ts";
import {
  type PeerMessageCarryAuthority,
  type PeerMessageSuccession,
  peerMessageCarrySuccessionOf,
} from "../registry/canonical-self-claim.ts";
import { digestOf } from "../core/digest.ts";
import {
  type PeerMessageNoticeAuthority,
  type PeerMessageNoticeDeliveryAuthority,
  type PeerMessageNoticeDeliveryEntry,
  type PeerMessageNoticeEntry,
  peerMessageNoticeDeliveryEntryOf,
  peerMessageNoticeEntryOf,
} from "../outbox/outbox.ts";
import {
  type WorkerProcessAuthority,
  type WorkerProcessIdentity,
  workerProcessRecordOf,
  workerProcessReleaseOf,
} from "../run/worker-turn.ts";
import {
  DEFAULT_BACKUP_RETENTION,
  assertIntegrity,
  backupDatabase,
  backupOpenDatabaseSync,
  nextBackupPath,
  pruneAutomaticBackups,
  restoreMigrationBackup,
  type DatabaseBackup,
} from "./backup.ts";
import {
  SCHEMA_VERSION as CURRENT_SCHEMA_VERSION,
  assertLoadBearingInvariants,
  assertMigrationLedgerAt,
  assertMigrationPreflight,
  assertReceiptsAreThisBuilds,
  bootstrapChecksum,
  installMigrationLedger,
  migrationChainFrom,
  schemaDdl,
  type SchemaMigration,
} from "./migrations.ts";
import {
  assertMigrationApproved,
  migrationPlanFrom,
  readMigrationApproval,
  retireMigrationApproval,
  retireStaleMigrationApproval,
  type ApprovalRetirement,
  type MigrationApproval,
} from "./migration-approval.ts";
import {
  assertPrivateDatabaseFiles,
  ensurePrivateDirectory,
  finalizeNewPrivateDatabaseFiles,
} from "./state-preflight.ts";
import { FdVfsControl, withBoundDescriptor } from "./fd-vfs.ts";
import { isSameTarget, targetIdentityOf, type TargetIdentity } from "./target-identity.ts";

export type SqliteDatabase = Database.Database;

/** Diagnostics deliberately expose neither a SQL executor nor function registration. */
export interface DatabaseDiagnostics {
  readonly name: string;
  pragma(source: string, options?: Database.PragmaOptions): unknown;
}

const USER_VERSION_PRAGMA = /^\s*user_version(?:\s*=\s*\d+)?\s*;?\s*$/i;
const TABLE_INFO_PRAGMA = /^\s*PRAGMA\s+(?:main\.)?table_info\s*\([^)]*\)\s*;?\s*$/i;

/**
 * The digest of a stored ingress payload as admission digested it (`digestOf` over the parsed
 * JSON), or null when there is no payload or it does not parse. Read by the carry record's insert
 * trigger (ACP-RESTART-02), so it never throws into SQLite.
 */
const admittedPayloadDigest = (payloadJson: unknown): string | null => {
  if (typeof payloadJson !== "string") return null;
  try {
    return digestOf(JSON.parse(payloadJson) as unknown);
  } catch {
    return null;
  }
};

const firstSqlVerb = (sql: string): string =>
  sql
    .replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/, "")
    .match(/^([A-Za-z]+)/)?.[1]?.toUpperCase() ?? "";

// The Db facade has no schema-administration use at runtime. Keeping only data statements
// here means a handler that receives it cannot remove the triggers that enforce authority.
const assertDataMutation = (sql: string): void => {
  if (["INSERT", "UPDATE", "DELETE", "REPLACE", "WITH"].includes(firstSqlVerb(sql))) return;
  fail(ReasonCode.INVALID_ARGUMENT, "database mutations must be data statements", {});
};

// Schema introspection keeps compatibility checks from depending on an engine-private handle;
// every other PRAGMA remains unavailable here because a setter changes connection authority.
const assertReadQuery = (sql: string): void => {
  if (["SELECT", "WITH", "EXPLAIN"].includes(firstSqlVerb(sql)) || TABLE_INFO_PRAGMA.test(sql)) return;
  fail(ReasonCode.INVALID_ARGUMENT, "database reads must be queries", {});
};

/** Version of the shape in schema.sql plus its ordered migration registry. */
export const SCHEMA_VERSION = CURRENT_SCHEMA_VERSION;

export interface DbOpenOptions {
  /** Number of generated manual/pre-migration backups retained beside the database. */
  backupRetention?: number;
  /** Keep SQLite's transient query state off environment-selected filesystem paths. */
  temporaryStorage?: "MEMORY";
  /**
   * A migration lock this caller already holds over the same directory.
   *
   * Not a boolean. `migrationLockHeld?: true` would be a claim any caller could make while holding
   * nothing; the lock itself can only be obtained by acquiring it, and `held()` is true only for
   * the instance whose descriptor is open. Supplied so a command that must take the lock *before*
   * it opens anything does not then contend with this class taking the same lock again — a second
   * acquisition contends for the lock through SQLite's busy wait, as configured by `LOCK_WAIT_MS`
   * in `single-instance.ts`, and while the caller still holds it is then refused with the caller's
   * own pid.
   */
  migrationLock?: SingleInstanceLock;
  /** Test-only fault injection that proves a committed migration is restored from its backup. */
  afterMigration?: (migration: SchemaMigration) => void;
  /**
   * Test-only scheduling seam at the one point a migration race is decidable: after this open
   * has read the on-disk version and validated its approval, and before it acquires
   * exclusivity (#747).
   *
   * `SingleInstanceLock.acquire` contends only through SQLite's configured busy wait and then
   * denies; it does not queue behind a holder. So the interleaving that the re-read below exists
   * for is not reliably produced by starting two processes and hoping — the second one has to
   * take the lock *after* the first released, still holding a version it read before the first
   * committed, and it does so only when that release falls inside its busy wait. This seam
   * schedules that window; it does not simulate it. What runs inside it is a real second process
   * taking the real lock and running the real chain.
   */
  beforeMigrationExclusivity?: () => void;
  /**
   * An approval delivered in-process rather than through the state directory's approval file
   * (#738). Held to the identical checks, so this is a second way to hand over an approval and
   * not a way past one. Omitting it does not permit a migration: it means the only approval
   * this open will consider is the one on disk.
   */
  migrationApproval?: MigrationApproval;
  /**
   * The integrity pragma this open runs; the full `integrity_check` (`assertIntegrity`) when absent, as every open in
   * production takes it, the daemon start's included. `quick_check` reads every page and b-tree but skips the
   * index-to-table comparison; an open that takes it leaves `integrityVerified` false until `markIntegrityVerified`.
   */
  integrityCheck?: "integrity_check" | "quick_check";
}
const EVIDENCE_WRITE_MINT: unique symbol = Symbol("evidence-write-mint");
const TURN_MATERIALIZATION_MINT: unique symbol = Symbol("turn-materialization-mint");
const RUN_STATE_TRANSITION_MINT: unique symbol = Symbol("run-state-transition-mint");

/** Issuance follows the file rather than a connection, so a second Db cannot remint authority. */
const ISSUED_EVIDENCE_WRITE_PORTS = new Set<string>();
const ISSUED_TURN_MATERIALIZATION_AUTHORITIES = new Set<string>();
const ISSUED_RUN_STATE_TRANSITION_AUTHORITIES = new Set<string>();

/**
 * Opaque authority to enter the evidence-write marker. The token never crosses the
 * ArtifactStore boundary: a producer capability carries it in a module-private WeakMap.
 */
class EvidenceWritePortToken {
  readonly #minted = true;
  readonly #db: Db;

  constructor(mint: symbol, db: Db) {
    this.#db = db;
    if (mint !== EVIDENCE_WRITE_MINT) {
      fail(
        ReasonCode.COMPLETION_AUTHORITY_DENIED,
        "an evidence-write port cannot be constructed outside its issuer",
        {},
      );
    }
  }

  static belongsTo(value: unknown, db: Db): value is EvidenceWritePort {
    if (typeof value !== "object" || value === null || !(#minted in value)) return false;
    return value.#db === db;
  }
}

export type EvidenceWritePort = EvidenceWritePortToken;

/**
 * Opaque authority held by the turn coordinator, and issued once per database.
 *
 * Without it `materializeTurn` was a public method taking an arbitrary closure and an arbitrary
 * tuple, so anything holding a `Db` could raise the marker for whatever it wanted to write. The
 * trigger then stopped only a caller who wrote settlement columns *without* wrapping the write —
 * which is to say it stopped a mistake and not an untrusted writer. The schema comment claiming
 * it was "in the same shape as the run-state and evidence guards" was describing this class
 * before it existed.
 */
class TurnMaterializationAuthorityToken {
  readonly #minted = true;
  readonly #db: Db;

  constructor(mint: symbol, db: Db) {
    this.#db = db;
    if (mint !== TURN_MATERIALIZATION_MINT) {
      fail(
        ReasonCode.COMPLETION_AUTHORITY_DENIED,
        "a turn-materialization authority cannot be constructed outside its issuer",
        {},
      );
    }
  }

  static belongsTo(value: unknown, db: Db): value is TurnMaterializationAuthority {
    if (typeof value !== "object" || value === null || !(#minted in value)) return false;
    return value.#db === db;
  }
}

export type TurnMaterializationAuthority = TurnMaterializationAuthorityToken;

/**
 * Opaque authority held by the run engine. It turns on the connection-local marker only
 * while the one transition operation records its proof, enqueues its envelope, and updates.
 */
class RunStateTransitionAuthorityToken {
  readonly #minted = true;
  readonly #db: Db;

  constructor(mint: symbol, db: Db) {
    this.#db = db;
    if (mint !== RUN_STATE_TRANSITION_MINT) {
      fail(
        ReasonCode.RUN_STATE_TRANSITION_AUTHORITY_DENIED,
        "a run-state transition authority cannot be constructed outside its issuer",
        {},
      );
    }
  }

  static belongsTo(value: unknown, db: Db): value is RunStateTransitionAuthority {
    if (typeof value !== "object" || value === null || !(#minted in value)) return false;
    return value.#db === db;
  }
}

export type RunStateTransitionAuthority = RunStateTransitionAuthorityToken;

export interface EvidenceArtifactInsert {
  artifactId: string;
  runId: string;
  kind: string;
  digest: string;
  candidateSnapshotDigest: string | null;
  contentJson: string;
  producedBy: string;
  createdAt: string;
}

/** The first two admissions must succeed before the marker can cover the state update. */
export interface RunStateTransitionWork<T> {
  /** The only row and target state for which this operation may raise the marker. */
  runId: string;
  toState: string;
  /**
   * Records the evidence for this transition, and answers whether that worked.
   *
   * The value is `unknown` because this seam cares only about the decision. `AuditLog.record`
   * answers with the row's real identity for callers that need to cite it; a caller that only
   * needs "did it land" should not be forced to name a type it will discard.
   */
  recordTransitionEvidence(): Decision<unknown>;
  enqueueTransitionEnvelope(): Decision<unknown>;
  updateState(): T;
}

/**
 * SQLite handle plus the transaction discipline required by PRD §30.3.
 *
 * Every section listed there — binding failover, run owner takeover, gate publish
 * record, merge receipt, claim acquire/release, state transition + outbox enqueue —
 * goes through `tx()`, which uses BEGIN IMMEDIATE so two writers cannot interleave
 * a read-then-write race.
 */
export class Db {
  readonly #raw: SqliteDatabase;
  /** Limited compatibility surface for diagnostics; authority must never receive the handle. */
  readonly raw: DatabaseDiagnostics;
  #depth = 0;
  #afterCommit: Array<() => void> = [];
  #poisoned = false;
  #evidenceWriteMarkerDepth = 0;
  #schemaMigrationMarkerDepth = 0;
  #runStateTransitionMarkers: Array<{ runId: string; toState: string }> = [];
  /**
   * The turn whose settlement columns may move, and the exact tuple they may move to.
   *
   * Bound to both, not just to the turn: a marker that authorised "any update to this row" would
   * let the materializer's own transaction be the cover for a different write. What the ledger
   * has to be able to say is that a settlement came from an observation, and the tuple is the
   * part of that claim a trigger can check.
   */
  #turnMaterializationMarkers: Array<{ turnRequestId: string }> = [];
  #ingressClaimMarkers: Array<{ channel: string; nonce: string; claimJson: string }> = [];
  #ingressDeleteMarkers: Array<{ channel: string }> = [];
  /** The one succession a peer-message carry may record, while the self-claim's carry writes. */
  #peerMessageCarryMarkers: PeerMessageSuccession[] = [];
  /** The one refusal-notice entry the outbox may write, while it writes it (ACP-RESTART-04). */
  #peerMessageNoticeMarkers: PeerMessageNoticeEntry[] = [];
  /** The one worker process the runner's provider reported at spawn, while it records it (#1070). */
  #workerProcessRecordMarkers: WorkerProcessIdentity[] = [];
  /** The one worker process the runner has confirmed gone, while it records the release (#1070). */
  #workerProcessReleaseMarkers: WorkerProcessIdentity[] = [];
  /** The one notice-delivery entry the outbox may write, while it writes it (acp-daemon-notice/v1). */
  #peerMessageNoticeDeliveryMarkers: PeerMessageNoticeDeliveryEntry[] = [];

  /**
   * The file this connection opened. Capability issuance is keyed by it: two `Db` objects
   * over the same file are the same resource, and keying by instance let a second one mint
   * a fresh set of evidence writers for rows the composition root already owned (#352).
   */
  readonly file: string;
  /** What the once-per-database capabilities are keyed by: the file itself, not a name for it. */
  readonly identity: string;
  /** The connection's observed SQLite temporary-storage policy. */
  readonly temporaryStorage: "DEFAULT" | "FILE" | "MEMORY";
  /**
   * Whether this database's full `integrity_check` has passed: at this open, or, for an open that took only
   * `quick_check` (the daemon start's), once `markIntegrityVerified` records the full check that followed it. Until
   * then an index may be corrupt where quick_check does not look, so a read that a unique index decides is taken from
   * the table itself (`Outbox.byIdempotencyKey`).
   */
  #integrityVerified = true;
  /**
   * The approval this open spent, or null when it did not migrate. Read by the composition
   * root so a migration that happened lands in the audit trail with the name of whoever
   * approved it, rather than only in the schema ledger (#738).
   */
  appliedMigrationApproval: MigrationApproval | null = null;
  /**
   * Whether the spent approval was filed away, and why not when it was not. A failed rename is
   * reported rather than thrown, so a committed migration is never reported as a failed start.
   */
  migrationApprovalRetirement: ApprovalRetirement | null = null;
  /** The repair applied to an approval that outlived its own migration, when one was found. */
  staleMigrationApprovalRetirement: ApprovalRetirement | null = null;
  /** The identity the pathname had when this connection opened it; null for `:memory:`. */
  readonly #openedTarget: TargetIdentity | null;

  constructor(filename: string, private readonly options: DbOpenOptions = {}) {
    const persistent = filename !== ":memory:";
    const databaseExisted = persistent && existsSync(filename);
    if (persistent) {
      ensurePrivateDirectory(dirname(filename));
      if (databaseExisted) assertPrivateDatabaseFiles(filename);
    }
    this.#raw = new Database(filename);
    let temporaryStorage: typeof this.temporaryStorage;
    try {
      if (this.options.temporaryStorage === "MEMORY") {
        this.#raw.pragma("temp_store = MEMORY");
      }
      const observed = Number(this.#raw.pragma("temp_store", { simple: true }));
      temporaryStorage = observed === 2 ? "MEMORY" : observed === 1 ? "FILE" : "DEFAULT";
      if (this.options.temporaryStorage === "MEMORY" && temporaryStorage !== "MEMORY") {
        fail(
          ReasonCode.INTERNAL_ERROR,
          "SQLite did not establish the requested in-memory temporary storage",
          { observed, temporaryStorage },
        );
      }
    } catch (error) {
      this.#raw.close();
      throw error;
    }
    this.temporaryStorage = temporaryStorage;
    if (persistent) finalizeNewPrivateDatabaseFiles(filename, databaseExisted);
    // `resolve()` only removes lexical path segments. It leaves a symlink alias distinct,
    // which would let two connections to one SQLite file receive separate capabilities.
    // Resolve after SQLite creates the file so the issuance key names the actual file.
    this.file = filename === ":memory:" ? `:memory:${Math.random()}` : realpathSync(filename);
    // `realpath` collapses symlinks and leaves hard links alone: two names for one inode resolve
    // to two different strings, and a capability keyed by the string then issues twice for one
    // database. Measured — an owner claimed through the real path and a second handle claimed
    // through a hard link, both live. The identity of a file is its (device, inode); the path is
    // a way to reach it, and this comment used to say realpath was enough.
    this.identity =
      filename === ":memory:"
        ? this.file
        : ((): string => {
            const stat = statSync(this.file);
            return `${stat.dev}:${stat.ino}`;
          })();
    // What the pathname resolved to at the moment this connection opened it (#747).
    //
    // `this.identity` answers "which resource is this" for capability issuance. This answers a
    // different question that only matters later: does the name still lead to the file this
    // handle holds. They are computed together and diverge only if something replaces the file
    // between them, which is itself the condition worth refusing on.
    this.#openedTarget = persistent ? targetIdentityOf(this.file) : null;
    this.#raw.pragma("foreign_keys = ON");
    this.#raw.pragma("busy_timeout = 10000");
    // SQLite performs REPLACE's implicit delete *without* firing DELETE triggers unless this is
    // on. Every no-delete guard in this schema — the audit trail, the artifacts, the receipts,
    // the canonical turn ledger — was therefore bypassable by writing REPLACE instead of UPDATE,
    // and `INSERT OR REPLACE` passed the statement check because its first verb is INSERT.
    // Measured on a review head: a settled COMPLETED turn was replaced with an ABORTED one, its
    // completed observation replaced, its source kept, and the retry then admitted.
    this.#raw.pragma("recursive_triggers = ON");
    if (filename !== ":memory:") {
      this.#raw.pragma("journal_mode = WAL");
      this.#raw.pragma("synchronous = FULL");
      finalizeNewPrivateDatabaseFiles(filename, databaseExisted);
    }
    // These functions are connection-local markers, not caller-supplied values. A raw SQL
    // caller can invoke them but cannot make either return true outside the owning operation.
    this.#raw.function("acp_evidence_write_authorized", () =>
      this.#evidenceWriteMarkerDepth > 0 ? 1 : 0,
    );
    this.#raw.function("acp_run_state_transition_authorized", (runId: unknown, toState: unknown) => {
      const marker = this.#runStateTransitionMarkers[this.#runStateTransitionMarkers.length - 1];
      return marker && marker.runId === runId && marker.toState === toState ? 1 : 0;
    });
    this.#raw.function("acp_turn_materialization_authorized", (turnRequestId: unknown) => {
      const marker = this.#turnMaterializationMarkers[this.#turnMaterializationMarkers.length - 1];
      return marker && marker.turnRequestId === turnRequestId ? 1 : 0;
    });
    this.#raw.function("acp_ingress_claim_authorized", (channel: unknown, nonce: unknown, claimJson: unknown) => {
      const marker = this.#ingressClaimMarkers[this.#ingressClaimMarkers.length - 1];
      return marker && marker.channel === channel && marker.nonce === nonce && marker.claimJson === claimJson ? 1 : 0;
    });
    this.#raw.function("acp_ingress_delete_authorized", (channel: unknown) => {
      const marker = this.#ingressDeleteMarkers[this.#ingressDeleteMarkers.length - 1];
      return marker?.channel === channel ? 1 : 0;
    });
    this.#raw.function("acp_schema_migration_authorized", () =>
      this.#schemaMigrationMarkerDepth > 0 ? 1 : 0,
    );
    // ACP-PEER-SUCCESSION-01: a carry record is accepted only for the exact succession the marker
    // names, and a CARRIED one only when that succession was proven continuous.
    this.#raw.function("acp_peer_message_carry_authorized", (
      outcome: unknown, roleKey: unknown,
      fromSessionId: unknown, fromSessionIncarnation: unknown, fromGeneration: unknown, fromAssignmentId: unknown,
      toSessionId: unknown, toSessionIncarnation: unknown, toGeneration: unknown, toAssignmentId: unknown,
      actorId: unknown, conversationUuid: unknown, buzzActorId: unknown, recoveryAuditEventId: unknown,
      sourcePayloadDigest: unknown, admittedPayloadJson: unknown,
    ) => {
      const marker = this.#peerMessageCarryMarkers[this.#peerMessageCarryMarkers.length - 1];
      // ACP-RESTART-02: the digest a record states is the digest of the admitted row its key names
      // at the moment it is written — the trigger hands that row over — and a CARRIED record must
      // state one. Never the outbox pointer's, which any statement can rewrite.
      const digestHolds = sourcePayloadDigest === null
        ? outcome === "REFUSED"
        : typeof sourcePayloadDigest === "string" &&
          admittedPayloadDigest(admittedPayloadJson) === sourcePayloadDigest;
      return marker && digestHolds &&
        (outcome === "REFUSED" || (outcome === "CARRIED" && marker.proven)) &&
        marker.roleKey === roleKey &&
        marker.fromSessionId === fromSessionId &&
        marker.fromSessionIncarnation === fromSessionIncarnation &&
        marker.fromGeneration === fromGeneration &&
        marker.fromAssignmentId === fromAssignmentId &&
        marker.toSessionId === toSessionId &&
        marker.toSessionIncarnation === toSessionIncarnation &&
        marker.toGeneration === toGeneration &&
        marker.toAssignmentId === toAssignmentId &&
        marker.actorId === actorId &&
        marker.conversationUuid === conversationUuid &&
        marker.buzzActorId === buzzActorId &&
        marker.recoveryAuditEventId === recoveryAuditEventId
        ? 1
        : 0;
    });
    // ACP-RESTART-04: a refusal-notice entry is accepted only while the outbox holds the marker for
    // exactly this entry, every column of it.
    this.#raw.function("acp_peer_message_notice_authorized", (
      messageId: unknown, entry: unknown, roleKey: unknown, reason: unknown, sender: unknown,
      sourceChannel: unknown, sourceNonce: unknown, bindingGeneration: unknown, sessionId: unknown,
      sessionIncarnation: unknown,
    ) => {
      const marker = this.#peerMessageNoticeMarkers[this.#peerMessageNoticeMarkers.length - 1];
      return marker &&
        marker.messageId === messageId &&
        marker.entry === entry &&
        marker.roleKey === roleKey &&
        marker.reason === reason &&
        marker.sender === sender &&
        marker.sourceChannel === sourceChannel &&
        marker.sourceNonce === sourceNonce &&
        marker.bindingGeneration === bindingGeneration &&
        marker.sessionId === sessionId &&
        marker.sessionIncarnation === sessionIncarnation
        ? 1
        : 0;
    });
    // #1070 ACP-WORKER-03: a worker process is recorded only for the exact execution, pid and OS start
    // time the runner's provider reported at spawn, and released only for the exact one the runner has
    // just confirmed gone.
    this.#raw.function("acp_worker_process_record_authorized", (
      executionId: unknown, pid: unknown, startedAt: unknown,
    ) => {
      const marker = this.#workerProcessRecordMarkers[this.#workerProcessRecordMarkers.length - 1];
      return marker &&
        marker.executionId === executionId &&
        marker.pid === pid &&
        marker.startedAt === startedAt
        ? 1
        : 0;
    });
    this.#raw.function("acp_worker_process_release_authorized", (
      executionId: unknown, pid: unknown, startedAt: unknown,
    ) => {
      const marker = this.#workerProcessReleaseMarkers[this.#workerProcessReleaseMarkers.length - 1];
      return marker &&
        marker.executionId === executionId &&
        marker.pid === pid &&
        marker.startedAt === startedAt
        ? 1
        : 0;
    });
    // acp-daemon-notice/v1: a delivery entry is accepted only while the outbox holds the marker for
    // exactly this entry — its notice id, kind, digest, receipt and failure category.
    this.#raw.function("acp_peer_message_notice_delivery_authorized", (
      eventId: unknown, entry: unknown, payloadDigest: unknown, receiptId: unknown, failure: unknown,
    ) => {
      const marker = this.#peerMessageNoticeDeliveryMarkers[this.#peerMessageNoticeDeliveryMarkers.length - 1];
      return marker &&
        marker.eventId === eventId &&
        marker.entry === entry &&
        marker.payloadDigest === payloadDigest &&
        marker.receiptId === receiptId &&
        marker.failure === failure
        ? 1
        : 0;
    });
    this.raw = Object.freeze({
      name: this.#raw.name,
      pragma: (source: string, options?: Database.PragmaOptions): unknown => {
        if (!USER_VERSION_PRAGMA.test(source)) {
          fail(ReasonCode.INVALID_ARGUMENT, "only the schema-version pragma is available for diagnostics", {});
        }
        return this.#raw.pragma(source, options);
      },
    });
    if (persistent) {
      const pragma = this.options.integrityCheck ?? "integrity_check";
      if (pragma === "integrity_check") {
        assertIntegrity(this.#raw, this.file);
      } else {
        const result = this.#raw.pragma(pragma, { simple: true });
        if (result !== "ok") fail(ReasonCode.INTERNAL_ERROR, "SQLite integrity check failed", { path: this.file, integrityCheck: result, pragma });
      }
      this.#integrityVerified = pragma === "integrity_check";
    }
    this.applySchema(filename);
  }

  get integrityVerified(): boolean {
    return this.#integrityVerified;
  }

  /** The full `integrity_check` this open deferred has passed on this database (`Daemon`'s background check). */
  markIntegrityVerified(): void {
    this.#integrityVerified = true;
  }

  /**
   * Applies a fresh schema or an explicit ordered migration chain. A current-version
   * database is inspected, never repaired in place: missing triggers are corruption, not
   * an invitation to silently trust the file after CREATE IF NOT EXISTS happens to pass.
   */
  private applySchema(filename: string): void {
    const version = Number(this.#raw.pragma("user_version", { simple: true }));
    const alreadyPopulated =
      this.#raw
        .prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'runs'`)
        .get() as { n: number };

    if (version > SCHEMA_VERSION) {
      throw acpError(
        ReasonCode.INTERNAL_ERROR,
        "database schema is newer than this build",
        { expected: SCHEMA_VERSION, found: version },
      );
    }
    if (version === 0 && alreadyPopulated.n > 0) {
      throw acpError(
        ReasonCode.INTERNAL_ERROR,
        "database predates schema versioning; its constraints cannot be verified",
        { expected: SCHEMA_VERSION, found: version, action: "recreate or migrate the database" },
      );
    }
    if (version === 0) {
      this.bootstrapFreshSchema();
      return;
    }
    if (version === SCHEMA_VERSION) {
      assertLoadBearingInvariants(this.#raw, {
        includeMigrationLedger: true,
        includeBaselineLedger: true,
        includeTelegramOwnerPrompts: true,
      });
      assertMigrationLedgerAt(this.#raw, version);
      // SEC-OD1 (FIX-SEC-R3, R1-01) — a receipt another step wrote, such as the candidate v47's, is
      // refused at an open as well as at an upgrade, read-only and before anything is written.
      this.refuseUnchanged(() => assertReceiptsAreThisBuilds(this.#raw));
      // #747, the repair half of the retirement contract. This branch is also the proof that a
      // spent approval is inert: it returns without ever consulting one, so an approval left on
      // disk by a failed rename authorises nothing. Filing it away here is what keeps the state
      // directory from showing a permission that is no longer one.
      if (filename !== ":memory:") {
        this.staleMigrationApprovalRetirement = retireStaleMigrationApproval(this.file);
      }
      return;
    }
    // #738 — the enforcement site, and the reason it is *here* rather than in the daemon's
    // startup sequence: `ControlPlane`'s constructor opens the database, so by the time
    // `Daemon.start()` runs the migration has already happened. A gate in the startup sequence
    // would name the hazard at a point the mutation never traverses. This line is the last
    // point that can still refuse, and it is upstream of every caller — daemon, CLI, script —
    // because they all arrive through this constructor.
    //
    // A fresh database (version 0) and a database already at this build's version both
    // returned above, so nothing that does not migrate reaches this.
    const approval = assertMigrationApproved(
      this.file,
      targetIdentityOf(this.file),
      migrationPlanFrom(version),
      this.options.migrationApproval ?? null,
    );
    // #747 — the exclusivity a migration needs, acquired by the migration.
    //
    // The gate lives here because `ControlPlane`'s constructor opens the database before
    // `Daemon.start()` runs; that is also why the daemon's single-instance lock is acquired
    // *after* the point where the schema would already have changed. A second process could
    // therefore rewrite the schema under a daemon that was holding the database, and only learn
    // about the contention afterwards. The approval CLI's liveness pre-check does not close
    // that ordering: it is a snapshot taken minutes earlier.
    //
    // So the migration takes the same lock the daemon takes, for exactly as long as it is
    // migrating, and releases it before returning. `Daemon.start()` then acquires it normally.
    // This is not a daemon-specific rule bolted onto a shared constructor — a schema migration
    // is an exclusive operation whoever performs it, so the CLI and the verification scripts
    // that reach this same line take it too, on their own state directory, where it is
    // uncontended. An open that does not migrate never touches the lock.
    this.options.beforeMigrationExclusivity?.();
    this.withMigrationExclusivity(() => {
      // #747 — re-resolve the *pathname* under the lock, from the filesystem, not from the
      // open handle.
      //
      // The version re-read below asks the *handle*, and a handle survives its own name. Replace
      // the file at this path with another database at the same version and `this.#raw` still
      // refers to the unlinked original, so the version reads 11 and that check passes — the
      // guard meant to close the window is exactly what makes this instance invisible.
      //
      // Measured on the head before this line existed, with a v11 replacement swapped in at the
      // pathname: the file *at the pathname* — the replacement, which no approval ever named —
      // came out at version 34 carrying its own rows, the approved inode stayed at 11, and the
      // approval was consumed. So it is not merely split brain. The approval was spent, no
      // approved database was migrated, and a database nobody approved was. WAL and shared-memory
      // sidecars are named by path rather than by the open file, which is the plausible route,
      // but the end state is the finding and does not depend on that explanation.
      //
      // One condition, two questions, because either alone leaves a hole the other covers and a
      // check nothing can falsify is not a check:
      //
      //   - Is the file at this path still the one the approval names? The approval is a
      //     capability over one target and it was matched outside the lock, where the answer
      //     could still change.
      //   - Does the name still lead to the file this connection opened? If not, the handle is a
      //     handle to an orphan. The caller asked to open a *path*; migrating an inode the path
      //     no longer names is not what it asked for, however valid the approval was a moment
      //     ago. **The handle is suspect the instant the pathname moves off it**, and that is
      //     why this refuses rather than trusting the approval it already matched.
      //
      // The second is not implied by the first: a swap away and back between the approval check
      // and this line leaves the path equal to what was approved while the handle holds neither.
      //
      // Refusing costs nothing that has to be recovered: no DDL has run, and the retirement
      // below is not reached, so the approval stays exactly as spendable as it was.
      const underLock = targetIdentityOf(this.file);
      if (
        !isSameTarget(underLock, approval.target) ||
        (this.#openedTarget !== null && !isSameTarget(underLock, this.#openedTarget))
      ) {
        throw acpError(
          ReasonCode.CONFLICT,
          "the database at this path is no longer the one this migration was set up for",
          {
            file: this.file,
            current: underLock,
            approved: approval.target,
            opened: this.#openedTarget,
          },
        );
      }
      // Re-read under the lock. Everything above was decided without exclusivity, so a
      // concurrent migration could have completed in between; a check whose result is used
      // after the lock it was taken without is the defect this whole block is about.
      const current = Number(this.#raw.pragma("user_version", { simple: true }));
      if (current !== version) {
        throw acpError(
          ReasonCode.CONFLICT,
          "the database schema changed while this process was acquiring migration exclusivity",
          { expected: version, found: current, file: this.file },
        );
      }
      // SEC-OD1 (FIX-SEC-R3, R3-01) — the read-only preflight, under the lock and before `migrate`
      // backs anything up: a receipt another step wrote, or an owner decision claimed before the v47
      // guard, refuses here with nothing written, so the image stays byte for byte what it was and the
      // approval stays unspent. The lock does not exclude an older build's or a raw writer between this
      // read and the step's transaction; v47 repeats the predicate inside that transaction, and a
      // refusal from there takes `migrate`'s generic restore (rows and receipts kept, not the bytes).
      this.refuseUnchanged(() => assertMigrationPreflight(this.#raw, version));
      this.migrate(filename, version);
    });
    this.appliedMigrationApproval = approval;
    this.migrationApprovalRetirement = retireMigrationApproval(
      this.file,
      approval.fromVersion,
      approval.toVersion,
    );
  }

  /**
   * Runs a read-only refusal check; on a refusal, closes this handle (it wrote nothing) and rethrows,
   * so no connection outlives a constructor that did not return.
   */
  private refuseUnchanged(check: () => void): void {
    try {
      check();
    } catch (error) {
      if (this.#raw.open) this.#raw.close();
      throw error;
    }
  }

  /**
   * Runs `work` while holding the deployment's single-instance lock.
   *
   * The lock is the daemon's, deliberately: exclusivity that only excluded other migrations
   * would still let a migration run under a live daemon holding the database. Contention is
   * reported as `DAEMON_ALREADY_RUNNING` — an ordinary unsuccessful start that the supervisor
   * is right to retry, because the holder may exit — and never as a migration refusal, which
   * exits 0 and stays down.
   */
  private withMigrationExclusivity(work: () => void): void {
    const supplied = this.options.migrationLock;
    if (supplied?.held()) {
      // The caller's lease already covers this directory, and a second lock object for the same
      // path in the same process would deny — and releasing it would end the caller's exclusivity
      // early. So the work runs under the lease that exists rather than under a new one.
      work();
      return;
    }
    const lock = new SingleInstanceLock(join(dirname(this.file), "agentcpd.lock"));
    const acquired = lock.acquire(new Date().toISOString());
    if (!acquired.allowed) {
      throw acpError(
        acquired.reasonCode,
        "refusing to migrate the schema while another process holds the state lock",
        { file: this.file, ...acquired.evidence },
      );
    }
    try {
      work();
    } finally {
      lock.release();
    }
  }

  private bootstrapFreshSchema(): void {
    this.#raw.exec("BEGIN IMMEDIATE");
    try {
      this.#raw.exec(schemaDdl());
      installMigrationLedger(this.#raw);
      assertLoadBearingInvariants(this.#raw, {
        includeMigrationLedger: true,
        includeBaselineLedger: true,
        includeTelegramOwnerPrompts: true,
      });
      this.recordMigrationReceipt({
        version: SCHEMA_VERSION,
        migrationId: `bootstrap-v${SCHEMA_VERSION}`,
        checksum: bootstrapChecksum(),
        backup: null,
      });
      this.#raw.pragma(`user_version = ${SCHEMA_VERSION}`);
      this.#raw.exec("COMMIT");
    } catch (error) {
      try {
        this.#raw.exec("ROLLBACK");
      } catch {
        /* a failed schema transaction may already be rolled back by SQLite */
      }
      throw error;
    }
    assertLoadBearingInvariants(this.#raw, {
      includeMigrationLedger: true,
      includeBaselineLedger: true,
      includeTelegramOwnerPrompts: true,
    });
    assertMigrationLedgerAt(this.#raw, SCHEMA_VERSION);
  }

  private migrate(filename: string, fromVersion: number): void {
    const migrations = migrationChainFrom(fromVersion);
    const backup = backupOpenDatabaseSync(
      this.#raw,
      this.file,
      nextBackupPath(this.file, `pre-migration-v${fromVersion}`),
    );
    try {
      for (const migration of migrations) {
        this.applyMigration(migration, migration.fromVersion === fromVersion ? backup : null);
        this.options.afterMigration?.(migration);
      }
      assertLoadBearingInvariants(this.#raw, {
        includeMigrationLedger: true,
        includeBaselineLedger: true,
        includeTelegramOwnerPrompts: true,
      });
      assertMigrationLedgerAt(this.#raw, SCHEMA_VERSION);
      pruneAutomaticBackups(this.file, this.options.backupRetention ?? DEFAULT_BACKUP_RETENTION);
    } catch (error) {
      const migrationError = error instanceof Error ? error.message : String(error);
      if (this.#raw.open) this.#raw.close();
      try {
        restoreMigrationBackup(filename, backup);
      } catch (restoreError) {
        throw acpError(
          ReasonCode.INTERNAL_ERROR,
          "migration failed and the automatic backup could not be restored",
          {
            fromVersion,
            backupPath: backup.path,
            migrationError,
            restoreError: restoreError instanceof Error ? restoreError.message : String(restoreError),
          },
        );
      }
      throw acpError(
        ReasonCode.INTERNAL_ERROR,
        "migration failed; the original database was restored from its automatic backup",
        { fromVersion, backupPath: backup.path, migrationError },
      );
    }
  }

  private applyMigration(migration: SchemaMigration, backup: DatabaseBackup | null): void {
    const foreignKeysOff = migration.foreignKeysOffDuringApply === true;
    if (foreignKeysOff) this.#raw.pragma("foreign_keys = OFF");
    try {
      this.#raw.exec("BEGIN IMMEDIATE");
      migration.apply(this.#raw);
      assertLoadBearingInvariants(this.#raw, {
        includeMigrationLedger: true,
        includeBaselineLedger: migration.toVersion >= 14,
        schemaVersion: migration.toVersion,
        includeTelegramOwnerPrompts: migration.toVersion >= 17,
      });
      this.recordMigrationReceipt({
        version: migration.toVersion,
        migrationId: migration.id,
        checksum: migration.checksum(),
        backup,
      });
      // user_version and the receipt commit together. An interrupted migration is therefore
      // either wholly absent or wholly visible; there is no version that claims a step the
      // ledger did not record.
      this.#raw.pragma(`user_version = ${migration.toVersion}`);
      this.#raw.exec("COMMIT");
      if (foreignKeysOff) {
        this.#raw.pragma("foreign_keys = ON");
        const violations = this.#raw.prepare("PRAGMA foreign_key_check").all();
        if (violations.length > 0) {
          throw new Error(`migration left ${violations.length} foreign-key violation(s)`);
        }
      }
    } catch (error) {
      try {
        this.#raw.exec("ROLLBACK");
      } catch {
        /* a failed migration transaction may already be rolled back by SQLite */
      }
      if (foreignKeysOff) this.#raw.pragma("foreign_keys = ON");
      throw error;
    }
  }

  private recordMigrationReceipt(input: {
    version: number;
    migrationId: string;
    checksum: string;
    backup: DatabaseBackup | null;
  }): void {
    this.#schemaMigrationMarkerDepth += 1;
    try {
      this.#raw
        .prepare(
          `INSERT INTO schema_migrations
             (version, migration_id, checksum, backup_file, backup_checksum, applied_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.version,
          input.migrationId,
          input.checksum,
          input.backup?.path ?? null,
          input.backup?.sha256 ?? null,
          new Date().toISOString(),
        );
    } finally {
      this.#schemaMigrationMarkerDepth -= 1;
    }
  }

  /**
   * Runs `fn` inside a single write transaction. Nested calls join the outer
   * transaction rather than opening a second one — SQLite has no real nesting and a
   * silent second BEGIN would commit the outer work early.
   */
  tx<T>(fn: () => T): T {
    this.assertUsable();
    this.assertBackgroundWorkLive();
    if (this.#depth > 0) return this.guardSync(fn());
    this.#raw.exec("BEGIN IMMEDIATE");
    this.#depth += 1;
    let out: T;
    try {
      out = this.guardSync(fn());
      this.#raw.exec("COMMIT");
    } catch (err) {
      this.#afterCommit = [];
      try {
        this.#raw.exec("ROLLBACK");
      } catch {
        /* rollback of an already-aborted tx is not itself an error */
      }
      if (isAsyncTransactionError(err)) this.poison();
      throw translate(err);
    } finally {
      this.#depth -= 1;
    }
    const committed = this.#afterCommit;
    this.#afterCommit = [];
    for (const notify of committed) notify();
    return out;
  }

  /** Publish in-memory effects only after the outer transaction commits. Rollback discards them. */
  afterCommit(notify: () => void): void {
    if (this.#depth > 0) this.#afterCommit.push(notify);
    else notify();
  }

  /**
   * `tx()` treats a denied `Decision` as an ordinary return value and commits it — a
   * body that writes and then decides against itself leaves the write behind (#664).
   * `txDecision` closes that gap for bodies whose *entire* return value is the decision
   * being made: a denial rolls back exactly as a throw would, but is still handed back
   * to the caller as data rather than surfacing as an exception.
   *
   * This is deliberately a separate, opt-in primitive rather than a change to `tx()`
   * itself. Some transaction bodies write unconditional housekeeping that a later
   * decision only *reads* — `github-kernel.ts`'s claim-expiry sweep is why the guard and
   * a partial unique index agree inside one transaction, and it must survive regardless
   * of what gets decided afterward. Rolling back on every denial would undo that
   * housekeeping too, so callers opt in per call site instead of inheriting a blanket
   * behaviour change.
   *
   * Nesting joins the outer transaction exactly as `tx()` already does — there is no
   * SAVEPOINT here, so a nested call has no physical boundary of its own to roll back
   * to. A nested `txDecision` therefore hands its `Decision` straight back to its caller
   * without throwing: the caller (and everything above it, up to whichever frame owns
   * the real transaction) decides what a denial there means, the same as it would for
   * any other return value. Only the outermost `txDecision` can turn a denial into an
   * actual ROLLBACK, so a body that must roll back on a nested denial has to be
   * `txDecision` itself, all the way up — see `CtoLifecycle.acknowledgeHandoff`, whose
   * own write must not survive `BindingRegistry.switchTo` denying underneath it.
   */
  txDecision<T>(fn: () => Decision<T>): Decision<T> {
    if (this.#depth > 0) return this.guardSync(fn());
    try {
      return this.tx(() => {
        // `guardSync` here, before `.allowed` is ever read, is load-bearing: an async
        // body returns a pending Promise, which has no `.allowed` and so reads as
        // `undefined` — indistinguishable from a denial unless the thenable is caught
        // first. Checking `.allowed` first would wrap that Promise in the rollback
        // signal below, hand it back through the catch as if it were a real `Decision`,
        // and let the still-running callback's writes after its first `await` land as
        // autocommit outside any transaction, on a handle `tx()`'s own guard would have
        // poisoned. This mirrors `tx()`'s own `guardSync(fn())` exactly, so an async
        // body throws and poisons here the same way it does there.
        const result = this.guardSync(fn());
        if (!result.allowed) throw txDenialSignal(result);
        return result;
      });
    } catch (err) {
      if (isTxDenialSignal(err)) return err.decision as Decision<T>;
      throw err;
    }
  }

  /**
   * A transaction body must be synchronous. An async callback would return a pending
   * promise, COMMIT would run before the work finished, and writes after the first await
   * would land outside the transaction with no way to roll them back — silently voiding
   * every §30.3 atomicity guarantee.
   */
  private guardSync<T>(out: T): T {
    if (out && typeof (out as { then?: unknown }).then === "function") {
      // The callback cannot be cancelled. Consume its rejection and poison the handle after
      // the owner rolls back, so code after its first await cannot escape into autocommit.
      void Promise.resolve(out).catch(() => undefined);
      throw asyncTransactionError();
    }
    return out;
  }

  get inTransaction(): boolean {
    return this.#depth > 0;
  }

  /** Claimed by ArtifactStore while the composition root is still being constructed. */
  /** What *this* handle issued, so closing it releases its own slots and nobody else's. */
  readonly #issuedHere = new Set<"evidence" | "materialization" | "runState">();

  /**
   * Releases registered by capability issuers that live in other modules.
   *
   * `ArtifactStore` and `RunEngine` each keep their own once-per-database set, and this class
   * cannot import them without a cycle. Without a hook their slots outlived the handle: a control
   * plane that threw while constructing took the evidence-writer slot with it, and every corrected
   * retry in that process was refused. Measured.
   */
  readonly #releases = new Set<() => void>();

  /** Called by an issuer that keeps its own registry, so `close()` hands that slot back as well. */
  releaseOnClose(release: () => void): void {
    this.#releases.add(release);
  }

  claimEvidenceWritePort(): EvidenceWritePort {
    if (ISSUED_EVIDENCE_WRITE_PORTS.has(this.identity)) {
      fail(
        ReasonCode.COMPLETION_AUTHORITY_DENIED,
        "evidence-write authority was already issued for this database",
        {},
      );
    }
    ISSUED_EVIDENCE_WRITE_PORTS.add(this.identity);
    this.#issuedHere.add("evidence");
    return new EvidenceWritePortToken(EVIDENCE_WRITE_MINT, this);
  }

  /**
   * Claimed by the turn coordinator at construction; raw callers never receive this capability.
   *
   * Issued once per database file, for the same reason the evidence port is: a second holder is a
   * second materializer, and "the outcome is computed from the observations" stops being a
   * property of the ledger the moment two things can decide it.
   */
  claimTurnMaterializationAuthority(): TurnMaterializationAuthority {
    if (ISSUED_TURN_MATERIALIZATION_AUTHORITIES.has(this.identity)) {
      fail(
        ReasonCode.COMPLETION_AUTHORITY_DENIED,
        "turn-materialization authority was already issued for this database",
        {},
      );
    }
    ISSUED_TURN_MATERIALIZATION_AUTHORITIES.add(this.identity);
    this.#issuedHere.add("materialization");
    return new TurnMaterializationAuthorityToken(TURN_MATERIALIZATION_MINT, this);
  }

  /** Claimed by RunEngine at construction; raw callers never receive this capability. */
  claimRunStateTransitionAuthority(): RunStateTransitionAuthority {
    if (ISSUED_RUN_STATE_TRANSITION_AUTHORITIES.has(this.identity)) {
      fail(
        ReasonCode.RUN_STATE_TRANSITION_AUTHORITY_DENIED,
        "run-state transition authority was already issued for this database",
        {},
      );
    }
    ISSUED_RUN_STATE_TRANSITION_AUTHORITIES.add(this.identity);
    this.#issuedHere.add("runState");
    return new RunStateTransitionAuthorityToken(RUN_STATE_TRANSITION_MINT, this);
  }

  /**
   * The sole transaction-shaped opening for a state update. Evidence and the outbox envelope
   * are written before the marker permits `UPDATE runs SET state`, so any failure rolls all
   * three facts back together rather than leaving a naked state edge behind.
   */
  /**
   * Runs a turn materialization with the marker its trigger requires.
   *
   * The marker is connection-local and lives only for this call, so a raw SQL caller can invoke
   * `acp_turn_materialization_authorized` and cannot make it answer true. That is the same shape
   * the run-state and evidence guards already use, and the reason the trigger is a property of
   * the database rather than a rule the coordinator remembers.
   *
   * It names the turn and not the columns. Unlike `applyRunStateTransition`, whose marker carries
   * the target state and so can refuse a transition it did not authorise, one materialization
   * spans three tables and has no tuple they share. The guarantee is therefore that a
   * materialization of one turn cannot authorise a write to another — not that the values written
   * to this one were the right ones.
   */
  materializeTurn<T>(
    authority: TurnMaterializationAuthority,
    into: { turnRequestId: string },
    write: () => T,
  ): T {
    if (!TurnMaterializationAuthorityToken.belongsTo(authority, this)) {
      fail(
        ReasonCode.COMPLETION_AUTHORITY_DENIED,
        "settling a turn requires the authority held by the turn coordinator",
        {},
      );
    }
    this.#turnMaterializationMarkers.push(into);
    try {
      return write();
    } finally {
      this.#turnMaterializationMarkers.pop();
    }
  }

  /** The ingress guard mints a token for one validated row and the exact claim bytes. */
  withIngressClaim<T>(authority: IngressClaimAuthority, channel: string, nonce: string, claimJson: string, write: () => T): T {
    if (!isIngressClaimAuthority(authority, this, channel, nonce, claimJson)) {
      fail(ReasonCode.COMPLETION_AUTHORITY_DENIED, "INGRESS_OVERRIDE_CLAIM_AUTHORITY_DENIED", {});
    }
    if (!this.#raw.inTransaction) {
      fail(ReasonCode.COMPLETION_AUTHORITY_DENIED, "ingress claim marker requires an atomic claim transaction", {});
    }
    this.#ingressClaimMarkers.push({ channel, nonce, claimJson });
    try { return write(); } finally { this.#ingressClaimMarkers.pop(); }
  }

  /**
   * Writes peer-message carry records (ACP-PEER-SUCCESSION-01) under the marker their insert
   * trigger requires, for the one succession the authority names.
   *
   * The authority is minted only by the canonical self-claim, inside its claim transaction, after
   * its dead-predecessor recovery and the successor's bind; this checks the brand and takes the
   * succession from the token, never from the caller. So a raw statement cannot write a record, and
   * a holder of the authority cannot write one for any other succession.
   */
  withPeerMessageCarry<T>(authority: PeerMessageCarryAuthority, write: () => T): T {
    const succession = peerMessageCarrySuccessionOf(authority, this);
    if (succession === null) {
      return fail(ReasonCode.COMPLETION_AUTHORITY_DENIED, "PEER_MESSAGE_CARRY_AUTHORITY_DENIED", {});
    }
    if (!this.#raw.inTransaction) {
      return fail(ReasonCode.COMPLETION_AUTHORITY_DENIED, "a peer-message carry requires the self-claim's transaction", {});
    }
    this.#peerMessageCarryMarkers.push(succession);
    try { return write(); } finally { this.#peerMessageCarryMarkers.pop(); }
  }

  /**
   * Writes one peer-message refusal-notice entry (ACP-RESTART-04) under the marker its insert
   * trigger requires.
   *
   * The authority is minted only by the outbox, at the fence that rejects a queued peer message and
   * at the current holder's report, for that one entry; this checks the brand and takes the entry
   * from the token, never from the caller. So a raw statement cannot write an entry, and a holder
   * of the authority cannot write any other.
   */
  withPeerMessageNotice<T>(authority: PeerMessageNoticeAuthority, write: () => T): T {
    const entry = peerMessageNoticeEntryOf(authority, this);
    if (entry === null) {
      return fail(ReasonCode.COMPLETION_AUTHORITY_DENIED, "PEER_MESSAGE_NOTICE_AUTHORITY_DENIED", {});
    }
    if (!this.#raw.inTransaction) {
      return fail(ReasonCode.COMPLETION_AUTHORITY_DENIED, "a peer-message notice requires the fence's transaction", {});
    }
    this.#peerMessageNoticeMarkers.push(entry);
    try { return write(); } finally { this.#peerMessageNoticeMarkers.pop(); }
  }

  /**
   * Records a worker process released (#1070 ACP-WORKER-03) under the marker its trigger requires.
   *
   * The authority is minted only by the worker runner, at the moment it has confirmed that exact
   * process gone, and names the execution, pid and OS start time; this checks the brand and takes
   * all three from the token, never from the caller. A raw statement cannot release a process, and a
   * holder of one release cannot release another.
   */
  withWorkerProcessRelease<T>(authority: WorkerProcessAuthority, write: () => T): T {
    const release = workerProcessReleaseOf(authority, this);
    if (release === null) {
      return fail(ReasonCode.COMPLETION_AUTHORITY_DENIED, "TASK_EXECUTION_WORKER_PROCESS_RELEASE_AUTHORITY_DENIED", {});
    }
    this.#workerProcessReleaseMarkers.push(release);
    try { return write(); } finally { this.#workerProcessReleaseMarkers.pop(); }
  }

  /**
   * Records the process a runtime-managed execution launched (#1070 ACP-WORKER-03) under the marker
   * its trigger requires.
   *
   * The authority is minted only by the worker runner, in the spawn report of its own invocation, and
   * names the execution, pid and OS start time the provider reported; this takes all three from the
   * token, never from the caller. A raw statement cannot record a process — and so cannot point a
   * restart's kill at one — and a holder of one record cannot write another.
   */
  withWorkerProcessRecord<T>(authority: WorkerProcessAuthority, write: () => T): T {
    const record = workerProcessRecordOf(authority, this);
    if (record === null) {
      return fail(ReasonCode.COMPLETION_AUTHORITY_DENIED, "TASK_EXECUTION_WORKER_PROCESS_RECORD_AUTHORITY_DENIED", {});
    }
    this.#workerProcessRecordMarkers.push(record);
    try { return write(); } finally { this.#workerProcessRecordMarkers.pop(); }
  }

  /**
   * Writes one notice-delivery entry (acp-daemon-notice/v1) under the marker its insert trigger
   * requires. The authority is minted only by the outbox for that one entry; this checks the brand and
   * takes the entry from the token, never from the caller, so a raw statement cannot record a notice
   * as delivered, and a holder of the authority cannot record any other entry.
   */
  withPeerMessageNoticeDelivery<T>(authority: PeerMessageNoticeDeliveryAuthority, write: () => T): T {
    const entry = peerMessageNoticeDeliveryEntryOf(authority, this);
    if (entry === null) {
      return fail(ReasonCode.COMPLETION_AUTHORITY_DENIED, "PEER_MESSAGE_NOTICE_DELIVERY_AUTHORITY_DENIED", {});
    }
    if (!this.#raw.inTransaction) {
      return fail(ReasonCode.COMPLETION_AUTHORITY_DENIED, "a notice delivery entry requires the outbox's transaction", {});
    }
    this.#peerMessageNoticeDeliveryMarkers.push(entry);
    try { return write(); } finally { this.#peerMessageNoticeDeliveryMarkers.pop(); }
  }

  /** The ingress guard alone may remove expired or superseded replay evidence. */
  withIngressDelete<T>(authority: IngressDeleteAuthority, channel: string, write: () => T): T {
    if (!isIngressDeleteAuthority(authority, this, channel)) {
      fail(ReasonCode.COMPLETION_AUTHORITY_DENIED, "INGRESS_MESSAGE_DELETE_AUTHORITY_DENIED", {});
    }
    this.#ingressDeleteMarkers.push({ channel });
    try { return write(); } finally { this.#ingressDeleteMarkers.pop(); }
  }

  applyRunStateTransition<T>(
    authority: RunStateTransitionAuthority,
    work: RunStateTransitionWork<T>,
  ): T {
    if (!RunStateTransitionAuthorityToken.belongsTo(authority, this)) {
      fail(
        ReasonCode.RUN_STATE_TRANSITION_AUTHORITY_DENIED,
        "run-state updates require the authority held by the run engine",
        {},
      );
    }
    return this.tx(() => {
      const evidence = this.guardSync(work.recordTransitionEvidence());
      if (!evidence.allowed) fail(evidence.reasonCode, evidence.message, evidence.evidence);
      const envelope = this.guardSync(work.enqueueTransitionEnvelope());
      if (!envelope.allowed) fail(envelope.reasonCode, envelope.message, envelope.evidence);
      this.#runStateTransitionMarkers.push({ runId: work.runId, toState: work.toState });
      try {
        return this.guardSync(work.updateState());
      } finally {
        this.#runStateTransitionMarkers.pop();
      }
    });
  }

  /**
   * Evidence rows may be inserted only while the opaque producer port holds the marker.
   * `produced_by` remains an auditable label; it is not the thing that authorizes the write.
   */
  insertEvidenceArtifact(
    authority: EvidenceWritePort,
    artifact: EvidenceArtifactInsert,
  ): Database.RunResult {
    if (!EvidenceWritePortToken.belongsTo(authority, this)) {
      fail(
        ReasonCode.COMPLETION_AUTHORITY_DENIED,
        "evidence rows require the writer capability issued to their producer",
        { runId: artifact.runId, kind: artifact.kind },
      );
    }
    this.#evidenceWriteMarkerDepth += 1;
    try {
      return this.run(
        `INSERT INTO run_artifacts (artifact_id, run_id, kind, digest, candidate_snapshot_digest,
                                    content_json, produced_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          artifact.artifactId,
          artifact.runId,
          artifact.kind,
          artifact.digest,
          artifact.candidateSnapshotDigest,
          artifact.contentJson,
          artifact.producedBy,
          artifact.createdAt,
        ],
      );
    } finally {
      this.#evidenceWriteMarkerDepth -= 1;
    }
  }

  /**
   * SEC-OD1 (v48) — the run engine's one-way staleness mark over a run's artifacts.
   *
   * `run_artifacts_owner_decision_supersede_guard` refuses that mark on an owner decision unless the
   * connection-local evidence marker returns exactly 1. The run engine's capability enters the marker for
   * this one statement and leaves it in `finally`, as `insertEvidenceArtifact` does for one insert, so a
   * statement or transaction that fails leaves no marker behind and an ordinary `Db.run` never runs under
   * it. The statement is fixed here rather than supplied: the capability sets the superseded flag and
   * nothing else, and `run_artifacts_content_immutable` still holds every other column.
   *
   * With a `currentCandidate`, what promoting it supersedes: every artifact bound to another candidate,
   * and every APPROVAL bound to none. With `null`, what invalidating the candidate supersedes: every
   * candidate-bound artifact.
   */
  supersedeRunArtifacts(
    authority: RunStateTransitionAuthority,
    runId: string,
    currentCandidate: string | null,
  ): Database.RunResult {
    if (!RunStateTransitionAuthorityToken.belongsTo(authority, this)) {
      fail(
        ReasonCode.RUN_STATE_TRANSITION_AUTHORITY_DENIED,
        "a run's artifacts are marked superseded only with the authority held by the run engine",
        { runId },
      );
    }
    const [sql, params]: [string, unknown[]] = currentCandidate === null
      ? [
        `UPDATE run_artifacts SET superseded = 1
          WHERE run_id = ? AND candidate_snapshot_digest IS NOT NULL AND superseded = 0`,
        [runId],
      ]
      : [
        `UPDATE run_artifacts SET superseded = 1
          WHERE run_id = ?
            AND (
              (candidate_snapshot_digest IS NOT NULL AND candidate_snapshot_digest <> ?)
              OR (kind = 'APPROVAL' AND candidate_snapshot_digest IS NULL)
            )
            AND superseded = 0`,
        [runId, currentCandidate],
      ];
    this.#evidenceWriteMarkerDepth += 1;
    try {
      return this.run(sql, params);
    } finally {
      this.#evidenceWriteMarkerDepth -= 1;
    }
  }

  /**
   * Every write enters through `run` or `tx`, and this is asked there, right before it: work a stopped daemon set off
   * and gave up on writes nothing more (`background-work.ts`).
   */
  private assertBackgroundWorkLive(): void {
    if (backgroundWorkCancelled()) {
      fail(ReasonCode.BACKGROUND_WORK_STOPPED, "the daemon that set off this work has stopped; it writes nothing more", {});
    }
  }

  all<T>(sql: string, params: unknown[] = []): T[] {
    this.assertUsable();
    assertReadQuery(sql);
    return this.#raw.prepare(sql).all(...(params as never[])) as T[];
  }

  get<T>(sql: string, params: unknown[] = []): T | undefined {
    this.assertUsable();
    assertReadQuery(sql);
    return this.#raw.prepare(sql).get(...(params as never[])) as T | undefined;
  }

  run(sql: string, params: unknown[] = []): Database.RunResult {
    this.assertUsable();
    this.assertBackgroundWorkLive();
    assertDataMutation(sql);
    try {
      return this.#raw.prepare(sql).run(...(params as never[]));
    } catch (err) {
      throw translate(err);
    }
  }

  /**
   * Creates a manifest-checked, owner-private SQLite snapshot. This is safe while another
   * daemon connection is active, but not from inside this connection's uncommitted write
   * transaction because that would intentionally omit the caller's pending authority facts.
   */
  async backup(destination?: string): Promise<DatabaseBackup> {
    this.assertUsable();
    if (this.file.startsWith(":memory:")) {
      throw acpError(ReasonCode.INVALID_ARGUMENT, "an in-memory database has no restorable backup path", {});
    }
    if (this.#depth > 0) {
      throw acpError(ReasonCode.CONFLICT, "backup cannot run inside an open database transaction", {});
    }
    const backup = destination === undefined
      ? await backupDatabase(this.file)
      : await backupDatabase(this.file, destination);
    // A caller-supplied destination is an operator-named snapshot and is not retention
    // collateral. Generated manual snapshots share the configured bounded retention set.
    if (destination === undefined) {
      pruneAutomaticBackups(this.file, this.options.backupRetention ?? DEFAULT_BACKUP_RETENTION);
    }
    return backup;
  }

  close(): void {
    if (this.#raw.open) this.#raw.close();
    this.releaseIssuedCapabilities();
  }

  /**
   * Hands the once-per-file capability slots back when the connection they belong to is gone.
   *
   * Without this the issuance is a process-lifetime lockout rather than an exclusion: measured on
   * 2026-08-22, opening a database, closing it and opening it again refused the second claim with
   * COMPLETION_AUTHORITY_DENIED, so any path that reopens the same file in one process — a
   * fail-closed rebuild, a doctor repair, a control plane restarted in place — could not construct
   * its coordinator at all.
   *
   * It releases only what *this* handle issued. The first version released by file, so any second
   * connection on the same path — one that had claimed nothing — freed the owner's slot merely by
   * closing, and the next claimant became a second materializer while the owner's brand-checked
   * token went on working. Measured, on the head this paragraph was written for: a bystander's
   * close handed the authority away. Brand-checking the token was never the part at risk; the
   * bookkeeping was.
   */
  private releaseIssuedCapabilities(): void {
    if (this.#issuedHere.has("evidence")) ISSUED_EVIDENCE_WRITE_PORTS.delete(this.identity);
    if (this.#issuedHere.has("materialization")) {
      ISSUED_TURN_MATERIALIZATION_AUTHORITIES.delete(this.identity);
    }
    if (this.#issuedHere.has("runState")) ISSUED_RUN_STATE_TRANSITION_AUTHORITIES.delete(this.identity);
    this.#issuedHere.clear();
    for (const release of this.#releases) release();
    this.#releases.clear();
  }

  private assertUsable(): void {
    if (!this.#poisoned) return;
    throw acpError(
      ReasonCode.INTERNAL_ERROR,
      "database handle was poisoned by an asynchronous transaction callback",
      {},
    );
  }

  private poison(): void {
    this.#poisoned = true;
    if (this.#raw.open) this.#raw.close();
    this.releaseIssuedCapabilities();
  }
}

const ASYNC_TRANSACTION = Symbol("async-transaction");

type AsyncTransactionError = Error & { [ASYNC_TRANSACTION]: true };

const asyncTransactionError = (): AsyncTransactionError =>
  Object.assign(
    acpError(
      ReasonCode.INTERNAL_ERROR,
      "transaction callback returned a promise; transaction bodies must be synchronous",
      {},
    ),
    { [ASYNC_TRANSACTION]: true as const },
  );

const isAsyncTransactionError = (err: unknown): err is AsyncTransactionError =>
  Boolean(
    err &&
      typeof err === "object" &&
      ASYNC_TRANSACTION in err &&
      (err as { [ASYNC_TRANSACTION]?: unknown })[ASYNC_TRANSACTION] === true,
  );

const TX_DENIAL = Symbol("tx-denial");

type TxDenialSignal = Error & { [TX_DENIAL]: true; decision: Decision<unknown> };

/** Thrown by `txDecision` to force `tx()` down its ROLLBACK path, then caught right back. */
const txDenialSignal = (decision: Decision<unknown>): TxDenialSignal =>
  Object.assign(new Error("transaction body denied; rolling back"), {
    [TX_DENIAL]: true as const,
    decision,
  });

const isTxDenialSignal = (err: unknown): err is TxDenialSignal =>
  Boolean(err && typeof err === "object" && TX_DENIAL in err);

/**
 * Turn the DB-level guard rails into the same reason codes the service layer uses,
 * so a constraint violation is never reported as an opaque SQLITE_CONSTRAINT.
 */
const TRIGGER_CODES: Record<string, ReasonCode> = {
  SESSION_INCARNATION_IMMUTABLE: ReasonCode.SESSION_INCARNATION_IMMUTABLE,
  SESSION_BUZZ_ACTOR_IMMUTABLE: ReasonCode.SESSION_BUZZ_ACTOR_IMMUTABLE,
  OUTBOX_REQUEST_FINGERPRINT_IMMUTABLE: ReasonCode.OUTBOX_PAYLOAD_DIGEST_MISMATCH,
  BINDING_GENERATION_NOT_MONOTONIC: ReasonCode.BINDING_GENERATION_STALE,
  BINDING_IDENTITY_IMMUTABLE: ReasonCode.BINDING_GENERATION_STALE,
  BINDING_REVOKED_TERMINAL: ReasonCode.BINDING_REVOKED,
  ACTOR_REGISTRATION_GENERATION_NOT_MONOTONIC: ReasonCode.CONFLICT,
  ACTOR_REGISTRATION_RETIREMENT_TERMINAL: ReasonCode.CONFLICT,
  TASK_EXECUTION_WORKER_BINDING_REQUIRED: ReasonCode.WORKER_BINDING_REQUIRED,
  // #512 (v41) — a WORKER binding, or a WORKER actor's live pointer, named a session that owns the
  // task's run or holds another role.
  WORKER_SESSION_NOT_INDEPENDENT: ReasonCode.WORKER_SESSION_NOT_INDEPENDENT,
  // #1070 ACP-WORKER-03 — a worker process is released only by the runner that confirmed it gone,
  // and its record is never rewritten, cleared or deleted while it may still run.
  TASK_EXECUTION_WORKER_PROCESS_RECORD_AUTHORITY_DENIED: ReasonCode.COMPLETION_AUTHORITY_DENIED,
  TASK_EXECUTION_WORKER_PROCESS_RELEASE_AUTHORITY_DENIED: ReasonCode.COMPLETION_AUTHORITY_DENIED,
  TASK_EXECUTION_WORKER_PROCESS_IMMUTABLE: ReasonCode.CONFLICT,
  // and whether the runtime launched an execution is fixed at insert.
  TASK_EXECUTION_RUNTIME_MANAGED_IMMUTABLE: ReasonCode.CONFLICT,
  TASK_EXECUTION_WORKER_IDENTITY_IMMUTABLE: ReasonCode.CONFLICT,
  TASK_INSERT_RUN_SEALED: ReasonCode.RUN_TRANSITION_ILLEGAL,
  PINNED_MANIFEST_IMMUTABLE: ReasonCode.CANDIDATE_CANNOT_WEAKEN_CONTRACT,
  PINNED_RUN_SCOPED_COMMANDS_IMMUTABLE: ReasonCode.CANDIDATE_CANNOT_WEAKEN_CONTRACT,
  RUN_STATE_TRANSITION_ILLEGAL: ReasonCode.RUN_TRANSITION_ILLEGAL,
  RUN_KIND_IMMUTABLE: ReasonCode.CONFLICT,
  RUN_STATE_TRANSITION_AUTHORITY_DENIED: ReasonCode.RUN_STATE_TRANSITION_AUTHORITY_DENIED,
  EVIDENCE_CANDIDATE_MISMATCH: ReasonCode.SNAPSHOT_DIGEST_MISMATCH,
  EVIDENCE_WRITE_AUTHORITY_DENIED: ReasonCode.COMPLETION_AUTHORITY_DENIED,
  // SEC-OD1 (v47) — an owner decision written without the production gate's capability; the same
  // code `putOwnerDecision` refuses with, so the two refusals of one condition read alike.
  OWNER_DECISION_WRITE_AUTHORITY_DENIED: ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE,
  // SEC-OD1 (v48) — an owner decision's superseded mark set without that capability withdraws the
  // decision as surely as a forged one adds it, so it reads as the same refusal.
  OWNER_DECISION_SUPERSEDE_AUTHORITY_DENIED: ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE,
  ARTIFACT_IMMUTABLE: ReasonCode.CONFLICT,
  GITHUB_RECEIPT_IMMUTABLE: ReasonCode.CONFLICT,
  GITHUB_RECEIPT_PROTOCOL_VIOLATION: ReasonCode.GITHUB_RECEIPT_PROTOCOL_VIOLATION,
  MANIFEST_IMMUTABLE: ReasonCode.CONFLICT,
  AUDIT_APPEND_ONLY: ReasonCode.CONFLICT,
  SCHEMA_MIGRATION_AUTHORITY_DENIED: ReasonCode.COMPLETION_AUTHORITY_DENIED,
  SCHEMA_MIGRATION_RECEIPT_IMMUTABLE: ReasonCode.CONFLICT,
  BASELINE_RECORD_IMMUTABLE: ReasonCode.CONFLICT,
  // #631 — the admitted payload is write-once on both verbs. A caller that trips either of
  // these is trying to rewrite the sender's own words, which is a conflict with a row that
  // already holds them, not an internal fault.
  INBOUND_PAYLOAD_IMMUTABLE: ReasonCode.CONFLICT,
  INBOUND_MESSAGE_NO_REPLACE: ReasonCode.CONFLICT,
  INGRESS_MESSAGE_DELETE_AUTHORITY_DENIED: ReasonCode.COMPLETION_AUTHORITY_DENIED,
  INBOUND_OVERRIDE_AUTHORITY_IMMUTABLE: ReasonCode.CONFLICT,
  INGRESS_OVERRIDE_CLAIM_AUTHORITY_DENIED: ReasonCode.COMPLETION_AUTHORITY_DENIED,
  INBOUND_TURN_CLAIM_IDENTITY_IMMUTABLE: ReasonCode.CONFLICT,
  // #1036 — an owner reply's recorded intent is found by its key, so moving the key is a conflict
  // with the row that holds it, as rewriting its payload is.
  INBOUND_OWNER_REPLY_KEY_IMMUTABLE: ReasonCode.CONFLICT,
  // ACP-PEER-SUCCESSION-01 — the carry record is evidence only the self-claim may write, and
  // never rewritten.
  PEER_MESSAGE_CARRY_AUTHORITY_DENIED: ReasonCode.COMPLETION_AUTHORITY_DENIED,
  PEER_MESSAGE_CARRY_NO_REPLACE: ReasonCode.CONFLICT,
  PEER_MESSAGE_CARRY_IMMUTABLE: ReasonCode.CONFLICT,
  // ACP-RESTART-04 — the notice owed to the CEO is evidence only the outbox may write, never
  // rewritten or removed; ACP-RESTART-02 — a Buzz event's admitted row keeps its key.
  PEER_MESSAGE_NOTICE_AUTHORITY_DENIED: ReasonCode.COMPLETION_AUTHORITY_DENIED,
  PEER_MESSAGE_NOTICE_NO_REPLACE: ReasonCode.CONFLICT,
  PEER_MESSAGE_NOTICE_IMMUTABLE: ReasonCode.CONFLICT,
  // acp-daemon-notice/v1 — the daemon's delivery of a notice is evidence only the outbox may write.
  PEER_MESSAGE_NOTICE_DELIVERY_AUTHORITY_DENIED: ReasonCode.COMPLETION_AUTHORITY_DENIED,
  PEER_MESSAGE_NOTICE_DELIVERY_NO_REPLACE: ReasonCode.CONFLICT,
  PEER_MESSAGE_NOTICE_DELIVERY_IMMUTABLE: ReasonCode.CONFLICT,
  INBOUND_BUZZ_SOURCE_KEY_IMMUTABLE: ReasonCode.CONFLICT,
  // Review finding 01 — a holder-claimed message's departure from PENDING is never rewritten,
  // replaced or removed.
  HOLDER_MESSAGE_DEPARTURE_NO_REPLACE: ReasonCode.CONFLICT,
  HOLDER_MESSAGE_DEPARTURE_IMMUTABLE: ReasonCode.CONFLICT,
  // and the outbox row's id, which names the departure, is fixed once written.
  OUTBOX_MESSAGE_ID_IMMUTABLE: ReasonCode.CONFLICT,
  // A row that left PENDING is not deleted, and the event a departed row pointed at stays spent.
  OUTBOX_DEPARTED_ROW_NO_DELETE: ReasonCode.CONFLICT,
  HOLDER_MESSAGE_SOURCE_DEPARTURE_NO_REPLACE: ReasonCode.CONFLICT,
  HOLDER_MESSAGE_SOURCE_DEPARTURE_IMMUTABLE: ReasonCode.CONFLICT,
  // #246 C3 — a bootstrap application's reservation is held by one run, never replaced, reused or
  // removed; its identity and digests are fixed and its phase only moves forward.
  BOOTSTRAP_APPLICATION_NO_REPLACE: ReasonCode.BOOTSTRAP_APPLICATION_RESERVED,
  BOOTSTRAP_APPLICATION_IMMUTABLE: ReasonCode.CONFLICT,
  BOOTSTRAP_APPLICATION_PHASE_INVALID: ReasonCode.CONFLICT,
  // v57 — a canonical entitlement transfer is never replaced or erased, keeps its identity, and is claimed or
  // revoked once; an entitlement is never granted to a conversation or a held Buzz actor a transfer names.
  CANONICAL_ENTITLEMENT_TRANSFER_IMMUTABLE: ReasonCode.CONFLICT,
  REPOSITORY_RENAME_IMMUTABLE: ReasonCode.CONFLICT,
  // #246 B2-b — a manifest activation grant is one per run, fixed once written, consumed once; the
  // project's pointer moves only with a consumed grant, and a CONTRACT_CHANGE completes only with its own.
  MANIFEST_GRANT_NO_REPLACE: ReasonCode.CONFLICT,
  PROJECT_NO_REPLACE: ReasonCode.CONFLICT,
  MANIFEST_GRANT_IMMUTABLE: ReasonCode.CONFLICT,
  MANIFEST_GRANT_CONSUMED: ReasonCode.MANIFEST_ACTIVATION_GRANT_CONSUMED,
  MANIFEST_ACTIVATION_AUTHORITY_DENIED: ReasonCode.MANIFEST_ACTIVATION_AUTHORITY_DENIED,
  CONTRACT_CHANGE_NOT_ACTIVATED: ReasonCode.CONTRACT_CHANGE_NOT_ACTIVATED,
  // #512 (schema v45) — a first-activation grant is born only on a NULL project for its NULL-pinned
  // CONTRACT_CHANGE run and own registration, and is consumed only while the project is still NULL.
  MANIFEST_FIRST_ACTIVATION_DENIED: ReasonCode.MANIFEST_ACTIVATION_AUTHORITY_DENIED,
  // The canonical-turn ledger, which had no entries here at all: every one of its denials came
  // out of `db.tx` as a raw Error rather than as a typed refusal, so a claim whose source insert
  // tripped a guard threw instead of denying. The guards are what this ledger is *for*, and the
  // callers were the one part not told which one spoke.
  CANONICAL_TURN_IDENTITY_IMMUTABLE: ReasonCode.CONFLICT,
  CANONICAL_TURN_NOT_BORN_IN_DOUBT: ReasonCode.CONFLICT,
  CANONICAL_TURN_LIFECYCLE_NOT_MONOTONE: ReasonCode.CONFLICT,
  CANONICAL_TURN_OUTCOME_WEAKENED: ReasonCode.CONFLICT,
  CANONICAL_TURN_CONSISTENCY_NOT_MONOTONE: ReasonCode.CONFLICT,
  CANONICAL_TURN_SETTLEMENT_PROVENANCE_IMMUTABLE: ReasonCode.CONFLICT,
  CANONICAL_TURN_NO_DELETE: ReasonCode.CONFLICT,
  CANONICAL_TURN_NO_REPLACE: ReasonCode.CONFLICT,
  CANONICAL_TURN_OVERRIDE_AUTHORITY_DENIED: ReasonCode.COMPLETION_AUTHORITY_DENIED,
  CANONICAL_TURN_OVERRIDE_INVALID: ReasonCode.CONFLICT,
  CANONICAL_TURN_OVERRIDE_IMMUTABLE: ReasonCode.CONFLICT,
  CANONICAL_TURN_MATERIALIZATION_AUTHORITY_DENIED: ReasonCode.COMPLETION_AUTHORITY_DENIED,
  CANONICAL_TURN_OBSERVATION_AUTHORITY_DENIED: ReasonCode.COMPLETION_AUTHORITY_DENIED,
  CANONICAL_TURN_DISPATCH_AUTHORITY_DENIED: ReasonCode.COMPLETION_AUTHORITY_DENIED,
  CANONICAL_TURN_DISPATCH_IMMUTABLE: ReasonCode.CONFLICT,
  CANONICAL_TURN_DISPATCH_NO_REPLACE: ReasonCode.CONFLICT,
  CANONICAL_TURN_OBSERVATION_APPEND_ONLY: ReasonCode.CONFLICT,
  CANONICAL_TURN_OBSERVATION_NO_REPLACE: ReasonCode.CONFLICT,
  CANONICAL_TURN_SOURCE_IMMUTABLE: ReasonCode.CONFLICT,
  CANONICAL_TURN_SOURCE_NO_REPLACE: ReasonCode.CONFLICT,
  CANONICAL_TURN_SOURCE_NOT_CLAIM_TIME: ReasonCode.CONFLICT,
  CANONICAL_TURN_ADJUDICATION_AUTHORITY_DENIED: ReasonCode.COMPLETION_AUTHORITY_DENIED,
  CANONICAL_TURN_ADJUDICATION_APPEND_ONLY: ReasonCode.CONFLICT,
  CANONICAL_TURN_ADJUDICATION_CITATION_AUTHORITY_DENIED: ReasonCode.COMPLETION_AUTHORITY_DENIED,
  CANONICAL_TURN_ADJUDICATION_CITATION_APPEND_ONLY: ReasonCode.CONFLICT,
  CANONICAL_TURN_ADJUDICATION_CITATION_FOREIGN: ReasonCode.CONFLICT,
  ACTOR_TARGET_BINDING_IMMUTABLE: ReasonCode.CONFLICT,
  ACTOR_TARGET_BINDING_NO_REPLACE: ReasonCode.CONFLICT,
  ACTOR_TARGET_ATTESTATION_APPEND_ONLY: ReasonCode.CONFLICT,
  ACTOR_TARGET_ATTESTATION_NO_REPLACE: ReasonCode.CONFLICT,
  ATTESTATION_GENERATION_MISMATCH: ReasonCode.ATTESTATION_GENERATION_MISMATCH,
  ACTOR_SESSION_INCARNATION_MISMATCH: ReasonCode.ACTOR_SESSION_INCARNATION_MISMATCH,
  CONVERSATIONAL_ACTOR_NO_REPLACE: ReasonCode.CONFLICT,
  MANIFEST_NO_REPLACE: ReasonCode.CONFLICT,
  AUDIT_NO_REPLACE: ReasonCode.CONFLICT,
  BASELINE_RECORD_NO_REPLACE: ReasonCode.CONFLICT,
  TELEGRAM_PROMPT_NO_REPLACE: ReasonCode.CONFLICT,
  // Found by the same census, and older than this branch: five sentinels the schema raises that
  // nothing here translated. A guard whose denial arrives untyped is a guard whose caller cannot
  // tell it apart from a bug.
  // The ten a corrected census found. Its first pattern could not see `BEFORE UPDATE OF`,
  // which is the form four of this schema's most load-bearing guards take.
  SESSION_NO_REPLACE: ReasonCode.CONFLICT,
  RUN_NO_REPLACE: ReasonCode.CONFLICT,
  ASSIGNMENT_NO_REPLACE: ReasonCode.CONFLICT,
  TASK_EXECUTION_NO_REPLACE: ReasonCode.CONFLICT,
  CONVERSATIONAL_ACTOR_REGISTRATION_NO_REPLACE: ReasonCode.CONFLICT,
  OUTBOX_NO_REPLACE: ReasonCode.CONFLICT,
  RUN_ARTIFACT_NO_REPLACE: ReasonCode.CONFLICT,
  GITHUB_RECEIPT_NO_REPLACE: ReasonCode.CONFLICT,
  CANONICAL_TURN_ADJUDICATION_NO_REPLACE: ReasonCode.CONFLICT,
  CANONICAL_TURN_ADJUDICATION_CITATION_NO_REPLACE: ReasonCode.CONFLICT,
  TELEGRAM_PROMPT_IMMUTABLE: ReasonCode.CONFLICT,
  ACTOR_RETIREMENT_TERMINAL: ReasonCode.CONFLICT,
  ACTOR_RUNTIME_NOT_READY: ReasonCode.CONFLICT,
  SESSION_WORKDIR_IMMUTABLE: ReasonCode.CONFLICT,
  SESSION_SECRET_HASH_IMMUTABLE: ReasonCode.CONFLICT,
  // #246 C1b — the credential epoch moves only as a rotation, by one, with a new secret.
  SESSION_CREDENTIAL_EPOCH_INVALID: ReasonCode.SESSION_CREDENTIAL_EPOCH_STALE,
  // #246 C1b — a continuity hold is written only by the transition that moves the run's state.
  RUN_CONTINUITY_HOLD_DENIED: ReasonCode.RUN_STATE_TRANSITION_AUTHORITY_DENIED,
};

/**
 * SQLite reports a partial-index violation by column list, not by index name, so the
 * patterns below match the columns each guard rail is built on.
 */
const INDEX_CODES: Array<[RegExp, ReasonCode, string]> = [
  [/assignments\.project_id/, ReasonCode.PRIMARY_CTO_ALREADY_BOUND, "project already has an active primary CTO binding"],
  [/assignments\.role_key/, ReasonCode.BINDING_ALREADY_ACTIVE, "role key already has an active binding"],
  [/resource_claims\.worktree_id/, ReasonCode.CLAIM_WORKTREE_CONFLICT, "worktree already claimed by another holder"],
  [/resource_claims\.branch/, ReasonCode.CLAIM_BRANCH_CONFLICT, "branch already claimed by another holder"],
  [/resource_claims\.declared_path/, ReasonCode.CLAIM_PATH_CONFLICT, "declared write path already claimed by another holder"],
  [/outbox\.idempotency_key/, ReasonCode.OUTBOX_DUPLICATE_SUPPRESSED, "outbox idempotency key already used"],
  [/sessions\.buzz_actor_id/, ReasonCode.SESSION_BUZZ_ACTOR_ALREADY_BOUND, "buzz channel identity identity is already bound to a live session"],
  [/github_receipts\.idempotency_key/, ReasonCode.MERGE_IDEMPOTENT_REPLAY, "github operation already executed"],
  [/capacity_snapshots\./, ReasonCode.CONFLICT, "duplicate capacity snapshot"],
  [/verification_results\./, ReasonCode.CONFLICT, "duplicate verification result for this candidate"],
  [/task_executions\./, ReasonCode.CONFLICT, "duplicate task execution attempt"],
  [/manifests\./, ReasonCode.CONFLICT, "manifest digest already stored"],
];

export const translate = (err: unknown): unknown => {
  if (!(err instanceof Error) || isAcpError(err)) return err;
  const msg = err.message;
  for (const [key, code] of Object.entries(TRIGGER_CODES)) {
    if (msg.includes(key)) return acpError(code, msg, { sqlite: key });
  }
  for (const [pattern, code, message] of INDEX_CODES) {
    if (pattern.test(msg)) return acpError(code, message, { sqlite: msg });
  }
  if (msg.includes("CHECK constraint failed")) {
    // A CHECK is a value the caller supplied that the schema refuses. It is an argument
    // fault, and the evidence has to carry which constraint, or the denial says nothing
    // an operator can act on.
    return acpError(ReasonCode.INVALID_ARGUMENT, "value violates a database constraint", {
      sqlite: msg,
    });
  }
  if (msg.includes("FOREIGN KEY constraint failed")) {
    return acpError(ReasonCode.RUN_OWNER_REVOKED, "foreign-key authority tuple is invalid", {
      sqlite: msg,
    });
  }
  return err;
};

export const openDb = (filename: string, options?: DbOpenOptions): Db => new Db(filename, options);

const SQLITE_HEADER_BYTES = 100;
const SQLITE_MAGIC = "SQLite format 3\u0000";

/**
 * The deployment's own database, derived here rather than supplied.
 *
 * A caller-supplied canonical path is the identity check's own answer handed to it: point it at a
 * scratch file and "this is not the live database" becomes true by construction.
 */
const deploymentDatabasePath = (): string => join(homedir(), ".agent-control-plane", "state.sqlite");

/**
 * The version a database is at, read out of the descriptor rather than by connecting to it.
 *
 * A read-only connection is not a read-only act: opening a WAL database makes SQLite build the
 * shared-memory index beside it, so a probe asking "what version is this copy?" would rewrite a
 * file this command has not yet decided to touch. The header answers the same question and moves
 * nothing — bytes 0..15 are the format string and 60..63 are `user_version`, big-endian.
 */
const versionFromDescriptor = (descriptor: number): number => {
  const header = Buffer.alloc(SQLITE_HEADER_BYTES);
  const read = readSync(descriptor, header, 0, SQLITE_HEADER_BYTES, 0);
  if (read < SQLITE_HEADER_BYTES || header.toString("latin1", 0, 16) !== SQLITE_MAGIC) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "this copy is not an SQLite database", {});
  }
  return header.readUInt32BE(60);
};

/** Refuses the one file this command exists never to touch, compared by object rather than name. */
const assertNotTheDeploymentsOwnDatabase = (target: TargetIdentity): void => {
  const canonicalPath = deploymentDatabasePath();
  if (!existsSync(canonicalPath)) return;
  const canonical = targetIdentityOf(canonicalPath);
  if (canonical.device === target.device && canonical.inode === target.inode) {
    throw acpError(
      ReasonCode.INTERNAL_ERROR,
      "refusing to migrate the deployment's own database through the copy path",
      {},
    );
  }
};

/**
 * Everything that must be true of the object this command is holding open.
 *
 * The identity comes from the descriptor, not from resolving the pathname a second time. That is
 * the whole point of the binding: a name can stop leading to the file it named between any two
 * syscalls, and a check that asks the name again is describing a file that may not be the one the
 * connection got.
 */
const assertApprovedCopyIdentity = (
  databasePath: string,
  descriptor: number,
  target: TargetIdentity,
): number => {
  const opened = fstatSync(descriptor);
  if (!opened.isFile()) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "refusing a target that is not a regular file", {});
  }
  if (opened.nlink !== 1) {
    throw acpError(
      ReasonCode.INTERNAL_ERROR,
      `refusing a copy with ${opened.nlink} links: it is reachable under another name`,
      {},
    );
  }
  assertNotTheDeploymentsOwnDatabase(target);

  // The copy's own version, which is also what `migration-plan` and `approve-migration` start from:
  // the chain this command dry-runs is the one a start would run against this file, not a fixed one.
  const onDisk = versionFromDescriptor(descriptor);
  if (onDisk === 0 || onDisk >= SCHEMA_VERSION) {
    throw acpError(
      ReasonCode.INTERNAL_ERROR,
      `this copy is at ${onDisk} and this command migrates a versioned copy older than the build's ${SCHEMA_VERSION}`,
      {},
    );
  }

  const approval = readMigrationApproval(databasePath);
  if (!approval) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "no approval is on file for this copy", {});
  }
  if (!isSameTarget(approval.target, target)) {
    // The approval is a capability over one file. Two databases in one private directory, an
    // approval taken on A and this command run on B, is the split `#747` measured — and because
    // `target` came from the descriptor, it also catches an intruder standing at the pathname.
    throw acpError(
      ReasonCode.INTERNAL_ERROR,
      "the approval on file names a different database than this copy",
      {},
    );
  }
  const expected = migrationPlanFrom(onDisk);
  if (approval.fromVersion !== expected.fromVersion || approval.toVersion !== expected.toVersion) {
    throw acpError(
      ReasonCode.INTERNAL_ERROR,
      `the approval covers ${approval.fromVersion}\u2192${approval.toVersion} and this command runs ` +
        `${expected.fromVersion}\u2192${expected.toVersion}`,
      {},
    );
  }
  if (
    approval.migrations.length !== expected.migrations.length ||
    approval.migrations.some((id: string, index: number) => id !== expected.migrations[index])
  ) {
    // Same endpoints, different steps. An approval naming another ordered chain approves another
    // migration, and only the ordered comparison can tell them apart.
    throw acpError(
      ReasonCode.INTERNAL_ERROR,
      "the approval names a different ordered chain than this build runs",
      {},
    );
  }
  return onDisk;
};

/** What one approved-copy migration did, in the terms an operator can check (`U6` unit 3). */
export interface ApprovedCopyMigrationReport {
  fromVersion: number;
  toVersion: number;
  /** Each step that ran, and whether its receipt carries a checksum. Never the checksum itself. */
  migrations: Array<{ id: string; checksum: boolean }>;
  /** Whether the approval this consumed is no longer on file. */
  approvalRetired: boolean;
  /** The journal mode SQLite actually established, not the one the open asked for. */
  journalMode: string;
  /** Always true here, and stated so the report says which program produced it. */
  daemonless: boolean;
}

/**
 * Migrates one disposable copy through the approved chain and reads the result back.
 *
 * The reconciliation packet did this with `node --input-type=module -e`, importing `openDb` from
 * the deployment's `dist`. That is a private import spelled out in a runbook: nothing versions it,
 * nothing tests it, and the operator proving a chain during an incident is running a program they
 * wrote at the keyboard. This is the same act with an owner.
 *
 * **The operator's pathname is resolved exactly once, into a descriptor, and every later decision
 * is about that object.** `lstat(path)` and `open(path)` are two syscalls and a rename between
 * them is invisible to both, so a command that verifies a pathname and then hands the same
 * pathname to SQLite has verified one thing and opened another. Checking harder does not help; the
 * counterexample is to hold an unrelated descriptor on the approved file, point the pathname at an
 * intruder across the open, and put it back.
 *
 * So the descriptor is the authority, and `native/fd-vfs` makes SQLite use it: the connection below
 * opens the operator's own pathname, and the bound VFS hands it a duplicate of the descriptor this
 * function verified. Nothing is staged and nothing is written back — the migration happens in the
 * approved file itself, through a handle that cannot be redirected.
 */
export const migrateApprovedCopy = (databasePath: string): ApprovedCopyMigrationReport => {
  /*
   * The lock comes first, before anything is opened or bound.
   *
   * Leaving it to `Db` was wrong in a way only two processes show: both could bind the same inode
   * and open it before either reached `withMigrationExclusivity`, because the bound VFS's locking
   * methods are deliberately no-ops — this command holds the directory lock, so there is nothing
   * else to exclude *once it holds it*. Without it the loser could migrate a database the winner
   * had already migrated, or restore its own pre-migration image over the winner's result and
   * report success. A descriptor that cannot be moved is not a promise that its bytes are still
   * what they were.
   *
   * The path is spelled exactly as `withMigrationExclusivity` spells it — `dirname` without
   * resolution — because a lock at `/var/...` and a lock at `/private/var/...` are two files and
   * would exclude nobody.
   */
  const lock = new SingleInstanceLock(join(dirname(databasePath), "agentcpd.lock"));
  const acquired = lock.acquire(new Date().toISOString());
  if (!acquired.allowed) {
    throw acpError(
      acquired.reasonCode,
      "refusing to migrate a copy while another process holds the state lock",
      { ...acquired.evidence },
    );
  }
  try {
    // Everything below is decided under the lease. Shape questions come first because `open`
    // follows a symbolic link, and following one would put the descriptor on a file nobody named.
    const named = lstatSync(databasePath, { throwIfNoEntry: false });
    if (!named) throw acpError(ReasonCode.INTERNAL_ERROR, "the named copy does not exist", {});
    if (named.isSymbolicLink()) {
      throw acpError(ReasonCode.INTERNAL_ERROR, "refusing a symbolic link: name the copy itself", {});
    }
    if (!named.isFile()) {
      throw acpError(ReasonCode.INTERNAL_ERROR, "refusing a target that is not a regular file", {});
    }
    // A copy handed to this command has to be at rest. In WAL mode the main file's header can lag
    // behind committed frames living in the sidecar, so a copy with a non-empty log beside it is
    // one whose version cannot be read from its header — and a bound connection cannot own a
    // shared-memory family, so it could not replay that log either.
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${databasePath}${suffix}`;
      if (existsSync(sidecar) && statSync(sidecar).size > 0) {
        throw acpError(
          ReasonCode.INTERNAL_ERROR,
          `refusing a copy with a non-empty ${suffix.slice(1)} beside it: name it at rest`,
          {},
        );
      }
    }

    const control = FdVfsControl.load();
    try {
      return withBoundDescriptor(control, databasePath, (descriptor) => {
        // Identity, link count, version and approval are all read here — under the lease, and from
        // the descriptor this command holds rather than from the pathname a second time.
        const opened = fstatSync(descriptor);
        const target: TargetIdentity = {
          path: realpathSync(databasePath),
          device: opened.dev,
          inode: opened.ino,
        };
        const fromVersion = assertApprovedCopyIdentity(databasePath, descriptor, target);

        const writer = new Db(databasePath, { migrationLock: lock });
        try {
          /*
           * The mode SQLite established, not the one it was asked for. `Db` requests WAL on every
           * file-backed open, and a bound connection has no shared-memory support, so SQLite
           * declines and stays on a rollback journal — silently, by returning the old mode rather
           * than an error. Asserting the request would assert nothing.
           */
          const mode = String(
            (writer.get<{ journal_mode: string }>("SELECT journal_mode FROM pragma_journal_mode") ??
              { journal_mode: "" }).journal_mode,
          ).toLowerCase();
          if (mode === "wal" || mode === "") {
            throw acpError(
              ReasonCode.INTERNAL_ERROR,
              `a bound migration must run on a rollback journal and this one reports ${mode || "nothing"}`,
              {},
            );
          }

          /*
           * What this writer did, not what the file happens to look like.
           *
           * Reading the version back and calling it success would report someone else's migration
           * as this command's: a second process arriving after the first finished would find the
           * final version, an absent approval, and print `fromVersion: 25` with nothing of its own
           * behind it. Success therefore requires that *this* open applied *this* approval.
           */
          const applied = writer.appliedMigrationApproval;
          if (applied === null) {
            throw acpError(
              ReasonCode.INTERNAL_ERROR,
              "this open applied no migration, so there is no approved chain to report",
              {},
            );
          }
          const toVersion = Number(
            (writer.get<{ user_version: number }>("SELECT user_version FROM pragma_user_version") ??
              { user_version: 0 }).user_version,
          );
          if (toVersion !== SCHEMA_VERSION) {
            throw acpError(
              ReasonCode.INTERNAL_ERROR,
              `the copy ended at ${toVersion} and this build declares ${SCHEMA_VERSION}`,
              {},
            );
          }
          const receipts = writer.all<{ id: string; checksum: string | null }>(
            `SELECT migration_id AS id, checksum FROM schema_migrations
              WHERE version > ? ORDER BY version`,
            [fromVersion],
          );
          const planned = migrationPlanFrom(fromVersion).migrations;
          if (
            receipts.length !== planned.length ||
            receipts.some((receipt, index) => receipt.id !== planned[index])
          ) {
            throw acpError(
              ReasonCode.INTERNAL_ERROR,
              "the receipts on file are not the ordered chain this command approved",
              {},
            );
          }

          return {
            fromVersion: applied.fromVersion,
            toVersion,
            migrations: receipts.map((receipt) => ({
              id: receipt.id,
              checksum: /^sha256:[a-f0-9]{64}$/.test(receipt.checksum ?? ""),
            })),
            approvalRetired: writer.migrationApprovalRetirement?.retired ?? false,
            journalMode: mode,
            daemonless: true,
          };
        } finally {
          // Closed inside the binding, which is released inside the lease: a release is refused
          // while any file of the binding is open, and the lease must outlive both.
          writer.close();
        }
      });
    } finally {
      control.close();
    }
  } finally {
    lock.release();
  }
};
