import { afterAll, describe, expect, it } from "vitest";

import { manifestDigest } from "../../src/contracts/manifest.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { RunKind, RunState } from "../../src/domain/types.ts";
import { createCtoMcpPort } from "../../src/mcp/cto-server.ts";
import { REVISION_BUDGET } from "../../src/run/candidate-pipeline.ts";
import { dispatchRun, planCarrying, stricter } from "../helpers/contract-change.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { makeHarness, registerFixtureProject } from "../helpers/harness.ts";
import { callCtoToolAsOwner } from "../helpers/bootstrap-plan.ts";

afterAll(cleanupTempDirs);

/**
 * A blind review that names no defect and cannot judge for missing evidence is not a revision: it spends no revision
 * budget, the CTO gets every missing item and one supplement round, and a second such review stops the run with a CEO
 * escalation. A real defect is returned exactly as before. Shown on a no-repository CONTRACT_CHANGE run, whose
 * candidate is reviewed (a project-less bootstrap candidate is not).
 */
type Finding = { category: string; severity: string; summary: string };
const finding = ({ category, severity, summary }: Finding) => ({
  category, severity, repository: "github:acme/fixture", path: null, line: null, summary, detail: `${summary}.`, evidence: "the review packet",
});
const MISSING = ["the unit-tests command's expected output is not in the packet", "the CI workflow's last run is not shown"];
const OMITTED = "the CI workflow's rendered text";
const evidenceOnly = { omittedItems: [OMITTED], findings: [
  finding({ category: "evidence", severity: "BLOCKER", summary: MISSING[0]! }),
  finding({ category: "evidence", severity: "MAJOR", summary: MISSING[1]! }),
] };

let projects = 0;
async function fixture() {
  const h = makeHarness();
  const registered = await registerFixtureProject(h, `evidence-gap-${++projects}`);
  const dispatched = await dispatchRun(h, registered.projectId, RunKind.CONTRACT_CHANGE);
  const runId = dispatched.runId;
  const carried = stricter(dispatched.base);
  const planned = createCtoMcpPort(h.cp).submitPlan(runId, planCarrying(carried));
  if (!planned.allowed) throw new Error(planned.message);
  await h.cp.continuity.evaluate("contract change candidate");
  let seq = 0;
  const call = (name: string, args: Record<string, unknown>) =>
    callCtoToolAsOwner(h, runId, name, { idempotencyKey: `evidence-gap-${++seq}`, runId, ...args });
  /** One result_submit, its review answered BLOCK with `answer`'s omitted items and findings. */
  const review = (answer: { omittedItems: string[]; findings: unknown[] }) => {
    h.scripted.script({ match: /Contract change review/, text: JSON.stringify({ verdict: "BLOCK", coveredFiles: [`${registered.projectId}:#manifest/${manifestDigest(carried)}`], ...answer }) });
    return call("result_submit", { resultSummary: "contract change prepared", recommendation: "activate the change" });
  };
  const rows = (kind: string) => h.cp.audit.forRun(runId).filter((row) => row.kind === kind);
  const revisionRequests = () => h.cp.db.all<{ payload_json: string }>(
    "SELECT payload_json FROM outbox WHERE run_id = ? AND kind = 'REVISION_REQUEST' ORDER BY rowid", [runId])
    .map((row) => JSON.parse(row.payload_json) as Record<string, unknown>);
  return { h, runId, call, review, rows, revisionRequests };
}

describe("a blind review's evidence gap is not a defect", () => {
  it("an evidence gap charges no revision budget and sends the CTO every missing item at once", async () => {
    const { h, runId, review, rows, revisionRequests } = await fixture();

    const answer = await review(evidenceOnly);

    expect(answer.body, answer.text).toMatchObject({ ok: true, value: { stage: "REVISION_REQUIRED", reasonCode: ReasonCode.REVIEW_EVIDENCE_INSUFFICIENT } });
    expect(h.cp.pipeline.revisions(runId).judged).toBe(0);
    expect(rows("REVISION_RETURNED_TO_CTO")).toEqual([]);
    expect(rows("REVIEW_EVIDENCE_GAP").map((row) => row.evidence)).toMatchObject([{ escalated: false, missingItems: 3 }]);
    const [request] = revisionRequests();
    expect(request).toMatchObject({ reasonCode: ReasonCode.REVIEW_EVIDENCE_INSUFFICIENT, missingEvidence: [...MISSING, OMITTED], nextStep: "SUPPLEMENT" });
    expect(h.cp.runs.require(runId).state).toBe(RunState.ACTIVE);
  });

  it("a real defect is still a judged return against the budget, even beside an evidence item", async () => {
    const { h, runId, review, rows } = await fixture();

    const answer = await review({ omittedItems: [], findings: [
      finding({ category: "correctness", severity: "BLOCKER", summary: "the proposed manifest drops a required command" }),
      finding({ category: "evidence", severity: "MAJOR", summary: MISSING[0]! }),
    ] });

    expect(answer.body, answer.text).toMatchObject({ ok: true, value: { stage: "REVISION_REQUIRED", reasonCode: ReasonCode.REVIEW_BLOCK } });
    expect(h.cp.pipeline.revisions(runId).judged).toBe(1);
    expect(rows("REVISION_RETURNED_TO_CTO").map((row) => row.evidence)).toMatchObject([{ verdict: "BLOCK", judgedRevisions: 1, judgedRevisionBudget: REVISION_BUDGET }]);
    expect(rows("REVIEW_EVIDENCE_GAP")).toEqual([]);
  });

  it("still undecidable after the one supplement round: nothing executes, the run is BLOCKED and escalated to the CEO", async () => {
    const { h, runId, call, review, rows } = await fixture();
    expect((await review(evidenceOnly)).body).toMatchObject({ ok: true, value: { reasonCode: ReasonCode.REVIEW_EVIDENCE_INSUFFICIENT } });

    const second = await review(evidenceOnly);

    expect(second.body, second.text).toMatchObject({ ok: false, reasonCode: ReasonCode.REVIEW_EVIDENCE_INSUFFICIENT });
    const run = h.cp.runs.require(runId);
    expect(run.state).toBe(RunState.BLOCKED);
    const [escalation] = rows("CTO_ESCALATION");
    expect(escalation?.evidence).toMatchObject({ blocksCriticalPath: true });
    expect(String(escalation?.evidence["question"])).toContain(MISSING[0]);
    expect(rows("REVIEW_EVIDENCE_GAP").map((row) => row.evidence)).toMatchObject([{ escalated: false }, { escalated: true, escalationId: escalation!.eventId }]);
    expect(h.cp.pipeline.revisions(runId).judged).toBe(0);
    expect(h.cp.artifacts.list(runId, "PRODUCTION_READY_PACKET")).toEqual([]);
    // A BLOCKED run takes no further submission: only the CEO's decision moves it.
    expect((await call("result_submit", { resultSummary: "contract change prepared", recommendation: "activate the change" })).body).toMatchObject({ ok: false });
    expect(h.cp.runs.require(runId).state).toBe(RunState.BLOCKED);
  });
});
