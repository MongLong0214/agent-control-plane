import { afterAll, afterEach, expect, it, vi } from "vitest";
import { deny } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { ArtifactKind, RunKind } from "../../src/domain/types.ts";
import type { TaskContract } from "../../src/run/run-engine.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { bindCeo, dispatchBootstrapRun, makeHarness, reviewerPass, type Harness } from "../helpers/harness.ts";
import { genesisPlanFixture } from "../helpers/genesis-github.ts";
import { bootstrapCoverageKeys, bootstrapPlan, cleanTreeManifest, submitBootstrapPlan } from "../helpers/bootstrap-plan.ts";

afterAll(cleanupTempDirs);
afterEach(() => vi.restoreAllMocks());

const contract = { goal: "bootstrap", why: "owner asked", scope: [], nonGoals: [], acceptance: ["done"], priority: "NORMAL", humanGate: [], references: [] };
const HEX = "a".repeat(64);

const bootstrapRun = async (h: Harness): Promise<{ runId: string; planDigest: string }> => {
  bindCeo(h);
  const created = h.cp.runs.create({ kind: RunKind.PROJECT_BOOTSTRAP, executionMode: "STANDARD", contract: contract as never });
  if (!created.allowed) throw new Error(created.message);
  await dispatchBootstrapRun(h.cp, h.clock, created.value.runId);
  const planDigest = await submitBootstrapPlan(h, created.value.runId, genesisPlanFixture().artifact.content);
  return { runId: created.value.runId, planDigest };
};

const submit = (h: Harness, runId: string, text: { resultSummary?: string; recommendation?: string; residualRisk?: string[] } = {}) => {
  const run = h.cp.runs.require(runId);
  return h.cp.pipeline.submitResult({
    runId,
    ownerSessionId: run.ownerSessionId!,
    ownerBindingGeneration: run.ownerBindingGeneration!,
    resultSummary: text.resultSummary ?? "the planned bootstrap outputs",
    recommendation: text.recommendation ?? "create the repository",
    ...(text.residualRisk === undefined ? {} : { residualRisk: text.residualRisk }),
  });
};

it("a bootstrap result_submit reaches CEO review with no reviewer, and the packet says the review does not apply", async () => {
  const h = makeHarness();
  try {
    const { runId } = await bootstrapRun(h);
    const review = vi.spyOn(h.cp.review, "review");
    const outcome = await submit(h, runId);
    expect(outcome.allowed && outcome.value.stage, JSON.stringify(outcome)).toBe("COMPLETED_REVIEW");
    expect(review).not.toHaveBeenCalled();
    expect(h.cp.runs.require(runId).state).toBe("READY_FOR_CEO_REVIEW");
    const packet = h.cp.artifacts.latest<{ blindReview: { provider: string } }>(runId, ArtifactKind.PRODUCTION_READY_PACKET)!;
    expect(packet.content.blindReview.provider).toBe("not-applicable");
  } finally { h.cp.close(); }
});

it("a stored PASS of exactly this candidate is shown in the packet, and no second reviewer runs", async () => {
  const h = makeHarness();
  try {
    const { runId } = await bootstrapRun(h);
    const frozen = await h.cp.pipeline.freeze(runId);
    if (!frozen.allowed) throw new Error(frozen.message);
    const run = h.cp.runs.require(runId);
    const taskContract = h.cp.artifacts.list<TaskContract>(runId, ArtifactKind.TASK_CONTRACT).find((a) => a.digest === run.contractDigest)!.content;
    h.scripted.script({ match: /Bootstrap plan review/, text: reviewerPass(bootstrapCoverageKeys(h, runId)) });
    const passed = await h.cp.review.controlPlaneInvoker()({ kind: "BOOTSTRAP_PLAN", runId, snapshot: frozen.value, contract: taskContract, contractDigest: run.contractDigest! });
    expect(passed.allowed, JSON.stringify(passed)).toBe(true);
    const stored = h.cp.artifacts.latest(runId, ArtifactKind.BLIND_REVIEW)!;

    const review = vi.spyOn(h.cp.review, "review");
    const outcome = await submit(h, runId);
    expect(outcome.allowed && outcome.value.stage, JSON.stringify(outcome)).toBe("COMPLETED_REVIEW");
    expect(review).not.toHaveBeenCalled();
    if (!outcome.allowed || outcome.value.stage !== "COMPLETED_REVIEW") return;
    expect(outcome.value.snapshotDigest).toBe(stored.candidateSnapshotDigest);
    expect(outcome.value.packet.blindReview.digest).toBe(stored.digest);
    expect(h.cp.artifacts.latest<{ candidateSnapshotDigest: string }>(runId, ArtifactKind.APPROVAL)!.content.candidateSnapshotDigest).toBe(stored.candidateSnapshotDigest);
  } finally { h.cp.close(); }
});

