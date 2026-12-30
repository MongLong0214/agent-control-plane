import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { advance, type Advance, type Input, type ItemState, type Verdict } from "../../src/flow/advance.ts";
import { loadFlow, parseFlow, type Flow } from "../../src/flow/flow-file.ts";

const flowFrom = (loaded: ReturnType<typeof parseFlow>): Flow => {
  if (!loaded.ok) throw new Error(loaded.problems.join("\n"));
  return loaded.flow;
};
const code = flowFrom(loadFlow(fileURLToPath(new URL("../../flows/code.yaml", import.meta.url))));

const PR = 7;

const newItem = (fields: Partial<ItemState> = {}): ItemState => ({
  id: 1,
  flow: "code",
  node: "triage",
  state: "open",
  began: "triage",
  isChild: false,
  vars: { request: "fix the login bug" },
  visits: {},
  edited: false,
  owed: false,
  pr: null,
  head: null,
  unseen: false,
  steps: 0,
  open: null,
  evidence: null,
  ...fields,
});

/** Feeds inputs that must each move the item, keeping the item each advance returns. */
const walk = (start: ItemState = newItem(), flow: Flow = code) => {
  let item = start;
  const opened: string[] = [];
  const go = (input: Input): Advance => {
    const result = advance(flow, item, input);
    if (!result.ok) throw new Error(result.reason);
    if (!result.advance) throw new Error(`nothing to do for ${JSON.stringify(input)} at ${item.node}`);
    item = result.advance.item;
    if (result.advance.opened) opened.push(result.advance.opened.node);
    return result.advance;
  };
  return {
    get item() {
      return item;
    },
    opened,
    go,
    try: (input: Input) => advance(flow, item, input),
    done: (outcome: string, set?: Record<string, unknown>) => go({ type: "result", step: item.open!.id, outcome, ...(set ? { set } : {}) }),
    pr: (verdict: Verdict, head: string, more: { draft?: boolean; log?: string; pr?: number } = {}): Input =>
      ({ type: "pr", pr: more.pr ?? PR, head, draft: more.draft ?? false, verdict, ...(more.log === undefined ? {} : { log: more.log }) }),
  };
};

/** An item at build with PR 7 linked and head h1 already judged by CI. */
const atBuild = () => {
  const w = walk();
  w.go({ type: "open" });
  w.done("one");
  return w;
};

/** An item waiting at ci on PR 7 at head h1. */
const atCi = () => {
  const w = atBuild();
  w.go(w.pr("pending", "h1"));
  expect(w.item.node).toBe("ci");
  return w;
};

describe("a code item through the flow", () => {
  it("takes three builds per plan and reaches ceo after the second plan when CI fails for ever (§13.4)", () => {
    const w = walk();
    w.go({ type: "open" });
    w.done("one");
    let commit = 0;
    while (w.item.node !== "ceo") {
      if (commit > 20) throw new Error("the item never reached ceo");
      if (w.item.node === "build") {
        if (w.item.unseen) w.go(w.pr("fail", `h${commit}`));
        commit += 1;
        w.go(w.pr("pending", `h${commit}`));
      } else if (w.item.node === "ci") {
        w.go(w.pr("fail", `h${commit}`, { log: `run ${commit} failed` }));
      } else {
        expect(w.item.node).toBe("plan");
        w.done("one");
      }
    }
    expect(w.opened.filter((node) => node !== "ci")).toEqual(
      ["triage", "build", "build", "build", "plan", "build", "build", "build", "plan", "build", "build", "build", "ceo"],
    );
    expect(w.item.vars["ci_log"]).toBe("run 9 failed");
    expect(w.item.open).toEqual({ id: `w1.${w.item.steps}`, node: "ceo" });
  });

  it("does not stop at ci when CI already passed while the item was at build (§13.2)", () => {
    const w = atBuild();
    const left = w.go(w.pr("pass", "h1"));
    expect(left.closed).toEqual({ id: "w1.2", outcome: "ok", note: null });
    expect(left.opened).toEqual({ id: "w1.3", node: "ci", to: null });
    // On entering ci the PR is read again and shows the same pass.
    const passed = w.go(w.pr("pass", "h1"));
    expect(passed.closed).toEqual({ id: "w1.3", outcome: "pass", note: null });
    expect(passed.opened?.node).toBe("landing");
    expect(w.item.head).toBe("h1");
    expect(w.try(w.pr("pass", "h1"))).toEqual({ ok: true, advance: null });
    const merged = w.go(w.pr("merged", "h1"));
    expect(merged.item).toMatchObject({ state: "done", node: "end", evidence: `pr:${PR}`, open: null });
    expect(merged.effects).toEqual([{ kind: "tell_done", input: { item: "w1", evidence: `pr:${PR}` } }]);
  });

  it("goes to sync on a conflict and back to ci on the next ready commit", () => {
    const w = atCi();
    w.go(w.pr("conflict", "h1"));
    expect(w.item.node).toBe("sync");
    expect(w.try(w.pr("conflict", "h1"))).toEqual({ ok: true, advance: null });
    expect(w.go(w.pr("pending", "h2")).opened?.node).toBe("ci");
  });

  it("goes to ceo with the reason when an observation leads to a node missing an input", () => {
    const w = atCi();
    const noRequest = { ...w.item, vars: {} };
    const result = advance(code, noRequest, w.pr("closed", "h1"));
    expect(result.ok && result.advance).toMatchObject({
      closed: { id: "w1.3", outcome: "closed", note: "triage is missing request" },
      opened: { node: "ceo", to: "ceo" },
    });
  });
});

