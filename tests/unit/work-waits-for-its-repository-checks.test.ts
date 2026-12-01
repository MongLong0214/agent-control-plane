import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import { isoPlus } from "../../src/core/clock.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { WorkReadiness } from "../../src/core/work-readiness.ts";
import { Daemon, OPERATOR_METHOD, type AuthenticatedOperatorPeer } from "../../src/daemon/daemon.ts";
import type { Finding } from "../../src/doctor/doctor.ts";
import { ExecutionMode, RunState } from "../../src/domain/types.ts";
import { ManagedWriteGuard, WriteOperation } from "../../src/guard/managed-write-guard.ts";
import { realWorkspaceProbe } from "../../src/guard/workspace-probe.ts";
import type { TaskContract } from "../../src/run/run-engine.ts";
import {
  cleanupTempDirs, gitSync, makeCore, makeRepo, seedRun, tempDir, transitionSeededRun,
} from "../helpers/fixtures.ts";
import { bindCeo, fixtureManifest, makeHarness, registerFixtureProject, type Harness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * A daemon serves before it has probed its checkouts (`Daemon.start`). Until a probing doctor has reported on a
 * repository, and while its last check failed, no run on it starts and no write reaches it (`WorkReadiness`, asked by
 * `RunEngine.dispatch`, `Daemon.finalizeApprovedRun` and `ManagedWriteGuard`); the work resumes once a check passes.
 */

const CONTRACT: TaskContract = {
  goal: "work waits for its repository's checks",
  why: "work waits for its repository's checks",
  scope: [],
  nonGoals: [],
  acceptance: ["verify.js exits 0"],
  priority: "NORMAL",
  humanGate: [],
  references: [],
};

const PEER: AuthenticatedOperatorPeer = { channel: "cli", peerId: "cli:fixture-operator", actor: "fixture-operator", incarnation: "incarnation-1" };

const dispatches = (h: Harness, runId: string): number =>
  h.cp.outbox.listByRun(runId).filter((message) => message.kind === "RUN_DISPATCH").length;

/** A queued run on `repositoryId` of `projectId`, whose primary CTO dispatch can pin. */
const queuedRun = async (h: Harness, projectId: string, repositoryId: string): Promise<string> => {
  const created = h.cp.runs.create({
    projectId, executionMode: ExecutionMode.SIMPLE, contract: CONTRACT,
    repositories: [{ repositoryId, repositoryRole: "primary", baseBranch: "dev" }],
  });
  if (!created.allowed) throw new Error(created.message);
  const cto = await h.cp.cto.ensurePrimaryCto(projectId, `queued-${projectId}`);
  if (!cto.allowed) throw new Error(cto.message);
  return created.value.runId;
};

/** A second project on a checkout of its own. */
const secondProject = async (h: Harness): Promise<{ projectId: string; repositoryId: string; repoPath: string }> => {
  const repoPath = makeRepo();
  const manifest = fixtureManifest("second-project");
  const project = h.cp.projects.register({ projectId: "second-project", name: "second", manifest,
    authorization: h.cp.manifestAuthorizationForTests(manifest) });
  if (!project.allowed) throw new Error(project.message);
  const repository = await h.cp.repositories.register({ checkoutPath: repoPath, projectId: "second-project",
    repositoryRole: "primary", activeManifestDigest: project.value.activeManifestDigest, identity: "github:acme/second" });
  if (!repository.allowed) throw new Error(repository.message);
  return { projectId: "second-project", repositoryId: repository.value.repositoryId, repoPath };
};

/** The start's repository probe, held open until `finish()`. */
const holdRepositoryProbe = (h: Harness): { finish: () => void } => {
  let finish: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { finish = resolve; });
  const doctor = h.cp.doctor as unknown as { checkRepositories(): Promise<Finding[]> };
  const probe = doctor.checkRepositories.bind(doctor);
  vi.spyOn(doctor, "checkRepositories").mockImplementation(async () => { await held; return probe(); });
  return { finish };
};

