import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { advance, type Advance, type Input, type ItemState } from "../../src/flow/advance.ts";
import { loadFlow, parseFlow, type Flow } from "../../src/flow/flow-file.ts";

/**
 * The nodes the engine carries out itself — review, run, merge, ask — in the grammar (PRD §6.1, §6.5) and in `advance` (§6.6,
 * §6.7): entering one opens its step and records one effect; its result closes the step like any other.
 */

const problemsOf = (text: string): string[] => {
  const parsed = parseFlow(text);
  return parsed.ok ? [] : parsed.problems;
};
const flowFrom = (loaded: ReturnType<typeof parseFlow>): Flow => {
  if (!loaded.ok) throw new Error(loaded.problems.join("\n"));
  return loaded.flow;
};
const code = flowFrom(loadFlow(fileURLToPath(new URL("../../flows/code.yaml", import.meta.url))));

const PROJECT = `flow: project
start: brief
nodes:
  brief: { kind: task, to: ceo, brief: briefs/project.md, in: [request], maybe: [run_log], sets: [project_file], next: { ok: repo }, max: 3, over: ceo }
  repo:  { kind: run, with: agentctl project create, in: [project_file], next: { ok: cto, fail: brief } }
  cto:   { kind: run, with: agentctl cto create, in: [project_file], next: { ok: base, fail: ceo } }
  base:  { kind: task, to: cto, brief: briefs/base.md, in: [request, project_file], maybe: [ci_log], sets: [pr], next: { ok: ci }, max: 3, over: ceo }
  ci:    { kind: wait, for: github.checks, in: [pr], next: { pass: merge, fail: base, conflict: base, closed: base } }
  merge: { kind: merge, in: [pr], next: { merged: rest, moved: ci, conflict: base }, max: 3, over: ceo }
  rest:  { kind: task, to: cto, brief: briefs/backlog.md, in: [project_file], next: { ok: end } }
  end:   { kind: end, evidence: merged_pr, tell: owner }
`;

/** A flow that asks the owner; its loop make → look → make stops at the ask. */
const LOOK = `flow: look
start: make
nodes:
  make:    { kind: task, to: cto, brief: briefs/make.md, in: [request], maybe: [answer], sets: [draft_file], next: { ok: look } }
  look:    { kind: ask, send: draft_file, sets: [approved_file], next: { good: publish, change: make } }
  publish: { kind: task, to: cto, brief: briefs/publish.md, in: [approved_file], sets: [answer], next: { ok: done } }
  done:    { kind: end, evidence: answer }
`;

const lines = (nodes: Record<string, string>, start: string): string =>
  `flow: t\nstart: ${start}\nnodes:\n${Object.entries(nodes).map(([name, body]) => `  ${name}: ${body}`).join("\n")}\n`;