describe("a split (§13.5)", () => {
  const atPlan = () => {
    const w = walk();
    w.go({ type: "open" });
    w.done("many");
    expect(w.item.node).toBe("plan");
    return w;
  };
  const part = (title: string, paths: string[], after?: string[]) => ({ title, request: `do ${title}`, paths, ...(after ? { after } : {}) });

  it("orders parts whose paths overlap, keeping an after that already orders them the other way", () => {
    const w = atPlan();
    const split = w.done("many", {
      parts: [
        part("A", ["src/a"]),
        part("B", ["src/a/x.ts"]),
        part("C", ["src/c/"], ["D"]),
        part("D", ["src/c"]),
        part("E", ["src/ab"]),
      ],
    });
    expect(split.opened).toEqual({ id: "w1.3", node: "parts", to: null });
    expect(split.spawn.map((child) => [child.title, child.after])).toEqual([["A", []], ["B", [0]], ["C", [3]], ["D", []], ["E", []]]);
    expect(split.spawn[1]).toEqual({ title: "B", request: "do B", paths: ["src/a/x.ts"], after: [0] });
  });

  it("sees the same place behind a glob, a leading ./ and a dot", () => {
    const after = (...paths: string[]) => {
      const w = walk();
      w.go({ type: "open" });
      w.done("many");
      return w.done("many", { parts: paths.map((path, n) => ({ title: `p${n}`, request: "x", paths: [path] })) }).spawn.map((part) => part.after);
    };
    expect(after("src/flow/**", "src/flow/advance.ts", "./src/flow/")).toEqual([[], [0], [0, 1]]);
    expect(after("docs/a.md", ".")).toEqual([[], [0]]);
    expect(after("src/flow", "src/flow-old", "src/*.ts")).toEqual([[], [], [0, 1]]);
  });

  it("adds nothing when the parts are already ordered through another part", () => {
    const split = atPlan().done("many", { parts: [part("Z", ["p"]), part("Y", ["q"], ["Z"]), part("X", ["p"], ["Y"])] });
    expect(split.spawn.map((child) => child.after)).toEqual([[], [0], [1]]);
  });

  it("refuses parts that are empty, share a title, wait for an unknown part or wait in a circle", () => {
    for (const parts of [
      [],
      [part("A", []), part("A", [])],
      [part("A", [], ["Q"])],
      [part("A", [], ["B"]), part("B", [], ["A"])],
      [{ title: "A" }],
    ]) {
      const w = atPlan();
      const result = w.try({ type: "result", step: w.item.open!.id, outcome: "many", set: { parts } });
      expect(result.ok).toBe(false);
    }
  });

  it("sends the parent to plan at once when a child is dropped, dropping the rest", () => {
    const w = atPlan();
    w.done("many", { parts: [part("A", ["a"]), part("B", ["b"])] });
    const back = w.go({ type: "children", outcome: "any_dropped" });
    expect(back.closed).toEqual({ id: "w1.3", outcome: "any_dropped", note: null });
    expect(back.opened?.node).toBe("plan");
    expect(back.dropChildren).toBe(true);
  });

  it("ends the parent with the children as evidence when all are done", () => {
    const w = atPlan();
    w.done("many", { parts: [part("A", ["a"])] });
    const done = w.go({ type: "children", outcome: "all_done", evidence: "w2,w3" });
    expect(done.item).toMatchObject({ state: "done", node: "joined", evidence: "children:w2,w3" });
    expect(done.dropChildren).toBe(false);
    expect(done.effects).toEqual([{ kind: "tell_done", input: { item: "w1", evidence: "children:w2,w3" } }]);
  });

  it("drops what is left when the parent is dropped", () => {
    const w = atPlan();
    w.done("many", { parts: [part("A", ["a"])] });
    const dropped = w.go({ type: "drop", why: "owner cancelled" });
    expect(dropped.item.state).toBe("dropped");
    expect(dropped.closed).toEqual({ id: "w1.3", outcome: "dropped", note: "owner cancelled" });
    expect(dropped.dropChildren).toBe(true);
    expect(dropped.effects).toEqual([{ kind: "tell_dropped", input: { item: "w1", why: "owner cancelled" } }]);
  });

  it("never lets a child split, and tells no one when a child is dropped", () => {
    const child = walk(newItem({ id: 2, node: "build", began: "build", isChild: true, vars: { request: "do A", paths: ["a"] } }));
    child.go({ type: "open" });
    child.done("rethink");
    expect(child.item.node).toBe("plan");
    const split = child.try({ type: "result", step: child.item.open!.id, outcome: "many", set: { parts: [part("A1", [])] } });
    expect(split).toEqual({ ok: false, reason: "w2 is a child and cannot split: drop it so its parent plans again" });
    const dropped = child.go({ type: "drop", why: "needs a new plan" });
    expect(dropped.effects).toEqual([]);
  });

  it("tells no one when a child ends; its parent does", () => {
    const child = walk(newItem({ id: 2, node: "build", began: "build", isChild: true, vars: { request: "do A" } }));
    child.go({ type: "open" });
    const merged = child.go(child.pr("merged", "h1"));
    expect(merged.item).toMatchObject({ state: "done", evidence: `pr:${PR}` });
    expect(merged.effects).toEqual([]);
  });

  it("drops the children when a move leaves the split", () => {
    const w = atPlan();
    w.done("many", { parts: [part("A", ["a"])] });
    expect(w.go({ type: "move", step: w.item.open!.id, node: "build", why: "one PR after all" }).dropChildren).toBe(true);
  });

  it("answers children only at a split", () => {
    const w = atBuild();
    expect(w.try({ type: "children", outcome: "all_done" }).ok).toBe(false);
  });
});

