import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { captureRollbackPointSync, nextBackupPath } from "../../src/db/backup.ts";
import { Db, SCHEMA_VERSION } from "../../src/db/database.ts";
import { MIGRATION_APPROVAL_FORMAT, approveMigration, migrationPlanFrom, type MigrationApproval } from "../../src/db/migration-approval.ts";
import { MIGRATIONS, V64_DROPPED_TABLES, installMigrationLedger } from "../../src/db/migrations.ts";
import { targetIdentityOf } from "../../src/db/target-identity.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);
afterEach(() => vi.restoreAllMocks());

const NOW = "2026-12-30T00:00:00.000Z";
/** schema.sql as v63 shipped it (be983803), frozen: v64 runs on databases it made. */
const V63_SCHEMA = readFileSync(new URL("../fixtures/schema-v63.sql", import.meta.url), "utf8")
  .replace(/^\s*PRAGMA\s+(?:journal_mode|foreign_keys|synchronous)\s*=\s*[^;]+;\s*$/gim, "");
const TRIGGER = /CREATE TRIGGER IF NOT EXISTS \w+\n[\s\S]*?\nEND;/g;
const DIGEST = `sha256:${"a".repeat(64)}`;

type Row = Record<string, unknown>;
interface Column { name: string; type: string; pk: number; notnull: number }
interface ForeignKey { id: number; table: string; from: string; to: string | null }

const stateDir = (): string => {
  const dir = join(tempDir("acp-v64-"), "state");
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o700);
  return dir;
};

/**
 * The rows the steps of v64 act on, merged over the generated row of the same index; a table's list also sets how
 * many rows it gets (two otherwise).
 */
const SHAPED: Record<string, Row[]> = {
  assignments: [
    { role: "WORKER", status: "ACTIVE", revoked_at: null, revoked_reason: null },
    { role: "PRIMARY_CTO", status: "ACTIVE", revoked_at: null, revoked_reason: null },
    { role: "BLIND_REVIEWER", status: "REVOKED", revoked_at: NOW, revoked_reason: "done" },
    { role: "OPTIONAL_ADVERSARIAL_REVIEWER", status: "ACTIVE", revoked_at: null, revoked_reason: null },
  ],
  outbox: [
    { kind: "RUN_DISPATCH", status: "PENDING", run_id: "run.0" },
    { kind: "CEO_NOTIFICATION", status: "SENT", run_id: "run.1" },
    { kind: "CEO_NOTIFICATION", status: "PENDING", run_id: null },
    { kind: "RUN_DISPATCH", status: "ACKED", run_id: "run.3" },
    { kind: "HANDOFF_PACKAGE", status: "IN_FLIGHT", run_id: null },
  ],
  repositories: [
    { project_id: "projects.project_id.0", repository_role: "primary", retired_at: null, checkout_path: "/home/p/.acp-worker-checkouts/repo_0" },
    { project_id: "projects.project_id.1", repository_role: "primary", retired_at: NOW, checkout_path: "/home/p/.acp-worker-checkouts/repo_1" },
  ],
  resident_project_provisioning: [
    { project_id: "projects.project_id.0", status: "COMPLETE", allocation_json: '{"clonePath":"/home/p/zero"}' },
    { project_id: "projects.project_id.1", status: "RETIRED", allocation_json: '{"clonePath":"/home/p/one"}' },
  ],
};

/** Columns whose CHECK the generator cannot read off the table, by row index. */
const FIXED: Record<string, (i: number) => Row> = {
  manifest_first_activation_grants: () => ({ workflow_revisions_json: '["r1"]' }),
  resource_claims: () => ({ declared_path: "/p" }),
  peer_message_carries: () => ({ outcome: "REFUSED", refusal: "DIFFERENT_LINEAGE", from_binding_generation: 1, to_binding_generation: 2 }),
  peer_message_refusal_notices: () => ({ entry: "OWED", reason: "REVOKED" }),
  peer_message_notice_deliveries: (i) => ({ kind: "PROBE", event_id: `acp-notice-probe:${i}`, entry: "SETTLED", receipt_id: "r" }),
  holder_message_departures: () => ({ basis: "BACKFILL" }),
  holder_message_source_departures: () => ({ reason: "TURN_TERMINAL" }),
  github_receipts: () => ({ status: "APPLIED" }),
  canonical_turn_sources: () => ({ source_attempt: 1 }),
  canonical_turn_observations: () => ({ observed_outcome: "NEVER_ADMITTED", observing_authority: "ACP_PRE_DISPATCH" }),
};

