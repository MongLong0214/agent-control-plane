import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import type { AuditRecord } from "../../src/db/audit.ts";
import type * as BlastRadiusModule from "../../src/snapshot/blast-radius.ts";
import { ExecutionMode, Role, RunState, roleKeyFor } from "../../src/domain/types.ts";
import type { CandidateSnapshot } from "../../src/snapshot/candidate-snapshot.ts";
import { cleanupTempDirs, commitAll, writeFiles } from "../helpers/fixtures.ts";
import { bindCeo, bindWorker, makeHarness, registerFixtureProject, reviewerPass, startWorkBranch } from "../helpers/harness.ts";

/**
 * #1453 — a candidate the build before this change froze carries no `blastRadius`, and its freeze row names no lane.
 * Its missing lane is unknown, not CONTAINED: CONFIRM refuses it until a FINAL_REVISE has it frozen and classified
 * again. The old build is reproduced by this build with its classification switched off, which is the only part of
 * the freeze that changed.
 */
const oldBuild = vi.hoisted(() => ({ on: false }));
vi.mock("../../src/snapshot/blast-radius.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof BlastRadiusModule>();
  return { ...actual, snapshotBlastRadius: (radius: Parameters<typeof actual.snapshotBlastRadius>[0]) => (oldBuild.on ? undefined : actual.snapshotBlastRadius(radius)) };
});

afterAll(cleanupTempDirs);
afterEach(() => {
  oldBuild.on = false;
  vi.restoreAllMocks();
});

/** A STANDARD run whose one task commits `files`, submitted to READY_FOR_CEO_REVIEW, frozen by the old build when `legacy`. */
const reviewed = async (files: Record<string, string>, legacy: boolean) => {
  const harness = makeHarness();
  const { projectId, repositoryId, identity } = await registerFixtureProject(harness);
  bindCeo(harness);
  const created = harness.cp.runs.create({
    projectId,
    executionMode: ExecutionMode.STANDARD,
    contract: {
      goal: "refactor users", why: "readability", scope: ["src"], nonGoals: [], acceptance: ["verify.js exits 0"],
      priority: "NORMAL", humanGate: [], references: [],
    },
    repositories: [{ repositoryId, repositoryRole: "primary", baseBranch: "dev" }],
  });
  if (!created.allowed) throw new Error(created.message);
  const runId = created.value.runId;
  const dispatched = await harness.cp.runs.dispatch(runId);
  if (!dispatched.allowed) throw new Error(dispatched.message);
  const run = dispatched.value;
  const tasks = harness.cp.tasks.submit(runId, [{ key: "impl", title: "change users", category: "implementation" }]);
  if (!tasks.allowed) throw new Error(tasks.message);
  const impl = harness.cp.tasks.ready(runId)[0]!;
  const execution = harness.cp.tasks.startExecution({
    runId, taskId: impl.taskId, ownerBindingGeneration: run.ownerBindingGeneration!,
    workerSessionId: bindWorker(harness, impl.taskId), provider: "scripted", model: "scripted-worker", repositoryId,
  });
  if (!execution.allowed) throw new Error(execution.message);
  startWorkBranch(harness.repoPath);
  writeFiles(harness.repoPath, files);
  const head = commitAll(harness.repoPath, "change users");
  harness.cp.tasks.finishExecution(execution.value.executionId, { status: "SUCCEEDED", resultDigest: `sha256:${head}` });

  if (legacy) {
    oldBuild.on = true;
    // The old build's freeze row named no lane either.
    const record = harness.cp.audit.record.bind(harness.cp.audit);
    vi.spyOn(harness.cp.audit, "record").mockImplementation((entry: AuditRecord) => {
      if (entry.kind !== "CANDIDATE_FROZEN") return record(entry);
      const { blastRadiusLane: _lane, ...evidence } = (entry.evidence ?? {}) as Record<string, unknown>;
      return record({ ...entry, evidence });
    });
  }
  harness.scripted.script({ match: /Candidate review/, text: reviewerPass(Object.keys(files).map((path) => `${identity}:${path}`)) });
  const outcome = await harness.cp.pipeline.submitResult({
    runId, ownerSessionId: run.ownerSessionId!, ownerBindingGeneration: run.ownerBindingGeneration!,
    resultSummary: "users refactored", recommendation: "merge",
  });
  oldBuild.on = false;
  vi.restoreAllMocks();
  expect(outcome).toMatchObject({ allowed: true, value: { stage: "COMPLETED_REVIEW" } });
  expect(harness.cp.runs.require(runId).state).toBe(RunState.READY_FOR_CEO_REVIEW);
  const candidate = harness.cp.runs.currentCandidate(runId)!;
  const confirm = () => harness.cp.ceo.submitCeoDecision({
    runId, decision: "CONFIRM", candidateSnapshotDigest: candidate,
    ceoSessionId: harness.cp.bindings.active(roleKeyFor(Role.CEO))!.sessionId, rationale: "exact packet accepted",
  });
  const frozen = harness.cp.artifacts.latestForSnapshot<CandidateSnapshot>(runId, "CANDIDATE_SNAPSHOT", candidate)!.content;
  return { harness, runId, confirm, frozen };
};

const LEGACY_DROP = { "src/app.js": "module.exports = () => 2;\n", "src/db/migrations.ts": 'raw.exec("DROP TABLE users");\n' };

describe("#1453 a candidate frozen before blast radius was classified", () => {
  it("a legacy candidate with a DROP TABLE in src/db/migrations.ts is not confirmed as CONTAINED", async () => {
    const { harness, runId, confirm, frozen } = await reviewed(LEGACY_DROP, true);
    expect(Object.prototype.hasOwnProperty.call(frozen, "blastRadius")).toBe(false);

    expect(confirm()).toMatchObject({ allowed: false, reasonCode: "EVIDENCE_STALE", evidence: { refusal: "BLAST_RADIUS_UNCLASSIFIED" } });
    expect(harness.cp.runs.require(runId).state).toBe(RunState.READY_FOR_CEO_REVIEW);
  });

  it("a CONTAINED candidate this build froze is confirmed", async () => {
    const { harness, runId, confirm, frozen } = await reviewed({ "src/app.js": "module.exports = () => 2;\n" }, false);
    expect(Object.prototype.hasOwnProperty.call(frozen, "blastRadius")).toBe(false);

    expect(confirm()).toMatchObject({ allowed: true });
    expect(harness.cp.runs.require(runId).state).toBe(RunState.CEO_APPROVED);
  });
});