describe("an edited request (§13.6)", () => {
  it("goes back to triage with the same number and PR from triage, build or ci", () => {
    for (const at of [walk(), atBuild(), atCi()]) {
      if (!at.item.open) at.go({ type: "open" });
      const before = at.item;
      const edited = at.go({ type: "edit", request: "fix the logout bug too" });
      expect(edited.closed).toEqual({ id: before.open!.id, outcome: "edited", note: null });
      expect(edited.opened?.node).toBe("triage");
      expect(edited.item).toMatchObject({ id: 1, pr: before.pr, edited: true, vars: { request: "fix the logout bug too" } });
      at.done("one");
      expect(at.item.edited).toBe(false);
    }
  });

  it("goes to start when the item began at ci, which does not read request", () => {
    const w = walk(newItem({ node: "ci", began: "ci", pr: PR }));
    expect(w.go({ type: "open" }).opened).toEqual({ id: "w1.1", node: "ci", to: null });
    const edited = w.go({ type: "edit", request: "the PR, but also the docs" });
    expect(edited.opened?.node).toBe("triage");
    expect(edited.item.pr).toBe(PR);
  });

  it("goes back to build for a child, which began there", () => {
    const child = walk(newItem({ id: 2, node: "build", began: "build", isChild: true, vars: { request: "do A" } }));
    child.go({ type: "open" });
    expect(child.go({ type: "edit", request: "do A differently" }).opened?.node).toBe("build");
  });

  it("is not passed by a commit pushed before the holder read it: only a result closes the build", () => {
    const child = walk(newItem({ id: 2, node: "build", began: "build", isChild: true, vars: { request: "do A" } }));
    child.go({ type: "open" });
    child.go({ type: "edit", request: "do A differently" });
    child.go(child.pr("pending", "h1"));
    expect(child.item).toMatchObject({ node: "build", pr: PR, edited: true });
    child.done("ok");
    expect(child.item).toMatchObject({ node: "ci", edited: false });
    expect(child.go(child.pr("merged", "h1")).newItem).toBeNull();
  });

  it("starts the counts again, because the tries were for the old request", () => {
    const child = walk(newItem({ id: 2, node: "build", began: "build", isChild: true, vars: { request: "do A" }, visits: { build: 3 } }));
    child.go({ type: "open" });
    expect(child.item.node).toBe("plan");
    const again = walk(newItem({ id: 2, node: "build", began: "build", isChild: true, vars: { request: "do A" }, visits: { build: 2 } }));
    again.go({ type: "open" });
    again.go({ type: "edit", request: "do A differently" });
    expect(again.item).toMatchObject({ node: "build", visits: { build: 1 } });
  });

  it("does nothing when the request does not change", () => {
    const w = atBuild();
    expect(w.try({ type: "edit", request: "fix the login bug" })).toEqual({ ok: true, advance: null });
  });

  it("only changes the request of an item that has not opened yet", () => {
    const edited = walk(newItem({ node: "build", began: "build" })).go({ type: "edit", request: "later" });
    expect(edited).toMatchObject({ closed: null, opened: null, item: { open: null, edited: false, vars: { request: "later" } } });
  });

  it("drops the children when it leaves a split", () => {
    const w = walk();
    w.go({ type: "open" });
    w.done("many");
    w.done("many", { parts: [{ title: "A", request: "a" }] });
    expect(w.go({ type: "edit", request: "smaller" }).dropChildren).toBe(true);
  });

  it("becomes a new item when the PR merges before anyone read it", () => {
    const w = atCi();
    w.go({ type: "edit", request: "fix the logout bug too" });
    const merged = w.go(w.pr("merged", "h1"));
    expect(merged.item.state).toBe("done");
    expect(merged.newItem).toEqual({ request: "fix the logout bug too" });
  });

  it("becomes a new item when the old PR merges after it was read and before it was built", () => {
    const building = atCi();
    building.go({ type: "edit", request: "fix the logout bug too" });
    building.done("one");
    expect(building.item).toMatchObject({ node: "build", edited: false, owed: true });
    expect(building.go(building.pr("merged", "h1")).newItem).toEqual({ request: "fix the logout bug too" });

    const planned = atCi();
    planned.go({ type: "edit", request: "fix the logout bug too" });
    planned.done("many");
    planned.done("many", { parts: [{ title: "A", request: "a" }] });
    const merged = planned.go(planned.pr("merged", "h1"));
    expect(merged).toMatchObject({ dropChildren: true, newItem: { request: "fix the logout bug too" } });
  });

  it("does not become a new item once it is built, by a commit or by a result", () => {
    for (const build of [
      (w: ReturnType<typeof atCi>) => { w.go(w.pr("pending", "h1")); w.go(w.pr("pending", "h2")); },
      (w: ReturnType<typeof atCi>) => { w.done("ok"); },
    ]) {
      const w = atCi();
      w.go({ type: "edit", request: "fix the logout bug too" });
      w.done("one");
      build(w);
      expect(w.item).toMatchObject({ node: "ci", owed: false });
      expect(w.go(w.pr("merged", "h2")).newItem).toBeNull();
    }
  });

  it("does not become a new item when the holder says the work already fits and moves on", () => {
    const w = atCi();
    w.go(w.pr("pass", "h1"));
    w.go({ type: "edit", request: "the same, in other words" });
    w.go({ type: "move", step: w.item.open!.id, node: "landing", why: "already done" });
    expect(w.item).toMatchObject({ node: "landing", edited: false, owed: false });
    expect(w.go(w.pr("merged", "h1")).newItem).toBeNull();
  });
});

