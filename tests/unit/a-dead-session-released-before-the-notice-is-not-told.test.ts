import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import { NotificationKind } from "../../src/ceo/ceo-incident-notices.ts";
import { Daemon, OPERATOR_METHOD } from "../../src/daemon/daemon.ts";
import { DEAD_BINDING_SWEEP_ACTOR, recoverDeadCanonicalBinding } from "../../src/daemon/dead-binding-recovery.ts";
import type { DoctorReport, Finding } from "../../src/doctor/doctor.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { bindCeo, makeHarness, type Harness } from "../helpers/harness.ts";

/**
 * A system doctor reads sessions early, then spends seconds on its host, repository and worktree probes. A planned CTO
 * handover releases the old session's binding in that time, and the pass that tells the CEO used to tell from the
 * older report: SESSION_PROCESS_MISSING, blocking, after it had cleared. The pass now asks again before it tells.
 */

afterAll(cleanupTempDirs);

/** The doctor's host and git probes, reached for timing; private in the class, ordinary methods at runtime. */
interface HostProbes {
  checkHostResources(): Promise<Finding[]>;
  checkRepositories(): Promise<Finding[]>;
  checkWorktrees(): Promise<Finding[]>;
}

const UNREADABLE: Finding = {
  code: "REPOSITORY_UNREADABLE",
  severity: "ERROR",
  scope: "repository:github.com/acme/vanished",
  blocking: true,
  confidence: "HIGH",
  observedEvidence: { checkoutPath: "/nowhere/vanished" },
  recommendedAction: "nothing is requested of anyone: this checkout is missing or not a repository",
};

const PEER = { channel: "cli", peerId: "cli:fixture-operator", actor: "fixture-operator", incarnation: "incarnation-1" } as const;

interface Fixture {
  h: Harness;
  daemon: Daemon;
  stateDir: string;
  sessionId: string;
  /** What `checkRepositories` does, during the doctor's later probes. */
  duringRepositories: { run: () => Finding[] };
}

/** A serving daemon, then a project CTO session whose process has exited while it still holds its binding. */
const serving = async (): Promise<Fixture> => {
  const h = makeHarness();
  h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
  bindCeo(h);
  const duringRepositories = { run: (): Finding[] => [] };
  const probes = h.cp.doctor as unknown as HostProbes;
  vi.spyOn(probes, "checkHostResources").mockResolvedValue([]);
  vi.spyOn(probes, "checkRepositories").mockImplementation(async () => duringRepositories.run());
  vi.spyOn(probes, "checkWorktrees").mockResolvedValue([]);
  vi.spyOn(h.cp.capacity, "refresh").mockResolvedValue([]);
  vi.spyOn(h.cp.continuity, "refreshRoleScopedCapacity").mockResolvedValue([]);
  const stateDir = join(tempDir("acp-stall-recheck-"), "daemon");
  const daemon = new Daemon(h.cp, { stateDir });
  const started = await daemon.start();
  expect(started.allowed, JSON.stringify(started)).toBe(true);
  await daemon.startupChecksSettled();

  const projectId = "proj-handover";
  const registered = h.cp.projects.register({ name: "handover", projectId });
  expect(registered.allowed, JSON.stringify(registered)).toBe(true);
  const live = spawn("/bin/sleep", ["600"], { stdio: "ignore" });
  await once(live, "spawn");
  const session = h.cp.sessions.create({ provider: "claude", model: "old-cto", osPid: live.pid! });
  expect(h.cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "test").allowed).toBe(true);
  const bound = h.cp.bindings.bind({
    role: Role.PRIMARY_CTO,
    roleKey: roleKeyFor(Role.PRIMARY_CTO, { projectId }),
    projectId,
    sessionId: session.sessionId,
  });
  expect(bound.allowed, JSON.stringify(bound)).toBe(true);
  live.kill("SIGKILL");
  await once(live, "exit");
  return { h, daemon, stateDir, sessionId: session.sessionId, duringRepositories };
};

