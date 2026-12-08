#!/usr/bin/env node
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

import { isAcpError } from "../core/errors.ts";
import { systemClock } from "../core/clock.ts";
import { readOwnerIdentities } from "../ceo/owner-authority.ts";
import { SingleInstanceLock, holderProvenGone } from "./single-instance.ts";
import { TERMINAL_RUN_STATES } from "../domain/run-state.ts";
import { realWorkspaceProbe } from "../guard/workspace-probe.ts";
import { ManagedWriteGuard } from "../guard/managed-write-guard.ts";
import { ProjectRegistry } from "../registry/project-registry.ts";
import { AuditLog } from "./audit.ts";
import { backupDatabase, pruneAutomaticBackups, restoreDatabase } from "./backup.ts";
import { Db } from "./database.ts";
import { withDatabaseSnapshot } from "./database-snapshot.ts";
import {
  approveMigration,
  assertMigrationApproved,
  migrationApprovalPath,
  migrationPlanFrom,
  migrationRefusalPath,
  readMigrationApproval,
} from "./migration-approval.ts";
import { SCHEMA_VERSION } from "./migrations.ts";
import { targetIdentityOf } from "./target-identity.ts";
import { assertPrivateDatabaseFiles, assertPrivatePath, databaseSidecarPaths, ensurePrivateDirectory } from "./state-preflight.ts";
import { classifyStaleRows, expireStaleRows, parseBuzzEvents, type StaleEvidence, type StaleRow } from "../outbox/expire-stale.ts";

const readApprovalForReport = (databasePath: string): unknown => {
  try {
    return readMigrationApproval(databasePath);
  } catch (error) {
    return { unreadable: migrationApprovalPath(databasePath), error: String(error) };
  }
};

const readJsonIfPresent = (path: string): unknown => {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return { unreadable: path };
  }
};

const defaultDatabasePath = (): string => join(homedir(), ".agent-control-plane", "state.sqlite");

const USAGE = `agentcpd-state — database backup, restore, migration approval and project suspension

  agentcpd-state backup [--database /absolute/state.sqlite] [--output /absolute/backup.sqlite]
  agentcpd-state restore <backup.sqlite> --confirm-restore [--database /absolute/state.sqlite]
  agentcpd-state migration-plan [--database /absolute/state.sqlite]
  agentcpd-state approve-migration --approved-by <who> --confirm-migration [--database /absolute/state.sqlite]
  agentcpd-state suspend-project --project-id <id> --approved-by <who> --confirm-suspend [--database /absolute/state.sqlite]
  agentcpd-state migrate-approved --database /absolute/state.sqlite --confirm-migration
  agentcpd-state expire-stale [--buzz-events /absolute/events.json] [--superseded <messageId>=<eventId>]... [--apply] [--database /absolute/state.sqlite]

Backup uses SQLite's online backup API and may run while agentcpd is running.
Restore refuses a live agentcpd lock; stop the launchd job first. It preserves the
replaced database under <state-dir>/backups/ before installing the checked snapshot.

migration-plan reads the database read-only and reports what a start with these bytes
would do to it — the version it is at, the version this build declares, the ordered
migrations between them, any approval already on file, and the last refusal report. It
is the observation path that still answers when the daemon will not start.

approve-migration is the owner's decision to let that happen. It refuses a live agentcpd
lock, takes the recovery point the approval will rest on, and writes an approval naming
the exact chain. It approves one migration between two named versions, not migrations in
general: after the chain runs, the approval no longer matches anything.

suspend-project is an offline owner action for a registered project whose checkout is unavailable.
It refuses a live daemon and a database at any other schema version, records the owner's name in
the PROJECT_SUSPENDED audit row, and leaves resuming to the existing owner paths.

migrate-approved applies the approved chain to the named database offline and exits, so an upgrade
can be verified, and rolled back to the pair sealed before it, before the daemon writes anything. It
opens the database exactly as the daemon's first open does (the approval check, the schema chain, the
internal backup, the approval retired), holds agentcpd.lock for the whole command, and refuses a held
lock, a missing approval, a database at no migratable version, and a missing database. It has no
default --database. It starts nothing and writes nothing but the migration's own rows.

expire-stale classifies, row by row, the outbox rows the removed CEO notice route left behind and the owner and
peer messages SENT to a CTO and never settled (src/outbox/expire-stale.ts) and prints each id with its verdict and reason. It reads a
private copy and changes nothing unless --apply is given; --apply refuses a live agentcpd, moves the EXPIRE rows
to EXPIRED and writes one audit record per batch. --buzz-events is the relay events of the rooms those messages
came from (the output of \`buzz messages get\`, as an array or one per line); an event counts only when its id
matches its fields (and its signature, when it carries one). --superseded names a later event in that file that
superseded a message.
`;