/**
 * The repository sweep as one whose budget ran out before the repositories `missed()` names: each gets the
 * REPOSITORY_PROBE_NOT_REACHED finding the doctor reports for a checkout it did not get to, in place of its probe.
 */
const sweepMisses = (h: Harness, missed: () => readonly string[]): void => {
  const doctor = h.cp.doctor as unknown as { checkRepositories(): Promise<Finding[]> };
  const probe = doctor.checkRepositories.bind(doctor);
  vi.spyOn(doctor, "checkRepositories").mockImplementation(async () => {
    const skip = missed();
    const reached = (await probe()).filter((finding) => !skip.some((identity) => finding.scope === `repository:${identity}`));
    return [...reached, ...skip.map((identity): Finding => ({
      code: "REPOSITORY_PROBE_NOT_REACHED", severity: "WARN", scope: `repository:${identity}`, blocking: false,
      confidence: "HIGH", observedEvidence: {}, recommendedAction: "the sweep ran out of its budget before this checkout",
    }))];
  });
};

const operatorDoctorRun = async (daemon: Daemon): Promise<void> => {
  expect((await daemon.handleOperatorRequest(
    { requestId: `req-doctor-${Math.random()}`, method: OPERATOR_METHOD.DOCTOR_RUN, params: { scope: "system" } }, PEER,
  )).allowed).toBe(true);
  await daemon.heldWorkSettled();
};

const workOf = (stateDir: string): Record<string, unknown> =>
  (JSON.parse(readFileSync(join(stateDir, "health.json"), "utf8")) as { work: Record<string, unknown> }).work;

describe("a GitHub write waits for the checks of the repository it reaches (ManagedWriteGuard)", () => {
  it("is refused while the checks are pending, while the repository's check fails and while the database is unverified, and goes through once they pass", async () => {
    const core = makeCore();
    const seeded = seedRun({ db: core.db, clock: core.clock, repoPath: makeRepo() });
    transitionSeededRun(core.db, seeded.runId, RunState.READY_FOR_CEO_REVIEW);
    transitionSeededRun(core.db, seeded.runId, RunState.CEO_APPROVED);
    core.db.run(
      `INSERT INTO resource_claims (claim_id, repository_identity, branch, run_id, owner_session_id,
                                    owner_binding_generation, acquired_at, expires_at, status)
       VALUES ('release_claim', ?, 'release/mine', ?, ?, ?, ?, ?, 'HELD')`,
      [seeded.identity, seeded.runId, seeded.sessionId, seeded.generation, core.clock.nowIso(), isoPlus(core.clock.nowIso(), 3_600_000)],
    );
    let integrityVerified = true;
    const readiness = new WorkReadiness(() => integrityVerified);
    const guard = new ManagedWriteGuard(core.db, realWorkspaceProbe, core.audit, core.clock, { workReadiness: readiness });
    const authority = guard.claimDaemonFinalizerAuthority();
    const written: string[] = [];
    const writePr = () => guard.authorize({
      operation: WriteOperation.GITHUB_PR,
      repositoryIdentity: seeded.identity,
      targetBranch: "release/mine",
      runId: seeded.runId,
      sessionId: seeded.sessionId,
      bindingGeneration: seeded.generation,
      daemonFinalizerAuthority: authority,
    }, () => { written.push("PR"); return "PR written"; });

    readiness.awaitChecks();
    expect(await writePr()).toMatchObject({
      allowed: false, reasonCode: ReasonCode.WORK_NOT_READY,
      evidence: { repositoryIdentity: seeded.identity, workHold: "CHECKS_PENDING" },
    });

    readiness.record(new Map([[seeded.identity, ["REPOSITORY_PROBE_FAILED"]]]), []);
    expect(await writePr()).toMatchObject({
      allowed: false, reasonCode: ReasonCode.WORK_NOT_READY,
      evidence: { workHold: "CHECK_FAILED", findings: ["REPOSITORY_PROBE_FAILED"] },
    });

    readiness.record(new Map(), []);
    integrityVerified = false;
    expect(await writePr()).toMatchObject({ allowed: false, reasonCode: ReasonCode.WORK_NOT_READY, evidence: { workHold: "INTEGRITY_UNVERIFIED" } });
    expect(written).toEqual([]);

    integrityVerified = true;
    expect(await writePr()).toMatchObject({ allowed: true, reasonCode: ReasonCode.WRITE_ALLOWED, value: "PR written" });
    expect(written).toEqual(["PR"]);
  });
});

