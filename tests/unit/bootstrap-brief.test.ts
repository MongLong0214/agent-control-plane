import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { bootstrapOperationIdFor, compileBootstrapBrief } from "../../src/bootstrap/bootstrap-brief.ts";
import { BOOTSTRAP_BRIEF_SUBMITTED } from "../../src/bootstrap/bootstrap-brief-run.ts";
import { currentBootstrapPlan } from "../../src/bootstrap/bootstrap-plan.ts";
import { allow, deny } from "../../src/core/errors.ts";
import { digestOf } from "../../src/core/digest.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { ArtifactKind, RunState } from "../../src/domain/types.ts";
import { HERMES_PROVENANCE_META_KEY } from "../../src/mcp/hermes-provenance.ts";
import { createHermesMcpPort, createHermesServer } from "../../src/mcp/hermes-server.ts";
import { runContinuityReconciliation } from "../../src/continuity/continuity-reconcile.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { bindCeo, bootstrapCtoProvider, makeHarness, type Harness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);
afterEach(() => vi.restoreAllMocks());

type Args = Record<string, unknown>;
const fixture = JSON.parse(readFileSync(new URL("../fixtures/jobbalancer-brief.json", import.meta.url), "utf8")) as {
  brief: Args & { private: { notes: string[] } }; expectedFiles: Record<string, string>; expectedIssues: unknown[]; expectedProjectManifestDigest: string;
};
const brief = (over: Args = {}): Args => ({ ...fixture.brief, ...over });
const contract = { goal: "create JobBalancer", why: "owner asked", scope: [], nonGoals: [], acceptance: ["repository created"], priority: "NORMAL", humanGate: [], references: [] };

let keys = 0;
async function hermes(h: Harness, ceo: string, name: string, args: Args): Promise<Args> {
  const lineage = digestOf("brief lineage");
  const server = createHermesServer(createHermesMcpPort(h.cp), () => allow(ReasonCode.OK, {
    actor: ceo, sessionId: ceo, sessionIncarnation: h.cp.sessions.require(ceo).incarnation,
  }), { provenance: { liveHermesSessionId: "brief-head", lineageRootDigest: lineage } });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "bootstrap-brief", version: "1" });
  await client.connect(ct);
  try {
    const result = await client.callTool({ name, arguments: { idempotencyKey: `brief-${++keys}`, ...args }, _meta: {
      [HERMES_PROVENANCE_META_KEY]: { principal: "owner", session_id: "brief-head", lineage_root_digest: lineage, cron: false, delegation_depth: 0 },
    } });
    return result.structuredContent as Args;
  } finally { await client.close(); await server.close(); }
}

const setup = () => {
  const h = makeHarness();
  const ceo = bindCeo(h);
  bootstrapCtoProvider(h.cp, h.clock);
  const create = (input: Args) => hermes(h, ceo, "run_create", { kind: "PROJECT_BOOTSTRAP", executionMode: "STANDARD", contract, brief: input });
  return { h, ceo, create };
};

