import { afterAll, describe, expect, it } from "vitest";

import { createBootstrapGitHubWritePort } from "../../src/bootstrap/bootstrap-write-guard.ts";
import { digestOf, sha256 } from "../../src/core/digest.ts";
import { acpError } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { ExecutionMode, RunKind, TaskState } from "../../src/domain/types.ts";
import type { GitHubClient } from "../../src/github/github-kernel.ts";
import { __testing, type ReviewFinding } from "../../src/review/blind-review.ts";
import { mapFindingsToUnits } from "../../src/review/finding-units.ts";
import { TASK_CORRECTION_REGISTERED } from "../../src/run/task-graph.ts";
import type { TaskWriteTarget } from "../../src/run/task-write-target.ts";
import { WorkerTurnEvent, workerSuccessDigest } from "../../src/run/worker-turn.ts";
import { callCtoTool } from "../helpers/cto-tool.ts";
import { cleanupTempDirs, commitAll, gitSync, tempDir, writeFiles } from "../helpers/fixtures.ts";
import { bindCeo, bindWorker, makeHarness, registerFixtureProject, type Harness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * #1455 — a blind-review BLOCK or REVISE on a STANDARD_WORK run returns the units it is about, not the batch: every
 * finding carries the line and the evidence that shows it, the control plane maps each finding to the tasks whose
 * recorded write target holds its path, and the REVISION_REQUEST names those tasks (`units`), the findings it could not
 * place (`unmapped`) and the tasks nothing was found against (`keep`). A correction of a `keep` task is recorded.
 */

const REPO = "github:acme/fixture";
const target = (paths: string[], repositoryIdentity = REPO): TaskWriteTarget =>
  ({ repositoryIdentity, branch: "task/x", paths, declaredParent: "dev", baseSha: "0".repeat(40) });
const finding = (path: string | null, extra: Partial<ReviewFinding> = {}): ReviewFinding =>
  ({ category: "correctness", severity: "MAJOR", repository: REPO, path, summary: `on ${path}`, detail: "d", line: 3, evidence: "x = 1", ...extra });

describe("#1455 mapFindingsToUnits: code maps a finding to the tasks that wrote its path", () => {
  it("a file target, a directory target, two tasks sharing a directory, a repository mismatch and a null path", () => {
    const onFile = finding("src/app.js");
    const inDir = finding("docs/guide/a.md");
    const shared = finding("lib/util.ts");
    const elsewhere = finding("src/app.js", { repository: "github:acme/other" });
    const general = finding(null);
    // A prefix that is not a containing directory does not match.
    const lookalike = finding("src/app.js.map");
    const mapped = mapFindingsToUnits([onFile, inDir, shared, elsewhere, general, lookalike], [
      { taskId: "task_d", writeTarget: target(["lib"]) },
      { taskId: "task_a", writeTarget: target(["src/app.js"]) },
      { taskId: "task_b", writeTarget: target(["docs/"]) },
      { taskId: "task_c", writeTarget: target(["lib"]) },
      { taskId: "task_e", writeTarget: target(["README.md"]) },
    ]);
    expect(mapped.units).toEqual([
      { taskId: "task_a", findings: [onFile], scope: target(["src/app.js"]) },
      { taskId: "task_b", findings: [inDir], scope: target(["docs/"]) },
      { taskId: "task_c", findings: [shared], scope: target(["lib"]) },
      { taskId: "task_d", findings: [shared], scope: target(["lib"]) },
    ]);
    expect(mapped.unmapped).toEqual([elsewhere, general, lookalike]);
    expect(mapped.keep).toEqual(["task_e"]);
  });

  it("no findings leave every task in keep; a task with no recorded write target is kept and maps nothing", () => {
    expect(mapFindingsToUnits([], [{ taskId: "task_b", writeTarget: target(["b"]) }, { taskId: "task_a", writeTarget: null }]))
      .toEqual({ units: [], unmapped: [], keep: ["task_a", "task_b"] });
    expect(mapFindingsToUnits([finding("b/x")], [{ taskId: "task_a", writeTarget: null }]))
      .toEqual({ units: [], unmapped: [finding("b/x")], keep: ["task_a"] });
  });

  it("a finding stored before #1455, with no line and no evidence, maps by repository and path like a new one", () => {
    const { line: _line, evidence: _evidence, ...legacy } = finding("src/app.js");
    const mapped = mapFindingsToUnits([legacy], [{ taskId: "task_a", writeTarget: target(["src"]) }]);
    expect(mapped.units).toEqual([{ taskId: "task_a", findings: [legacy], scope: target(["src"]) }]);
    // Its digest, which review-round summaries link dispositions by, is the digest it was stored with.
    expect(digestOf(mapped.units[0]!.findings[0])).toBe(digestOf(legacy));
  });
});

describe("#1455 parseVerdict: a finding states its line and its evidence", () => {
  const verdict = (findings: unknown[]) => JSON.stringify({ verdict: "BLOCK", coveredFiles: [], omittedItems: [], findings });
  const blocker = { category: "correctness", severity: "BLOCKER", repository: REPO, path: "src/app.js", summary: "s", detail: "d", line: 1, evidence: "module.exports = () => 3;" };

  it("parses a finding with an integer line or a null one, and never rewrites its severity", () => {
    expect(__testing.parseVerdict(verdict([blocker]))?.findings).toEqual([blocker]);
    expect(__testing.parseVerdict(verdict([{ ...blocker, line: null, path: null }]))?.findings[0]).toMatchObject({ severity: "BLOCKER", line: null });
  });

  it.each([
    ["no evidence", (({ evidence: _evidence, ...rest }) => rest)(blocker)],
    ["an empty evidence", { ...blocker, evidence: "" }],
    ["a blank evidence", { ...blocker, evidence: "  \n" }],
    ["no line", (({ line: _line, ...rest }) => rest)(blocker)],
    ["line 0", { ...blocker, line: 0 }],
    ["a fractional line", { ...blocker, line: 1.5 }],
    ["a string line", { ...blocker, line: "1" }],
  ])("refuses the verdict for a finding with %s", (_label, bad) => {
    expect(__testing.parseVerdict(verdict([bad]))).toBeNull();
  });

  it("the schema requires both keys, with only the keywords the schema already uses", () => {
    const items = __testing.VERDICT_SCHEMA.properties.findings.items;
    expect(items.required).toEqual(["category", "severity", "repository", "path", "line", "summary", "detail", "evidence"]);
    expect(items.properties.line).toEqual({ type: ["integer", "null"] });
    expect(Object.keys(items.properties.evidence).sort()).toEqual(["description", "type"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// A STANDARD_WORK run of a Repo Factory project (corrections need a work unit), with four SUCCEEDED tasks on four files.

const OWNER = "acme";
const NAME = "fixture";
const IDENTITY = `github:${OWNER}/${NAME}`;
const NODE = "R_kgDOprojectrepo";
const ROOT = `repos/${OWNER}/${NAME}`;
const API = "https://api.github.com";
const FILES = { app: "src/app.js", a: "docs/a.md", b: "docs/b.md", c: "docs/c.md" } as const;

/** The project's repository on GitHub: one milestone holding issue #1. Nothing is created here. */
class LinkedRepository implements GitHubClient {
  readonly milestone = { number: 1, node_id: "MI_1", title: "Unit work", description: "", url: `${API}/${ROOT}/milestones/1`, state: "open" };
  readonly issues = [{
    number: 1, node_id: "I_1", title: "Unit 1", body: "", state: "open", labels: [],
    milestone: { number: 1, node_id: "MI_1", url: `${API}/${ROOT}/milestones/1`, title: "Unit work" },
    repository_url: `${API}/${ROOT}`,
  }];

  async request<T>(method: string, path: string): Promise<T> {
    const [route, query] = path.split("?");
    if (method !== "GET") throw new Error(`unexpected request ${method} ${path}`);
    if (route === ROOT) return { node_id: NODE, full_name: `${OWNER}/${NAME}`, visibility: "public", private: false, default_branch: "dev", description: null } as T;
    const first = Number(new URLSearchParams(query ?? "").get("page") ?? "1") === 1;
    if (route === `${ROOT}/milestones`) return (first ? [this.milestone] : []) as T;
    if (route === `${ROOT}/issues`) return (first ? this.issues : []) as T;
    if (route === `${ROOT}/issues/1`) return this.issues[0] as T;
    if (route === `${ROOT}/milestones/1`) return this.milestone as T;
    throw acpError(ReasonCode.INTERNAL_ERROR, `gh api GET ${path} failed: (HTTP 404)`, { status: 404, method, path });
  }
}

const CONTRACT = { goal: "make app() return 2 and write the docs", why: "four independent changes", scope: Object.values(FILES), nonGoals: [], acceptance: ["verify.js exits 0"], priority: "NORMAL" as const, humanGate: [], references: [] };
const UNIT = { key: "unit-1", issue: { number: 1 }, milestone: { number: 1 } };
let seq = 0;

const governedRun = async () => {
  const h: Harness = makeHarness({ repoFactory: { workRoot: tempDir("rf-work-"), githubPort: createBootstrapGitHubWritePort(new LinkedRepository(), async () => ({ exitCode: 0, stdout: "", stderr: "" })) } });
  const project = await registerFixtureProject(h, "units", {}, { identity: IDENTITY });
  bindCeo(h);
  const created = h.cp.runs.create({ projectId: project.projectId, kind: RunKind.STANDARD_WORK, executionMode: ExecutionMode.STANDARD, contract: CONTRACT, repositories: [{ repositoryId: project.repositoryId, repositoryRole: "primary", baseBranch: "dev" }] });
  if (!created.allowed) throw new Error(created.message);
  const runId = created.value.runId;
  const dispatched = await h.cp.runs.dispatch(runId);
  if (!dispatched.allowed) throw new Error(`${dispatched.reasonCode}: ${dispatched.message}`);
  const holder = h.cp.runs.create({ projectId: project.projectId, kind: RunKind.STANDARD_WORK, executionMode: ExecutionMode.SIMPLE, contract: CONTRACT, repositories: [] });
  if (!holder.allowed) throw new Error(holder.message);
  h.cp.db.run(
    `INSERT INTO resident_project_provisioning(run_id,project_id,binding_json,allocation_json,confirmation_json,steps_json,status,updated_at)
     VALUES (?,?,'{}',?,'{}','{}','COMPLETE',?)`,
    [holder.value.runId, project.projectId, JSON.stringify({ projectId: project.projectId, repositoryIdentity: IDENTITY, repositoryNodeId: NODE }), h.clock.nowIso()],
  );
  const run = h.cp.runs.require(runId);
  const owner = { sessionId: run.ownerSessionId!, incarnation: h.cp.sessions.get(run.ownerSessionId!)!.incarnation };
  const repo = h.repoPath;
  const base = gitSync(repo, ["rev-parse", "dev"]);
  const call = (name: string, args: Record<string, unknown>) => callCtoTool(h, owner, name, { idempotencyKey: `units-${++seq}`, runId, ...args });
  const byTitle = (title: string) => h.cp.tasks.list(runId).find((task) => task.title === title)!.taskId;
  const plan = async (tasks: Array<{ key: string; spec?: Record<string, unknown> }>) => {
    const planned = h.cp.tasks.list(runId).map((task) => task.taskId);
    const answer = await call("plan_submit", {
      plan: { summary: "unit work", workUnits: [{ ...UNIT, tasks: [...planned, ...tasks.map((task) => task.key)] }] },
      tasks: tasks.map((task) => ({ key: task.key, title: task.key, category: "implementation", spec: task.spec ?? {} })),
    });
    expect(answer, JSON.stringify(answer).slice(0, 600)).toMatchObject({ ok: true });
    return tasks.map((task) => byTitle(task.key));
  };
  /** One SUCCEEDED turn of `taskId` writing `files` on its own branch at the base, its write target and its receipt. */
  const succeed = (taskId: string, files: Record<string, string>) => {
    const branch = `task/${taskId}`;
    gitSync(repo, ["checkout", "-q", "-B", branch, base]);
    const writeTarget: TaskWriteTarget = { repositoryIdentity: IDENTITY, branch, paths: Object.keys(files), declaredParent: "dev", baseSha: base };
    h.cp.audit.record({ kind: "TASK_WRITE_TARGET_RECORDED", runId, evidence: { taskId, writeTarget } });
    writeFiles(repo, files);
    const commit = commitAll(repo, `${taskId}: write ${Object.keys(files).join(", ")}`);
    const workerSessionId = bindWorker(h, taskId);
    const opened = h.cp.tasks.startExecution({ runId, taskId, ownerBindingGeneration: h.cp.runs.require(runId).ownerBindingGeneration!, workerSessionId, provider: "scripted", model: "scripted-worker", repositoryId: project.repositoryId });
    if (!opened.allowed) throw new Error(`${opened.reasonCode}: ${opened.message}`);
    const inputs = {
      executionId: opened.value.executionId, workerSessionId, sessionIncarnation: h.cp.sessions.get(workerSessionId)!.incarnation,
      providerSessionId: "scripted-session", exitCode: 0, stdoutSha256: sha256(""), commitHead: commit, diffDigest: "sha256:stand-in-diff",
    };
    const resultDigest = workerSuccessDigest(inputs);
    const closed = h.cp.tasks.finishExecution(opened.value.executionId, { status: "SUCCEEDED", resultDigest }, runId);
    if (!closed.allowed) throw new Error(`${closed.reasonCode}: ${closed.message}`);
    h.cp.audit.record({ kind: WorkerTurnEvent.SUCCEEDED, runId, sessionId: workerSessionId, evidence: { ...inputs, resultDigest, taskId, head: base, paths: Object.keys(files), commitlore: { outcome: "empty", recordIds: [], nonce: null } } });
    return { commit, writeTarget };
  };
  const acceptanceOf = async (taskId: string): Promise<string> => {
    const answer = await call("contract_get", {});
    return ((answer["value"] as { tasks: Array<{ taskId: string; acceptanceDigest: string }> }).tasks).find((t) => t.taskId === taskId)!.acceptanceDigest;
  };
  const register = async (correction: string, original: string) =>
    call("task_correction_register", { taskId: correction, corrects: { taskId: original, acceptanceDigest: await acceptanceOf(original) } });
  const revisions = () => h.cp.outbox.listByRun(runId).filter((message) => message.kind === "REVISION_REQUEST").map((message) => message.payload as Record<string, unknown>);
  const returns = () => h.cp.audit.forRun(runId).filter((row) => row.kind === "REVISION_RETURNED_TO_CTO");
  const corrections = () => h.cp.audit.byKind(TASK_CORRECTION_REGISTERED).filter((row) => row.runId === runId);
  return { h, runId, repo, plan, succeed, register, call, revisions, returns, corrections };
};
type Run = Awaited<ReturnType<typeof governedRun>>;

/** Four tasks, each SUCCEEDED on its own file; the checkout is left on one task's branch, so the freeze integrates. */
const fourTasks = async (r: Run) => {
  const [app, a, b, c] = await r.plan([{ key: "app" }, { key: "doc-a" }, { key: "doc-b" }, { key: "doc-c" }]) as [string, string, string, string];
  const done = {
    [app]: r.succeed(app, { [FILES.app]: "module.exports = () => 2;\n" }),
    [a]: r.succeed(a, { [FILES.a]: "# a\n" }),
    [b]: r.succeed(b, { [FILES.b]: "# b\n" }),
    [c]: r.succeed(c, { [FILES.c]: "# c\n" }),
  };
  gitSync(r.repo, ["checkout", "-q", `task/${a}`]);
  return { app, a, b, c, done, keep: [a, b, c].sort() };
};

const BLOCKER = { category: "correctness", severity: "BLOCKER", repository: IDENTITY, path: FILES.app, line: 1, evidence: "module.exports = () => 2;", summary: "app() hard-codes its answer", detail: "app() returns a constant instead of computing it" };
const scriptBlock = (r: Run) => r.h.scripted.script({ match: /Candidate review/, text: JSON.stringify({
  verdict: "BLOCK", coveredFiles: Object.values(FILES).map((path) => `${IDENTITY}:${path}`), omittedItems: [], findings: [BLOCKER] }) });
const submit = (r: Run) => r.call("result_submit", { resultSummary: "four changes", recommendation: "merge" });

describe("#1455 a STANDARD_WORK BLOCK names the unit to redo and the tasks to keep", () => {
  it("the BLOCKER on one task's file: units names that task with its write target, keep the other three, unmapped is empty", async () => {
    const r = await governedRun();
    try {
      const { app, done, keep } = await fourTasks(r);
      scriptBlock(r);
      const answer = await submit(r);
      expect(answer, JSON.stringify(answer).slice(0, 800)).toMatchObject({ ok: true, value: { stage: "REVISION_REQUIRED", reasonCode: ReasonCode.REVIEW_BLOCK } });

      const [payload] = r.revisions();
      expect(payload).toMatchObject({
        units: [{ taskId: app, findings: [BLOCKER], scope: done[app]!.writeTarget, dependents: [] }],
        unmapped: [],
        keep,
      });
      expect(payload!["units"]).toHaveLength(1);
      // The row keeps identifiers and a count, never the findings' text.
      const [row] = r.returns();
      expect(row!.evidence).toMatchObject({ unitTaskIds: [app], keepTaskIds: keep, unmappedFindings: 0 });
      expect(JSON.stringify(row!.evidence)).not.toContain(BLOCKER.summary);
    } finally { r.h.cp.close(); }
  }, 120_000);

  it("after a correction of that task only, the other three stay SUCCEEDED and their commits are unchanged in the next candidate; correcting a kept task is recorded", async () => {
    const r = await governedRun();
    try {
      const { app, a, done, keep } = await fourTasks(r);
      scriptBlock(r);
      expect(await submit(r)).toMatchObject({ ok: true, value: { stage: "REVISION_REQUIRED" } });

      const [fix] = await r.plan([{ key: "app-fix", spec: { correctionOf: { taskId: app, failure: "BLOCKER on src/app.js:1", fix: "compute the answer" } } }]) as [string];
      const fixed = r.succeed(fix, { [FILES.app]: "module.exports = () => 1 + 1;\n" });
      gitSync(r.repo, ["checkout", "-q", `task/${a}`]);
      expect(await r.register(fix, app)).toMatchObject({ ok: true, value: { registered: true } });
      // The corrected task was the unit, not a kept one.
      expect(r.corrections().at(-1)!.evidence).not.toHaveProperty("supersededKeepTasks");

      const frozen = await r.h.cp.pipeline.freeze(r.runId);
      expect(frozen.allowed, JSON.stringify(frozen).slice(0, 800)).toBe(true);
      if (!frozen.allowed) return;
      const integrated = frozen.value.repositories[0]!.integration!.tasks;
      expect(integrated.filter((task) => task.taskId !== fix)).toEqual(keep.map((taskId) => ({ taskId, commit: done[taskId]!.commit })));
      expect(integrated.find((task) => task.taskId === fix)).toEqual({ taskId: fix, commit: fixed.commit });
      expect(integrated.some((task) => task.taskId === app)).toBe(false);
      for (const taskId of keep) expect(r.h.cp.tasks.get(taskId)!.state).toBe(TaskState.SUCCEEDED);

      // A correction of a task the latest return kept is an override: recorded on the relation's row, not refused.
      const [docFix] = await r.plan([{ key: "doc-a-fix", spec: { correctionOf: { taskId: a, failure: "none was found", fix: "rewrite it" } } }]) as [string];
      r.succeed(docFix, { [FILES.a]: "# a, again\n" });
      expect(await r.register(docFix, a)).toMatchObject({ ok: true, value: { registered: true } });
      expect(r.corrections().at(-1)!.evidence).toMatchObject({ originalTaskId: a, supersededKeepTasks: [a] });
    } finally { r.h.cp.close(); }
  }, 120_000);

  it("a BLOCKER with no evidence is an unjudged review: EVIDENCE_MISSING, nothing returned, its severity not rewritten into a pass", async () => {
    const r = await governedRun();
    try {
      await fourTasks(r);
      const { evidence: _evidence, ...bare } = BLOCKER;
      r.h.scripted.script({ match: /Candidate review/, text: JSON.stringify({
        verdict: "BLOCK", coveredFiles: Object.values(FILES).map((path) => `${IDENTITY}:${path}`), omittedItems: [], findings: [bare] }) });
      expect(await submit(r)).toMatchObject({ ok: true, value: { stage: "REVIEW_UNAVAILABLE", reasonCode: ReasonCode.EVIDENCE_MISSING } });
      expect(r.returns()).toEqual([]);
      expect(r.h.cp.artifacts.list(r.runId, "BLIND_REVIEW")).toEqual([]);
    } finally { r.h.cp.close(); }
  }, 120_000);

  it("a return recorded before #1455 names no keep list: a correction after it records no override", async () => {
    const r = await governedRun();
    try {
      const { a, keep } = await fourTasks(r);
      // The row an older build wrote for the same return: no unitTaskIds, keepTaskIds or unmappedFindings.
      r.h.cp.audit.record({ kind: "REVISION_RETURNED_TO_CTO", runId: r.runId, reasonCode: ReasonCode.REVIEW_BLOCK as never,
        evidence: { stage: "blind-review", candidateSnapshotDigest: `sha256:${"a".repeat(64)}`, reviewArtifactDigest: null } });
      const [docFix] = await r.plan([{ key: "doc-a-fix", spec: { correctionOf: { taskId: a, failure: "f", fix: "x" } } }]) as [string];
      r.succeed(docFix, { [FILES.a]: "# a, again\n" });
      expect(await r.register(docFix, a)).toMatchObject({ ok: true, value: { registered: true } });
      expect(keep).toContain(a);
      expect(r.corrections().at(-1)!.evidence).not.toHaveProperty("supersededKeepTasks");
    } finally { r.h.cp.close(); }
  }, 120_000);

  it("a PLAN's supersedesTaskIds never cancels a kept task: a SUCCEEDED task has an execution, so the re-plan is refused", async () => {
    const r = await governedRun();
    try {
      const { a } = await fourTasks(r);
      const answer = await r.call("plan_submit", {
        plan: { summary: "unit work", supersedesTaskIds: [a], workUnits: [{ ...UNIT, tasks: [...r.h.cp.tasks.list(r.runId).map((task) => task.taskId).filter((taskId) => taskId !== a), "doc-a2"] }] },
        tasks: [{ key: "doc-a2", title: "doc-a2", category: "implementation", spec: {} }],
      });
      expect(answer).toMatchObject({ ok: false, evidence: { refusal: "SUPERSEDED_TASK_HAS_EXECUTION", taskId: a } });
    } finally { r.h.cp.close(); }
  }, 120_000);
});