const COMMANDS = [
  "backup",
  "restore",
  "migration-plan",
  "approve-migration",
  "suspend-project",
  "migrate-approved",
  "expire-stale",
] as const;
type Command = (typeof COMMANDS)[number];

const isCommand = (value: string | undefined): value is Command =>
  value !== undefined && (COMMANDS as readonly string[]).includes(value);

interface Parsed {
  command: Command;
  databasePath: string;
  output: string | null;
  backupPath: string | null;
  confirmed: boolean;
  approvedBy: string | null;
  confirmedMigration: boolean;
  projectId: string | null;
  confirmedSuspend: boolean;
  buzzEvents: string | null;
  superseded: Map<string, string>;
  apply: boolean;
}

const parse = (argv: string[]): Parsed => {
  const [command, ...tokens] = argv;
  if (!isCommand(command)) throw new Error(USAGE);
  let databasePath = defaultDatabasePath();
  let output: string | null = null;
  let backupPath: string | null = null;
  let confirmed = false;
  let approvedBy: string | null = null;
  let confirmedMigration = false;
  let projectId: string | null = null;
  let confirmedSuspend = false;
  let buzzEvents: string | null = null;
  const superseded = new Map<string, string>();
  let apply = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (token === "--database") {
      databasePath = tokens[index + 1] ?? "";
      index += 1;
    } else if (token === "--output") {
      output = tokens[index + 1] ?? "";
      index += 1;
    } else if (token === "--approved-by") {
      approvedBy = tokens[index + 1] ?? "";
      index += 1;
    } else if (token === "--project-id") {
      projectId = tokens[index + 1] ?? "";
      index += 1;
    } else if (token === "--confirm-migration") {
      confirmedMigration = true;
    } else if (token === "--confirm-suspend") {
      confirmedSuspend = true;
    } else if (token === "--confirm-restore") {
      confirmed = true;
    } else if (command === "expire-stale" && token === "--buzz-events" && buzzEvents === null) {
      buzzEvents = tokens[index + 1] ?? "";
      index += 1;
    } else if (command === "expire-stale" && token === "--superseded") {
      const [messageId = "", eventId = ""] = (tokens[index + 1] ?? "").split("=");
      if (!messageId || !/^[0-9a-f]{64}$/u.test(eventId)) {
        throw new Error(`--superseded takes <messageId>=<64-hex event id>\n\n${USAGE}`);
      }
      superseded.set(messageId, eventId);
      index += 1;
    } else if (command === "expire-stale" && token === "--apply") {
      apply = true;
    } else if (!token.startsWith("--") && command === "restore" && backupPath === null) {
      backupPath = token;
    } else {
      throw new Error(`unknown or misplaced argument: ${token}\n\n${USAGE}`);
    }
  }
  if (!isAbsolute(databasePath) || (output !== null && !isAbsolute(output)) || (backupPath !== null && !isAbsolute(backupPath)) ||
      (buzzEvents !== null && !isAbsolute(buzzEvents))) {
    throw new Error("database, output and backup paths must be absolute");
  }
  if (command === "restore" && (!backupPath || !confirmed)) {
    throw new Error(`restore requires an absolute backup path and --confirm-restore\n\n${USAGE}`);
  }
  if (command === "approve-migration" && (!confirmedMigration || approvedBy === null)) {
    throw new Error(
      `approve-migration requires --approved-by <who> and --confirm-migration\n\n${USAGE}`,
    );
  }
  if (command === "suspend-project") {
    if (!projectId?.trim()) {
      throw new Error(`suspend-project requires --project-id <id>\n\n${USAGE}`);
    }
    if (!approvedBy?.trim() || !confirmedSuspend) {
      throw new Error(`suspend-project requires --approved-by <who> and --confirm-suspend\n\n${USAGE}`);
    }
    const allowed = new Set(["--database", "--project-id", "--approved-by", "--confirm-suspend"]);
    const seen = new Set<string>();
    for (const token of tokens) {
      if (!token.startsWith("--")) continue;
      if (!allowed.has(token) || seen.has(token)) {
        throw new Error(`unknown or repeated suspend-project argument: ${token}\n\n${USAGE}`);
      }
      seen.add(token);
    }
  } else if (projectId !== null || confirmedSuspend) {
    throw new Error(`--project-id and --confirm-suspend belong to suspend-project\n\n${USAGE}`);
  }
  if (command === "migrate-approved") {
    // A closed grammar: a command that rewrites the live database does not get a default for which
    // one, and does not run unconfirmed.
    const allowed = new Set(["--database", "--confirm-migration"]);
    const seen = new Map<string, number>();
    for (const token of tokens) {
      if (!token.startsWith("--")) continue;
      seen.set(token, (seen.get(token) ?? 0) + 1);
      if (!allowed.has(token)) throw new Error(`migrate-approved does not take ${token}\n\n${USAGE}`);
    }
    const repeated = [...seen.entries()].filter(([, count]) => count > 1).map(([flag]) => flag);
    if (repeated.length > 0) {
      throw new Error(`migrate-approved takes each of ${repeated.sort().join(", ")} once\n\n${USAGE}`);
    }
    if (!seen.has("--database")) {
      throw new Error(`migrate-approved requires --database <absolute path>\n\n${USAGE}`);
    }
    if (!confirmedMigration) {
      throw new Error(`migrate-approved requires --confirm-migration\n\n${USAGE}`);
    }
  }
  if (command === "backup" && backupPath !== null) throw new Error(USAGE);
  return {
    command,
    databasePath,
    output,
    backupPath,
    confirmed,
    approvedBy,
    confirmedMigration,
    projectId,
    confirmedSuspend,
    buzzEvents,
    superseded,
    apply,
  };
};