describe("a run waits for the checks of its repository (Daemon, RunEngine.dispatch)", () => {
  it("does not start before the start's checks of its repository have finished, and starts once they pass", async () => {
    const h = makeHarness();
    h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
    bindCeo(h);
    const { projectId, repositoryId } = await registerFixtureProject(h);
    const runId = await queuedRun(h, projectId, repositoryId);
    // The start's repository probe, held open until the test lets it finish.
    let finishProbe: () => void = () => undefined;
    const probeHeld = new Promise<void>((resolve) => { finishProbe = resolve; });
    const doctor = h.cp.doctor as unknown as { checkRepositories(): Promise<Finding[]> };
    const probe = doctor.checkRepositories.bind(doctor);
    vi.spyOn(doctor, "checkRepositories").mockImplementation(async () => { await probeHeld; return probe(); });
    const daemon = new Daemon(h.cp, { stateDir: tempDir("acp-work-waits-") });
    try {
      expect((await daemon.start()).allowed).toBe(true);
      // Serving, with the checks not finished: the run stays queued and its dispatch is refused, with nothing sent.
      expect(h.cp.runs.require(runId).state).toBe(RunState.QUEUED);
      expect(await h.cp.runs.dispatch(runId)).toMatchObject({
        allowed: false, reasonCode: ReasonCode.WORK_NOT_READY, evidence: { workHold: "CHECKS_PENDING" },
      });
      expect(dispatches(h, runId)).toBe(0);
      expect(h.cp.audit.byKind("RUN_DISPATCH_DEFERRED").filter((event) => event.runId === runId)).not.toHaveLength(0);

      finishProbe();
      expect((await daemon.startupChecksSettled()).resumedRuns).toEqual([runId]);
      expect(h.cp.runs.require(runId).state).not.toBe(RunState.QUEUED);
      expect(dispatches(h, runId)).toBe(1);
    } finally {
      finishProbe();
      await daemon.stop();
      h.cp.close();
    }
  });

  it("resumes the runs queued when the start opened its doors, not one created after them that nobody dispatched", async () => {
    const h = makeHarness();
    h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
    bindCeo(h);
    const { projectId, repositoryId } = await registerFixtureProject(h);
    const queuedAtStart = await queuedRun(h, projectId, repositoryId);
    let finishProbe: () => void = () => undefined;
    const probeHeld = new Promise<void>((resolve) => { finishProbe = resolve; });
    const doctor = h.cp.doctor as unknown as { checkRepositories(): Promise<Finding[]> };
    const probe = doctor.checkRepositories.bind(doctor);
    vi.spyOn(doctor, "checkRepositories").mockImplementation(async () => { await probeHeld; return probe(); });
    const daemon = new Daemon(h.cp, { stateDir: tempDir("acp-work-created-after-") });
    try {
      expect((await daemon.start()).allowed).toBe(true);
      // Created while the checks run, and left for its creator to dispatch.
      const createdAfter = await queuedRun(h, projectId, repositoryId);
      finishProbe();
      expect((await daemon.startupChecksSettled()).resumedRuns).toEqual([queuedAtStart]);
      expect(h.cp.runs.require(createdAfter).state).toBe(RunState.QUEUED);
      expect(dispatches(h, createdAfter)).toBe(0);
      expect((await h.cp.runs.dispatch(createdAfter)).allowed).toBe(true);
    } finally {
      finishProbe();
      await daemon.stop();
      h.cp.close();
    }
  });

  it("a repository whose check fails keeps its run held while another repository's run starts, and its run starts once a check passes", async () => {
    const h = makeHarness();
    h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
    bindCeo(h);
    const first = await registerFixtureProject(h);
    const second = await secondProject(h);
    const healthyRun = await queuedRun(h, first.projectId, first.repositoryId);
    const failingRun = await queuedRun(h, second.projectId, second.repositoryId);
    // `rev-parse` still answers and `git status` refuses: the second repository's probe fails on every check.
    gitSync(second.repoPath, ["config", "core.bare", "true"]);
    const daemon = new Daemon(h.cp, { stateDir: tempDir("acp-work-held-") });
    try {
      expect((await daemon.start()).allowed).toBe(true);
      expect((await daemon.startupChecksSettled()).resumedRuns).toEqual([healthyRun]);
      expect(dispatches(h, healthyRun)).toBe(1);
      expect(h.cp.runs.require(failingRun).state).toBe(RunState.QUEUED);
      expect(await h.cp.runs.dispatch(failingRun)).toMatchObject({
        allowed: false, reasonCode: ReasonCode.WORK_NOT_READY,
        evidence: { repositoryIdentity: "github:acme/second", workHold: "CHECK_FAILED", findings: expect.arrayContaining(["REPOSITORY_PROBE_FAILED"]) },
      });
      expect(dispatches(h, failingRun)).toBe(0);

      // The checkout is repaired; the next probing doctor (here an operator's) releases it, and its run starts.
      gitSync(second.repoPath, ["config", "core.bare", "false"]);
      expect((await daemon.handleOperatorRequest(
        { requestId: "req-doctor-run", method: OPERATOR_METHOD.DOCTOR_RUN, params: { scope: "system" } }, PEER,
      )).allowed).toBe(true);
      await daemon.heldWorkSettled();
      expect(dispatches(h, failingRun)).toBe(1);
      expect(h.cp.runs.require(failingRun).state).not.toBe(RunState.QUEUED);
    } finally {
      await daemon.stop();
      h.cp.close();
    }
  });
});