describe("an edited request that is already done or built", () => {
  it("is settled by moving back to sync, whose next commit then closes it", () => {
    const w = atCi();
    w.go(w.pr("conflict", "h1"));
    w.go({ type: "edit", request: "the same, in other words" });
    w.go({ type: "move", step: w.item.open!.id, node: "sync", why: "the work fits; only the conflict is left" });
    expect(w.item).toMatchObject({ node: "sync", edited: false, owed: true });
    w.go(w.pr("conflict", "h1"));
    expect(w.go(w.pr("pending", "h2")).opened?.node).toBe("ci");
    expect(w.go(w.pr("merged", "h2")).newItem).toBeNull();
  });

  it("is not read for the CTO when only the CEO saw it", () => {
    const at = (node: string) => {
      const w = walk(newItem({ node: "ceo", steps: 4, open: { id: "w1.4", node: "ceo" }, pr: PR, edited: true, owed: true }));
      w.go({ type: "move", step: "w1.4", node, why: "go on" });
      return w.item;
    };
    expect(at("build")).toMatchObject({ edited: true, owed: true });
    expect(at("sync")).toMatchObject({ edited: false, owed: true });
    expect(at("ci")).toMatchObject({ edited: false, owed: false });
  });

  it("counts as built when a newer commit is pushed and merged between two looks, and as owed when that is not known", () => {
    const edited = () => {
      const w = atCi();
      w.go({ type: "edit", request: "fix the logout bug too" });
      w.done("one");
      return w;
    };
    const looked = edited();
    looked.go(looked.pr("pending", "h1"));
    expect(looked.go(looked.pr("merged", "h2")).newItem).toBeNull();
    const never = edited();
    expect(never.go(never.pr("merged", "h2")).newItem).toEqual({ request: "fix the logout bug too" });
  });
});

