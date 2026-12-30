import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { enqueueAdHocNotice, NotificationKind } from "../../src/ceo/ceo-incident-notices.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { Daemon, OPERATOR_METHOD } from "../../src/daemon/daemon.ts";
import { AuditLog } from "../../src/db/audit.ts";
import { Db } from "../../src/db/database.ts";
import { type FullIntegrityCheckOptions, type IntegrityVerdict, fullIntegrityCheck } from "../../src/db/full-integrity-check.ts";
import type * as FullIntegrityCheck from "../../src/db/full-integrity-check.ts";
import { idempotentMcpMutation, ok } from "../../src/mcp/shared.ts";
import { Outbox } from "../../src/outbox/outbox.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { bindCeo, makeHarness, registerFixtureProject, type Harness } from "../helpers/harness.ts";

/**
 * A daemon start opens its database with quick_check, which reads every page and b-tree but does not compare an index
 * with its table. A corrupt `outbox_idempotency` entry passes it: the replay lookup through that index misses the row,
 * and the same index then lets a duplicate key commit. So, until the full integrity_check the start runs off the event
 * loop once its doors are open has passed, every mutation waits (`WorkReadiness`, MCP mutations) and the outbox's
 * replay lookup reads the table; a failed check keeps them held and is told to the CEO.
 */

// The daemon's check, answered by the test where it says so; the real check otherwise.
type Check = (file: string, options?: FullIntegrityCheckOptions) => Promise<IntegrityVerdict>;
const verdicts = vi.hoisted(() => ({ next: null as null | Check }));
vi.mock("../../src/db/full-integrity-check.ts", async (importOriginal) => {
  const real = await importOriginal<typeof FullIntegrityCheck>();
  return {
    ...real,
    fullIntegrityCheck: (file: string, options?: FullIntegrityCheckOptions) =>
      (verdicts.next ? verdicts.next(file, options) : real.fullIntegrityCheck(file, options)),
  };
});

/** A full check's worker that opens its read-only connection, says so by creating `marker`, and never answers. */
const neverAnswers = (marker: string): URL => {
  const packageJson = fileURLToPath(new URL("../../package.json", import.meta.url));
  return new URL(`data:text/javascript,${encodeURIComponent(`
    import { writeFileSync } from "node:fs";
    import { createRequire } from "node:module";
    import { workerData } from "node:worker_threads";
    const Database = createRequire(${JSON.stringify(packageJson)})("better-sqlite3");
    const reader = new Database(workerData.file, { readonly: true, fileMustExist: true });
    reader.prepare("SELECT COUNT(*) FROM sqlite_master").get();
    writeFileSync(${JSON.stringify(marker)}, "");
    setInterval(() => undefined, 1_000);
  `)}`);
};
beforeEach(() => { verdicts.next = null; });
afterAll(cleanupTempDirs);

/**
 * A deployment with a registered project, set up on a fully checked open, then reopened the way a daemon start opens it:
 * with quick_check, so nothing is verified until the start's full check has passed.
 */
const reopenedWithQuickCheck = async (): Promise<{ h: Harness }> => {
  const first = makeHarness();
  await registerFixtureProject(first);
  first.cp.close();
  const h = makeHarness({ root: first.root, repoPath: first.repoPath, clock: first.clock, databaseIntegrityCheck: "quick_check" });
  bindCeo(h);
  return { h };
};

/** An MCP mutation through the production wrapper: whether its handler ran, and what it answered. */
const mcpMutation = async (h: Harness): Promise<{ ran: boolean; text: string }> => {
  let ran = false;
  const result = await idempotentMcpMutation(
    { db: h.cp.db, clock: h.cp.clock },
    { actor: "test-ceo" },
    `integrity-key-${Math.random()}`,
    () => { ran = true; return ok({ done: true }); },
    { toolName: "test_mutation", arguments: {}, authority: () => ({ allowed: true, reasonCode: ReasonCode.OK, value: {}, evidence: {} }) },
  );
  return { ran, text: JSON.stringify(result) };
};

