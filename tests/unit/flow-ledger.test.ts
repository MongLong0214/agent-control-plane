import Database from "better-sqlite3";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { ManualClock } from "../../src/core/clock.ts";
import type { Decision } from "../../src/core/errors.ts";
import { AuditLog } from "../../src/db/audit.ts";
import { Db, SCHEMA_VERSION } from "../../src/db/database.ts";
import { approveMigration } from "../../src/db/migration-approval.ts";
import { FlowSource } from "../../src/flow/flow-source.ts";
import { WorkLedger, type WorkItem } from "../../src/flow/ledger.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const NOW = "2026-12-30T00:00:00.000Z";
const CODE_FLOW = readFileSync(fileURLToPath(new URL("../../flows/code.yaml", import.meta.url)), "utf8");

interface Harness {
  db: Db;
  clock: ManualClock;
  ledger: WorkLedger;
  checkout: string;
  problems: string[];
  /** Makes the n-th write from now throw; null makes none throw. */
  failAt(n: number | null): void;
  writes(): number;
  /** A ledger over the same database with a new flow source, as after a restart. */
  restarted(): WorkLedger;
}

const seed = (db: Db, checkout: string): void => {
  for (const [project, repository, identity, path] of [
    ["p1", "r1", "github:acme/one", checkout],
    ["p2", "r2", "github:acme/two", `${checkout}-two`],
  ] as const) {
    db.run("INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)", [project, project, NOW]);
    db.run(
      `INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at)
       VALUES (?, ?, ?, ?, 'primary', ?)`,
      [repository, identity, path, project, NOW],
    );
  }
};