describe("the grammar of review, run, merge and ask (§6.5)", () => {
  it("reads both flows of §6 and the ask of §6.3", () => {
    expect(problemsOf(PROJECT)).toEqual([]);
    expect(Object.keys(code.nodes)).toEqual(["triage", "plan", "parts", "build", "ci", "sync", "risk", "review", "merge", "end", "joined", "answered"]);
    expect(problemsOf(LOOK)).toEqual([]);
    const project = flowFrom(parseFlow(PROJECT));
    expect(project.nodes["repo"]).toMatchObject({ kind: "run", with: ["agentctl", "project", "create"] });
    expect(flowFrom(parseFlow(PROJECT.replace("with: agentctl cto create", "with: [agentctl, cto, create]"))).nodes["cto"])
      .toMatchObject({ with: ["agentctl", "cto", "create"] });
  });

  it("refuses a next that names no node and a node that reaches no end", () => {
    expect(problemsOf(PROJECT.replace("moved: ci", "moved: gone"))).toEqual(["merge: next moved names gone, which does not exist"]);
    expect(problemsOf(lines({
      a: "{ kind: task, to: cto, brief: a.md, in: [request], sets: [file], next: { ok: q, stuck: ceo }, max: 2, over: ceo }",
      q: "{ kind: ask, send: file, sets: [good_file], next: { good: dead, change: dead } }",
      dead: "{ kind: run, with: echo, in: [], next: { ok: dead2, fail: dead2 } }",
      dead2: "{ kind: task, to: cto, brief: d.md, in: [request], next: {} }",
    }, "a"))).toEqual(["q: cannot reach an end or ceo", "dead: cannot reach an end or ceo", "dead2: cannot reach an end or ceo"]);
  });

  it("takes max and over together on a run or a merge, and on no review or ask", () => {
    expect(problemsOf(PROJECT.replace("max: 3, over: ceo }\n  rest", "max: 3 }\n  rest"))).toEqual(["merge: max and over come together"]);
    expect(problemsOf(PROJECT.replace("next: { ok: cto, fail: brief } }", "next: { ok: cto, fail: brief }, max: 2, over: ceo }"))).toEqual([]);
    expect(problemsOf(LOOK.replace("next: { good: publish, change: make } }", "next: { good: publish, change: make }, max: 2 }"))[0]).toMatch(/^look: Unrecognized key.*max/);
    expect(problemsOf(lines({
      a: "{ kind: task, to: cto, brief: a.md, in: [request], sets: [pr], next: { ok: r }, max: 2, over: ceo }",
      r: "{ kind: review, in: [request, diff], next: { pass: e, fail: a }, max: 1, over: ceo }",
      e: "{ kind: end, evidence: merged_pr }",
    }, "a"))[0]).toMatch(/^r: Unrecognized key.*max/);
  });

  it("lets an ask stop a loop, and refuses a loop through a merge with no max", () => {
    expect(problemsOf(LOOK)).toEqual([]);
    const merges = lines({
      a: "{ kind: task, to: cto, brief: a.md, in: [request], sets: [pr], next: { ok: w }, max: 2, over: ceo }",
      w: "{ kind: wait, for: github.checks, in: [pr], next: { pass: m, fail: a, conflict: a, closed: a } }",
      m: "{ kind: merge, in: [pr], next: { merged: e, moved: w, conflict: a } }",
      e: "{ kind: end, evidence: merged_pr }",
    }, "a");
    expect(problemsOf(merges)).toEqual(["w -> m: this loop passes neither the body of a node with max, nor an ask, nor ceo"]);
    expect(problemsOf(merges.replace("conflict: a } }", "conflict: a }, max: 3, over: ceo }"))).toEqual([]);
  });

  it("lets following over stop at an ask", () => {
    expect(problemsOf(LOOK.replace("next: { ok: look } }", "next: { ok: look }, max: 2, over: look }"))).toEqual([]);
    expect(problemsOf(LOOK.replace("next: { ok: done } }", "next: { ok: done }, max: 2, over: done }")))
      .toEqual(["publish: following over stops at done, which has no max and is neither ceo nor an ask"]);
  });

  it("provides diff, run_log, findings and risk itself, answer where an ask is, and refuses a send nothing sets", () => {
    expect(problemsOf(lines({
      a: "{ kind: task, to: cto, brief: a.md, in: [request, diff, run_log, findings, risk], sets: [pr], next: { ok: s }, max: 2, over: ceo }",
      s: "{ kind: switch, by: risk, next: { low: e, high: e } }",
      e: "{ kind: end, evidence: merged_pr }",
    }, "a"))).toEqual([]);
    expect(problemsOf(LOOK.replace("send: draft_file", "send: final_file"))).toEqual(["look: send names final_file, which no node sets, no split passes and the engine does not provide"]);
    expect(problemsOf(LOOK.replace("in: [request], maybe: [answer]", "in: [request, answer]"))).toEqual([]);
  });
});

// ---- advance ------------------------------------------------------------------------------------------------------------

const PR = 7;

const newItem = (fields: Partial<ItemState> = {}): ItemState => ({
  id: 1, flow: "code", node: "triage", state: "open", began: "triage", isChild: false, vars: { request: "fix the login bug" },
  visits: {}, edited: false, owed: false, pr: null, head: null, unseen: false, steps: 0, open: null, evidence: null, ...fields,
});

const walk = (start: ItemState, flow: Flow = code) => {
  let item = start;
  const go = (input: Input): Advance => {
    const result = advance(flow, item, input);
    if (!result.ok) throw new Error(result.reason);
    if (!result.advance) throw new Error(`nothing to do for ${JSON.stringify(input)} at ${item.node}`);
    item = result.advance.item;
    return result.advance;
  };
  return {
    get item() {
      return item;
    },
    go,
    try: (input: Input) => advance(flow, item, input),
    done: (outcome: string, more: Partial<Extract<Input, { type: "result" }>> = {}) => go({ type: "result", step: item.open!.id, outcome, ...more }),
    engine: (outcome: string, more: Partial<Extract<Input, { type: "result" }>> = {}) =>
      go({ type: "result", step: item.open!.id, outcome, engine: true, ...more }),
  };
};

