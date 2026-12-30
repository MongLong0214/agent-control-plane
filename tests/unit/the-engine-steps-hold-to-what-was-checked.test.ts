import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { createEngineEffects } from "../../src/flow/effects/engine-effects.ts";
import { GhEngineGitHub } from "../../src/flow/effects/github.ts";
import type { ReviewRequest } from "../../src/flow/effects/review-step.ts";
import { NO_SETTINGS } from "../../src/flow/project-settings.ts";
import { WorkService } from "../../src/flow/work-service.ts";
import { startWorkRun } from "../../src/flow/work-runs.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { engineWorld, toMerge, value, type EngineWorld } from "../helpers/flow-engine-world.ts";
import { GREEN, flowWorld } from "../helpers/flow-world.ts";
import { fakeMergeExec, type MergeGitHub, type MergePull } from "../process/fake-gh-merge.ts";

/**
 * Packet W: what the reviewer of #1658 found in the engine's own steps, one test each, in its order. A review and a merge hold to
 * the head ci passed; only an ask sets an approval, and only once its question was sent; the copy approved is the one shown; only
 * the engine's own run counts; a path moved away counts as changed; high risk never sinks. Then what went to the wrong place.
 */

// The run supervisor starts itself with this process's flags; from the sources it needs the TypeScript loader the daemon runs with.
const LOADER = ["--import", import.meta.resolve("tsx")];
beforeAll(() => {
  process.execArgv.push(...LOADER);
});
afterAll(() => {
  process.execArgv.splice(process.execArgv.length - LOADER.length, LOADER.length);
  cleanupTempDirs();
});

const pull = (more: Partial<MergePull> = {}): MergePull => ({
  number: 7, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefOid: "h1", headRefName: "topic", title: "Fix", body: "w1",
  createdAt: "2026-12-30T00:00:00Z", author: "owner", checks: GREEN, files: ["src/a.ts"], ...more,
});
const passing = async (r: ReviewRequest) =>
  ({ done: true as const, record: { step: r.step, head: r.head, base: r.base, patchId: r.head, ranReviewer: true, verdict: "pass" as const, findings: [] } });

const flowFile = (world: EngineWorld, name: string, text: string): void => {
  const dir = join(world.checkout, ".agent-control-plane", "flows");
  mkdirSync(join(dir, "briefs"), { recursive: true });
  writeFileSync(join(dir, "briefs", "make.md"), "목표\nmake it\n");
  writeFileSync(join(dir, `${name}.yaml`), text);
};

const COVER = `flow: cover
start: make
nodes:
  make: { kind: task, to: cto, brief: briefs/make.md, in: [request], maybe: [answer], next: { ok: check } }
  check: { kind: ask, send: request, sets: [approved_file], next: { good: publish, change: make } }
  publish: { kind: task, to: cto, brief: briefs/make.md, in: [approved_file], sets: [answer], next: { ok: done } }
  done: { kind: end, evidence: answer }
`;

const JOB = (withs: string, maybe = "") => `flow: job
start: go
nodes:
  go: { kind: run, with: [${withs}], in: [request],${maybe} next: { ok: success, fail: failure } }
  success: { kind: task, to: cto, brief: briefs/make.md, in: [request], sets: [answer], next: { ok: end } }
  failure: { kind: task, to: cto, brief: briefs/make.md, in: [request], sets: [answer], next: { ok: end } }
  end: { kind: end, evidence: answer }
`;