const harness = (path = ":memory:", { seeded = true } = {}): Harness => {
  const db = new Db(path);
  const clock = new ManualClock(NOW);
  const checkout = tempDir("acp-ledger-checkout-");
  if (seeded) seed(db, checkout);
  let fail: number | null = null;
  let count = 0;
  // Every write the ledger and its audit log make goes through `run`; the n-th one throws.
  const faulty = new Proxy(db, {
    get(target, property) {
      if (property === "run") {
        return (sql: string, params?: unknown[]) => {
          count += 1;
          if (fail !== null && count === fail) throw new Error(`injected fault at write ${count}`);
          return target.run(sql, params);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  const problems: string[] = [];
  const make = (): WorkLedger =>
    new WorkLedger({ db: faulty, clock, audit: new AuditLog(faulty, clock), flows: new FlowSource({ db, onProblem: (p) => problems.push(p) }) });
  return {
    db,
    clock,
    ledger: make(),
    checkout,
    problems,
    failAt: (n) => {
      fail = n;
      count = 0;
    },
    writes: () => count,
    restarted: make,
  };
};

const value = <T>(decision: Decision<T>): T => {
  if (!decision.allowed) throw new Error(`${decision.reasonCode}: ${decision.message}`);
  return decision.value;
};

const snapshot = (db: Db, only?: RegExp): string =>
  JSON.stringify(
    db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .filter(({ name }) => !only || only.test(name))
      .map(({ name }) => [name, db.all(`SELECT * FROM "${name}"`)]),
  );

const WORK_TABLES = /^work_/;

/** Every open item has exactly one open step, or none while it waits for another item; a closed one has none. */
const expectOneOpenStepEach = (db: Db): void => {
  const rows = db.all<{ id: number; state: string; open_steps: number; waiting: number }>(
    `SELECT i.id, i.state,
            (SELECT COUNT(*) FROM work_steps s WHERE s.item_id = i.id AND s.ended_at IS NULL) AS open_steps,
            (SELECT COUNT(*) FROM work_after a JOIN work_items n ON n.id = a.needs_id
              WHERE a.item_id = i.id AND n.state <> 'done') AS waiting
       FROM work_items i`,
  );
  for (const row of rows) {
    const expected = row.state === "open" && row.waiting === 0 ? 1 : 0;
    expect(row.open_steps, `w${row.id} (${row.state}, waiting for ${row.waiting})`).toBe(expected);
  }
};

/**
 * PRD §13.1: the n-th write of the transition throws, for every n, and each time the database is exactly as before.
 * Then the transition succeeds once, and the same input again moves nothing.
 */
const survivesEveryFault = (h: Harness, transition: () => Decision<unknown>): number => {
  for (let n = 1; ; n += 1) {
    if (n > 500) throw new Error("the transition never ran out of writes");
    const before = snapshot(h.db);
    h.failAt(n);
    let result: Decision<unknown>;
    try {
      result = transition();
    } catch (error) {
      expect(String(error)).toContain(`injected fault at write ${n}`);
      expect(snapshot(h.db)).toBe(before);
      expectOneOpenStepEach(h.db);
      continue;
    }
    expect(h.writes()).toBe(n - 1);
    h.failAt(null);
    expect(result.allowed, JSON.stringify(result)).toBe(true);
    expect(n - 1).toBeGreaterThan(1);
    expectOneOpenStepEach(h.db);
    const after = snapshot(h.db, WORK_TABLES);
    transition();
    expect(snapshot(h.db, WORK_TABLES)).toBe(after);
    return n - 1;
  }
};

const add = (h: Harness, fields: Partial<Parameters<WorkLedger["add"]>[0]> = {}): WorkItem =>
  value(h.ledger.add({ projectId: "p1", title: "login bug", request: "fix the login bug", ...fields }));

const openStep = (h: Harness, item: number): string => {
  const step = h.ledger.get(item)!.open;
  if (!step) throw new Error(`w${item} has no open step`);
  return step.id;
};

const nodeOf = (h: Harness, item: number): string => h.ledger.get(item)!.node;

/** An item at build: triage answered `one`. */
const atBuild = (h: Harness): WorkItem => {
  const item = add(h);
  value(h.ledger.done(openStep(h, item.id), "one"));
  return h.ledger.get(item.id)!;
};

/** An item at ci with PR `pr` at head h1. */
const atCi = (h: Harness, pr = 7): WorkItem => {
  const item = atBuild(h);
  value(h.ledger.observePr(item.id, { pr, head: "h1", draft: false, verdict: "pending" }));
  expect(nodeOf(h, item.id)).toBe("ci");
  return h.ledger.get(item.id)!;
};

const part = (title: string, paths: string[], after?: string[]) => ({ title, request: `do ${title}`, paths, ...(after ? { after } : {}) });

/** A parent at its split with the given parts; returns the parent and its children's ids. */
const split = (h: Harness, parts: ReturnType<typeof part>[]): { parent: number; children: number[] } => {
  const parent = add(h).id;
  value(h.ledger.done(openStep(h, parent), "many"));
  value(h.ledger.done(openStep(h, parent), "many", { set: { parts } }));
  const children = h.ledger.list().filter((item) => item.splitStep !== null && item.splitStep.startsWith(`w${parent}.`)).map((item) => item.id);
  return { parent, children };
};

const merge = (h: Harness, item: number, pr: number): Decision<WorkItem> =>
  h.ledger.observePr(item, { pr, head: `m${pr}`, draft: false, verdict: "merged" });

const steps = (h: Harness, item: number) =>
  h.db.all<{ id: string; node: string; outcome: string | null; role_key: string | null; ended_at: string | null }>(
    "SELECT id, node, outcome, role_key, ended_at FROM work_steps WHERE item_id = ? ORDER BY rowid",
    [item],
  );

const effects = (h: Harness) =>
  h.db.all<{ step_id: string; kind: string; input_json: string; state: string }>("SELECT step_id, kind, input_json, state FROM work_effects ORDER BY id");

describe("a transition is one transaction (PRD §13.1)", () => {
  it("result: the n-th write failing leaves nothing, then it moves once", () => {
    const h = harness();
    const item = add(h);
    survivesEveryFault(h, () => h.ledger.done(`w${item.id}.1`, "one"));
    expect(h.ledger.get(item.id)).toMatchObject({ node: "build", open: { id: "w1.2", node: "build", roleKey: "PRIMARY_CTO:p1" } });
  });

  it("CI fail", () => {
    const h = harness();
    const item = atCi(h);
    survivesEveryFault(h, () => h.ledger.observePr(item.id, { pr: 7, head: "h1", draft: false, verdict: "fail", log: "test failed" }));
    expect(h.ledger.get(item.id)).toMatchObject({ node: "build", pr: 7, vars: { ci_log: "test failed" } });
  });

  it("split entry", () => {
    const h = harness();
    const parent = add(h).id;
    value(h.ledger.done(openStep(h, parent), "many"));
    const parts = [part("A", ["src/a"]), part("B", ["src/a/x.ts"], ["A"]), part("C", ["src/a"])];
    survivesEveryFault(h, () => h.ledger.done(`w${parent}.2`, "many", { set: { parts } }));
    const children = h.ledger.list().filter((item) => item.splitStep === `w${parent}.3`);
    expect(children.map((child) => [child.title, child.node, child.open?.node ?? null, child.waitsFor])).toEqual([
      ["A", "build", "build", []],
      ["B", "build", null, [children[0]!.id]],
      ["C", "build", "build", []],
    ]);
    expect(children[1]!.vars).toEqual({ request: "do B", paths: ["src/a/x.ts"] });
  });

  it("last child done", () => {
    const h = harness();
    const { parent, children } = split(h, [part("A", ["a"]), part("B", ["b"])]);
    value(merge(h, children[0]!, 11));
    survivesEveryFault(h, () => merge(h, children[1]!, 12));
    expect(h.ledger.get(parent)).toMatchObject({ state: "done", node: "joined", evidence: `children:w${children[0]},w${children[1]}`, open: null });
    expect(effects(h)).toEqual([
      { step_id: `w${parent}.3`, kind: "tell_done", input_json: JSON.stringify({ item: `w${parent}`, evidence: `children:w${children[0]},w${children[1]}`, merged: [11, 12] }), state: "pending" },
    ]);
  });

  it("move", () => {
    const h = harness();
    const item = add(h);
    survivesEveryFault(h, () => h.ledger.move(`w${item.id}.1`, "build", "the bug is already understood"));
    expect(h.ledger.get(item.id)!.open).toMatchObject({ id: "w1.2", node: "build" });
    expect(h.db.all<{ kind: string; evidence_json: string }>("SELECT kind, evidence_json FROM audit_events WHERE kind = 'WORK_MOVED'")).toEqual([
      { kind: "WORK_MOVED", evidence_json: JSON.stringify({ item: "w1", from: "w1.1", to: "build", reason: "the bug is already understood" }) },
    ]);
  });

  it("edit", () => {
    const h = harness();
    const item = atCi(h);
    survivesEveryFault(h, () => h.ledger.edit(item.id, "fix the logout bug too"));
    expect(h.ledger.get(item.id)).toMatchObject({ node: "triage", pr: 7, request: "fix the logout bug too", open: { node: "triage" } });
  });

  it("drop", () => {
    const h = harness();
    const { parent, children } = split(h, [part("A", ["a"]), part("B", ["b"])]);
    value(merge(h, children[0]!, 11));
    survivesEveryFault(h, () => h.ledger.drop(parent, "the owner cancelled it"));
    expect([parent, ...children].map((id) => h.ledger.get(id)!.state)).toEqual(["dropped", "done", "dropped"]);
    expect(effects(h)).toEqual([
      { step_id: `w${parent}.3`, kind: "tell_dropped", input_json: JSON.stringify({ item: `w${parent}`, why: "the owner cancelled it", merged: [11] }), state: "pending" },
    ]);
  });
});

describe("a code item through the ledger", () => {
  it("takes three builds per plan and is at ceo after the second plan when CI fails for ever (§13.4)", () => {
    const h = harness();
    const { id } = atBuild(h);
    let commit = 0;
    for (let turn = 0; nodeOf(h, id) !== "ceo"; turn += 1) {
      if (turn > 60) throw new Error("the item never reached ceo");
      const node = nodeOf(h, id);
      if (node === "build") {
        // The commit already there when the step opened is looked at first; it does not close the step.
        if (commit > 0) value(h.ledger.observePr(id, { pr: 7, head: `h${commit}`, draft: false, verdict: "fail" }));
        commit += 1;
        value(h.ledger.observePr(id, { pr: 7, head: `h${commit}`, draft: false, verdict: "pending" }));
      } else if (node === "ci") {
        value(h.ledger.observePr(id, { pr: 7, head: `h${commit}`, draft: false, verdict: "fail", log: `run ${commit} failed` }));
      } else {
        expect(node).toBe("plan");
        value(h.ledger.done(openStep(h, id), "one"));
      }
    }
    expect(steps(h, id).map((step) => step.node).filter((node) => node !== "ci")).toEqual(
      ["triage", "build", "build", "build", "plan", "build", "build", "build", "plan", "build", "build", "build", "ceo"],
    );
    expect(h.ledger.get(id)).toMatchObject({ vars: { ci_log: "run 9 failed" }, open: { node: "ceo", roleKey: "CEO" } });
    expect(steps(h, id).map((step) => step.id)).toEqual(steps(h, id).map((_, n) => `w${id}.${n + 1}`));
  });

  it("changes nothing for the answer to a step that is no longer open, and records it (§13.3)", () => {
    const h = harness();
    const item = atBuild(h);
    const before = snapshot(h.db, WORK_TABLES);
    const late = h.ledger.done(`w${item.id}.1`, "many");
    expect(late).toMatchObject({ allowed: false, reasonCode: "CONFLICT", message: "w1.1 is not open; it ended with one at 2026-12-30T00:00:00.000Z; the open step is w1.2" });
    expect(snapshot(h.db, WORK_TABLES)).toBe(before);
    expect(h.db.all<{ evidence_json: string }>("SELECT evidence_json FROM audit_events WHERE kind = 'WORK_LATE_RESULT'").map((row) => JSON.parse(row.evidence_json))).toEqual([
      { item: "w1", step: "w1.1", outcome: "many", reason: "w1.1 is not open; it ended with one at 2026-12-30T00:00:00.000Z; the open step is w1.2" },
    ]);
  });

  it("keeps the number and the PR when the request is edited at triage, build or ci, and opens a step for the new request (§13.6)", () => {
    for (const at of [(h: Harness) => add(h), atBuild, atCi]) {
      const h = harness();
      const item = at(h);
      const step = openStep(h, item.id);
      const edited = value(h.ledger.edit(item.id, "fix the logout bug too"));
      expect(edited).toMatchObject({ id: item.id, pr: item.pr, node: "triage", request: "fix the logout bug too", open: { node: "triage", roleKey: "PRIMARY_CTO:p1" } });
      expect(steps(h, item.id).find((row) => row.id === step)).toMatchObject({ outcome: "edited" });
    }
  });

  it("goes to start for an item that began at ci, keeping its PR (§13.6)", () => {
    const h = harness();
    const item = add(h, { at: "ci", pr: 7, title: "an owner PR" });
    expect(item.open).toMatchObject({ node: "ci", roleKey: null });
    expect(value(h.ledger.edit(item.id, "the PR, and the docs"))).toMatchObject({ id: item.id, pr: 7, node: "triage" });
  });

  it("answers the existing item for an origin it already made", () => {
    const h = harness();
    const first = add(h, { origin: "base-ci:abc" });
    const again = h.ledger.add({ projectId: "p1", title: "other", request: "other", origin: "base-ci:abc" });
    expect(again).toMatchObject({ allowed: true, value: { id: first.id, title: "login bug" } });
    expect(h.ledger.list()).toHaveLength(1);
  });

  it("takes a wait until any future time, with or without a note", () => {
    const h = harness();
    const item = add(h);
    const step = openStep(h, item.id);
    expect(h.ledger.wait(step, "2026-12-29T00:00:00.000Z", "a build")).toMatchObject({ allowed: false, reasonCode: "INVALID_ARGUMENT" });
    expect(value(h.ledger.wait(step, "2027-06-01T00:00:00.000Z")).open).toMatchObject({ againAt: "2027-06-01T00:00:00.000Z", note: null });
    expect(h.ledger.wait(step, "soon", "a build")).toMatchObject({ allowed: false, reasonCode: "INVALID_ARGUMENT" });
    expect(value(h.ledger.wait(step, "2027-01-13T00:00:00.000Z", "the external build")).open).toMatchObject({
      againAt: "2027-01-13T00:00:00.000Z",
      note: "the external build",
    });
    value(h.ledger.done(step, "one"));
    expect(h.ledger.wait(step, "2027-01-02T00:00:00.000Z", "x")).toMatchObject({ allowed: false, message: "w1.1 is not open; the open step is w1.2" });
  });
});

describe("a split through the ledger (§13.5)", () => {
  it("opens parts whose paths overlap together, and one written to come after another when that one is done", () => {
    const h = harness();
    const { children: [a, b, c] } = split(h, [part("A", ["src/a"]), part("B", ["src/a/x.ts"]), part("C", ["src/a"], ["A"])]);
    expect(h.ledger.get(b!)).toMatchObject({ open: { node: "build" }, waitsFor: [] });
    expect(h.ledger.get(c!)).toMatchObject({ state: "open", open: null, waitsFor: [a] });
    value(merge(h, a!, 11));
    expect(h.ledger.get(c!)).toMatchObject({ open: { node: "build" }, waitsFor: [] });
  });

  it("splits a part again: the top item ends after all of them, and tells the owner once, with every PR below it", () => {
    const h = harness();
    const { parent, children: [a, b] } = split(h, [part("A", ["a"]), part("B", ["b"])]);
    value(h.ledger.done(openStep(h, a!), "rethink"));
    value(h.ledger.done(openStep(h, a!), "many", { set: { parts: [part("A1", ["a/1"]), part("A2", ["a/2"])] } }));
    const [a1, a2] = h.ledger.list().filter((item) => item.title === "A1" || item.title === "A2").map((item) => item.id);
    value(merge(h, a1!, 21));
    value(merge(h, a2!, 22));
    expect(h.ledger.get(a!)).toMatchObject({ state: "done" });
    expect(h.ledger.get(parent)).toMatchObject({ state: "open", node: "parts" });
    value(merge(h, b!, 23));
    expect(h.ledger.get(parent)).toMatchObject({ state: "done" });
    const told = h.ledger.pendingEffects();
    expect(told.map((effect) => effect.kind)).toEqual(["tell_done"]);
    const text = JSON.stringify(told[0]);
    for (const pr of [21, 22, 23]) expect(text).toContain(String(pr));
  });

  it("keeps a written after that orders overlapping parts the other way, so neither waits for the other for ever", () => {
    const h = harness();
    const { children: [c, d] } = split(h, [part("C", ["src/c/"], ["D"]), part("D", ["src/c"])]);
    expect(h.ledger.get(d!)!.open).not.toBeNull();
    expect(h.ledger.get(c!)).toMatchObject({ open: null, waitsFor: [d] });
    value(merge(h, d!, 21));
    expect(h.ledger.get(c!)!.open).not.toBeNull();
  });

  it("sends the parent to plan at once when a child is dropped, dropping the rest and what waits for it", () => {
    const h = harness();
    const { parent, children: [a, b, c] } = split(h, [part("A", ["a"]), part("B", ["a"]), part("C", ["c"])]);
    value(h.ledger.drop(a!, "needs a different plan"));
    expect(h.ledger.get(parent)).toMatchObject({ node: "plan", open: { node: "plan" } });
    expect([a, b, c].map((id) => h.ledger.get(id!)!.state)).toEqual(["dropped", "dropped", "dropped"]);
    expect(steps(h, parent).at(-2)).toMatchObject({ node: "parts", outcome: "any_dropped" });
    expect(effects(h)).toEqual([]);
  });

  it("drops the children that are left when the parent is dropped", () => {
    const h = harness();
    const { parent, children } = split(h, [part("A", ["a"]), part("B", ["a"])]);
    value(h.ledger.drop(parent, "not needed"));
    expect(children.map((id) => h.ledger.get(id)!.state)).toEqual(["dropped", "dropped"]);
    expectOneOpenStepEach(h.db);
  });
});

describe("effects", () => {
  const answered = (h: Harness): WorkItem => {
    const item = add(h);
    return value(h.ledger.done(openStep(h, item.id), "answered", { set: { answer: "Already fixed in v2." } }));
  };

  it("are written in the transition's transaction", () => {
    const h = harness();
    const item = add(h);
    for (let n = 1; ; n += 1) {
      h.failAt(n);
      try {
        h.ledger.done(openStep(h, item.id), "answered", { set: { answer: "Already fixed in v2." } });
      } catch {
        expect(effects(h)).toEqual([]);
        expect(h.ledger.get(item.id)!.state).toBe("open");
        continue;
      }
      break;
    }
    h.failAt(null);
    expect(h.ledger.get(item.id)).toMatchObject({ state: "done", evidence: "answer:Already fixed in v2." });
    expect(effects(h)).toMatchObject([{ step_id: "w1.1", kind: "tell_done", state: "pending" }]);
  });

  it("stay pending across a reopen until they are started and finished", () => {
    const path = join(tempDir("acp-ledger-reopen-"), "state.sqlite");
    const h = harness(path);
    answered(h);
    h.db.close();
    const reopened = harness(path, { seeded: false });
    const [effect] = reopened.ledger.pendingEffects();
    expect(effect).toMatchObject({ stepId: "w1.1", itemId: 1, kind: "tell_done", state: "pending", input: { item: "w1" } });
    value(reopened.ledger.startEffect(effect!.id));
    expect(reopened.ledger.startEffect(effect!.id)).toMatchObject({ allowed: false, message: `effect ${effect!.id} is started, not pending` });
    reopened.db.close();
    const again = harness(path, { seeded: false });
    expect(again.ledger.pendingEffects()).toMatchObject([{ id: effect!.id, state: "started" }]);
    value(again.ledger.finishEffect(effect!.id));
    expect(again.ledger.pendingEffects()).toEqual([]);
    again.db.close();
  });

  it("still pending for an item are cancelled by a move, an edit or a drop, but not its own tell_dropped", () => {
    for (const change of [
      (h: Harness, id: number) => h.ledger.move(openStep(h, id), "plan", "split it"),
      (h: Harness, id: number) => h.ledger.edit(id, "something else"),
      (h: Harness, id: number) => h.ledger.drop(id, "not needed"),
    ]) {
      const h = harness();
      const item = add(h);
      // A kind a later step of the engine writes (§11): one a holder's move makes pointless.
      h.db.run("INSERT INTO work_effects (step_id, kind, input_json, at) VALUES ('w1.1', 'run', '{}', ?)", [NOW]);
      value(change(h, item.id));
      const rows = effects(h);
      expect(rows.find((row) => row.kind === "run")?.state).toBe("cancelled");
      expect(rows.filter((row) => row.kind === "tell_dropped").map((row) => row.state)).toEqual(h.ledger.get(item.id)!.state === "dropped" ? ["pending"] : []);
    }
  });
});

describe("what the review of #1637 asked for", () => {
  const projectFlows = (h: Harness) => join(h.checkout, ".agent-control-plane", "flows");
  const audits = (h: Harness, kind: string) =>
    h.db.all<{ evidence_json: string }>("SELECT evidence_json FROM audit_events WHERE kind = ? ORDER BY event_id", [kind]).map((row) => JSON.parse(row.evidence_json) as unknown);

  it("records every drop with its reason, a waiting child's and a cascaded one's included (L2)", () => {
    const h = harness();
    const { parent, children: [a, b] } = split(h, [part("A", ["x"]), part("B", ["x"], ["A"])]);
    expect(h.ledger.get(b!)).toMatchObject({ open: null, waitsFor: [a] });
    value(h.ledger.drop(b!, "B is not needed"));
    expect(audits(h, "WORK_DROPPED")).toEqual([
      { item: `w${b}`, step: null, reason: "B is not needed" },
      { item: `w${a}`, step: `w${a}.1`, reason: `its parent w${parent} no longer waits for it` },
    ]);
  });

  it("tells the merged PRs of every split with the item's end, as a drop does (L1, L6)", () => {
    const h = harness();
    const { parent, children: [a, b] } = split(h, [part("A", ["a"]), part("B", ["b"])]);
    value(merge(h, a!, 21));
    value(h.ledger.drop(b!, "too big, split it"));
    value(h.ledger.done(openStep(h, parent), "many", { set: { parts: [part("B1", ["b1"]), part("B2", ["b2"])] } }));
    const again = h.ledger.list().filter((item) => item.splitStep === `w${parent}.5`).map((item) => item.id);
    value(merge(h, again[0]!, 24));
    value(merge(h, again[1]!, 25));
    expect(h.ledger.get(parent)!.state).toBe("done");
    expect(effects(h).filter((row) => row.kind === "tell_done").map((row) => JSON.parse(row.input_json) as unknown)).toEqual([
      { item: `w${parent}`, evidence: `children:w${again[0]},w${again[1]}`, merged: [21, 24, 25] },
    ]);
  });

  it("gives the item an edited request becomes the original's due time (L3)", () => {
    const h = harness();
    const item = atCi(h);
    h.db.run("UPDATE work_items SET due_at = ? WHERE id = ?", ["2027-01-05T00:00:00.000Z", item.id]);
    value(h.ledger.edit(item.id, "fix the logout bug too"));
    value(merge(h, item.id, 7));
    const made = h.ledger.list().find((one) => one.origin?.startsWith("edited:"));
    expect(made).toMatchObject({ request: "fix the logout bug too", dueAt: "2027-01-05T00:00:00.000Z" });
  });

  it("says once that a project's flow does not parse also when no good one was ever read, as after a restart (L5)", () => {
    const h = harness();
    const item = add(h);
    mkdirSync(projectFlows(h), { recursive: true });
    writeFileSync(join(projectFlows(h), "code.yaml"), "flow: code\nstart: [");
    const restarted = h.restarted();
    expect(restarted.done(openStep(h, item.id), "one")).toMatchObject({ allowed: false, reasonCode: "NOT_FOUND" });
    expect(restarted.done(openStep(h, item.id), "one")).toMatchObject({ allowed: false, reasonCode: "NOT_FOUND" });
    expect(h.problems).toHaveLength(1);
    expect(h.problems[0]).toContain(join(projectFlows(h), "code.yaml"));
    expect(h.problems[0]).toContain("unavailable");
  });
});

describe("a pull request belongs to one item", () => {
  it("refuses the same PR on a second item with the first item's number, and lets another repository use the number", () => {
    const h = harness();
    const first = atBuild(h).id;
    value(h.ledger.done(openStep(h, first), "ok", { set: { pr: 7 } }));
    const second = atBuild(h).id;
    for (const attempt of [
      () => h.ledger.observePr(second, { pr: 7, head: "x1", draft: false, verdict: "pending" }),
      () => h.ledger.done(openStep(h, second), "ok", { set: { pr: 7 } }),
      () => h.ledger.add({ projectId: "p1", title: "adopt", request: "adopt", at: "ci", pr: 7 }),
    ]) {
      const before = snapshot(h.db, WORK_TABLES);
      expect(attempt()).toMatchObject({ allowed: false, reasonCode: "CONFLICT", message: `PR 7 is already w${first}'s; one PR belongs to one item` });
      expect(snapshot(h.db, WORK_TABLES)).toBe(before);
    }
    const elsewhere = value(h.ledger.add({ projectId: "p2", title: "two", request: "two", at: "ci", pr: 7 }));
    expect(elsewhere).toMatchObject({ repositoryId: "r2", pr: 7 });
    expect(h.ledger.itemForPr("r1", 7)?.id).toBe(first);
    expect(h.ledger.itemForPr("r2", 7)?.id).toBe(elsewhere.id);
  });

  it("goes with the work when its item was dropped and another goes on with it", () => {
    const h = harness();
    const dropped = atCi(h).id;
    value(h.ledger.drop(dropped, "planned again"));
    expect(h.ledger.itemForPr("r1", 7)?.id).toBe(dropped);
    const next = atBuild(h).id;
    value(h.ledger.done(openStep(h, next), "ok", { set: { pr: 7 } }));
    expect(h.ledger.get(next)).toMatchObject({ node: "ci", pr: 7 });
    expect(h.ledger.get(dropped)).toMatchObject({ state: "dropped", pr: null });
    value(h.ledger.drop(next, "again"));
    expect(add(h, { at: "ci", pr: 7 })).toMatchObject({ node: "ci", pr: 7 });
  });
});

describe("flow files", () => {
  const override = (h: Harness) => join(h.checkout, ".agent-control-plane", "flows");

  it("use the project's own flow and briefs over the default ones, a brief at a time", () => {
    const h = harness();
    const before = add(h);
    mkdirSync(join(override(h), "briefs"), { recursive: true });
    writeFileSync(join(override(h), "code.yaml"), `# this project's own\n${CODE_FLOW}`);
    writeFileSync(join(override(h), "briefs", "triage.md"), "Triage it our way.\n");
    const after = add(h);
    expect(after.open!.harness).not.toBe(before.open!.harness);
    const lookup = new FlowSource({ db: h.db }).flowFor("p1", "code");
    if (!lookup.ok) throw new Error(lookup.problem);
    expect(lookup.brief("triage")?.path).toBe(join(override(h), "briefs", "triage.md"));
    expect(lookup.brief("build")?.path).toMatch(/flows\/briefs\/build\.md$/);
    expect(lookup.brief("build")?.path.startsWith(h.checkout)).toBe(false);
    expect(lookup.brief("ci")).toBeNull();
  });

  it("keep the last good file when one stops parsing, say so once, and refuse transitions with nothing lost when there is none", () => {
    const h = harness();
    mkdirSync(override(h), { recursive: true });
    writeFileSync(join(override(h), "code.yaml"), CODE_FLOW);
    const item = add(h);
    writeFileSync(join(override(h), "code.yaml"), "flow: code\nnodes: [this is not a flow\n");
    value(h.ledger.done(openStep(h, item.id), "one"));
    value(h.ledger.observePr(item.id, { pr: 7, head: "h1", draft: false, verdict: "pending" }));
    expect(h.problems).toHaveLength(1);
    expect(h.problems[0]).toContain("code.yaml");

    const restarted = h.restarted();
    const before = snapshot(h.db);
    const refused = restarted.observePr(item.id, { pr: 7, head: "h1", draft: false, verdict: "pass" });
    expect(refused).toMatchObject({ allowed: false, reasonCode: "NOT_FOUND" });
    expect(!refused.allowed && refused.message).toContain("flow code is unavailable");
    expect(snapshot(h.db)).toBe(before);
    writeFileSync(join(override(h), "code.yaml"), `${CODE_FLOW}\n`);
    expect(value(restarted.observePr(item.id, { pr: 7, head: "h1", draft: false, verdict: "pass" })).node).toBe("merge");
  });
});

describe("schema v63", () => {
  const stateDir = (): string => {
    const dir = join(tempDir("acp-ledger-v63-"), "state");
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o700);
    return dir;
  };

  const shape = (path: string) => {
    const raw = new Database(path, { readonly: true, fileMustExist: true });
    try {
      const objects = raw.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all() as { type: string; name: string }[];
      const columns = objects.filter((object) => object.type === "table").map((table) => [table.name, raw.pragma(`table_info("${table.name}")`)]);
      return { objects, columns };
    } finally {
      raw.close();
    }
  };

  const rows = (path: string, except: string[]) => {
    const raw = new Database(path, { readonly: true, fileMustExist: true });
    try {
      const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[])
        .map((table) => table.name).filter((name) => !except.includes(name));
      return Object.fromEntries(tables.map((name) => [name, raw.prepare(`SELECT * FROM "${name}"`).all()]));
    } finally {
      raw.close();
    }
  };

  it("migrates a v62 database to the objects and columns of a fresh v63 one, leaving every row it had", () => {
    expect(SCHEMA_VERSION).toBe(63);
    const freshPath = join(stateDir(), "state.sqlite");
    new Db(freshPath).close();

    const path = join(stateDir(), "state.sqlite");
    const db = new Db(path);
    seed(db, tempDir("acp-ledger-v63-checkout-"));
    db.run("INSERT INTO audit_events (at, kind, evidence_json) VALUES (?, 'FIXTURE', '{}')", [NOW]);
    // A resident project registered at its worker clone, and one whose worker clone has no provisioning to go back by.
    db.run("INSERT INTO runs (run_id, kind, execution_mode, priority, state, goal, contract_digest, created_at) VALUES ('run_resident', 'PROJECT_BOOTSTRAP', 'STANDARD', 'NORMAL', 'COMPLETED', 'g', 'sha256:x', ?)", [NOW]);
    for (const project of ["resident", "unprovisioned"]) {
      db.run("INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)", [project, project, NOW]);
      db.run("INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES (?, ?, ?, ?, 'primary', ?)",
        [`repo_${project}`, `github:acme/${project}`, `/home/projects/.acp-worker-checkouts/repo_${project}`, project, NOW]);
    }
    db.run(`INSERT INTO resident_project_provisioning (run_id, project_id, binding_json, allocation_json, confirmation_json, status, updated_at)
      VALUES ('run_resident', 'resident', '{}', '{"clonePath":"/home/projects/resident"}', '{}', 'COMPLETE', ?)`, [NOW]);
    db.close();
    // Take the file back to v62: without the tables v63 adds, with a v62 receipt in place of the v63 one.
    const raw = new Database(path);
    const guards = raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'schema_migrations'").all() as { sql: string }[];
    const workTables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'work\\_%' ESCAPE '\\' OR name IN ('cto_handovers', 'cto_questions'))").all() as { name: string }[])
      .map((table) => table.name);
    raw.pragma("foreign_keys = OFF");
    raw.exec(`
      DROP INDEX work_steps_one_open;
      ${workTables.map((name) => `DROP TABLE ${name};`).join(" ")}
      DROP TRIGGER schema_migrations_insert_authority; DROP TRIGGER schema_migrations_no_delete; DROP TRIGGER schema_migrations_immutable;
      DELETE FROM schema_migrations WHERE version = 63;
      INSERT INTO schema_migrations (version, migration_id, checksum, applied_at)
        VALUES (62, 'bootstrap-v62', 'sha256:${"0".repeat(64)}', '${NOW}');
    `);
    for (const guard of guards) raw.exec(guard.sql);
    raw.pragma("user_version = 62");
    raw.close();
    const v62 = rows(path, ["schema_migrations"]);
    expect(Object.keys(v62).filter((name) => name.startsWith("work_") || name === "cto_handovers")).toEqual([]);

    approveMigration(path, "flow-ledger test");
    const migrated = new Db(path);
    expect(Number(migrated.raw.pragma("user_version", { simple: true }))).toBe(63);
    expect(migrated.all("SELECT version, migration_id FROM schema_migrations ORDER BY version")).toEqual([
      { version: 62, migration_id: "bootstrap-v62" },
      { version: 63, migration_id: "v63-flow-ledger" },
    ]);
    migrated.close();

    expect(shape(path)).toEqual(shape(freshPath));
    const after = rows(path, ["schema_migrations"]);
    // The one row that changes: the resident project's repository is at the CTO's own clone again.
    const repositories = v62["repositories"] as { repository_id: string; checkout_path: string }[];
    v62["repositories"] = repositories.map((row) => (row.repository_id === "repo_resident" ? { ...row, checkout_path: "/home/projects/resident" } : row));
    expect(Object.fromEntries(Object.entries(after).filter(([name]) => !workTables.includes(name)))).toEqual(v62);
    expect(workTables.map((name) => after[name])).toEqual(workTables.map(() => []));
  });
});
