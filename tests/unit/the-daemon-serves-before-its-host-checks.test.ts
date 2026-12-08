import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import { NotificationKind } from "../../src/ceo/production-gate.ts";
import { isAcpError } from "../../src/core/errors.ts";
import { Daemon } from "../../src/daemon/daemon.ts";
import { Db } from "../../src/db/database.ts";
import type { Finding } from "../../src/doctor/doctor.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { bindCeo, makeHarness, type Harness } from "../helpers/harness.ts";

/**
 * After the capacity probes, a deploy's start still waited on the host, repository and worktree probes of its startup
 * doctor (git on every registered checkout, measured 1.9 s of the doctor's 2.4 s on the live database's image) and on
 * the full integrity_check of the database open (3.0 to 3.5 s; quick_check 1.2 s). The start now opens with
 * quick_check, opens its doors without those probes, and runs them right after; a finding that would have refused the
 * start is recorded, written to health and told to the CEO rather than holding the doors.
 */

afterAll(cleanupTempDirs);

const PROBE_MS = 2_000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The doctor's host and git probes, reached for timing; private in the class, ordinary methods at runtime. */
interface HostProbes {
  checkHostResources(): Promise<Finding[]>;
  checkRepositories(): Promise<Finding[]>;
  checkWorktrees(): Promise<Finding[]>;
}

const slowProbes = (h: Harness, repositories: () => Finding[] = () => []): string[] => {
  const ran: string[] = [];
  const probes = h.cp.doctor as unknown as HostProbes;
  vi.spyOn(probes, "checkHostResources").mockImplementation(async () => { ran.push("host"); await sleep(PROBE_MS); return []; });
  vi.spyOn(probes, "checkRepositories").mockImplementation(async () => { ran.push("repositories"); await sleep(PROBE_MS); return repositories(); });
  vi.spyOn(probes, "checkWorktrees").mockImplementation(async () => { ran.push("worktrees"); await sleep(PROBE_MS); return []; });
  vi.spyOn(h.cp.capacity, "refresh").mockResolvedValue([]);
  vi.spyOn(h.cp.continuity, "refreshRoleScopedCapacity").mockResolvedValue([]);
  return ran;
};

describe("a daemon start opens its doors before its host and git probes", () => {
  it("returns without waiting for them, and runs them right after", async () => {
    const h = makeHarness();
    h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
    const ran = slowProbes(h);
    const daemon = new Daemon(h.cp, { stateDir: join(tempDir("acp-serve-first-"), "daemon") });
    try {
      const begun = performance.now();
      const started = await daemon.start();
      const tookMs = performance.now() - begun;
      expect(started.allowed, JSON.stringify(started)).toBe(true);
      expect(tookMs, `start took ${Math.round(tookMs)} ms`).toBeLessThan(PROBE_MS);
      expect(ran).toEqual([]);
      await daemon.startupChecksSettled();
      expect(ran).toEqual(["host", "repositories", "worktrees"]);
    } finally {
      await daemon.stop();
      h.cp.close();
    }
  }, 30_000);

  it("records, writes to health and tells the CEO a finding that would have refused the start, and keeps serving", async () => {
    const h = makeHarness();
    h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
    bindCeo(h);
    const unreadable: Finding = {
      code: "REPOSITORY_UNREADABLE",
      severity: "ERROR",
      scope: "repository:github.com/acme/vanished",
      blocking: true,
      confidence: "HIGH",
      observedEvidence: { checkoutPath: "/nowhere/vanished" },
      recommendedAction: "nothing is requested of anyone: this checkout is missing or not a repository",
    };
    slowProbes(h, () => [unreadable]);
    const stateDir = join(tempDir("acp-serve-first-blocking-"), "daemon");
    const daemon = new Daemon(h.cp, { stateDir });
    const delivered: string[][] = [];
    try {
      const started = await daemon.start({ stallNotice: { deliver: async (ids) => { delivered.push([...ids]); } } });
      expect(started.allowed, JSON.stringify(started)).toBe(true);
      await daemon.startupChecksSettled();

      const reports = h.cp.audit.byKind("DOCTOR_REPORT").map((event) => event.evidence as { findings: Array<{ code: string; blocking: boolean }> });
      expect(reports.some((report) => report.findings.some((f) => f.code === "REPOSITORY_UNREADABLE" && f.blocking))).toBe(true);
      const health = JSON.parse(readFileSync(join(stateDir, "health.json"), "utf8")) as { doctor?: { status?: string } };
      expect(health.doctor?.status).toBe("BLOCKED");
      const notices = h.cp.db.all<{ message_id: string; payload_json: string }>(
        `SELECT message_id, payload_json FROM outbox WHERE kind = 'CEO_NOTIFICATION'
          AND json_extract(payload_json, '$.notification') = ?`,
        [NotificationKind.CRITICAL_SYSTEM_FAILURE],
      );
      expect(notices).toHaveLength(1);
      expect(JSON.parse(notices[0]!.payload_json)).toMatchObject({
        phase: "SERVING",
        startRefused: false,
        acpActionPath: "RUNNING",
        findings: [{ code: "REPOSITORY_UNREADABLE", cause: "PERMANENT" }],
      });
      // Written for the serving daemon's own CEO route to deliver: the start's stall route is not opened while it serves.
      expect(delivered).toEqual([]);
      expect(daemon.lock.held()).toBe(true);
    } finally {
      await daemon.stop();
      h.cp.close();
    }
  }, 30_000);
});

describe("the database open's integrity pragma", () => {
  /** A database whose first table page is overwritten: both pragmas find it, and the refusal shows which one ran. */
  const corrupted = (): string => {
    const path = join(tempDir("acp-quick-check-"), "state.sqlite");
    new Db(path).close();
    const bytes = readFileSync(path);
    const pageSize = bytes.readUInt16BE(16) || 65_536;
    bytes.fill(0xa5, pageSize * 2, pageSize * 3);
    writeFileSync(path, bytes, { mode: 0o600 });
    return path;
  };
  const refusalOf = (open: () => unknown): Record<string, unknown> => {
    try {
      open();
    } catch (error) {
      if (isAcpError(error)) return error.evidence;
      throw error;
    }
    throw new Error("the corrupted database opened");
  };

  it("is quick_check when asked, and integrity_check otherwise", () => {
    expect(refusalOf(() => new Db(corrupted(), { integrityCheck: "quick_check" }))).toMatchObject({ pragma: "quick_check" });
    // The full check is backup.ts's assertIntegrity, held byte-identical across a code-only deploy: its own refusal.
    expect(refusalOf(() => new Db(corrupted()))).toEqual({ path: expect.any(String), integrityCheck: expect.any(String) });
  });
});