/** At ci with PR 7, its head h1. */
const atCi = (vars: Record<string, unknown> = {}) => {
  const w = walk(newItem({ vars: { request: "fix the login bug", ...vars } }));
  w.go({ type: "open" });
  w.done("one");
  w.done("ok", { set: { pr: PR } });
  expect(w.item.node).toBe("ci");
  return w;
};

describe("advance at review, merge and run", () => {
  it("opens merge after a pass with low risk, with one merge effect on that step naming the commit CI passed", () => {
    const w = atCi();
    const passed = w.go({ type: "pr", pr: PR, head: "h1", draft: false, verdict: "pass" });
    expect(passed.opened).toEqual({ id: "w1.4", node: "merge", to: null });
    expect(passed.effects).toEqual([{ kind: "merge", step: "w1.4", input: { item: "w1", step: "w1.4", pr: PR, head: "h1" } }]);
  });

  it("opens review after a pass with high risk; its fail goes to build with findings, its pass to merge from the head reviewed", () => {
    const w = atCi({ risk: "high" });
    const passed = w.go({ type: "pr", pr: PR, head: "h1", draft: false, verdict: "pass" });
    expect(passed.opened).toEqual({ id: "w1.4", node: "review", to: null });
    expect(passed.effects).toEqual([{ kind: "review", step: "w1.4", input: { item: "w1", step: "w1.4", pr: PR, head: "h1", request: "fix the login bug" } }]);
    const failed = w.engine("fail", { set: { findings: "1. it breaks" }, head: "h1" });
    expect(failed.opened).toMatchObject({ node: "build", to: "cto" });
    expect(w.item.vars["findings"]).toBe("1. it breaks");
    w.done("ok");
    w.go({ type: "pr", pr: PR, head: "h2", draft: false, verdict: "pass" });
    expect(w.item.node).toBe("review");
    const reviewed = w.engine("pass", { set: { findings: null }, head: "h2" });
    expect(reviewed.opened).toMatchObject({ node: "merge" });
    expect(reviewed.effects).toEqual([{ kind: "merge", step: reviewed.opened!.id, input: { item: "w1", step: reviewed.opened!.id, pr: PR, head: "h2" } }]);
  });

  it("refuses a result for a step the engine carries out unless the engine gives it, and merged unless read from the PR", () => {
    const w = atCi();
    w.go({ type: "pr", pr: PR, head: "h1", draft: false, verdict: "pass" });
    expect(w.try({ type: "result", step: "w1.4", outcome: "moved" })).toEqual({ ok: false, reason: "w1.4 is carried out by the engine (merge); to go on without it: agentctl work move w1.4 <node>" });
    expect(w.try({ type: "result", step: "w1.4", outcome: "merged", engine: true })).toMatchObject({ ok: false });
    const merged = w.go({ type: "pr", pr: PR, head: "h1", draft: false, verdict: "merged" });
    expect(merged.item).toMatchObject({ state: "done", evidence: `pr:${PR}` });
  });

  it("raises risk on a moved merge and goes back to ci; an engine result never lowers it", () => {
    const w = atCi();
    w.go({ type: "pr", pr: PR, head: "h1", draft: false, verdict: "pass" });
    w.engine("moved", { set: { risk: "high" }, head: "h1", note: "it changes db/migrations/1.sql" });
    expect(w.item).toMatchObject({ node: "ci", vars: { risk: "high" } });
    w.go({ type: "pr", pr: PR, head: "h1", draft: false, verdict: "pass" });
    expect(w.item.node).toBe("review");
    w.engine("fail", { set: { risk: "low" } });
    expect(w.item.vars["risk"]).toBe("high");
  });

  it("diverts a merge sent round too often to its over, ceo", () => {
    const w = atCi();
    for (let round = 0; round < 3; round += 1) {
      w.go({ type: "pr", pr: PR, head: "h1", draft: false, verdict: "pass" });
      expect(w.item.node).toBe("merge");
      w.engine("moved", { head: "h1" });
    }
    w.go({ type: "pr", pr: PR, head: "h1", draft: false, verdict: "pass" });
    expect(w.item.node).toBe("ceo");
  });

  it("does not open a merge without a PR, and cancels nothing it was not asked to: a move away closes the step", () => {
    const w = walk(newItem());
    w.go({ type: "open" });
    expect(w.try({ type: "move", step: "w1.1", node: "merge" })).toEqual({ ok: false, reason: "merge is missing pr" });
    expect(w.try({ type: "move", step: "w1.1", node: "review" })).toEqual({ ok: false, reason: "review is missing diff, pr" });
    const ci = atCi();
    ci.go({ type: "pr", pr: PR, head: "h1", draft: false, verdict: "pass" });
    const moved = ci.go({ type: "move", step: "w1.4", node: "build", why: "one more thing" });
    expect(moved.closed).toEqual({ id: "w1.4", outcome: "moved", note: "one more thing" });
    const edited = ci.go({ type: "edit", request: "fix the login bug and the logout bug" });
    expect(edited.opened).toMatchObject({ node: "triage" });
    expect(ci.item).toMatchObject({ edited: true, owed: true });
  });

  it("puts the values of in, in order, into a run's effect", () => {
    const project = flowFrom(parseFlow(PROJECT));
    const w = walk(newItem({ flow: "project", node: "brief", began: "brief" }), project);
    w.go({ type: "open" });
    const ran = w.done("ok", { set: { project_file: "/tmp/p.json" } });
    expect(ran.opened).toEqual({ id: "w1.2", node: "repo", to: null });
    expect(ran.effects).toEqual([{
      kind: "run", step: "w1.2",
      input: { item: "w1", step: "w1.2", with: ["agentctl", "project", "create"], names: ["project_file"], args: ["/tmp/p.json"] },
    }]);
    const failed = w.engine("fail", { set: { run_log: "exit code 1\nno such owner" } });
    expect(failed.opened).toMatchObject({ node: "brief", to: "ceo" });
    expect(w.item.vars["run_log"]).toBe("exit code 1\nno such owner");
  });
});