const inList = (sql: string, column: string): string | number | undefined => {
  const match = new RegExp(`\\b${column}\\s+IN\\s*\\(\\s*(?:'([^']*)'|(-?\\d+))`, "i").exec(sql);
  if (match) return match[1] ?? Number(match[2]);
  return new RegExp(`\\b${column}\\s*=\\s*'([^']*)'`, "i").exec(sql)?.[1];
};

/** A value every CHECK of the column accepts, made unique by the row index; NULL where the column allows it. */
const valueFor = (table: string, sql: string, column: Column, i: number): unknown => {
  if (column.notnull === 0 && column.pk === 0) return null;
  const listed = inList(sql, column.name);
  if (listed !== undefined) return listed;
  const name = column.name;
  const type = column.type.toUpperCase();
  if (type.includes("INT")) return i + 1;
  if (type.includes("REAL")) return i + 1.5;
  if (type.includes("BLOB")) return Buffer.from(`${table}.${name}.${i}`);
  if (name.endsWith("_json")) return "{}";
  if (name.endsWith("_at") || name === "at") return `2026-12-0${i + 1}T00:00:00.000Z`;
  if (/digest|checksum|sha256/.test(name)) return `sha256:${createHash("sha256").update(`${table}.${name}.${i}`).digest("hex")}`;
  return `${table}.${name}.${i}`;
};

/**
 * Two rows (or SHAPED's) in every table, parents first so every foreign key names a real row, at rowids with gaps, before
 * any trigger exists, so no trigger's own rules decide what a v63 database may hold.
 */
const seedEveryTable = (raw: Database.Database): void => {
  const tables = (raw.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string; sql: string }[]);
  const columnsOf = new Map(tables.map((t) => [t.name, raw.pragma(`table_info("${t.name}")`) as Column[]]));
  const fks = new Map(tables.map((t) => [t.name, raw.pragma(`foreign_key_list("${t.name}")`) as ForeignKey[]]));
  const required = (table: string, fk: ForeignKey): boolean => {
    const column = columnsOf.get(table)!.find((c) => c.name === fk.from)!;
    return column.notnull === 1 || column.pk > 0;
  };
  const made = new Map<string, Row[]>();
  const pending = [...tables];
  while (pending.length > 0) {
    // Parents first; a nullable key stays NULL, so only a required one orders the tables.
    const next = pending.findIndex((t) => fks.get(t.name)!.every((fk) => fk.table === t.name || made.has(fk.table) || !required(t.name, fk)));
    if (next < 0) throw new Error(`foreign keys in a cycle: ${pending.map((t) => t.name).join(", ")}`);
    const [table] = pending.splice(next, 1);
    const columns = columnsOf.get(table!.name)!;
    const withoutRowid = /WITHOUT ROWID\s*$/i.test(table!.sql);
    const rowidAlias = columns.filter((c) => c.pk > 0).length === 1 && columns.find((c) => c.pk > 0)!.type.toUpperCase() === "INTEGER";
    const count = SHAPED[table!.name]?.length ?? 2;
    const existing = raw.prepare(`SELECT COUNT(*) AS n FROM "${table!.name}"`).get() as { n: number };
    if (existing.n > 0) {
      made.set(table!.name, raw.prepare(`SELECT * FROM "${table!.name}"`).all() as Row[]);
      continue;
    }
    const rows: Row[] = [];
    for (let i = 0; i < count; i++) {
      const row: Row = Object.fromEntries(columns.map((c) => [c.name, valueFor(table!.name, table!.sql, c, i)]));
      for (const fk of fks.get(table!.name)!.filter((key) => required(table!.name, key))) {
        const parents = made.get(fk.table) ?? rows;
        // A second key into the same table names another of its rows (a task never depends on itself).
        const parent = parents[(i + fk.id) % Math.max(parents.length, 1)];
        const to = fk.to ?? columnsOf.get(fk.table)!.find((c) => c.pk > 0)!.name;
        if (parent) row[fk.from] = parent[to];
      }
      Object.assign(row, FIXED[table!.name]?.(i) ?? {}, SHAPED[table!.name]?.[i] ?? {});
      const rowid = 7 + i * 13;
      if (rowidAlias) row[columns.find((c) => c.pk > 0)!.name] = rowid;
      const names = Object.keys(row);
      const extra = !withoutRowid && !rowidAlias;
      try {
        raw.prepare(`INSERT INTO "${table!.name}" (${extra ? "rowid, " : ""}${names.map((n) => `"${n}"`).join(", ")})
          VALUES (${extra ? "?, " : ""}${names.map(() => "?").join(", ")})`).run(...(extra ? [rowid] : []), ...names.map((n) => row[n]) as never[]);
      } catch (error) {
        throw new Error(`${table!.name} row ${i}: ${(error as Error).message} ${JSON.stringify(row)}`);
      }
      rows.push(row);
    }
    made.set(table!.name, rows);
  }
};

