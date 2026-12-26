import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { Daemon } from "../../src/daemon/daemon.ts";
import type { DoctorReport, Finding } from "../../src/doctor/doctor.ts";
import { createCtoMcpPort } from "../../src/mcp/cto-server.ts";
import { createHermesMcpPort } from "../../src/mcp/hermes-server.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { cleanupTempDirs, makeRepo, seedRun, tempDir } from "../helpers/fixtures.ts";
import { makeHarness, type Harness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * A doctor someone asks for names the same WATCHDOG_STALL findings the watchdog's own doctor is given for that scope
 * and target, read from one shared read-only function; and those findings never reach the daemon's start or its
 * persisted system check, so a stalled message or run cannot change whether the daemon runs.
 */
const stallsOf = (report: DoctorReport): Finding[] => report.findings.filter((f) => f.code === "WATCHDOG_STALL");

const stalled = (h: Harness) => {
  const seeded = seedRun({ db: h.cp.db, clock: h.clock, repoPath: makeRepo(), claim: false });
  h.cp.db.run(`UPDATE runs SET dispatched_at = ? WHERE run_id = ?`, [h.clock.nowIso(), seeded.runId]);
  const queued = h.cp.outbox.enqueue({
    idempotencyKey: "stalled-notice", roleKey: seeded.roleKey, bindingGeneration: 1,
    targetSessionId: seeded.sessionId, runId: seeded.runId, kind: MessageKind.RUN_DISPATCH, payload: { hello: "world" },
  });
  if (!queued.allowed) throw new Error(queued.message);
  h.clock.advance(3 * 60 * 60 * 1000);
  return { runId: seeded.runId, messageId: queued.value.messageId };
};

const writes = (h: Harness) => ({
  audit: h.cp.db.all<{ kind: string }>(`SELECT kind FROM audit_events ORDER BY rowid`).map((r) => r.kind),
  outbox: h.cp.db.all(`SELECT * FROM outbox ORDER BY message_id`),
  claims: h.cp.db.all(`SELECT * FROM resource_claims ORDER BY claim_id`),
  attempts: h.cp.db.all(`SELECT * FROM candidate_pipeline_attempts ORDER BY attempt_id`),
});

describe("the on-demand doctor and the watchdog name the same stalls", () => {
  it("agree on an overdue outbox row (system) and a stalled run (run scope); the on-demand call writes only its DOCTOR_REPORT", async () => {
    const h = makeHarness();
    const { runId, messageId } = stalled(h);
    const cto = createCtoMcpPort(h.cp);
    const hermes = createHermesMcpPort(h.cp);

    const before = writes(h);
    const system = await cto.doctorRun("system");
    const after = writes(h);
    expect(after.outbox).toEqual(before.outbox);
    expect(after.claims).toEqual(before.claims);
    expect(after.attempts).toEqual(before.attempts);
    expect(after.audit.slice(before.audit.length)).toEqual(["DOCTOR_REPORT"]);

    const run = await cto.doctorRun("run", runId);
    const hermesSystem = await hermes.doctorRun("system");
    const hermesRun = await hermes.doctorRun("run", runId);

    const tick = await h.cp.watchdog.tick();
    const fromWatchdog = (scope: string, target: string | null) =>
      stallsOf(tick.reports.find((r) => r.scope === scope && r.target === target)!);

    expect(stallsOf(system).map((f) => f.scope)).toContain(`outbox:${messageId}`);
    expect(stallsOf(system)).toEqual(fromWatchdog("system", null));
    expect(stallsOf(hermesSystem)).toEqual(fromWatchdog("system", null));
    expect(stallsOf(run).map((f) => f.scope)).toContain(`run:${runId}`);
    expect(stallsOf(run)).toEqual(fromWatchdog("run", runId));
    expect(stallsOf(hermesRun)).toEqual(fromWatchdog("run", runId));
    expect(system.status).toBe(tick.reports.find((r) => r.scope === "system")!.status);
  });

  it("the daemon's start and its persisted system check do not carry them", async () => {
    const h = makeHarness();
    h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
    stalled(h);
    const daemon = new Daemon(h.cp, { stateDir: join(tempDir("acp-stall-gate-"), "daemon") });
    try {
      const started = await daemon.start();
      expect(started.allowed, JSON.stringify(started)).toBe(true);
      await daemon.startupChecksSettled();
      const check = await (daemon as unknown as { runSystemDoctorCheck(o?: object): Promise<DoctorReport> })
        .runSystemDoctorCheck({ measureCapacity: false, probeHost: false });
      expect(stallsOf(check)).toEqual([]);
      const reports = h.cp.db.all<{ evidence_json: string }>(`SELECT evidence_json FROM audit_events WHERE kind = 'DOCTOR_REPORT'`);
      expect(reports.length).toBeGreaterThan(0);
      for (const report of reports) expect(report.evidence_json).not.toContain("WATCHDOG_STALL");
    } finally {
      await daemon.stop();
      h.cp.close();
    }
  }, 30_000);
});