describe("a commit that was there before the step opened", () => {
  const rebuilt = {
    "an edit": (w: ReturnType<typeof atCi>) => { w.go({ type: "edit", request: "fix the logout bug too" }); w.done("one"); },
    "a move back": (w: ReturnType<typeof atCi>) => { w.go({ type: "move", step: w.item.open!.id, node: "build", why: "one more thing" }); },
  };
  for (const [name, back] of Object.entries(rebuilt)) {
    it(`does not close the build that ${name} opened; the next commit does`, () => {
      const w = atCi();
      back(w);
      w.go(w.pr("pending", "h1"));
      expect(w.item).toMatchObject({ node: "build", head: "h1", unseen: false });
      expect(w.try(w.pr("pass", "h1"))).toEqual({ ok: true, advance: null });
      expect(w.go(w.pr("pending", "h2")).opened?.node).toBe("ci");
    });
  }

  it("still lets the first PR of a build close it when the PR leaves draft without a new commit", () => {
    const w = atBuild();
    w.go(w.pr("pending", "h1", { draft: true }));
    expect(w.item).toMatchObject({ node: "build", pr: PR });
    expect(w.go(w.pr("pending", "h1")).opened?.node).toBe("ci");
  });
});

describe("a step's results and observations", () => {
  it("ignores a late result for a step that is already closed", () => {
    const w = walk();
    w.go({ type: "open" });
    w.done("one");
    const late = w.try({ type: "result", step: "w1.1", outcome: "many" });
    expect(late).toEqual({ ok: false, reason: "w1.1 is not open; the open step is w1.2" });
  });

  it("moves once when the same input arrives twice", () => {
    const w = walk();
    w.go({ type: "open" });
    expect(w.try({ type: "open" })).toEqual({ ok: true, advance: null });
    const result: Input = { type: "result", step: "w1.1", outcome: "one" };
    w.go(result);
    expect(w.try(result).ok).toBe(false);
    w.go(w.pr("pending", "h1"));
    w.go(w.pr("fail", "h1"));
    expect(w.item.node).toBe("build");
    expect(w.try(w.pr("fail", "h1"))).toEqual({ ok: true, advance: null });
    w.go(w.pr("pending", "h2"));
    w.go(w.pr("pass", "h2"));
    w.go(w.pr("merged", "h2"));
    expect(w.try(w.pr("merged", "h2"))).toEqual({ ok: true, advance: null });
  });

  it("ends the item when the PR is seen merged while it is still at build", () => {
    const w = atBuild();
    w.go(w.pr("pending", "h1"));
    w.go(w.pr("fail", "h1"));
    const merged = w.go(w.pr("merged", "h1"));
    expect(merged.closed).toEqual({ id: "w1.4", outcome: "merged", note: null });
    expect(merged.item).toMatchObject({ state: "done", node: "end", evidence: `pr:${PR}` });
  });

  it("waits while the PR is a draft, except for a conflict or a close", () => {
    const w = atBuild();
    expect(w.try(w.pr("pending", "h1", { draft: true }))).toMatchObject({ ok: true, advance: { closed: null, opened: null, item: { pr: PR } } });
    w.go(w.pr("pending", "h1", { draft: true }));
    expect(w.item.node).toBe("build");
    w.go(w.pr("pending", "h1"));
    expect(w.item.node).toBe("ci");
    expect(w.try(w.pr("fail", "h1", { draft: true }))).toEqual({ ok: true, advance: null });
    expect(w.try(w.pr("pass", "h1", { draft: true }))).toEqual({ ok: true, advance: null });
    expect(w.go(w.pr("conflict", "h1", { draft: true })).opened?.node).toBe("sync");
  });

  it("links a new PR after the old one closed, and refuses the old one afterwards", () => {
    const w = atCi();
    w.go(w.pr("fail", "h1"));
    w.go(w.pr("pending", "h2"));
    expect(w.item).toMatchObject({ node: "ci", head: "h2" });
    const closed = w.go(w.pr("closed", "h2"));
    expect(closed.opened?.node).toBe("triage");
    expect(closed.item).toMatchObject({ pr: null, head: null });
    const linked = w.go(w.pr("pending", "k1", { pr: 8 }));
    expect(linked).toMatchObject({ closed: null, opened: null, item: { pr: 8, node: "triage" } });
    for (const verdict of ["closed", "merged"] as const) {
      expect(w.try(w.pr(verdict, "h1"))).toEqual({ ok: false, reason: "w1 is linked to PR 8, not 7" });
    }
    w.done("one");
    w.go(w.pr("pending", "k1", { pr: 8 }));
    expect(w.go(w.pr("pending", "k2", { pr: 8 })).opened?.node).toBe("ci");
  });

  it("only unlinks the PR when it closes while a build is open", () => {
    const w = atBuild();
    w.go(w.pr("pending", "h1"));
    w.go(w.pr("fail", "h1"));
    const closed = w.go(w.pr("closed", "h1"));
    expect(closed).toMatchObject({ closed: null, opened: null, item: { node: "build", pr: null, head: null, unseen: false } });
  });

  it("refuses a result that does not fit the open step", () => {
    const w = atBuild();
    const step = w.item.open!.id;
    expect(w.try({ type: "result", step, outcome: "shipped" }).ok).toBe(false);
    expect(w.try({ type: "result", step, outcome: "ok", set: { answer: "x" } })).toEqual({ ok: false, reason: "build does not set answer" });
    expect(w.try({ type: "result", step, outcome: "ok", set: { pr: 0 } })).toEqual({ ok: false, reason: "pr must be a positive integer" });
    expect(w.try({ type: "result", step, outcome: "ok" })).toEqual({ ok: false, reason: "ci is missing pr" });
    expect(w.done("ok", { pr: PR }).opened?.node).toBe("ci");
    expect(w.try({ type: "result", step: w.item.open!.id, outcome: "pass" })).toEqual({ ok: false, reason: "ci takes no result: use move" });
  });

  it("needs evidence before an item ends", () => {
    const w = walk();
    w.go({ type: "open" });
    expect(w.try({ type: "result", step: "w1.1", outcome: "answered" })).toEqual({ ok: false, reason: "answered needs an answer" });
    expect(w.try({ type: "result", step: "w1.1", outcome: "answered", set: { answer: " " } }).ok).toBe(false);
    expect(w.try({ type: "move", step: "w1.1", node: "end", why: "it is done" })).toEqual({ ok: false, reason: "end needs a merged PR" });
    expect(w.try({ type: "move", step: "w1.1", node: "joined", why: "it is done" })).toEqual({ ok: false, reason: "joined needs every child done" });
    const done = w.done("answered", { answer: "It is already fixed in v2." });
    expect(done.item).toMatchObject({ state: "done", node: "answered", evidence: "answer:It is already fixed in v2." });
  });

  it("takes an answer that is not text as its JSON", () => {
    const w = walk();
    w.go({ type: "open" });
    expect(w.done("answered", { answer: { ports: [4740, 8443] } }).item).toMatchObject({ state: "done", evidence: 'answer:{"ports":[4740,8443]}' });
  });

  it("refuses everything on a finished item except the same PR merging again", () => {
    const w = atCi();
    w.go(w.pr("pass", "h1"));
    w.go(w.pr("merged", "h1"));
    expect(w.try(w.pr("merged", "h1"))).toEqual({ ok: true, advance: null });
    for (const input of [{ type: "open" }, { type: "edit", request: "x" }, { type: "drop", why: "x" }, w.pr("merged", "h1", { pr: 9 })] as Input[]) {
      expect(w.try(input)).toEqual({ ok: false, reason: "w1 is done" });
    }
  });
});