it("after an approval was refused, the next result_submit reaches CEO review for the same candidate", async () => {
  const h = makeHarness();
  try {
    const { runId } = await bootstrapRun(h);
    vi.spyOn(h.cp.ceo, "buildPacket").mockReturnValueOnce(deny(ReasonCode.TRUSTED_CREDENTIAL_LEAK_BLOCKED, "refused"));
    const refused = await submit(h, runId);
    expect(refused.allowed).toBe(false);
    const review = vi.spyOn(h.cp.review, "review");
    const outcome = await submit(h, runId);
    expect(outcome.allowed && outcome.value.stage, JSON.stringify(outcome)).toBe("COMPLETED_REVIEW");
    expect(review).not.toHaveBeenCalled();
    expect(h.cp.runs.require(runId).state).toBe("READY_FOR_CEO_REVIEW");
  } finally { h.cp.close(); }
});

it("a PLAN replaced after the freeze is refused as stale and builds no packet", async () => {
  const h = makeHarness();
  try {
    const { runId } = await bootstrapRun(h);
    const original = h.cp.pipeline.freeze.bind(h.cp.pipeline);
    vi.spyOn(h.cp.pipeline, "freeze").mockImplementationOnce(async (id, attempt) => {
      const frozen = await original(id, attempt);
      h.cp.artifacts.put(runId, ArtifactKind.PLAN, { ...bootstrapPlan(cleanTreeManifest("other-project")), submission: "replaced" });
      return frozen;
    });
    const outcome = await submit(h, runId);
    expect(outcome.allowed && outcome.value.stage, JSON.stringify(outcome)).toBe("CANDIDATE_STALE");
    expect(h.cp.artifacts.latest(runId, ArtifactKind.PRODUCTION_READY_PACKET)).toBeNull();
  } finally { h.cp.close(); }
});