describe("advance at an ask (§6.3)", () => {
  const look = flowFrom(parseFlow(LOOK));
  const atLook = () => {
    const w = walk(newItem({ flow: "look", node: "make", began: "make" }), look);
    w.go({ type: "open" });
    const asked = w.done("ok", { set: { draft_file: "/drafts/cover.png" } });
    expect(asked.opened).toEqual({ id: "w1.2", node: "look", to: "owner" });
    expect(asked.effects).toEqual([{ kind: "ask_owner", step: "w1.2", input: { item: "w1", step: "w1.2", send: "draft_file", value: "/drafts/cover.png", sets: "approved_file" } }]);
    return w;
  };

  it("makes the approved value the copy that was shown, and refuses good with none", () => {
    const w = atLook();
    expect(w.try({ type: "result", step: "w1.2", outcome: "good" })).toEqual({ ok: false, reason: "w1.2 has no copy of what was shown to approve; it was not sent yet" });
    const good = w.done("good", { set: { approved_file: "/state/asks/w1.2/cover.png" } });
    expect(good.opened).toMatchObject({ node: "publish", to: "cto" });
    expect(w.item.vars["approved_file"]).toBe("/state/asks/w1.2/cover.png");
  });

  it("gives the owner's words word for word to the node it goes back to, and refuses change without them", () => {
    const w = atLook();
    expect(w.try({ type: "result", step: "w1.2", outcome: "change" })).toMatchObject({ ok: false });
    const change = w.done("change", { note: "글씨를 더 크게, 배경은 흰색으로" });
    expect(change.opened).toMatchObject({ node: "make" });
    expect(w.item.vars["answer"]).toBe("글씨를 더 크게, 배경은 흰색으로");
    expect(w.try({ type: "result", step: "w1.2", outcome: "good", set: { approved_file: "/x" } })).toEqual({ ok: false, reason: "w1.2 is not open; the open step is w1.3" });
  });
});

describe("what an ask approves (§6.3)", () => {
  const look = flowFrom(parseFlow(LOOK));
  const reason = "approved_file is set only by the ask look, to the copy the owner said good to; nothing else may set it";

  it("is set by the ask alone: a holder's --set of it is refused before the question, after it, and after an edit", () => {
    const w = walk(newItem({ flow: "look", node: "make", began: "make" }), look);
    w.go({ type: "open" });
    expect(w.try({ type: "result", step: "w1.1", outcome: "ok", set: { draft_file: "/d", approved_file: "/elsewhere" } })).toEqual({ ok: false, reason });
    w.done("ok", { set: { draft_file: "/d" } });
    w.done("good", { set: { approved_file: "/state/asks/w1.2/d" } });
    expect(w.item).toMatchObject({ node: "publish", vars: { approved_file: "/state/asks/w1.2/d" } });
    expect(w.try({ type: "result", step: "w1.3", outcome: "ok", set: { answer: "x", approved_file: "/elsewhere" } })).toEqual({ ok: false, reason });
    w.go({ type: "edit", request: "a new cover" });
    expect(w.item.node).toBe("make");
    expect(w.item.vars["approved_file"]).toBeUndefined();
    expect(w.try({ type: "result", step: w.item.open!.id, outcome: "ok", set: { draft_file: "/d2", approved_file: "/elsewhere" } })).toEqual({ ok: false, reason });
    // A move past the question finds the next node closed for want of what only the owner gives.
    expect(w.try({ type: "move", step: w.item.open!.id, node: "publish" })).toEqual({ ok: false, reason: "publish is missing approved_file" });
    expect(w.try({ type: "result", step: w.item.open!.id, outcome: "ok", engine: true, set: { approved_file: "/x" } })).toEqual({ ok: false, reason });
  });

  it("is cleared when the item enters the ask again", () => {
    const w = walk(newItem({ flow: "look", node: "make", began: "make" }), look);
    w.go({ type: "open" });
    w.done("ok", { set: { draft_file: "/d" } });
    w.done("good", { set: { approved_file: "/state/asks/w1.2/d" } });
    w.go({ type: "move", step: "w1.3", node: "look", why: "show it once more" });
    expect(w.item.open).toEqual({ id: "w1.4", node: "look" });
    expect(w.item.vars["approved_file"]).toBeUndefined();
  });
});