describe("a move", () => {
  it("enters the node it names even when its visits are used up, and counts the visit", () => {
    const w = walk(newItem({ visits: { build: 3 } }));
    w.go({ type: "open" });
    const moved = w.go({ type: "move", step: "w1.1", node: "build", why: "skip triage" });
    expect(moved.closed).toEqual({ id: "w1.1", outcome: "moved", note: "skip triage" });
    expect(moved.opened).toEqual({ id: "w1.2", node: "build", to: "cto" });
    expect(moved.item.visits["build"]).toBe(4);
    // Entering build by an outcome is still diverted to its over.
    w.go({ type: "move", step: "w1.2", node: "triage", why: "start again" });
    expect(w.done("one").opened?.node).toBe("plan");
    expect(w.item.visits["build"]).toBe(0);
  });

  it("is the only way out of ceo", () => {
    const w = walk();
    w.go({ type: "open" });
    w.go({ type: "move", step: "w1.1", node: "ceo", why: "needs a decision" });
    expect(w.try({ type: "result", step: "w1.2", outcome: "one" })).toEqual({ ok: false, reason: "ceo takes no result: use move" });
    expect(w.go({ type: "move", step: "w1.2", node: "plan", why: "split it" }).opened).toEqual({ id: "w1.3", node: "plan", to: "cto" });
  });

  it("is refused for a node that is missing an input, a node that does not exist or a step that is not open", () => {
    const w = walk();
    w.go({ type: "open" });
    expect(w.try({ type: "move", step: "w1.1", node: "ci", why: "skip" })).toEqual({ ok: false, reason: "ci is missing pr" });
    expect(w.try({ type: "move", step: "w1.1", node: "review", why: "skip" }).ok).toBe(false);
    expect(w.try({ type: "move", step: "w1.9", node: "build", why: "skip" }).ok).toBe(false);
  });
});