/** A trigger the live database still holds from an earlier step that schema.sql no longer defines; it names a dropped table. */
const LIVE_ONLY_TRIGGER = `CREATE TRIGGER inbound_messages_referenced_by_turn
BEFORE DELETE ON inbound_messages
WHEN EXISTS (
  SELECT 1 FROM canonical_turn_sources
   WHERE source_channel = OLD.channel AND source_nonce = OLD.nonce
)
BEGIN
  SELECT RAISE(ABORT, 'INBOUND_MESSAGE_REFERENCED_BY_TURN');
END;`;

/** A v63 database as v63's schema.sql made it, with rows in every table, its receipt and version. */
const buildV63 = (path: string): void => {
  const raw = new Database(path);
  try {
    raw.pragma("journal_mode = WAL");
    raw.exec(V63_SCHEMA.replace(TRIGGER, ""));
    seedEveryTable(raw);
    for (const trigger of V63_SCHEMA.match(TRIGGER) ?? []) raw.exec(trigger);
    raw.exec(LIVE_ONLY_TRIGGER);
    raw.function("acp_schema_migration_authorized", () => 1);
    installMigrationLedger(raw);
    raw.prepare("INSERT INTO schema_migrations (version, migration_id, checksum, applied_at) VALUES (63, 'v63-flow-ledger', ?, ?)").run(DIGEST, NOW);
    raw.pragma("user_version = 63");
  } finally {
    raw.close();
  }
};

/** Every table's rows with their rowid, in rowid order (key order for a table without one). */
const contents = (path: string): Record<string, Row[]> => {
  const raw = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const tables = raw.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string; sql: string }[];
    return Object.fromEntries(tables.map(({ name, sql }) => [name, /WITHOUT ROWID\s*$/i.test(sql)
      ? raw.prepare(`SELECT * FROM "${name}" ORDER BY ${(raw.pragma(`table_info("${name}")`) as Column[]).map((_, i) => i + 1).join(", ")}`).all() as Row[]
      : raw.prepare(`SELECT rowid AS "(rowid)", * FROM "${name}" ORDER BY rowid`).all() as Row[]]));
  } finally {
    raw.close();
  }
};

const objects = (path: string) => {
  const raw = new Database(path, { readonly: true, fileMustExist: true });
  try {
    return raw.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
  } finally {
    raw.close();
  }
};

const migrate = (path: string): Db => {
  approveMigration(path, "v64 test");
  return new Db(path);
};