describe("a new project from the CEO's brief", () => {
  it("the compiled files are byte-identical to the Repo Factory compiler's for JobBalancer", () => {
    const compiled = compileBootstrapBrief({ runId: "run_any", brief: fixture.brief });
    if (!compiled.allowed) throw new Error(compiled.message);
    const genesis = compiled.value.plan["genesis"] as { files: Array<{ path: string; sha256: string }>; issues: unknown[] };
    expect(Object.fromEntries(genesis.files.map((f) => [f.path, f.sha256]))).toEqual(fixture.expectedFiles);
    expect(genesis.issues).toEqual(fixture.expectedIssues);
    expect(compiled.value.plan["projectManifestDigest"]).toBe(fixture.expectedProjectManifestDigest);
    expect(compiled.value.bootstrapOperationId).toBe(bootstrapOperationIdFor("run_any"));
  });

  it("one CEO call takes a brief to READY_FOR_CEO_REVIEW, with no dispatch message to any session", async () => {
    const { h, create } = setup();
    const answer = await create(brief());
    expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true, value: { repository: "github:MongLong0214/JobBalancer" } });
    const value = answer["value"] as { runId: string; candidateSnapshotDigest: string; readme: string; issues: Array<{ title: string; body: string }> };
    const run = h.cp.runs.require(value.runId);
    expect(run.state).toBe(RunState.READY_FOR_CEO_REVIEW);
    expect(value.candidateSnapshotDigest).toBe(h.cp.runs.currentCandidate(value.runId));
    expect(value.readme).toContain("# JobBalancer");
    expect(value.issues).toHaveLength(12);
    expect(h.cp.db.all("SELECT kind FROM outbox WHERE run_id = ? AND kind <> 'CEO_NOTIFICATION'", [value.runId])).toEqual([]);
    expect(h.cp.audit.forRun(value.runId).filter((row) => row.kind === BOOTSTRAP_BRIEF_SUBMITTED)).toHaveLength(1);
    expect(h.scripted.invocations).toHaveLength(0);
    expect(h.cp.bootstrap.confirmationBasis(value.runId, value.candidateSnapshotDigest)).toMatchObject({ allowed: true, value: { reviewRequired: false, review: null } });
    const plan = h.cp.artifacts.latest<Args>(value.runId, ArtifactKind.PLAN)!.content;
    expect(plan["bootstrapOperationId"]).toBe(bootstrapOperationIdFor(value.runId));
  });

  it("after a daemon restart the owner keeps its binding, no turn is woken, and the candidate stays confirmable", async () => {
    const { h, create } = setup();
    const value = (await create(brief()))["value"] as { runId: string; candidateSnapshotDigest: string };
    const before = h.cp.runs.require(value.runId);
    // A restart drops every provisioned credential the daemon held in memory.
    h.cp.sessionRuntime.release(before.ownerSessionId!);
    expect(h.cp.sessionRuntime.holds(before.ownerSessionId!)).toBe(false);
    await runContinuityReconciliation(h.cp, "daemon restart");
    await h.cp.continuity.restore();
    const after = h.cp.runs.require(value.runId);
    expect(after.state).toBe(RunState.READY_FOR_CEO_REVIEW);
    expect(after.ownerBindingGeneration).toBe(before.ownerBindingGeneration);
    expect(h.cp.bindings.active(after.ownerRoleKey!)?.bindingGeneration).toBe(before.ownerBindingGeneration);
    expect(h.cp.db.all("SELECT kind FROM outbox WHERE run_id = ? AND kind <> 'CEO_NOTIFICATION'", [value.runId])).toEqual([]);
    expect(h.cp.bootstrap.confirmationBasis(value.runId, value.candidateSnapshotDigest)).toMatchObject({ allowed: true });
  });

  it("a corrected brief replaces the candidate under the same operation id", async () => {
    const { h, ceo, create } = setup();
    const first = (await create(brief()))["value"] as { runId: string; candidateSnapshotDigest: string };
    const corrected = brief({ summary: `${fixture.brief["summary"] as string} It runs on Apple Silicon Macs.` });
    const second = await hermes(h, ceo, "bootstrap_revise", { runId: first.runId, brief: corrected });
    expect(second, JSON.stringify(second)).toMatchObject({ ok: true, value: { runId: first.runId } });
    const value = second["value"] as { candidateSnapshotDigest: string; readme: string };
    expect(value.candidateSnapshotDigest).not.toBe(first.candidateSnapshotDigest);
    expect(value.readme).toContain("Apple Silicon Macs.");
    expect(h.cp.runs.require(first.runId).state).toBe(RunState.READY_FOR_CEO_REVIEW);
    expect(h.cp.artifacts.latest<Args>(first.runId, ArtifactKind.PLAN)!.content["bootstrapOperationId"]).toBe(bootstrapOperationIdFor(first.runId));
    expect(h.cp.db.all("SELECT kind FROM outbox WHERE run_id = ? AND kind <> 'CEO_NOTIFICATION'", [first.runId])).toEqual([]);
  });

  it("a bad brief creates no run and names the field", async () => {
    const { h, create } = setup();
    const before = h.cp.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM runs")!.n;
    const bad = brief({ workUnits: [{ key: "a", title: "A", acceptance: "done", milestoneKey: "nope" }] });
    const answer = await hermes(h, bindCeoOf(h), "run_create", { kind: "PROJECT_BOOTSTRAP", executionMode: "STANDARD", contract, brief: bad });
    expect(answer).toMatchObject({ ok: false, evidence: { field: "workUnits[0].milestoneKey" } });
    expect(h.cp.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM runs")!.n).toBe(before);
    void create;
  });

  it("a submission that throws cancels the run and answers with the error", async () => {
    const { h, create } = setup();
    vi.spyOn(h.cp.pipeline, "submitResult").mockRejectedValueOnce(new Error("pipeline exploded"));
    const answer = await create(brief());
    expect(answer).toMatchObject({ ok: false, evidence: { runCancelled: true } });
    const runId = (answer["evidence"] as { runId: string }).runId;
    expect(h.cp.runs.require(runId).state).toBe(RunState.CANCELLED);
    expect((await create(brief()))).toMatchObject({ ok: true });
  });

  it("a second live run for the repository is refused with the first run's id", async () => {
    const { h, ceo, create } = setup();
    const first = (await create(brief()))["value"] as { runId: string };
    const second = await hermes(h, ceo, "run_create", { kind: "PROJECT_BOOTSTRAP", executionMode: "STANDARD", contract, brief: brief() });
    expect(second).toMatchObject({ ok: false, reasonCode: ReasonCode.CONFLICT, evidence: { refusal: "BOOTSTRAP_REPOSITORY_IN_USE", heldByRunId: first.runId } });
  });

  it("\"Claude Code\" in public text is accepted; a private path or the run id in a public field is refused by field name only", () => {
    expect(compileBootstrapBrief({ runId: "run_any", brief: brief({ summary: "Balances the jobs Claude Code starts." }) }).allowed).toBe(true);
    const path = compileBootstrapBrief({ runId: "run_any", brief: brief({ requirements: ["Keep state in /private/var/jobbalancer-trial."] }) });
    expect(path).toMatchObject({ allowed: false, evidence: { refusal: "BRIEF_PRIVATE_IN_PUBLIC", field: "requirements[0]" } });
    expect(JSON.stringify(path)).not.toContain("/private/var");
    const runId = compileBootstrapBrief({ runId: "run_secret123", brief: brief({ summary: "Made by run_secret123." }) });
    expect(runId).toMatchObject({ allowed: false, evidence: { field: "summary" } });
    expect(JSON.stringify(runId)).not.toContain("run_secret123");
  });

  it("CONFIRM on such a run starts the existing GitHub runner with the compiled operations", async () => {
    const { h, ceo, create } = setup();
    const value = (await create(brief()))["value"] as { runId: string; candidateSnapshotDigest: string };
    let operations: string[] = [];
    const produce = vi.spyOn(h.cp.bootstrapProducer, "produceAndActivateApproved").mockImplementation(async (input) => {
      const current = currentBootstrapPlan(input.runId, h.cp.artifacts.latest(input.runId, ArtifactKind.PLAN));
      operations = current.allowed ? current.value.outputs.githubOperations.map((o) => o.operationId) : [];
      return deny(ReasonCode.BOOTSTRAP_APPLICATION_NOT_AVAILABLE, "faked runner");
    });
    const answer = await createHermesMcpPort(h.cp).submitCeoDecision({
      runId: value.runId, decision: "CONFIRM", candidateSnapshotDigest: value.candidateSnapshotDigest, ceoSessionId: ceo, rationale: "create it",
    });
    expect(produce).toHaveBeenCalledWith(expect.objectContaining({ runId: value.runId, candidateSnapshotDigest: value.candidateSnapshotDigest }));
    expect(answer).toMatchObject({ allowed: false, reasonCode: ReasonCode.BOOTSTRAP_APPLICATION_NOT_AVAILABLE });
    expect(operations[0]).toBe("create-repository");
    expect(operations).toContain("acp-genesis-issues");
  });
});

const bindCeoOf = (h: Harness): string => h.cp.bindings.active("CEO")?.sessionId ?? bindCeo(h);