describe("a switch", () => {
  const flow = flowFrom(parseFlow(`
flow: s
start: a
nodes:
  a: { kind: task, to: cto, brief: a.md, in: [request], sets: [size, answer], next: { ok: pick } }
  pick: { kind: switch, by: size, next: { small: b, large: ceo } }
  b: { kind: task, to: cto, brief: b.md, in: [request], next: { ok: done } }
  done: { kind: end, evidence: answer }
`));

  it("is resolved at once and opens no step of its own", () => {
    const w = walk(newItem({ flow: "s", node: "a", began: "a" }), flow);
    w.go({ type: "open" });
    const picked = w.done("ok", { size: "small" });
    expect(picked.opened).toEqual({ id: "w1.2", node: "b", to: "cto" });
  });

  it("refuses a result that leaves it no way out", () => {
    const w = walk(newItem({ flow: "s", node: "a", began: "a" }), flow);
    w.go({ type: "open" });
    expect(w.try({ type: "result", step: "w1.1", outcome: "ok", set: { size: "huge" } })).toEqual({ ok: false, reason: 'pick has no way out for size = "huge"' });
  });
});

describe("a merged PR whose next node is not an end", () => {
  const flow = flowFrom(parseFlow(`
flow: m
start: a
nodes:
  a: { kind: task, to: cto, brief: a.md, in: [request], sets: [pr], next: { ok: w }, max: 3, over: ceo }
  w: { kind: wait, for: github.merged, in: [pr], next: { merged: rest, closed: a, conflict: a, fail: a } }
  rest: { kind: task, to: cto, brief: r.md, in: [request], next: { ok: done } }
  done: { kind: end, evidence: merged_pr }
`));

  it("moves once, and its PR is still the evidence when the item ends later", () => {
    const w = walk(newItem({ flow: "m", node: "a", began: "a" }), flow);
    w.go({ type: "open" });
    w.done("ok", { pr: PR });
    expect(w.go(w.pr("merged", "h1")).opened?.node).toBe("rest");
    expect(w.try(w.pr("merged", "h1"))).toEqual({ ok: true, advance: null });
    expect(w.done("ok").item).toMatchObject({ state: "done", node: "done", evidence: `pr:${PR}` });
  });
});

/** mulberry32: a small seeded generator, so a failure replays from its seed. */
const generator = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const deepFreeze = <T>(value: T): T => {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
};