/** The statement that fires each trigger, prepared and never run: SQLite compiles a trigger's body then, and refuses a missing table. */
const triggersCompile = (path: string): string[] => {
  const raw = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const all = raw.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all() as { name: string; sql: string }[];
    for (const name of new Set(all.flatMap((t) => t.sql.match(/\bacp_\w+(?=\s*\()/g) ?? []))) raw.function(name, { varargs: true }, () => 0);
    const refused: string[] = [];
    for (const { name, sql } of all) {
      const head = /\b(INSERT|DELETE|UPDATE(?:\s+OF\s+(\w+))?)[\s\S]*?\bON\s+(\w+)/i.exec(sql)!;
      const [, event, column, table] = head;
      const firstColumn = column ?? (raw.pragma(`table_info("${table}")`) as Column[])[0]!.name;
      const statement = event!.toUpperCase().startsWith("INSERT") ? `INSERT INTO "${table}" SELECT * FROM "${table}" WHERE 0`
        : event!.toUpperCase().startsWith("DELETE") ? `DELETE FROM "${table}" WHERE 0`
        : `UPDATE "${table}" SET "${firstColumn}" = "${firstColumn}" WHERE 0`;
      try {
        raw.prepare(statement);
      } catch (error) {
        refused.push(`${name}: ${(error as Error).message}`);
      }
    }
    return refused;
  } finally {
    raw.close();
  }
};