describe("#1562 re-review: a hold is lifted only by a check that reaches the repository, and holds at activation", () => {
  it("R1: a repository the start's sweep did not reach stays held, and its run starts once a later check reaches it", async () => {
    const h = makeHarness();
    h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
    bindCeo(h);
    const { projectId, repositoryId, identity } = await registerFixtureProject(h);
    const runId = await queuedRun(h, projectId, repositoryId);
    let missed: string[] = [identity];
    sweepMisses(h, () => missed);
    const stateDir = tempDir("acp-work-not-reached-");
    const daemon = new Daemon(h.cp, { stateDir });
    try {
      expect((await daemon.start()).allowed).toBe(true);
      expect((await daemon.startupChecksSettled()).resumedRuns).toEqual([]);
      expect(h.cp.runs.require(runId).state).toBe(RunState.QUEUED);
      expect(await h.cp.runs.dispatch(runId)).toMatchObject({
        allowed: false, reasonCode: ReasonCode.WORK_NOT_READY, evidence: { workHold: "CHECKS_PENDING" },
      });
      expect(workOf(stateDir)).toMatchObject({ checksPending: true, pending: [identity], readyAt: null });

      missed = [];
      await operatorDoctorRun(daemon);
      expect(dispatches(h, runId)).toBe(1);
      expect(workOf(stateDir)).toMatchObject({ checksPending: false, readyAt: expect.any(String) });
    } finally {
      await daemon.stop();
      h.cp.close();
    }
  });

  it("R1: a failing repository a later sweep does not reach stays failed, and passes only when a check reaches it", async () => {
    const h = makeHarness();
    h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
    bindCeo(h);
    await registerFixtureProject(h);
    const second = await secondProject(h);
    const failingRun = await queuedRun(h, second.projectId, second.repositoryId);
    gitSync(second.repoPath, ["config", "core.bare", "true"]);
    let missed: string[] = [];
    sweepMisses(h, () => missed);
    const daemon = new Daemon(h.cp, { stateDir: tempDir("acp-work-failed-not-reached-") });
    try {
      expect((await daemon.start()).allowed).toBe(true);
      await daemon.startupChecksSettled();
      expect(await h.cp.runs.dispatch(failingRun)).toMatchObject({ reasonCode: ReasonCode.WORK_NOT_READY, evidence: { workHold: "CHECK_FAILED" } });

      // Repaired, but the next sweep runs out before it: no check passed, so the hold and its findings stay.
      gitSync(second.repoPath, ["config", "core.bare", "false"]);
      missed = ["github:acme/second"];
      await operatorDoctorRun(daemon);
      expect(dispatches(h, failingRun)).toBe(0);
      expect(await h.cp.runs.dispatch(failingRun)).toMatchObject({
        reasonCode: ReasonCode.WORK_NOT_READY, evidence: { workHold: "CHECK_FAILED", findings: expect.arrayContaining(["REPOSITORY_PROBE_FAILED"]) },
      });

      missed = [];
      await operatorDoctorRun(daemon);
      expect(dispatches(h, failingRun)).toBe(1);
    } finally {
      await daemon.stop();
      h.cp.close();
    }
  });

  it("R2: a check that fails while the dispatch provisions its CTO keeps the run from activating, and defers it", async () => {
    const h = makeHarness();
    h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
    bindCeo(h);
    const { projectId, repositoryId, identity } = await registerFixtureProject(h);
    const created = h.cp.runs.create({
      projectId, executionMode: ExecutionMode.SIMPLE, contract: CONTRACT,
      repositories: [{ repositoryId, repositoryRole: "primary", baseBranch: "dev" }],
    });
    if (!created.allowed) throw new Error(created.message);
    const runId = created.value.runId;
    // Admission passes; while the dispatch awaits the CTO's provisioning, a check of the repository fails.
    const ensure = h.cp.cto.ensurePrimaryCto.bind(h.cp.cto);
    vi.spyOn(h.cp.cto, "ensurePrimaryCto").mockImplementation(async (...args) => {
      const ensured = await ensure(...args);
      h.cp.workReadiness.record(new Map([[identity, ["REPOSITORY_UNREADABLE"]]]), []);
      return ensured;
    });
    try {
      expect(await h.cp.runs.dispatch(runId)).toMatchObject({
        allowed: false, reasonCode: ReasonCode.WORK_NOT_READY,
        evidence: { repositoryIdentity: identity, workHold: "CHECK_FAILED", atActivation: true },
      });
      expect(h.cp.runs.require(runId).state).toBe(RunState.QUEUED);
      expect(dispatches(h, runId)).toBe(0);
      expect(h.cp.workReadiness.deferredRuns()).toEqual([runId]);
      expect(h.cp.audit.byKind("RUN_DISPATCH_DEFERRED").filter((event) => event.runId === runId)).toHaveLength(1);
    } finally {
      h.cp.close();
    }
  });

  it("R3: a run returned for revision whose dispatch the checks held is dispatched once they pass", async () => {
    const h = makeHarness();
    h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
    bindCeo(h);
    const { projectId, repositoryId } = await registerFixtureProject(h);
    const runId = await queuedRun(h, projectId, repositoryId);
    expect((await h.cp.runs.dispatch(runId)).allowed).toBe(true);
    for (const state of [RunState.READY_FOR_CEO_REVIEW, RunState.REVISION_REQUIRED]) {
      expect(h.cp.runs.transition(runId, state, "returned for revision", {}).allowed).toBe(true);
    }
    const probe = holdRepositoryProbe(h);
    const daemon = new Daemon(h.cp, { stateDir: tempDir("acp-work-revision-") });
    try {
      expect((await daemon.start()).allowed).toBe(true);
      expect(await h.cp.runs.dispatch(runId)).toMatchObject({ allowed: false, reasonCode: ReasonCode.WORK_NOT_READY });
      expect(h.cp.runs.require(runId).state).toBe(RunState.REVISION_REQUIRED);

      probe.finish();
      expect((await daemon.startupChecksSettled()).resumedRuns).toEqual([runId]);
      expect(h.cp.runs.require(runId).state).toBe(RunState.ACTIVE);
    } finally {
      probe.finish();
      await daemon.stop();
      h.cp.close();
    }
  });
});