describe("any sequence of inputs", () => {
  it("keeps one open step, never reuses a step id, ends only with evidence and changes none of its arguments", () => {
    const flow = deepFreeze(structuredClone(code));
    const nodes = [...Object.keys(code.nodes), "ceo", "nowhere"];
    const parts = [{ title: "A", request: "a", paths: ["src/a"] }, { title: "B", request: "b", paths: ["src"] }];
    let carried = 0;
    for (let seed = 1; seed <= 2000; seed += 1) {
      const random = generator(seed);
      const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
      const child = random() < 0.3;
      const adopted = !child && random() < 0.2;
      let item = newItem({
        isChild: child,
        node: child ? "build" : adopted ? "ci" : "triage",
        began: child ? "build" : adopted ? "ci" : "triage",
        pr: adopted ? 1 : null,
        vars: child ? { request: "r0", paths: ["src"] } : { request: "r0" },
      });
      const ids = new Set<string>();
      let owed: "no" | "unread" | "unbuilt" = "no";
      for (let n = 0; n < 40; n += 1) {
        const open = item.open;
        const step = open && random() < 0.85 ? open.id : `w1.${Math.floor(random() * (item.steps + 2))}`;
        const node = open ? (open.node === "ceo" ? undefined : code.nodes[open.node]) : undefined;
        const outcomes = node && "next" in node ? Object.keys(node.next) : [];
        const sets = node?.kind === "task" ? node.sets ?? [] : [];
        const fitting = (): Record<string, unknown> => Object.fromEntries(sets.map((key) => [
          key,
          key === "pr" ? pick([1, 1, 2, -1]) : key === "parts" ? pick([[], parts]) : pick(["", "yes"]),
        ]));
        const children = (): Input => ({ type: "children", outcome: pick(["all_done", "any_dropped"] as const), evidence: "w9" });
        const roll = random();
        const input: Input =
          node?.kind === "split" && roll < 0.4 ? children()
            : roll < 0.4 ? {
              type: "result",
              step,
              outcome: random() < 0.9 && outcomes.length > 0 ? pick(outcomes) : "nonsense",
              set: random() < 0.7 ? fitting() : { answer: "stray" },
            }
              : roll < 0.72 ? {
                type: "pr",
                pr: pick([item.pr ?? 1, 1, 2]),
                head: pick(["h1", "h2", "h3"]),
                draft: random() < 0.2,
                verdict: random() < 0.1 ? pick(["merged", "closed"] as const) : pick(["conflict", "fail", "unstarted", "pending", "pass"] as const),
                log: "log",
              }
                : roll < 0.75 ? children()
                  : roll < 0.85 ? { type: "move", step, node: pick(nodes), why: "because" }
                    : roll < 0.93 ? { type: "edit", request: pick(["r0", "r1", "r2"]) }
                      : roll < 0.95 ? { type: "drop", why: "enough" }
                        : { type: "open" };
        const before = deepFreeze(item);
        const snapshot = JSON.stringify(before);
        deepFreeze(input);
        const result = advance(flow, before, input);
        expect(JSON.stringify(before)).toBe(snapshot);
        if (!result.ok || !result.advance) continue;
        const moved = result.advance;
        if (moved.closed) expect(moved.closed.id).toBe(before.open?.id);
        if (moved.opened) {
          expect(before.open === null || moved.closed?.id === before.open.id).toBe(true);
          expect(ids.has(moved.opened.id)).toBe(false);
          ids.add(moved.opened.id);
          expect(moved.item.open).toEqual({ id: moved.opened.id, node: moved.opened.node });
        } else if (moved.closed) {
          expect(moved.item.open).toBeNull();
        } else {
          expect(moved.item.open).toEqual(before.open);
        }
        if (moved.item.open) expect(moved.item.state).toBe("open");
        if (moved.item.state === "done") expect(moved.item.evidence).toMatch(/\S/);
        // An edited request is never lost and never done twice: a merge makes a new item exactly while it is owed.
        const at = before.open?.node;
        const reads = at === "triage" || at === "plan" || at === "build" || at === "ceo";
        const newer = (at === "build" || at === "sync") && !before.unseen && input.type === "pr" && input.head !== before.head;
        const outcome = moved.closed?.outcome;
        if (input.type === "pr" && input.verdict === "merged") {
          expect(moved.newItem !== null).toBe(owed === "unread" || (owed === "unbuilt" && !newer));
          if (moved.newItem) carried += 1;
          owed = "no";
        } else {
          expect(moved.newItem).toBeNull();
          if (input.type === "edit" && before.open) owed = "unread";
          else if (input.type === "move" && reads && owed !== "no") {
            if (["ci", "landing", "end", "joined", "answered"].includes(input.node)) owed = "no";
            else if (at !== "ceo" || !["triage", "plan", "build", "ceo"].includes(input.node)) owed = "unbuilt";
          }
          else if (owed !== "no" && moved.closed) {
            if (input.type === "result" && reads) owed = "unbuilt";
            if (owed === "unbuilt" && outcome === "ok" && (at === "build" || at === "sync")) owed = "no";
            if (outcome === "all_done") owed = "no";
          }
        }
        item = moved.item;
      }
    }
    expect(carried).toBeGreaterThan(20);
  });
});