describe("the reviewer's corruption: one byte of an outbox_idempotency entry", () => {
  it("passes quick_check, misses the indexed replay lookup, is found by the outbox's lookup until the full check passes, and fails the full check", async () => {
    const h = makeHarness();
    bindCeo(h);
    expect(enqueueAdHocNotice(h.cp, NotificationKind.CRITICAL_SYSTEM_FAILURE, null, { why: "a row with an indexed key" }).allowed).toBe(true);
    const file = h.cp.db.file;
    h.cp.close();

    // The largest key, so a raised last byte keeps the index in order and quick_check has nothing to find.
    const reader = new Database(file, { readonly: true });
    const key = (reader.prepare("SELECT idempotency_key AS k FROM outbox ORDER BY idempotency_key DESC LIMIT 1").get() as { k: string }).k;
    const root = (reader.prepare("SELECT rootpage AS p FROM sqlite_master WHERE name = 'outbox_idempotency'").get() as { p: number }).p;
    reader.close();
    const bytes = readFileSync(file);
    const pageSize = bytes.readUInt16BE(16) === 1 ? 65_536 : bytes.readUInt16BE(16);
    const page = bytes.subarray((root - 1) * pageSize, root * pageSize);
    const at = page.indexOf(Buffer.from(key, "utf8"));
    expect(at, "the key is in the index's page").toBeGreaterThanOrEqual(0);
    page[at + key.length - 1] = page[at + key.length - 1]! + 1;
    writeFileSync(file, bytes);

    const db = new Db(file, { integrityCheck: "quick_check" });
    try {
      expect(db.integrityVerified).toBe(false);
      // Through the index, the row is not there: a replay would run again and its duplicate key commit.
      expect(db.get("SELECT message_id FROM outbox WHERE idempotency_key = ?", [key])).toBeUndefined();
      // The outbox's replay lookup reads the table until the full check has passed.
      const outbox = new Outbox(db, h.clock, new AuditLog(db, h.clock));
      expect(outbox.byIdempotencyKey(key)).toMatchObject({ idempotencyKey: key });
    } finally {
      db.close();
    }
    expect(await fullIntegrityCheck(file)).toMatchObject({ ok: false });
    expect(() => new Db(file)).toThrow(/integrity check failed/);
  });
});

