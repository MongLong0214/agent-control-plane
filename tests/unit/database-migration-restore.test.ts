import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

import { defaultBackupDirectory, restoreDatabase } from "../../src/db/backup.ts";
import { Db } from "../../src/db/database.ts";
import { isAcpError } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { boundedSpawnSync } from "../helpers/bounded-sync-child.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const NOW = "2026-08-13T00:00:00.000Z";

type SqliteHandle = Db | Database.Database;

const execute = (db: SqliteHandle, sql: string, params: unknown[] = []): void => {
  if (db instanceof Db) {
    db.run(sql, params);
    return;
  }
  db.prepare(sql).run(...(params as never[]));
};

const all = <T>(db: SqliteHandle, sql: string, params: unknown[] = []): T[] =>
  db instanceof Db
    ? db.all<T>(sql, params)
    : (db.prepare(sql).all(...(params as never[])) as T[]);

const seedHistory = (db: SqliteHandle): void => {
  execute(
    db,
    `INSERT INTO runs (run_id, kind, execution_mode, priority, state, goal, contract_digest, created_at)
     VALUES ('run_history', 'STANDARD_WORK', 'STANDARD', 'NORMAL', 'READY_FOR_CEO_REVIEW',
             'preserve history', 'sha256:contract', ?)`,
    [NOW],
  );
  execute(
    db,
    `INSERT INTO run_artifacts (artifact_id, run_id, kind, digest, candidate_snapshot_digest,
                                content_json, produced_by, created_at)
     VALUES ('artifact_history', 'run_history', 'CANDIDATE_SNAPSHOT', 'sha256:artifact',
             'sha256:candidate', '{"candidateSnapshotDigest":"sha256:candidate"}', 'fixture', ?)`,
    [NOW],
  );
  // A pre-existing PR observation is the one receipt form permitted directly as APPLIED;
  // it still receives the immutable external-effect receipt guard after migration/restore.
  execute(
    db,
    `INSERT INTO github_receipts
       (receipt_id, idempotency_key, operation, repository_identity, resource_type,
        resource_identity, preexisting, request_digest, response_json, created_at)
     VALUES ('receipt_history', 'receipt-history-key', 'pr_prepare', 'github:acme/fixture',
             'pull_request', '42', 1, 'sha256:request', '{"number":42}', ?)`,
    [NOW],
  );
};

const history = (db: SqliteHandle) => ({
  runs: all(db, `SELECT run_id, state, goal, contract_digest, created_at FROM runs ORDER BY run_id`),
  artifacts: all(
    db,
    `SELECT artifact_id, run_id, kind, digest, candidate_snapshot_digest, content_json, produced_by, created_at
       FROM run_artifacts ORDER BY artifact_id`,
  ),
  receipts: all(
    db,
    `SELECT receipt_id, idempotency_key, operation, repository_identity, resource_identity,
            preexisting, request_digest, response_json, created_at, status
       FROM github_receipts ORDER BY receipt_id`,
  ),
});


