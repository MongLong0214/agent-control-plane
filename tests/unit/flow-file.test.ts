import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { loadFlow, parseFlow } from "../../src/flow/flow-file.ts";

const shipped = fileURLToPath(new URL("../../flows/code.yaml", import.meta.url));

const problemsOf = (text: string): string[] => {
  const parsed = parseFlow(text);
  return parsed.ok ? [] : parsed.problems;
};

/** A flow that passes every check; each case below breaks it in one place. */
const nodes = {
  a: "{ kind: task, to: cto, brief: a.md, in: [request], sets: [pr], next: { ok: w, stuck: ceo }, max: 2, over: ceo }",
  w: "{ kind: wait, for: github.checks, in: [pr], next: { pass: e, fail: a, conflict: a, closed: a } }",
  e: "{ kind: end, evidence: merged_pr }",
};
const flowOf = (changes: Record<string, string | null> = {}, start = "a"): string => {
  const all: Record<string, string | null> = { ...nodes, ...changes };
  const lines = Object.entries(all).flatMap(([name, body]) => (body === null ? [] : [`  ${name}: ${body}`]));
  return `flow: t\nstart: ${start}\nnodes:\n${lines.join("\n")}\n`;
};

describe("a flow file", () => {
  it("passes when it is the shipped code flow", () => {
    const loaded = loadFlow(shipped);
    expect(loaded.ok ? [] : loaded.problems).toEqual([]);
    if (!loaded.ok) return;
    expect(loaded.flow.flow).toBe("code");
    expect(Object.keys(loaded.flow.nodes).sort()).toEqual(
      ["answered", "build", "ci", "end", "joined", "merge", "parts", "plan", "review", "risk", "sync", "triage"],
    );
  });

  it("passes when it is the small flow the cases below break", () => {
    expect(problemsOf(flowOf())).toEqual([]);
  });

  it("is refused when it is not YAML", () => {
    expect(problemsOf("flow: t\nnodes: [\n")[0]).toMatch(/^yaml: /);
  });

  it("is refused when a review, run, merge or ask does not have exactly its outcomes", () => {
    expect(problemsOf(flowOf({ w: "{ kind: review, in: [pr], next: { pass: e } }" }))).toEqual(["w: a review node has exactly the outcomes pass, fail"]);
    expect(problemsOf(flowOf({ w: "{ kind: run, with: make, in: [pr], next: { ok: e } }" }))).toEqual(["w: a run node has exactly the outcomes ok, fail"]);
    expect(problemsOf(flowOf({ w: "{ kind: merge, in: [pr], next: { merged: e, moved: a } }" }))).toEqual(["w: a merge node has exactly the outcomes merged, moved, conflict"]);
    expect(problemsOf(flowOf({ w: "{ kind: ask, send: pr, sets: [ok_pr], next: { good: e, bad: a } }" }))).toEqual(["w: an ask node has exactly the outcomes good, change"]);
  });

  it("is refused with an unknown kind or an unknown key", () => {
    expect(problemsOf(flowOf({ w: "{ kind: hope }" }))).toEqual(["w: unknown kind hope"]);
    expect(problemsOf(flowOf({ e: "{ kind: end, evidence: merged_pr, colour: red }" }))[0]).toMatch(/^e: Unrecognized key.*colour/);
    expect(problemsOf(`${flowOf()}extra: 1\n`)[0]).toMatch(/Unrecognized key.*extra/);
  });

  it("is refused when it defines ceo", () => {
    expect(problemsOf(flowOf({ ceo: "{ kind: end, evidence: answer }" }))).toEqual(["ceo: is built into every flow and may not be defined"]);
  });

  it("is refused when a wait does not have exactly its outcomes", () => {
    expect(problemsOf(flowOf({ w: "{ kind: wait, for: github.checks, in: [pr], next: { pass: e, fail: a, conflict: a } }" })))
      .toEqual(["w: a github.checks wait has exactly the outcomes pass, fail, conflict, closed"]);
    expect(problemsOf(flowOf({ w: "{ kind: wait, for: github.merged, in: [pr], next: { pass: e, merged: e, closed: a, conflict: a, fail: a } }" })))
      .toEqual(["w: a github.merged wait has exactly the outcomes merged, closed, conflict, fail"]);
  });

  it("is refused when start, a next, an over or a child.at names no node", () => {
    expect(problemsOf(flowOf({}, "nowhere"))).toEqual(["nowhere: start names a node that does not exist"]);
    expect(problemsOf(flowOf({ w: "{ kind: wait, for: github.checks, in: [pr], next: { pass: gone, fail: a, conflict: a, closed: a } }" })))
      .toEqual(["w: next pass names gone, which does not exist"]);
    expect(problemsOf(flowOf({ a: "{ kind: task, to: cto, brief: a.md, in: [request], sets: [pr], next: { ok: w }, max: 2, over: gone }" })))
      .toEqual(["a: over names gone, which does not exist"]);
    expect(problemsOf(flowOf({
      a: "{ kind: task, to: cto, brief: a.md, in: [request], sets: [pr, parts], next: { ok: w, many: s }, max: 2, over: ceo }",
      s: "{ kind: split, each: parts, child: { flow: t, at: gone }, next: { all_done: e, any_dropped: a } }",
    }))).toEqual(["s: child.at names gone, which does not exist"]);
  });

  it("is refused when max and over do not come together, max is below 1 or max is not on a task", () => {
    expect(problemsOf(flowOf({ a: "{ kind: task, to: cto, brief: a.md, in: [request], sets: [pr], next: { ok: w, stuck: ceo }, max: 2 }" })))
      .toEqual(["a: max and over come together"]);
    expect(problemsOf(flowOf({ a: "{ kind: task, to: cto, brief: a.md, in: [request], sets: [pr], next: { ok: w, stuck: ceo }, over: ceo }" })))
      .toEqual(["a: max and over come together"]);
    expect(problemsOf(flowOf({ a: "{ kind: task, to: cto, brief: a.md, in: [request], sets: [pr], next: { ok: w, stuck: ceo }, max: 0, over: ceo }" }))[0])
      .toMatch(/^a: max /);
    expect(problemsOf(flowOf({ w: "{ kind: wait, for: github.checks, in: [pr], next: { pass: e, fail: a, conflict: a, closed: a }, max: 1, over: ceo }" }))[0])
      .toMatch(/^w: Unrecognized key.*max/);
  });

  it("is refused when a node cannot be reached from start or a split's child.at", () => {
    expect(problemsOf(flowOf({ lost: "{ kind: end, evidence: answer }" }))).toEqual(["lost: cannot be reached from start or a split's child.at"]);
    const reachedAsChild = flowOf({
      a: "{ kind: task, to: cto, brief: a.md, in: [request], sets: [pr, parts], next: { ok: w, many: s }, max: 2, over: ceo }",
      s: "{ kind: split, each: parts, child: { flow: t, at: child }, next: { all_done: e, any_dropped: a } }",
      child: "{ kind: task, to: cto, brief: c.md, in: [request, paths], next: { ok: w } }",
    });
    expect(problemsOf(reachedAsChild)).toEqual([]);
  });

  it("is refused when a node cannot reach an end or ceo", () => {
    expect(problemsOf(flowOf({
      a: "{ kind: task, to: cto, brief: a.md, in: [request], sets: [pr], next: { ok: w, stuck: dead }, max: 2, over: ceo }",
      dead: "{ kind: task, to: cto, brief: d.md, in: [request], next: {} }",
    }))).toEqual(["dead: cannot reach an end or ceo"]);
  });

  it("is refused when an in names a value nothing provides", () => {
    expect(problemsOf(flowOf({ w: "{ kind: wait, for: github.checks, in: [pr, verdict], next: { pass: e, fail: a, conflict: a, closed: a } }" })))
      .toEqual(["w: in names verdict, which no node sets, no split passes and the engine does not provide"]);
    // answer is not one the engine provides, and paths only comes from a split into this flow.
    expect(problemsOf(flowOf({ w: "{ kind: wait, for: github.checks, in: [pr, answer, paths], next: { pass: e, fail: a, conflict: a, closed: a } }" })))
      .toEqual([
        "w: in names answer, which no node sets, no split passes and the engine does not provide",
        "w: in names paths, which no node sets, no split passes and the engine does not provide",
      ]);
    expect(problemsOf(flowOf({ w: "{ kind: wait, for: github.checks, in: [pr, request, ci_log, tried], next: { pass: e, fail: a, conflict: a, closed: a } }" })))
      .toEqual([]);
  });

  it("is refused when a split's each or a switch's by names a value no node sets", () => {
    const text = readFileSync(shipped, "utf8");
    expect(problemsOf(text.replace("each: parts", "each: pieces"))).toContain("parts: each names pieces, which no node sets");
    expect(problemsOf(flowOf({ a: nodes.a.replace("ok: w", "ok: s"), s: "{ kind: switch, by: size, next: { big: w } }" })))
      .toEqual(["s: by names size, which no node sets"]);
  });

  it("is refused when it names a brief that is neither beside it nor shipped", () => {
    const text = readFileSync(shipped, "utf8");
    const dir = mkdtempSync(join(tmpdir(), "flow-"));
    try {
      const path = join(dir, "code.yaml");
      writeFileSync(path, text);
      expect(loadFlow(path).ok).toBe(true);
      writeFileSync(path, text.replace("briefs/plan.md", "briefs/planning.md"));
      expect(loadFlow(path)).toEqual({ ok: false, problems: ["plan: brief briefs/planning.md does not exist"] });
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("is refused when the start node does not read request", () => {
    expect(problemsOf(flowOf({ a: "{ kind: task, to: cto, brief: a.md, in: [], sets: [pr], next: { ok: w, stuck: ceo }, max: 2, over: ceo }" })))
      .toEqual(["a: the start node must read request"]);
  });

  it("is refused when the outcome merged leads to two nodes", () => {
    expect(problemsOf(flowOf({
      w: "{ kind: wait, for: github.merged, in: [pr], next: { merged: e, fail: a, conflict: a, closed: a } }",
      a: "{ kind: task, to: cto, brief: a.md, in: [request], sets: [pr], next: { ok: w, merged: other }, max: 2, over: ceo }",
      other: "{ kind: end, evidence: merged_pr }",
    }))).toEqual(["a, w: the outcome merged leads to more than one node (other, e)"]);
  });

  it("is refused when a loop passes neither the body of a node with max nor ceo", () => {
    expect(problemsOf(flowOf({ a: "{ kind: task, to: cto, brief: a.md, in: [request], sets: [pr], next: { ok: w, stuck: ceo } }" })))
      .toEqual(["a -> w: this loop passes neither the body of a node with max, nor an ask, nor ceo"]);
  });

  it("is refused when two nodes with max name each other as over", () => {
    const problems = problemsOf(flowOf({
      a: "{ kind: task, to: cto, brief: a.md, in: [request], sets: [pr], next: { ok: w, other: b }, max: 2, over: b }",
      b: "{ kind: task, to: cto, brief: b.md, in: [request], next: { ok: a }, max: 2, over: a }",
    }));
    expect(problems).toContain("a: following over comes back to a before it reaches ceo");
    expect(problems).toContain("b: following over comes back to b before it reaches ceo");
  });

  it("is refused when an over leads to a node that has no max and is not ceo", () => {
    // The loop rule alone accepts both: diverting to give_up or to e closes no loop.
    expect(problemsOf(flowOf({
      a: "{ kind: task, to: cto, brief: a.md, in: [request], sets: [pr], next: { ok: w }, max: 2, over: give_up }",
      give_up: "{ kind: task, to: cto, brief: g.md, in: [request], next: { ok: e } }",
    }))).toEqual(["a: following over stops at give_up, which has no max and is neither ceo nor an ask"]);
    expect(problemsOf(flowOf({ a: "{ kind: task, to: cto, brief: a.md, in: [request], sets: [pr], next: { ok: w }, max: 2, over: e }" })))
      .toEqual(["a: following over stops at e, which has no max and is neither ceo nor an ask"]);
  });
});