/** The handover's release of the old session: settled, its binding revoked, as `Daemon.settleDeadSessions` does. */
const release = (f: Fixture): void => {
  const held = f.h.cp.bindings.active(roleKeyFor(Role.PRIMARY_CTO, { projectId: "proj-handover" }))!;
  expect(f.h.cp.sessions.transition(f.sessionId, SessionLifecycle.ERROR, "session process is dead").allowed).toBe(true);
  const released = recoverDeadCanonicalBinding(DEAD_BINDING_SWEEP_ACTOR, {
    projectId: "proj-handover",
    role: Role.PRIMARY_CTO,
    sessionId: f.sessionId,
    sessionIncarnation: held.boundSessionIncarnation,
    expectedBindingGeneration: held.bindingGeneration,
  }, { db: f.h.cp.db, audit: f.h.cp.audit, sessions: f.h.cp.sessions, bindings: f.h.cp.bindings });
  expect(released.allowed, JSON.stringify(released)).toBe(true);
};

/** The on-demand system doctor, then the pass it scheduled. Returns the report the pass worked from. */
const doctorAndPass = async (f: Fixture): Promise<DoctorReport> => {
  const answered = await f.daemon.handleOperatorRequest(
    { requestId: `req-${f.sessionId}`, method: OPERATOR_METHOD.DOCTOR_RUN, params: { scope: "system" } },
    PEER,
  );
  expect(answered.allowed, JSON.stringify(answered)).toBe(true);
  await f.daemon.heldWorkSettled();
  return (answered as { value: DoctorReport }).value;
};

const toldCodes = (f: Fixture): string[][] =>
  f.h.cp.db.all<{ payload_json: string }>(
    `SELECT payload_json FROM outbox WHERE kind = 'CEO_NOTIFICATION' AND json_extract(payload_json, '$.notification') = ?`,
    [NotificationKind.CRITICAL_SYSTEM_FAILURE],
  ).map((row) => (JSON.parse(row.payload_json) as { findings: Array<{ code: string }> }).findings.map((finding) => finding.code));

const startStallOf = (f: Fixture): { findings?: Array<{ code: string }> } | null =>
  (JSON.parse(readFileSync(join(f.stateDir, "health.json"), "utf8")) as { startStall: { findings?: Array<{ code: string }> } | null }).startStall;

const blocksIn = (report: DoctorReport, sessionId: string): boolean =>
  report.findings.some((finding) => finding.code === "SESSION_PROCESS_MISSING" && finding.scope === `session:${sessionId}` && finding.blocking);

describe("a serving daemon asks again before it tells the CEO about a dead session", () => {
  it("tells nothing when the session's binding is released after the doctor read sessions", async () => {
    const f = await serving();
    try {
      f.duringRepositories.run = () => { release(f); return []; };
      const report = await doctorAndPass(f);
      expect(blocksIn(report, f.sessionId), JSON.stringify(report.findings)).toBe(true);
      expect(toldCodes(f)).toEqual([]);
      expect(startStallOf(f)).toBeNull();
    } finally {
      await f.daemon.stop();
      f.h.cp.close();
    }
  }, 30_000);

  it("tells it once when the session still holds its binding as the pass runs", async () => {
    const f = await serving();
    try {
      const report = await doctorAndPass(f);
      expect(blocksIn(report, f.sessionId), JSON.stringify(report.findings)).toBe(true);
      expect(toldCodes(f)).toEqual([["SESSION_PROCESS_MISSING"]]);
      expect(startStallOf(f)?.findings).toEqual([expect.objectContaining({ code: "SESSION_PROCESS_MISSING" })]);
    } finally {
      await f.daemon.stop();
      f.h.cp.close();
    }
  }, 30_000);

  it("still tells another blocking finding of the same report when the session's is dropped", async () => {
    const f = await serving();
    try {
      f.duringRepositories.run = () => { release(f); return [UNREADABLE]; };
      const report = await doctorAndPass(f);
      expect(blocksIn(report, f.sessionId), JSON.stringify(report.findings)).toBe(true);
      expect(toldCodes(f)).toEqual([["REPOSITORY_UNREADABLE"]]);
      expect(startStallOf(f)?.findings).toEqual([expect.objectContaining({ code: "REPOSITORY_UNREADABLE" })]);
    } finally {
      await f.daemon.stop();
      f.h.cp.close();
    }
  }, 30_000);
});