// ---- any sequence -------------------------------------------------------------------------------------------------------

const generator = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe("any sequence of results, observations, moves, edits and drops over the code flow", () => {
  it("never leaves two open steps, never merges an unread request, never ends without evidence, and gives each engine step one effect", () => {
    const nodes = [...Object.keys(code.nodes), "ceo"];
    let merges = 0;
    let reviews = 0;
    for (let seed = 1; seed <= 2000; seed += 1) {
      const random = generator(seed);
      const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
      let item = newItem(random() < 0.3 ? { node: "ci", began: "ci", pr: 1 } : {});
      for (let n = 0; n < 50; n += 1) {
        const open = item.open;
        const node = open ? (open.node === "ceo" ? undefined : code.nodes[open.node]) : undefined;
        const outcomes = node && "next" in node ? Object.keys(node.next) : [];
        const roll = random();
        const input: Input =
          roll < 0.35 && open ? {
            type: "result",
            step: open.id,
            outcome: pick(outcomes.length > 0 ? outcomes : ["ok"]),
            engine: node?.kind === "review" || node?.kind === "merge" ? true : random() < 0.1,
            set: node?.kind === "task" && (node.sets ?? []).includes("pr") ? { pr: pick([1, 2]) }
              : node?.kind === "task" && (node.sets ?? []).includes("risk") ? { risk: pick(["low", "high"]) }
                : node?.kind === "merge" ? pick([{}, { risk: "high" }]) : {},
            head: pick(["h1", "h2"]),
          }
            : roll < 0.7 ? {
              type: "pr",
              pr: item.pr ?? 1,
              head: pick(["h1", "h2", "h3"]),
              draft: random() < 0.1,
              verdict: random() < 0.08 ? pick(["merged", "closed"] as const) : pick(["conflict", "fail", "pending", "pass"] as const),
              log: "log",
            }
              : roll < 0.82 && open ? { type: "move", step: open.id, node: pick(nodes) }
                : roll < 0.92 ? { type: "edit", request: pick(["r0", "r1", "r2"]) }
                  : roll < 0.94 ? { type: "drop", why: "enough" }
                    : { type: "open" };
        const result = advance(code, item, input);
        if (!result.ok || !result.advance) continue;
        const moved = result.advance;
        if (moved.opened) {
          expect(moved.item.open).toEqual({ id: moved.opened.id, node: moved.opened.node });
          const kind = code.nodes[moved.opened.node]?.kind;
          const own = moved.effects.filter((effect) => effect.step === moved.opened!.id);
          expect(own.length).toBe(kind === "review" || kind === "merge" ? 1 : 0);
          for (const effect of own) {
            // A merge or review is never set off for a request nobody has read since it changed.
            expect(moved.item.edited).toBe(false);
            expect(effect.input["pr"]).toBe(moved.item.pr);
            if (effect.kind === "merge") merges += 1;
            else reviews += 1;
          }
        } else if (moved.closed) {
          expect(moved.item.open).toBeNull();
        }
        if (moved.item.open) expect(moved.item.state).toBe("open");
        if (moved.item.state === "done") expect(moved.item.evidence).toMatch(/^(pr:\d+|children|answer:.+)$/);
        if (moved.item.node === "end" && moved.item.state === "done") expect(moved.item.evidence).toMatch(/^pr:\d+$/);
        item = moved.item;
      }
    }
    expect(merges).toBeGreaterThan(200);
    expect(reviews).toBeGreaterThan(50);
  });
});