it("a PLAN digest named as sha256:<hex> in the CTO's text is accepted and stored in the APPROVAL", async () => {
  const h = makeHarness();
  try {
    const { runId, planDigest } = await bootstrapRun(h);
    expect(planDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const outcome = await submit(h, runId, { resultSummary: `PLAN ${planDigest} is ready`, recommendation: `confirm ${planDigest}`, residualRisk: [`none beyond ${planDigest}`] });
    expect(outcome.allowed && outcome.value.stage, JSON.stringify(outcome)).toBe("COMPLETED_REVIEW");
    expect(h.cp.artifacts.latest<{ resultSummary: string }>(runId, ArtifactKind.APPROVAL)!.content.resultSummary).toContain(planDigest);
  } finally { h.cp.close(); }
});

const refusedBeforeFreeze = async (h: Harness, runId: string) => {
  const freeze = vi.spyOn(h.cp.pipeline, "freeze");
  const review = vi.spyOn(h.cp.review, "review");
  const token = `ghp_${"A".repeat(36)}`;
  const cases: Array<[{ resultSummary?: string; recommendation?: string; residualRisk?: string[] }, string, string]> = [
    [{ resultSummary: `token ${token}` }, "resultSummary", "github_token"],
    [{ recommendation: `bare ${HEX}` }, "recommendation", "long_base64_run"],
    [{ residualRisk: [`risk ${HEX}`] }, "residualRisk", "long_base64_run"],
  ];
  for (const [text, field, rule] of cases) {
    const outcome = await submit(h, runId, text);
    expect(outcome.allowed).toBe(false);
    if (outcome.allowed) continue;
    expect(outcome.reasonCode).toBe(ReasonCode.TRUSTED_CREDENTIAL_LEAK_BLOCKED);
    expect(outcome.evidence).toMatchObject({ field, rule });
    expect(outcome.message).toContain("ACP's own records");
    expect(JSON.stringify(outcome)).not.toContain(token);
    expect(JSON.stringify(outcome)).not.toContain(HEX);
  }
  expect(freeze).not.toHaveBeenCalled();
  expect(review).not.toHaveBeenCalled();
  expect(h.cp.artifacts.latest(runId, ArtifactKind.CANDIDATE_SNAPSHOT)).toBeNull();
  freeze.mockRestore();
  review.mockRestore();
};

it("a credential shape in result_submit's text is refused before any freeze or review, naming field and rule only", async () => {
  const h = makeHarness();
  try {
    const { runId } = await bootstrapRun(h);
    await refusedBeforeFreeze(h, runId);
  } finally { h.cp.close(); }
});

it("the same after a daemon restart, and the corrected submit then reaches CEO review", async () => {
  const first = makeHarness();
  const { runId } = await bootstrapRun(first);
  first.cp.close();
  const h = makeHarness({ root: first.root, repoPath: first.repoPath, clock: first.clock });
  try {
    await refusedBeforeFreeze(h, runId);
    const review = vi.spyOn(h.cp.review, "review");
    const outcome = await submit(h, runId);
    expect(outcome.allowed && outcome.value.stage, JSON.stringify(outcome)).toBe("COMPLETED_REVIEW");
    expect(review).not.toHaveBeenCalled();
  } finally { h.cp.close(); }
});

// What CONFIRM, the Repo Factory runner (before it consumes the approval or writes GitHub) and finalization ask of
// a bootstrap candidate: `confirmationBasis`. No helper drives the faked GitHub runner to a finalized activation, so
// these witnesses stop at that shared basis and at `readinessForFactoryResult`, the runner's first pre-write check.
const readyCandidate = async (h: Harness, runId: string): Promise<string> => {
  const outcome = await submit(h, runId);
  if (!outcome.allowed || outcome.value.stage !== "COMPLETED_REVIEW") throw new Error(JSON.stringify(outcome));
  return outcome.value.snapshotDigest;
};

it("CONFIRM's basis for an unreviewed bootstrap candidate needs no review, and its blindReview is null", async () => {
  const h = makeHarness();
  try {
    const { runId } = await bootstrapRun(h);
    const candidate = await readyCandidate(h, runId);
    const basis = h.cp.bootstrap.confirmationBasis(runId, candidate);
    expect(basis, JSON.stringify(basis)).toMatchObject({ allowed: true, value: { reviewRequired: false, review: null } });
    expect(basis.allowed && basis.value.digest).toMatch(/^sha256:/);
  } finally { h.cp.close(); }
});

it("CONFIRM's basis shows a stored PASS of exactly this candidate (the live run's case)", async () => {
  const h = makeHarness();
  try {
    const { runId } = await bootstrapRun(h);
    const frozen = await h.cp.pipeline.freeze(runId);
    if (!frozen.allowed) throw new Error(frozen.message);
    const run = h.cp.runs.require(runId);
    const taskContract = h.cp.artifacts.list<TaskContract>(runId, ArtifactKind.TASK_CONTRACT).find((a) => a.digest === run.contractDigest)!.content;
    h.scripted.script({ match: /Bootstrap plan review/, text: reviewerPass(bootstrapCoverageKeys(h, runId)) });
    expect((await h.cp.review.controlPlaneInvoker()({ kind: "BOOTSTRAP_PLAN", runId, snapshot: frozen.value, contract: taskContract, contractDigest: run.contractDigest! })).allowed).toBe(true);
    const stored = h.cp.artifacts.latest(runId, ArtifactKind.BLIND_REVIEW)!;
    const candidate = await readyCandidate(h, runId);
    expect(candidate).toBe(stored.candidateSnapshotDigest);
    expect(h.cp.bootstrap.confirmationBasis(runId, candidate)).toMatchObject({
      allowed: true, value: { reviewRequired: false, review: { verdict: "PASS", digest: stored.digest }, digest: stored.digest },
    });
  } finally { h.cp.close(); }
});

it("a PLAN replaced after READY_FOR_CEO_REVIEW is refused at CONFIRM's basis and the runner's pre-write readiness", async () => {
  const h = makeHarness();
  try {
    const { runId } = await bootstrapRun(h);
    const candidate = await readyCandidate(h, runId);
    h.cp.artifacts.put(runId, ArtifactKind.PLAN, { ...bootstrapPlan(cleanTreeManifest("other-project")), submission: "replaced" });
    expect(h.cp.bootstrap.confirmationBasis(runId, candidate)).toMatchObject({
      allowed: false, reasonCode: ReasonCode.BOOTSTRAP_ACTIVATION_INCOMPLETE, evidence: { refusal: "BOOTSTRAP_CANDIDATE_NOT_CURRENT" },
    });
    const handoff = { projectStatus: "s", activeManifestDigest: null, recentDecisions: [], openBlockers: [], queuedWork: [], repositoryFacts: [], knownRisks: [], recommendedNextAction: "n" };
    expect(h.cp.bootstrap.readinessForFactoryResult(runId, handoff as never, candidate)).toMatchObject({
      allowed: false, evidence: { refusal: "BOOTSTRAP_CANDIDATE_NOT_CURRENT" },
    });
  } finally { h.cp.close(); }
});