const until = async (check: () => boolean, pass: () => Promise<void>): Promise<void> => {
  for (let round = 0; round < 150 && !check(); round += 1) {
    await pass();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

describe("what was checked is what goes on", () => {
  it("1: does not review or merge a head pushed after ci passed; it goes back to ci", async () => {
    const w = engineWorld();
    const pr = pull({ headRefOid: "h2" });
    const runner = createEngineEffects({ ...w, settings: (id) => w.settings.forRepository(id), github: new GhEngineGitHub(fakeMergeExec({ viewer: "owner", repositories: { "acme/widget": [pr] }, runs: {} })), reviewer: passing });
    const item = toMerge(w, { risk: "high", head: "h1" });
    await runner.pass();
    await runner.pass();
    expect(pr.state).toBe("OPEN");
    expect(w.item(item.id).node).toBe("ci");
    expect(w.steps(item.id).find((step) => step.node === "review")).toMatchObject({ outcome: "moved", note: "h2 was pushed after h1 passed ci, so it goes through ci first" });
  });

  it("2: refuses an item added with what only an ask approves", () => {
    const w = engineWorld();
    flowFile(w, "cover", COVER);
    const added = w.ledger.add({ projectId: "p1", title: "Cover", request: "draft", flow: "cover", set: { approved_file: "unchecked" } });
    expect(added).toMatchObject({ allowed: false, reasonCode: "CONFLICT" });
    expect(!added.allowed && added.message).toBe("approved_file is set only by the ask check, to the copy the owner said good to; nothing else may set it");
    expect(w.ledger.list()).toEqual([]);
  });

  it("3: takes no answer before hermes said the question was sent, with or without --written, change too", async () => {
    const w = engineWorld();
    flowFile(w, "cover", COVER);
    const api = new WorkService({ ...w, delivery: { deliverOpenSteps: () => ({ enqueued: [], withdrawn: [] }) } });
    const open = () => value(w.ledger.done(value(w.ledger.add({ projectId: "p1", title: "Cover", request: "draft", flow: "cover" })).open!.id, "ok"));
    const a = open();
    expect(api.handle("work.done", { step: a.open!.id, outcome: "change", note: "Bigger" })).toMatchObject({ allowed: false, message: `${a.open!.id} was not sent yet: nothing answers a question that is not sent` });
    expect(api.handle("work.done", { step: a.open!.id, outcome: "good" }).allowed).toBe(false);
    value(w.ledger.drop(a.id));
    // While hermes sends it: an answer written then is not its answer.
    const b = open();
    const hermes = join(w.checkout, "hermes");
    const stamp = join(w.checkout, "written");
    writeFileSync(hermes, `#!/bin/sh\ndate -u +%Y-%m-%dT%H:%M:%SZ > "${stamp}"\nsleep 2\ncat >/dev/null\n`, { mode: 0o755 });
    const runner = createEngineEffects({ ...w, settings: (id) => w.settings.forRepository(id), hermesProgram: hermes });
    await until(() => w.ledger.askOf(b.open!.id)?.sentAt !== undefined, () => runner.pass());
    const during = readFileSync(stamp, "utf8").trim();
    expect(api.handle("work.answer", { outcome: "good", written: during }).allowed).toBe(false);
    expect(api.handle("work.done", { step: b.open!.id, outcome: "good", written: during }).allowed).toBe(false);
    expect(w.item(b.id).open?.id).toBe(b.open!.id);
    const after = new Date(Date.parse(w.ledger.askOf(b.open!.id)!.sentAt!) + 1_000).toISOString();
    expect(api.handle("work.answer", { outcome: "good", written: after }).allowed).toBe(true);
  }, 30_000);

  it("4: approves the very copy shown, even of a file named like one of the ask's own", async () => {
    const w = engineWorld();
    flowFile(w, "cover", COVER);
    const draft = join(w.checkout, "message.txt");
    writeFileSync(draft, "original text");
    const item = value(w.ledger.add({ projectId: "p1", title: "Cover", request: draft, flow: "cover" }));
    const ask = value(w.ledger.done(item.open!.id, "ok"));
    const runner = createEngineEffects({ ...w, settings: (id) => w.settings.forRepository(id), hermesProgram: "/usr/bin/true" });
    await until(() => w.ledger.askOf(ask.open!.id)?.sentAt !== undefined, () => runner.pass());
    const approved = value(w.ledger.done(ask.open!.id, "good"));
    expect(readFileSync(String(approved.vars["approved_file"]), "utf8")).toBe("original text");
  }, 30_000);

  it("5: counts only the run the engine started, not a command run by hand on the same step", async () => {
    const w = engineWorld();
    flowFile(w, "job", JOB("cat"));
    const item = value(w.ledger.add({ projectId: "p1", title: "Check", request: "input.txt", flow: "job" }));
    const step = item.open!.id;
    const marker = join(w.checkout, "by-hand");
    await startWorkRun({ stateDir: w.stateDir, socketPath: join(w.stateDir, "none.sock"), step, argv: ["touch", marker], cwd: w.checkout });
    await until(() => existsSync(marker), async () => undefined);
    const runner = createEngineEffects({ ...w, settings: (id) => w.settings.forRepository(id) });
    await until(() => w.item(item.id).node !== "go", () => runner.pass());
    // `cat input.txt` finds no such file: the flow's own run failed, whatever the run by hand did.
    expect(w.item(item.id).node).toBe("failure");
  }, 30_000);

  it("6: counts a path a pull request moves away from as changed, and has it reviewed", async () => {
    const w = engineWorld();
    const pr = pull({ files: ["archive/install.sh"], movedFrom: ["deploy/install.sh"] });
    const runner = createEngineEffects({ ...w, settings: (id) => w.settings.forRepository(id), github: new GhEngineGitHub(fakeMergeExec({ viewer: "owner", repositories: { "acme/widget": [pr] }, runs: {} })), reviewer: passing });
    const item = toMerge(w);
    await runner.pass();
    expect(pr.state).toBe("OPEN");
    expect(w.item(item.id).vars["risk"]).toBe("high");
  });

  it("7: keeps a high risk high when a later result says low", () => {
    const w = engineWorld();
    const item = value(w.ledger.add({ projectId: "p1", title: "Billing", request: "change rounding" }));
    const build = value(w.ledger.done(item.open!.id, "one", { set: { risk: "high" } }));
    value(w.ledger.done(build.open!.id, "ok", { set: { pr: 7, risk: "low" } }));
    expect(value(w.ledger.observePr(item.id, { pr: 7, head: "h1", draft: false, verdict: "pass" })).node).toBe("review");
  });
});

describe("what goes to the right place", () => {
  it("8: sends a pull request closed while it waits to be merged to triage", async () => {
    const w = await flowWorld();
    const build = w.atBuild();
    value(w.ledger.done(build.open!.id, "ok", { set: { pr: 7 } }));
    w.pull(7, { checks: GREEN });
    await w.pass();
    expect(w.item(build.id).node).toBe("merge");
    w.pull(7, { state: "CLOSED" });
    await w.pass();
    const runner = createEngineEffects({ ...w, settings: () => NO_SETTINGS, stateDir: tempDir(), github: new GhEngineGitHub(fakeMergeExec(w.gh as MergeGitHub)) });
    await runner.pass();
    expect(w.item(build.id).node).toBe("triage");
  });

  it("9: runs a command in the checkout of a repository that is not on GitHub", async () => {
    const w = engineWorld();
    flowFile(w, "job", JOB("cat"));
    w.db.run("UPDATE repositories SET identity = 'local:widget' WHERE repository_id = 'r1'");
    writeFileSync(join(w.checkout, "input.txt"), "project file");
    const item = value(w.ledger.add({ projectId: "p1", title: "Check", request: "input.txt", flow: "job" }));
    const runner = createEngineEffects({ ...w, settings: (id) => w.settings.forRepository(id) });
    await until(() => w.item(item.id).node !== "go", () => runner.pass());
    expect(w.item(item.id).node).toBe("success");
    expect(String(w.item(item.id).vars["run_log"])).toContain("project file");
  }, 30_000);

  it("10: names as writer the CTO who did the build, though another holds the role when the review starts", async () => {
    const w = await flowWorld();
    const build = value(w.ledger.done(w.add().open!.id, "one", { set: { risk: "high" } }));
    value(w.ledger.done(build.open!.id, "ok", { set: { pr: 7 } }));
    value(w.core.bindings.revoke(roleKeyFor(Role.PRIMARY_CTO, { projectId: "p1" }), "handover"));
    const { sessionId } = w.core.sessions.create({ provider: "gpt", model: "gpt-test", effort: "high" });
    value(w.core.sessions.transition(sessionId, SessionLifecycle.READY, "ready"));
    value(w.core.bindings.bind({ role: Role.PRIMARY_CTO, sessionId, projectId: "p1" }));
    w.pull(7, { checks: GREEN });
    await w.pass();
    let writer: string | undefined;
    const runner = createEngineEffects({ ...w, settings: () => NO_SETTINGS, stateDir: tempDir(), github: new GhEngineGitHub(fakeMergeExec(w.gh as MergeGitHub)),
      reviewer: async (r) => { writer = r.writer; return { done: false, why: "test" }; } });
    await runner.pass();
    expect(writer).toBe("claude");
  });

  it("11: does not take a task's own value named review for an earlier review", async () => {
    const w = await flowWorld();
    const build = value(w.ledger.done(w.add().open!.id, "one", { set: { risk: "high" } }));
    value(w.ledger.done(build.open!.id, "ok", { set: { pr: 7, review: "please check rounding" } }));
    w.pull(7, { checks: GREEN });
    await w.pass();
    let previous: unknown;
    const runner = createEngineEffects({ ...w, settings: () => NO_SETTINGS, stateDir: tempDir(), github: new GhEngineGitHub(fakeMergeExec(w.gh as MergeGitHub)),
      reviewer: async (r) => { previous = r.previous; return { done: false, why: "test" }; } });
    await runner.pass();
    expect(previous).toEqual([]);
  });

  it("12: hands a run the values of its maybe that are there, after those of in", async () => {
    const w = engineWorld();
    flowFile(w, "job", JOB("echo", " maybe: [suffix],"));
    const item = value(w.ledger.add({ projectId: "p1", title: "Check", request: "input.txt", flow: "job", set: { suffix: "EXTRA" } }));
    const runner = createEngineEffects({ ...w, settings: (id) => w.settings.forRepository(id) });
    await until(() => w.item(item.id).node !== "go", () => runner.pass());
    expect(w.item(item.id).node).toBe("success");
    expect(String(w.item(item.id).vars["run_log"])).toMatch(/input\.txt EXTRA/u);
  }, 30_000);
});