describe("schema v64", () => {
  it("drops the old tables and keeps every other row byte for byte, rowid included, but what its steps name", () => {
    expect(SCHEMA_VERSION).toBe(64);
    const path = join(stateDir(), "state.sqlite");
    buildV63(path);
    const before = contents(path);
    for (const table of Object.keys(before).filter((name) => name !== "sqlite_sequence")) expect([table, before[table]!.length > 0]).toEqual([table, true]);
    expect(V64_DROPPED_TABLES.filter((table) => !(table in before))).toEqual([]);

    const db = migrate(path);
    expect(db.all("SELECT version, migration_id FROM schema_migrations ORDER BY version")).toEqual([
      { version: 63, migration_id: "v63-flow-ledger" },
      { version: 64, migration_id: "v64-drop-run-tables" },
    ]);
    db.close();

    const after = contents(path);
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).filter((name) => !V64_DROPPED_TABLES.includes(name)).sort());

    const expected = structuredClone(before);
    for (const table of V64_DROPPED_TABLES) delete expected[table];
    // Step 2: the ACTIVE assignments of a removed role are revoked, at the migration's time.
    const revoked = after["assignments"]!.filter((row) => row["revoked_reason"] === "the role was removed (v64)");
    expect(revoked.map((row) => row["role"]).sort()).toEqual(["OPTIONAL_ADVERSARIAL_REVIEWER", "WORKER"]);
    for (const row of expected["assignments"]!) {
      const done = revoked.find((r) => r["(rowid)"] === row["(rowid)"]);
      if (done) Object.assign(row, { status: "REVOKED", revoked_at: done["revoked_at"], revoked_reason: "the role was removed (v64)" });
    }
    expect(revoked.every((row) => typeof row["revoked_at"] === "string" && !Number.isNaN(Date.parse(row["revoked_at"] as string)))).toBe(true);
    // Step 3: live rows of the run system are withdrawn as Outbox.withdrawRunRows does, and each gets its terminal record.
    const withdrawn: string[] = [];
    for (const row of expected["outbox"]!) {
      const live = ["PENDING", "IN_FLIGHT", "SENT"].includes(row["status"] as string);
      const old = ["RUN_DISPATCH", "HANDOFF_PACKAGE"].includes(row["kind"] as string) || (row["kind"] === "CEO_NOTIFICATION" && row["run_id"] !== null);
      if (!live || !old) continue;
      Object.assign(row, { status: "REJECTED", reason_code: "OLD_RUN_ROW_WITHDRAWN", retry_eligible: 0, next_attempt_at: null });
      withdrawn.push(row["message_id"] as string);
    }
    expect(withdrawn).toHaveLength(3);
    const terminals = after["holder_message_terminals"]!.slice(expected["holder_message_terminals"]!.length);
    expect(terminals.map((row) => row["message_id"]).sort()).toEqual([...withdrawn].sort());
    expected["holder_message_terminals"]!.push(...terminals);
    // ...and the departure record the outbox's own trigger writes for the one that left PENDING.
    const departures = after["holder_message_departures"]!.slice(expected["holder_message_departures"]!.length);
    expect(departures).toEqual([expect.objectContaining({ message_id: withdrawn[0], from_status: "PENDING", to_status: "REJECTED", basis: "TRANSITION" })]);
    expected["holder_message_departures"]!.push(...departures);
    // Step 4: the live resident repository at its worker clone goes back to the CTO's clone.
    expect(expected["repositories"]![0]!["checkout_path"]).toBe("/home/p/.acp-worker-checkouts/repo_0");
    expected["repositories"]![0]!["checkout_path"] = "/home/p/zero";
    // The receipt, and the sequence rows of dropped tables.
    expected["schema_migrations"] = after["schema_migrations"]!;
    expected["sqlite_sequence"] = expected["sqlite_sequence"]!.filter((row) => !V64_DROPPED_TABLES.includes(row["name"] as string));
    expect(after).toEqual(expected);
  });

  it("reaches the objects of a fresh v64 database, and no trigger names a table that is gone", () => {
    const fresh = join(stateDir(), "state.sqlite");
    new Db(fresh).close();
    const path = join(stateDir(), "state.sqlite");
    buildV63(path);
    migrate(path).close();
    const shape = (p: string) => objects(p).filter((o) => (o as { name: string }).name !== "sqlite_sequence");
    expect(shape(path)).toEqual(shape(fresh));
    expect(triggersCompile(path)).toEqual([]);
    expect(triggersCompile(fresh)).toEqual([]);
    const raw = new Database(path, { readonly: true });
    try {
      expect(raw.pragma("foreign_key_check")).toEqual([]);
      expect(raw.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(raw.prepare("SELECT name FROM sqlite_temp_master").all()).toEqual([]);
    } finally {
      raw.close();
    }
  });

  it("finds a trigger that names a dropped table", () => {
    const path = join(stateDir(), "state.sqlite");
    buildV63(path);
    const raw = new Database(path);
    raw.exec("DROP TABLE canonical_turn_sources;");
    raw.close();
    // Every trigger the same statement fires is named with it.
    expect(triggersCompile(path)).toContain("inbound_messages_referenced_by_turn: no such table: main.canonical_turn_sources");
  });

  it("changes nothing at a second start", () => {
    const path = join(stateDir(), "state.sqlite");
    buildV63(path);
    migrate(path).close();
    const once = contents(path);
    const shape = objects(path);
    new Db(path).close();
    expect(contents(path)).toEqual(once);
    expect(objects(path)).toEqual(shape);
  });

  it("keeps one image of the v63 database: the approved one, which the migration's receipt names", () => {
    const path = join(stateDir(), "state.sqlite");
    buildV63(path);
    const approval = approveMigration(path, "v64 test");
    const db = new Db(path);
    try {
      expect(readdirSync(join(dirname(path), "backups")).filter((name) => name.endsWith(".sqlite"))).toEqual([basename(approval.backupPath)]);
      expect(db.get<{ backup_file: string }>("SELECT backup_file FROM schema_migrations WHERE version = 64")?.backup_file).toBe(approval.backupPath);
    } finally {
      db.close();
    }
  });

  it("takes an image of its own at each approval, and the receipt names the image of the approval on file", () => {
    const path = join(stateDir(), "state.sqlite");
    buildV63(path);
    const first = approveMigration(path, "v64 test");
    const active = approveMigration(path, "v64 test");
    expect(active.backupPath).not.toBe(first.backupPath);
    expect(existsSync(active.backupPath)).toBe(true);
    const db = new Db(path);
    try {
      expect(db.get<{ backup_file: string }>("SELECT backup_file FROM schema_migrations WHERE version = 64")?.backup_file).toBe(active.backupPath);
    } finally {
      db.close();
    }
  });

  it("rolls back with the image of the approval on file, whatever an earlier image beside it says", () => {
    const path = join(stateDir(), "state.sqlite");
    buildV63(path);
    // An earlier approval's image of the same bytes lies beside the active one, and its manifest names another version.
    const earlier = approveMigration(path, "v64 test");
    const backups = join(dirname(path), "backups");
    renameSync(backups, `${backups}-aside`);
    approveMigration(path, "v64 test");
    for (const suffix of ["", ".manifest.json"]) renameSync(join(`${backups}-aside`, basename(earlier.backupPath) + suffix), earlier.backupPath + suffix);
    const manifest = `${earlier.backupPath}.manifest.json`;
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")) as object, schemaVersion: 62 }));

    expect(() => new Db(path, { afterMigration: () => { throw new Error("fault after the commit"); } }))
      .toThrow(/migration failed; the original database was restored/);
    const raw = new Database(path, { readonly: true });
    try {
      expect(raw.pragma("user_version", { simple: true })).toBe(63);
    } finally {
      raw.close();
    }
  });

  it.each(["before it takes the lock", "while it migrates"])("rolls back when the approval's image goes %s", (when) => {
    const path = join(stateDir(), "state.sqlite");
    buildV63(path);
    const approval = approveMigration(path, "v64 test");
    const remove = (): void => unlinkSync(approval.backupPath);

    expect(() => new Db(path, {
      ...(when === "before it takes the lock" ? { beforeMigrationExclusivity: remove } : {}),
      afterMigration: () => {
        if (when === "while it migrates") remove();
        throw new Error("fault after the commit");
      },
    })).toThrow(/migration failed; the original database was restored/);
    const raw = new Database(path, { readonly: true });
    try {
      expect(raw.pragma("user_version", { simple: true })).toBe(63);
    } finally {
      raw.close();
    }
  });

  it("keeps the image its receipt names through its own pruning, when the approval names a generated snapshot", () => {
    const path = join(stateDir(), "state.sqlite");
    buildV63(path);
    const approved = captureRollbackPointSync(path, nextBackupPath(path, "manual"));
    utimesSync(approved.path, 1, 1);
    utimesSync(captureRollbackPointSync(path, nextBackupPath(path, "manual")).path, 2, 2);
    const approval: MigrationApproval = { format: MIGRATION_APPROVAL_FORMAT, target: targetIdentityOf(path), ...migrationPlanFrom(63), approvedBy: "v64 test", approvedAt: NOW, backupPath: approved.path };

    const db = new Db(path, { backupRetention: 1, migrationApproval: approval });
    try {
      const receipt = db.get<{ backup_file: string }>("SELECT backup_file FROM schema_migrations WHERE version = 64")?.backup_file;
      expect(receipt).toBe(approved.path);
      expect(existsSync(approved.path)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("leaves the v63 database as it was when it fails after its last statement", () => {
    const path = join(stateDir(), "state.sqlite");
    buildV63(path);
    const before = contents(path);
    const shape = objects(path);
    const v64 = MIGRATIONS.find((migration) => migration.toVersion === 64)!;
    const apply = v64.apply.bind(v64);
    vi.spyOn(v64, "apply").mockImplementation((raw) => {
      apply(raw);
      throw new Error("fault after the last step");
    });
    approveMigration(path, "v64 test");
    expect(() => new Db(path)).toThrow(/migration failed; the original database was restored/);
    expect(contents(path)).toEqual(before);
    expect(objects(path)).toEqual(shape);
    const raw = new Database(path, { readonly: true });
    try {
      expect(raw.pragma("user_version", { simple: true })).toBe(63);
    } finally {
      raw.close();
    }
  });
});