/**
 * Who holds the state lock, or null when nobody can. This build's daemon holds `agentcpd.lock` as a
 * private directory with its record in `holder.json` (#1070); an earlier build's lock is that path as
 * a regular file. Fail closed on the directory: this command goes on only when the record names a
 * holder proven gone (`holderProvenGone`: a confirmed ESRCH or a readable start token that differs);
 * a running or unprovable holder is returned so the caller refuses naming it, and a missing or
 * unreadable record refuses. The directory is only read here, never removed or replaced. Anything
 * else at the path that is not a regular file — a symbolic link, a socket — is refused as insecure.
 */
const daemonIsLive = (databasePath: string): { pid: number; startedAt: string } | null => {
  ensurePrivateDirectory(dirname(databasePath));
  const lockPath = join(dirname(databasePath), "agentcpd.lock");
  let standing;
  try {
    standing = lstatSync(lockPath);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
  if (standing.isDirectory()) {
    assertPrivatePath(lockPath, "directory");
    const recordPath = join(lockPath, "holder.json");
    if (!existsSync(recordPath)) {
      throw new Error(
        "agentcpd's lock directory holds no holder record, so whether a daemon holds it cannot be shown; start agentcpd " +
          "once to reclaim it, or remove it only after confirming no agentcpd is running",
      );
    }
    assertPrivatePath(recordPath, "file");
    const holder = new SingleInstanceLock(lockPath).read();
    if (!holder) {
      throw new Error("agentcpd's holder record cannot be read; remove the lock directory only after confirming no agentcpd is running");
    }
    return holderProvenGone(holder) ? null : { pid: holder.pid, startedAt: holder.startedAt };
  }
  assertPrivatePath(lockPath, "file");
  const lock = new SingleInstanceLock(lockPath).read();
  if (!lock) {
    throw new Error("agentcpd lock is malformed; wait for its writer or remove it only after confirming the daemon stopped");
  }
  try {
    process.kill(lock.pid, 0);
    return { pid: lock.pid, startedAt: lock.startedAt };
  } catch {
    return null;
  }
};

/** Read the main-file version without asking SQLite to materialize WAL or SHM on a refusal. */
const offlineSchemaVersion = (databasePath: string): number => {
  assertPrivateDatabaseFiles(databasePath);
  // A version committed only in a WAL is not in the main header. Refuse instead of guessing or
  // opening SQLite, which can create sidecars even in read-only mode.
  if (databaseSidecarPaths(databasePath).some((path) => existsSync(path))) {
    throw new Error("offline suspension requires a checkpointed database without journal sidecars");
  }
  const fd = openSync(databasePath, "r");
  try {
    const header = Buffer.alloc(100);
    if (readSync(fd, header, 0, header.length, 0) !== header.length ||
        !header.subarray(0, 16).equals(Buffer.from("SQLite format 3\0"))) {
      throw new Error("offline suspension requires a valid SQLite database header");
    }
    return header.readUInt32BE(60);
  } finally {
    closeSync(fd);
  }
};

/**
 * The migration a daemon's first open would perform, performed alone (migrate-before-start).
 *
 * `new Db(path)` is that open: it checks the approval against this database and chain, applies the
 * chain after taking its own internal backup, and retires the approval. Nothing else is called here,
 * so nothing else is written: no audit row (the daemon's `SCHEMA_MIGRATION_APPROVAL_SPENT` is the
 * daemon's, and is not what the approved-chain replay a rollback runs expects), no repository
 * observation, no capacity or outbox row. The lock is the daemon's, taken before the database is
 * opened and held until it is closed, so a daemon cannot start between the approval check and the
 * last page. A database that would not migrate (absent, unversioned, already current) is refused
 * before it is opened, because opening one of those would create or bootstrap it.
 */
const migrateApprovedInPlace = (databasePath: string): {
  databasePath: string;
  fromVersion: number;
  toVersion: number;
  migrations: string[];
  approvedBy: string;
  approvalRetired: boolean;
} => {
  // Every refusal below happens before SQLite opens the file itself: what is read, is read from a private
  // copy, because even a read-only connection to a WAL database creates `-shm` and `-wal` beside it.
  if (!existsSync(databasePath)) throw new Error(`refusing to migrate: ${databasePath} does not exist`);
  ensurePrivateDirectory(dirname(databasePath));
  const lock = new SingleInstanceLock(join(dirname(databasePath), "agentcpd.lock"));
  const acquired = lock.acquire(systemClock.nowIso());
  if (!acquired.allowed) {
    throw new Error(`refusing to migrate while another process holds the state lock: ${acquired.message}`);
  }
  try {
    // Judged from a private copy, whatever sits beside the file: a write-ahead log or hot journal is
    // recovered in the copy, so the version is the true one, and nothing about the original (its bytes,
    // its sidecars) moves on a refusal. Size says nothing about whether frames remain, so no sidecar is a
    // reason to refuse; the open below takes the file as the daemon's first open would.
    assertPrivateDatabaseFiles(databasePath);
    const version = withDatabaseSnapshot(databasePath, (copy) => Number(copy.pragma("user_version", { simple: true })));
    if (version === 0) {
      throw new Error("refusing to migrate a database that carries no schema version; it has nothing to migrate from");
    }
    if (version === SCHEMA_VERSION) {
      throw new Error(`refusing to migrate: the database is already at schema version ${SCHEMA_VERSION}, this build's`);
    }
    // The daemon's own approval check, asked before the database is opened. `Db` asks it again under
    // the lock and is the one that is relied on; this one makes a refusal read-only, because an open
    // sets the journal mode and a refused migration should leave the file's bytes as they were.
    assertMigrationApproved(
      databasePath,
      targetIdentityOf(databasePath),
      migrationPlanFrom(version),
      null,
    );
    const db = new Db(databasePath, { migrationLock: lock });
    try {
      const applied = db.appliedMigrationApproval;
      if (applied === null) {
        throw new Error("this open applied no migration, so there is no approved chain to report");
      }
      const toVersion = Number(
        (db.get<{ user_version: number }>("SELECT user_version FROM pragma_user_version") ?? { user_version: 0 }).user_version,
      );
      return {
        databasePath,
        fromVersion: applied.fromVersion,
        toVersion,
        migrations: [...applied.migrations],
        approvedBy: applied.approvedBy,
        approvalRetired: db.migrationApprovalRetirement?.retired ?? false,
      };
    } finally {
      db.close();
    }
  } finally {
    lock.release();
  }
};

/** `expire-stale`: a dry run reads a private copy; `--apply` holds the daemon's lock and writes in one transaction. */
const expireStale = (parsed: Parsed): { databasePath: string; applied: boolean; summary: Record<string, { expire: number; keep: number }>; rows: StaleRow[] } => {
  const evidence: StaleEvidence = {
    events: parsed.buzzEvents === null ? [] : parseBuzzEvents(readFileSync(parsed.buzzEvents, "utf8")),
    superseded: parsed.superseded,
  };
  const report = (rows: StaleRow[], applied: boolean) => {
    const summary: Record<string, { expire: number; keep: number }> = {};
    for (const row of rows) {
      const counts = summary[row.batch] ??= { expire: 0, keep: 0 };
      if (row.verdict === "EXPIRE") counts.expire += 1;
      else counts.keep += 1;
    }
    return { databasePath: parsed.databasePath, applied, summary, rows };
  };
  if (!parsed.apply) return report(withDatabaseSnapshot(parsed.databasePath, (copy) => classifyStaleRows({
    get: <T>(sql: string, params: unknown[] = []) => copy.prepare(sql).get(...params) as T | undefined,
    all: <T>(sql: string, params: unknown[] = []) => copy.prepare(sql).all(...params) as T[],
  }, evidence)), false);
  const holder = daemonIsLive(parsed.databasePath);
  if (holder) {
    throw new Error(`refusing to expire rows while agentcpd pid ${holder.pid} holds the state lock (started ${holder.startedAt})`);
  }
  const lock = new SingleInstanceLock(join(dirname(parsed.databasePath), "agentcpd.lock"));
  const acquired = lock.acquire(systemClock.nowIso());
  if (!acquired.allowed) throw new Error(`refusing to expire rows while another process holds the state lock: ${acquired.message}`);
  try {
    const version = offlineSchemaVersion(parsed.databasePath);
    if (version !== SCHEMA_VERSION) {
      throw new Error(`refusing to expire rows: database schema version ${version} differs from build ${SCHEMA_VERSION}`);
    }
    const db = new Db(parsed.databasePath, { migrationLock: lock });
    try {
      const audit = new AuditLog(db, systemClock);
      return report(db.tx(() => {
        const rows = classifyStaleRows(db, evidence);
        const expired = new Set(expireStaleRows(db, audit, rows).map((row) => row.messageId));
        // A row classified EXPIRE that had moved meanwhile was left alone; it is reported as kept.
        return rows.map((row) => row.verdict === "EXPIRE" && !expired.has(row.messageId)
          ? { ...row, verdict: "KEEP" as const, reason: "MOVED_BEFORE_EXPIRY" } : row);
      }), true);
    } finally {
      db.close();
    }
  } finally {
    lock.release();
  }
};

export const main = async (argv: string[]): Promise<number> => {
  const parsed = parse(argv);
  if (parsed.command === "backup") {
    const backup = parsed.output === null
      ? await backupDatabase(parsed.databasePath)
      : await backupDatabase(parsed.databasePath, parsed.output);
    if (parsed.output === null) pruneAutomaticBackups(parsed.databasePath);
    process.stdout.write(`${JSON.stringify({ backup }, null, 2)}\n`);
    return 0;
  }

  if (parsed.command === "migration-plan") {
    // Read from a private copy: opening the file itself, even read-only, leaves `-shm` and a zero-length
    // `-wal` beside a WAL database, which is a change the next offline step then has to work around.
    const version = withDatabaseSnapshot(parsed.databasePath, (copy) =>
      Number(copy.pragma("user_version", { simple: true })),
    );
    process.stdout.write(
      `${JSON.stringify(
        {
          databasePath: parsed.databasePath,
          onDiskVersion: version,
          buildVersion: SCHEMA_VERSION,
          // A start that does not migrate is the ordinary case and says so with an empty plan,
          // rather than by this command having nothing to print.
          plan: version === SCHEMA_VERSION || version === 0 ? null : migrationPlanFrom(version),
          target: targetIdentityOf(parsed.databasePath),
          // Reported, never thrown on: this is the command an owner runs *because* something is
          // wrong, so a malformed approval has to be visible here rather than take the reading
          // down with it. A file naming this build's version while the database already has it
          // is bookkeeping whose rename failed (#747) — inert, and repaired on the next open.
          approvalOnFile: readApprovalForReport(parsed.databasePath),
          approvalIsStale: version === SCHEMA_VERSION && existsSync(migrationApprovalPath(parsed.databasePath)),
          lastRefusal: readJsonIfPresent(migrationRefusalPath(parsed.databasePath)),
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  if (parsed.command === "approve-migration") {
    // The approval's recovery point has to be an image of a database nobody is writing to. A
    // live daemon also means the migration this approves would race that process's handle.
    const holder = daemonIsLive(parsed.databasePath);
    if (holder) {
      throw new Error(
        `refusing to approve a migration while agentcpd pid ${holder.pid} holds the state lock (started ${holder.startedAt})`,
      );
    }
    const approval = approveMigration(parsed.databasePath, parsed.approvedBy!);
    process.stdout.write(
      `${JSON.stringify({ approval, approvalPath: migrationApprovalPath(parsed.databasePath) }, null, 2)}\n`,
    );
    return 0;
  }

  if (parsed.command === "suspend-project") {
    // The approver is the account the kernel says is running this command (its uid's name, not an
    // environment variable), the same same-uid authority the daemon's sockets admit. A name the
    // caller merely types is not an identity. The approval is the owner's only if that account is
    // also a cli owner declared out of band, in the `owner-identities` file the daemon's owner
    // authority reads; an absent or empty declaration authorises nobody.
    const approvedBy = parsed.approvedBy!.trim();
    const account = userInfo().username;
    if (approvedBy !== account) {
      throw new Error(`refusing to suspend a project: ${approvedBy} is not the account running this command`);
    }
    const owners = readOwnerIdentities(join(dirname(parsed.databasePath), "owner-identities"));
    if (!owners.some((owner) => owner.channel === "cli" && owner.actor === approvedBy)) {
      throw new Error(`refusing to suspend a project: ${approvedBy} is not a declared cli owner identity`);
    }
    const holder = daemonIsLive(parsed.databasePath);
    if (holder) {
      throw new Error(
        `refusing to suspend a project while agentcpd pid ${holder.pid} holds the state lock (started ${holder.startedAt})`,
      );
    }
    // The VFS does not provide locking. Hold the daemon's lease before a version read or Db
    // open, and keep it until the registry write, audit append and handle close have completed.
    const lock = new SingleInstanceLock(join(dirname(parsed.databasePath), "agentcpd.lock"));
    const acquired = lock.acquire(systemClock.nowIso());
    if (!acquired.allowed) {
      throw new Error(`refusing to suspend a project while another process holds the state lock: ${acquired.message}`);
    }
    try {
      const version = offlineSchemaVersion(parsed.databasePath);
      if (version !== SCHEMA_VERSION) {
        throw new Error(`refusing to suspend a project: database schema version ${version} differs from build ${SCHEMA_VERSION}`);
      }
      const db = new Db(parsed.databasePath, { migrationLock: lock });
      try {
        const audit = new AuditLog(db, systemClock);
        const guard = new ManagedWriteGuard(db, realWorkspaceProbe, audit, systemClock);
        const projects = new ProjectRegistry(db, systemClock, audit, guard);
        db.tx(() => {
          if (!projects.get(parsed.projectId!)) {
            throw new Error(`unknown project id: ${parsed.projectId}`);
          }
          // Offline, nothing can checkpoint a run or stop a CTO the way CtoLifecycle.suspendProject
          // does, and suspending under live work would leave that work authorised while the doctor
          // stops reporting its missing checkout. So this door opens only on a quiet project.
          const terminal = TERMINAL_RUN_STATES.map(() => "?").join(", ");
          const openRuns = db.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND state NOT IN (${terminal})`,
            [parsed.projectId!, ...TERMINAL_RUN_STATES],
          )?.n ?? 0;
          // Matched on the project, not on the role key's text: run- and task-scoped keys end in
          // their own ids, and a suffix pattern also matches another project's key.
          const activeBindings = db.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM assignments a
              WHERE a.status = 'ACTIVE'
                AND (a.project_id = ?
                     OR a.run_id IN (SELECT run_id FROM runs WHERE project_id = ?)
                     OR a.task_id IN (SELECT t.task_id FROM tasks t JOIN runs r ON r.run_id = t.run_id
                                       WHERE r.project_id = ?))`,
            [parsed.projectId!, parsed.projectId!, parsed.projectId!],
          )?.n ?? 0;
          if (openRuns > 0 || activeBindings > 0) {
            throw new Error(
              `refusing to suspend project ${parsed.projectId} offline: ${openRuns} unfinished run(s) and ` +
              `${activeBindings} active binding(s); suspend it through the running daemon's owner path instead`,
            );
          }
          const result = projects.setSuspended(parsed.projectId!, true, true, {
            approvedBy,
            source: "agentcpd-state",
          });
          if (!result.allowed) throw new Error(result.message);
        });
      } finally {
        db.close();
      }
    } finally {
      lock.release();
    }
    process.stdout.write(`${JSON.stringify({
      projectId: parsed.projectId,
      suspended: true,
      approvedBy: parsed.approvedBy!.trim(),
    })}\n`);
    return 0;
  }

  if (parsed.command === "migrate-approved") {
    process.stdout.write(`${JSON.stringify(migrateApprovedInPlace(parsed.databasePath), null, 2)}\n`);
    return 0;
  }

  if (parsed.command === "expire-stale") {
    process.stdout.write(`${JSON.stringify(expireStale(parsed), null, 2)}\n`);
    return 0;
  }


  const live = daemonIsLive(parsed.databasePath);
  if (live) {
    throw new Error(`refusing restore while agentcpd pid ${live.pid} holds the state lock (started ${live.startedAt})`);
  }
  const restored = restoreDatabase(parsed.databasePath, parsed.backupPath!);
  process.stdout.write(`${JSON.stringify({ restored }, null, 2)}\n`);
  return 0;
};

/**
 * Whether this module is the process entrypoint, not merely importable from one.
 *
 * `import.meta.url` is always the realpath Node resolved the module through, but
 * `process.argv[1]` is whatever path the caller passed — including a symlink, such as
 * `<state root>/current` (#1052). Comparing the literal URL against a symlinked `argv[1]` never
 * matches, so running this CLI through that link silently exits 0 having done nothing. Resolving
 * both sides to their realpath keeps the check correct across symlinks; a path that cannot be
 * resolved (missing, unreadable, a dangling link) is treated as "not main" rather than thrown.
 */
const isMainModule = (): boolean => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
};

if (isMainModule()) {
  // `process.exitCode`, not `process.exit()` (#1348): on macOS a write to a pipe is asynchronous,
  // and exiting at once dropped whatever the reader had not taken yet — it got the first 512 bytes
  // of the JSON. The process ending on its own waits for stdout and stderr to flush.
  void main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      const body = isAcpError(error)
        ? { reasonCode: error.reasonCode, message: error.message, evidence: error.evidence }
        : { message: error instanceof Error ? error.message : String(error) };
      process.stderr.write(`${JSON.stringify(body, null, 2)}\n`);
      process.exitCode = 1;
    });
}