const fileSha256 = (path: string): string =>
  `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;

const setManifestChecksum = (backupPath: string, databaseSha256: string): void => {
  const manifestPath = `${backupPath}.manifest.json`;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  manifest.databaseSha256 = databaseSha256;
  writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);
};

const generatedBackupFiles = (databasePath: string): string[] =>
  readdirSync(defaultBackupDirectory(databasePath)).filter((entry) =>
    new RegExp(
      `^${basename(databasePath).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(?:manual|pre-migration-v\\d+)-\\d+-[a-f0-9-]+\\.sqlite$`,
      "i",
    ).test(entry),
  );

const codeOf = (action: () => unknown): string => {
  try {
    action();
  } catch (error) {
    return isAcpError(error) ? error.reasonCode : String(error);
  }
  return "allowed";
};

describe("a database at this build's version", () => {
  it("refuses a same-version database whose invariant was deleted instead of repairing it silently", () => {
    const path = join(tempDir("acp-current-invariant-"), "state.sqlite");
    const created = new Db(path);
    created.close();
    const raw = new Database(path);
    try {
      raw.exec("DROP TRIGGER github_receipts_no_delete");
    } finally {
      raw.close();
    }

    expect(() => new Db(path)).toThrowError(/missing a load-bearing schema invariant/);
  });
});

describe("backup and restore drill", () => {
  it("backs up, loses the database, restores identical history and receipts, and retains immutability", async () => {
    const path = join(tempDir("acp-restore-drill-"), "state.sqlite");
    const source = new Db(path);
    seedHistory(source);
    const before = history(source);
    const backup = await source.backup();
    source.close();

    expect(lstatSync(backup.path).mode & 0o777).toBe(0o600);
    expect(lstatSync(backup.manifestPath).mode & 0o777).toBe(0o600);
    unlinkSync(path); // corrupt-or-delete leg of the restore drill

    const restored = restoreDatabase(path, backup.path);
    expect(restored.preservedDatabasePath).toBeNull();
    const recovered = new Db(path);
    try {
      expect(history(recovered)).toEqual(before);
      expect(codeOf(() => recovered.run("UPDATE run_artifacts SET content_json = '{}'"))).toBe(
        ReasonCode.CONFLICT,
      );
      expect(codeOf(() => recovered.run("DELETE FROM github_receipts"))).toBe(ReasonCode.CONFLICT);
    } finally {
      recovered.close();
    }
  });

  it("restore keeps the live database readable until atomic replacement", async () => {
    const path = join(tempDir("acp-restore-crash-"), "state.sqlite");
    const source = new Db(path);
    seedHistory(source);
    const backup = await source.backup();
    source.run(
      `INSERT INTO runs (run_id, kind, execution_mode, priority, state, goal, contract_digest, created_at)
       VALUES ('run_after_backup', 'STANDARD_WORK', 'STANDARD', 'NORMAL', 'QUEUED',
               'must remain before replacement', 'sha256:after-backup', ?)`,
      [NOW],
    );
    source.close();

    const backupModule = new URL("../../src/db/backup.ts", import.meta.url).href;
    const child = boundedSpawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `const { restoreDatabase } = await import(${JSON.stringify(backupModule)});
         restoreDatabase(${JSON.stringify(path)}, ${JSON.stringify(backup.path)}, {
           afterPreservingExisting: () => process.kill(process.pid, "SIGKILL"),
         });`,
      ],
      { encoding: "utf8" },
    );

    expect(child.signal).toBe("SIGKILL");
    expect(existsSync(path)).toBe(true);
    const survived = new Database(path, { readonly: true, fileMustExist: true });
    try {
      expect(survived.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(
        survived.prepare("SELECT COUNT(*) AS n FROM runs WHERE run_id = 'run_after_backup'").get(),
      ).toEqual({ n: 1 });
    } finally {
      survived.close();
    }
  });

  it("restore copies the original database and sidecars before checkpointing the live database", async () => {
    const path = join(tempDir("acp-restore-wal-crash-"), "state.sqlite");
    const source = new Db(path);
    seedHistory(source);
    const backup = await source.backup();
    source.close();

    const databaseModule = new URL("../../src/db/database.ts", import.meta.url).href;
    const writer = boundedSpawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `const { Db } = await import(${JSON.stringify(databaseModule)});
         const source = new Db(${JSON.stringify(path)});
         source.run(
           \`INSERT INTO runs (run_id, kind, execution_mode, priority, state, goal, contract_digest, created_at)
             VALUES ('run_in_wal_before_restore', 'STANDARD_WORK', 'STANDARD', 'NORMAL', 'QUEUED',
                     'must survive in the forensic WAL', 'sha256:forensic-wal', ?)\`,
           [${JSON.stringify(NOW)}],
         );
         process.kill(process.pid, "SIGKILL");`,
      ],
      { encoding: "utf8" },
    );
    expect(writer.signal).toBe("SIGKILL");

    const originalDatabase = readFileSync(path);
    const originalSidecars = new Map(
      ["-wal", "-shm", "-journal"]
        .filter((suffix) => existsSync(`${path}${suffix}`))
        .map((suffix) => [suffix, readFileSync(`${path}${suffix}`)]),
    );
    expect(originalSidecars.has("-wal")).toBe(true);

    const backupModule = new URL("../../src/db/backup.ts", import.meta.url).href;
    const restore = boundedSpawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `const { restoreDatabase } = await import(${JSON.stringify(backupModule)});
         restoreDatabase(${JSON.stringify(path)}, ${JSON.stringify(backup.path)}, {
           afterPreservingExisting: () => process.kill(process.pid, "SIGKILL"),
         });`,
      ],
      { encoding: "utf8" },
    );
    expect(restore.signal).toBe("SIGKILL");

    const preservedDatabaseNames = readdirSync(defaultBackupDirectory(path)).filter(
      (entry) => entry.startsWith(`${basename(path)}-pre-restore-`) && entry.endsWith(".sqlite"),
    );
    expect(preservedDatabaseNames).toHaveLength(1);
    const preservedDatabasePath = join(defaultBackupDirectory(path), preservedDatabaseNames[0]!);
    expect(readFileSync(preservedDatabasePath)).toEqual(originalDatabase);
    for (const [suffix, bytes] of originalSidecars) {
      expect(readFileSync(`${preservedDatabasePath}${suffix}`)).toEqual(bytes);
    }

    const forensic = new Database(preservedDatabasePath, { readonly: true, fileMustExist: true });
    try {
      expect(forensic.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(
        forensic.prepare("SELECT COUNT(*) AS n FROM runs WHERE run_id = 'run_in_wal_before_restore'").get(),
      ).toEqual({ n: 1 });
    } finally {
      forensic.close();
    }

    const survived = new Database(path, { readonly: true, fileMustExist: true });
    try {
      expect(survived.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(
        survived.prepare("SELECT COUNT(*) AS n FROM runs WHERE run_id = 'run_in_wal_before_restore'").get(),
      ).toEqual({ n: 1 });
    } finally {
      survived.close();
    }
  });

  it("refuses a permissive backup rather than treating it as trusted restore input", async () => {
    const root = tempDir("acp-restore-permissions-");
    const path = join(root, "state.sqlite");
    const source = new Db(path);
    const backup = await source.backup();
    source.close();
    chmodSync(backup.path, 0o644);

    expect(codeOf(() => restoreDatabase(path, backup.path))).toBe(ReasonCode.STATE_PATH_INSECURE);
  });

  it("refuses a physically corrupted backup even when its manifest is updated", async () => {
    const root = tempDir("acp-restore-integrity-");
    const path = join(root, "state.sqlite");
    const source = new Db(path);
    seedHistory(source);
    const backup = await source.backup();
    source.close();

    const raw = new Database(backup.path, { readonly: true, fileMustExist: true });
    const pageSize = Number(raw.pragma("page_size", { simple: true }));
    const rootPage = (raw.prepare("SELECT rootpage FROM sqlite_master WHERE name = ?").get("runs") as { rootpage: number }).rootpage;
    raw.close();

    const bytes = readFileSync(backup.path);
    const pageOffset = (rootPage - 1) * pageSize;
    expect(bytes[pageOffset]).toBe(0x0d);
    bytes[pageOffset] = 0;
    writeFileSync(backup.path, bytes);
    setManifestChecksum(backup.path, fileSha256(backup.path));

    expect(() => restoreDatabase(path, backup.path)).toThrowError(/SQLite integrity check failed/);
  });

  it("refuses a backup whose load-bearing trigger was deleted", async () => {
    const root = tempDir("acp-restore-invariant-");
    const path = join(root, "state.sqlite");
    const source = new Db(path);
    const backup = await source.backup();
    source.close();

    const raw = new Database(backup.path);
    raw.pragma("journal_mode = DELETE");
    raw.exec("DROP TRIGGER run_artifacts_content_immutable");
    raw.close();
    setManifestChecksum(backup.path, fileSha256(backup.path));

    expect(() => restoreDatabase(path, backup.path)).toThrowError(/missing a load-bearing schema invariant/);
  });

  it("retains bounded automatic and manual backups without deleting an operator-named output", async () => {
    const root = tempDir("acp-backup-retention-");
    const path = join(root, "state.sqlite");
    const db = new Db(path, { backupRetention: 1 });
    try {
      const operatorPath = join(defaultBackupDirectory(path), "operator-named.sqlite");
      await db.backup(operatorPath);
      await db.backup();
      await db.backup();
      const generated = generatedBackupFiles(path);
      expect(generated).toHaveLength(1);
      expect(existsSync(operatorPath)).toBe(true);
      expect(existsSync(`${operatorPath}.manifest.json`)).toBe(true);
    } finally {
      db.close();
    }
  });
});