describe("a daemon whose start opened its database with quick_check", () => {
  it("holds every mutation until the full check has passed, then lets them run", async () => {
    let answer: (verdict: IntegrityVerdict) => void = () => undefined;
    verdicts.next = () => new Promise<IntegrityVerdict>((resolve) => { answer = resolve; });
    const { h } = await reopenedWithQuickCheck();
    const stateDir = tempDir("acp-integrity-pending-");
    const daemon = new Daemon(h.cp, { stateDir });
    try {
      expect(h.cp.db.integrityVerified).toBe(false);
      expect((await daemon.start()).allowed).toBe(true);
      const held = await mcpMutation(h);
      expect(held.ran).toBe(false);
      expect(held.text).toContain(ReasonCode.WORK_NOT_READY);

      answer({ ok: true });
      await daemon.startupChecksSettled();
      expect(h.cp.db.integrityVerified).toBe(true);
      expect((await mcpMutation(h)).ran).toBe(true);
      const work = (JSON.parse(readFileSync(join(stateDir, "health.json"), "utf8")) as { work: Record<string, unknown> }).work;
      expect(work).toMatchObject({ integrityVerified: true, readyAt: expect.any(String) });
    } finally {
      answer({ ok: true });
      await daemon.stop();
      h.cp.close();
    }
  });

  it("writes readyAt when the full check passes after the probing doctor's pass", async () => {
    let answer: (verdict: IntegrityVerdict) => void = () => undefined;
    verdicts.next = () => new Promise<IntegrityVerdict>((resolve) => { answer = resolve; });
    const { h } = await reopenedWithQuickCheck();
    const stateDir = tempDir("acp-integrity-late-");
    const daemon = new Daemon(h.cp, { stateDir });
    const work = () => (JSON.parse(readFileSync(join(stateDir, "health.json"), "utf8")) as { work: Record<string, unknown> }).work;
    try {
      const reports = () => h.cp.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_events WHERE kind = 'DOCTOR_REPORT'")!.n;
      expect((await daemon.start()).allowed).toBe(true);
      // The probing doctor the start deferred has reported, and its pass has run, while the full check still waits.
      const atStart = reports();
      await vi.waitFor(() => expect(reports()).toBeGreaterThan(atStart), { timeout: 10_000 });
      await daemon.heldWorkSettled();
      expect(work()).toMatchObject({ integrityVerified: false, readyAt: null });

      answer({ ok: true });
      await daemon.startupChecksSettled();
      expect(work()).toMatchObject({ integrityVerified: true, readyAt: expect.any(String) });
    } finally {
      answer({ ok: true });
      await daemon.stop();
      h.cp.close();
    }
  });

  it("R9: a failed full integrity check stays the serving daemon's stall in health.json after a later healthy check", async () => {
    verdicts.next = async () => ({ ok: false, result: "row 3 missing from index outbox_idempotency" });
    const { h } = await reopenedWithQuickCheck();
    const stateDir = tempDir("acp-integrity-r9-");
    const daemon = new Daemon(h.cp, { stateDir });
    const stallOf = () => (JSON.parse(readFileSync(join(stateDir, "health.json"), "utf8")) as { startStall: unknown }).startStall;
    try {
      expect((await daemon.start()).allowed).toBe(true);
      await daemon.startupChecksSettled();
      expect(stallOf()).toMatchObject({ findings: [expect.objectContaining({ code: "DATABASE_INTEGRITY_FAILED" })] });

      // A doctor run that finds nothing blocking does not clear it: the database is still unverified.
      expect((await daemon.handleOperatorRequest(
        { requestId: "req-r9-doctor", method: OPERATOR_METHOD.DOCTOR_RUN, params: { scope: "system" } },
        { channel: "cli", peerId: "cli:fixture-operator", actor: "fixture-operator", incarnation: "incarnation-1" },
      )).allowed).toBe(true);
      await daemon.heldWorkSettled();
      expect(h.cp.db.integrityVerified).toBe(false);
      expect(stallOf()).toMatchObject({ findings: expect.arrayContaining([expect.objectContaining({ code: "DATABASE_INTEGRITY_FAILED" })]) });
    } finally {
      await daemon.stop();
      h.cp.close();
    }
  });

  it("a stop right after the start settles the full check's own connection first, so the last close removes the write-ahead log", async () => {
    const { h } = await reopenedWithQuickCheck();
    const file = h.cp.db.file;
    // The full check as the worker runs it: a read-only connection of its own on the database, open until it answers.
    let answered: Promise<void> = Promise.resolve();
    verdicts.next = () => {
      const reader = new Database(file, { readonly: true, fileMustExist: true });
      reader.prepare("SELECT COUNT(*) FROM sqlite_master").get();
      const verdict = new Promise<IntegrityVerdict>((resolve) => setTimeout(() => { reader.close(); resolve({ ok: true }); }, 300));
      answered = verdict.then(() => undefined);
      return verdict;
    };
    const daemon = new Daemon(h.cp, { stateDir: tempDir("acp-integrity-stop-") });
    expect((await daemon.start()).allowed).toBe(true);
    // Stopped at once, with that check still reading: the main handle must be the last connection to close.
    await daemon.stop();
    h.cp.close();
    await answered;
    expect({ wal: existsSync(`${file}-wal`), shm: existsSync(`${file}-shm`) }).toEqual({ wal: false, shm: false });
  });

  it("a stop does not wait on a full check that never answers: its worker is terminated, and the last close still removes the write-ahead log", async () => {
    const { h } = await reopenedWithQuickCheck();
    const file = h.cp.db.file;
    const marker = join(tempDir("acp-integrity-hung-"), "reader-open");
    const real = await vi.importActual<typeof FullIntegrityCheck>("../../src/db/full-integrity-check.ts");
    let check: Promise<IntegrityVerdict> | null = null;
    verdicts.next = (checked, options) => (check = real.fullIntegrityCheck(checked, { ...options, script: neverAnswers(marker) }));
    const daemon = new Daemon(h.cp, { stateDir: tempDir("acp-integrity-hung-stop-") });
    expect((await daemon.start()).allowed).toBe(true);
    // The check's worker holds its own connection on the database, and will never answer.
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 10_000, interval: 10 });
    const began = Date.now();
    await daemon.stop();
    // Ended by the worker's termination, not by the stop's deadline: nothing was left behind.
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(h.cp.audit.byKind("DAEMON_STOP_WORK_ABANDONED")).toEqual([]);
    expect(await check).toMatchObject({ ok: false, result: expect.stringContaining("its worker exited") });
    h.cp.close();
    expect({ wal: existsSync(`${file}-wal`), shm: existsSync(`${file}-shm`) }).toEqual({ wal: false, shm: false });
  });

  it("a stop does not wait on a deferred check that hangs: it gives up at its deadline, says so, and the check writes nothing after", async () => {
    verdicts.next = async () => ({ ok: true });
    const { h } = await reopenedWithQuickCheck();
    const daemon = new Daemon(h.cp, { stateDir: tempDir("acp-deferred-hung-"), stopSettleMs: 300 });
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let attempted: (error: unknown) => void = () => undefined;
    const lateWrite = new Promise<unknown>((resolve) => { attempted = resolve; });
    // The first deferred step hangs until the test lets it go, then writes as such a step would.
    vi.spyOn(daemon as unknown as { observeRepositories(): Promise<void> }, "observeRepositories").mockImplementation(async () => {
      await released;
      try {
        h.cp.audit.record({ kind: "DEFERRED_CHECK_LATE_WRITE", evidence: {} });
        attempted(null);
      } catch (error) {
        attempted(error);
      }
    });
    try {
      expect((await daemon.start()).allowed).toBe(true);
      const began = Date.now();
      await daemon.stop();
      expect(Date.now() - began).toBeLessThan(5_000);
      expect(h.cp.audit.byKind("DAEMON_STOP_WORK_ABANDONED").map((row) => row.evidence))
        .toEqual([{ abandoned: ["deferred_checks"], settleMs: 300 }]);
      // A second stop does not wait on what the first one left behind.
      await daemon.stop();
      expect(h.cp.audit.byKind("DAEMON_STOP_WORK_ABANDONED")).toHaveLength(1);
      // The step comes back after the stop gave up on it, with the database still open: its write is refused.
      release();
      expect(await lateWrite).toMatchObject({ reasonCode: ReasonCode.BACKGROUND_WORK_STOPPED });
      expect(h.cp.audit.byKind("DEFERRED_CHECK_LATE_WRITE")).toEqual([]);
    } finally {
      release();
      h.cp.close();
    }
  });

  it("a stop that lands while the start is still in its awaits after the doors opened leaves that start's answer as it was", async () => {
    verdicts.next = async () => ({ ok: true });
    const { h } = await reopenedWithQuickCheck();
    const daemon = new Daemon(h.cp, { stateDir: tempDir("acp-stop-mid-start-") });
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    let letGo: () => void = () => undefined;
    const goOn = new Promise<void>((resolve) => { letGo = resolve; });
    // The start's first await once it serves holds until the test has stopped the daemon.
    type Periodic = { runPeriodic(name: string, action: () => Promise<void>): Promise<void> };
    const periodic = (daemon as unknown as Periodic).runPeriodic.bind(daemon);
    vi.spyOn(daemon as unknown as Periodic, "runPeriodic").mockImplementation(async (name, action) => {
      if (name === "work_step_delivery") {
        entered();
        await goOn;
      }
      return periodic(name, action);
    });
    try {
      const starting = daemon.start();
      await inside;
      await daemon.stop();
      letGo();
      expect(await starting).toMatchObject({ allowed: true, reasonCode: ReasonCode.OK });
    } finally {
      letGo();
      await daemon.stop();
      h.cp.close();
    }
  });

  it("keeps every mutation held when the full check fails, and tells the CEO", async () => {
    verdicts.next = async () => ({ ok: false, result: "row 3 missing from index outbox_idempotency" });
    const { h } = await reopenedWithQuickCheck();
    const stateDir = tempDir("acp-integrity-failed-");
    const daemon = new Daemon(h.cp, { stateDir });
    try {
      expect((await daemon.start()).allowed).toBe(true);
      await daemon.startupChecksSettled();
      expect(h.cp.db.integrityVerified).toBe(false);
      expect((await mcpMutation(h)).ran).toBe(false);
      expect(h.cp.audit.byKind("DATABASE_INTEGRITY_FAILED")).toHaveLength(1);
      const notices = h.cp.db.all<{ payload_json: string }>(
        `SELECT payload_json FROM outbox WHERE kind = 'CEO_NOTIFICATION' AND json_extract(payload_json, '$.notification') = ?`,
        [NotificationKind.CRITICAL_SYSTEM_FAILURE],
      ).map((row) => JSON.parse(row.payload_json) as Record<string, unknown>);
      expect(notices).toEqual([expect.objectContaining({
        phase: "SERVING", startRefused: false,
        findings: [expect.objectContaining({ code: "DATABASE_INTEGRITY_FAILED", cause: "PERMANENT", repairOwner: "CEO" })],
      })]);
      const work = (JSON.parse(readFileSync(join(stateDir, "health.json"), "utf8")) as { work: Record<string, unknown> }).work;
      expect(work).toMatchObject({ integrityVerified: false, readyAt: null });
    } finally {
      await daemon.stop();
      h.cp.close();
    }
  });
});
