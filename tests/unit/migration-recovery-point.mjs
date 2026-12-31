import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, unlinkSync, utimesSync, rmSync } from 'node:fs';
import Database from 'better-sqlite3';
import { captureRollbackPointSync, nextBackupPath } from '../../src/db/backup.ts';
import { Db } from '../../src/db/database.ts';
import { targetIdentityOf } from '../../src/db/target-identity.ts';
import { approveMigration, migrationPlanFrom, MIGRATION_APPROVAL_FORMAT } from '../../src/db/migration-approval.ts';
import { installMigrationLedger } from '../../src/db/migrations.ts';

function database(t) {
  const dir = mkdtempSync(process.cwd() + '/.migration-');
  t.after(() => rmSync(dir, { recursive: true }));
  const path = dir + '/state.sqlite';
  const raw = new Database(path);
  raw.exec(readFileSync('tests/fixtures/schema-v63.sql', 'utf8'));
  raw.function('acp_schema_migration_authorized', () => 1);
  installMigrationLedger(raw);
  raw.exec("INSERT INTO schema_migrations(version,migration_id,checksum,applied_at) VALUES(63,'v63-flow-ledger','sha256:abc','2026-12-30'); PRAGMA user_version=63");
  raw.close();
  return path;
}

test('losing the approval image before the snapshot must not strand a failed migration', t => {
  const path = database(t);
  const approval = approveMigration(path, 'operator');
  let removed = false;
  assert.throws(() => new Db(path, {
    beforeMigrationExclusivity() {
      unlinkSync(approval.backupPath);
      removed = true;
    },
    afterMigration() { throw Error('failure after commit'); }
  }), error => { console.log(error.message); return true; });
  assert.ok(removed);
  const db = new Database(path, { readonly: true });
  const version = db.pragma('user_version', { simple: true });
  db.close();
  assert.equal(version, 63, 'must refuse before changing schema or restore v63 on failure');
});

test('a migration must not prune its own recovery point', t => {
  const path = database(t);
  const approval = { format: MIGRATION_APPROVAL_FORMAT, target: targetIdentityOf(path),
    ...migrationPlanFrom(63), approvedBy: 'operator', approvedAt: new Date().toISOString() };
  // An in-process approval uses a generated snapshot under ordinary retention.
  const manual = nextBackupPath(path, 'manual');
  captureRollbackPointSync(path, manual);
  utimesSync(manual, 1, 1);
  const other = captureRollbackPointSync(path, nextBackupPath(path, 'manual'));
  utimesSync(other.path, 2, 2);
  const db = new Db(path, { backupRetention: 1, migrationApproval: { ...approval, backupPath: manual } });
  const receipt = db.get('SELECT backup_file FROM schema_migrations WHERE version=64');
  db.close();
  assert.ok(existsSync(receipt.backup_file), 'the migration already pruned its own recovery point');
});
