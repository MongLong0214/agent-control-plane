import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Role, SessionLifecycle } from "../../src/domain/types.ts";
import { createEngineEffects } from "../../src/flow/effects/engine-effects.ts";
import { GhEngineGitHub } from "../../src/flow/effects/github.ts";
import type { ReviewRequest } from "../../src/flow/effects/review-step.ts";
import { NO_SETTINGS } from "../../src/flow/project-settings.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { engineWorld, value } from "../helpers/flow-engine-world.ts";
import { GREEN, HOUR, flowWorld } from "../helpers/flow-world.ts";

/**
 * Packet W2: the second round of the reviewer of the engine's own steps. A pull request closed at a review goes where the ci it
 * passed sends it; the writer is the session that ran the role when the build ended, a runtime move included; a review that
 * cannot go back to ci keeps going and says why; and a run is not handed a `diff` that has no value.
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

const passing = async (r: ReviewRequest) =>
  ({ done: true as const, record: { step: r.step, head: r.head, base: r.base, patchId: r.head, ranReviewer: true, verdict: "pass" as const, findings: [] } });

describe("what really happened", () => {
  it("1: sends a pull request closed at a review where the ci it passed sends a closed one, not where the file's first does", () => {
    const w = engineWorld();
    const dir = join(w.checkout, ".agent-control-plane", "flows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "release.yaml"), `flow: release
start: build
nodes:
  build: { kind: task, to: cto, brief: briefs/build.md, in: [request], sets: [pr, answer], next: { quick: quick, release: ci }, max: 3, over: ceo }
  quick: { kind: wait, for: github.checks, in: [pr], next: { pass: merge, fail: build, conflict: build, closed: cancelled } }
  ci: { kind: wait, for: github.checks, in: [pr], next: { pass: review, fail: build, conflict: build, closed: build } }
  review: { kind: review, in: [request, diff], next: { pass: merge, fail: build } }
  merge: { kind: merge, in: [pr], next: { merged: end, moved: ci, conflict: build }, max: 3, over: ceo }
  cancelled: { kind: end, evidence: answer }
  end: { kind: end, evidence: merged_pr }
`);
    const item = value(w.ledger.add({ projectId: "p1", flow: "release", title: "Release", request: "ship" }));
    expect(value(w.ledger.done(item.open!.id, "release", { set: { pr: 7, answer: "Preview cancelled" } })).node).toBe("ci");
    expect(value(w.ledger.observePr(item.id, { pr: 7, head: "h1", draft: false, verdict: "pass" })).node).toBe("review");
    expect(value(w.ledger.observePr(item.id, { pr: 7, head: "h1", draft: false, verdict: "closed" }))).toMatchObject({ state: "open", node: "build" });
  });

  it("2: names as writer the provider a runtime move put in before the build ended", async () => {
    const w = await flowWorld();
    w.clock.advance(1_000);
    const { sessionId } = w.core.sessions.create({ provider: "gpt", model: "gpt-test", effort: "high" });
    value(w.core.sessions.transition(sessionId, SessionLifecycle.READY, "ready"));
    value(w.core.bindings.switchTo({ role: Role.PRIMARY_CTO, projectId: "p1", sessionId, conversation: "SURVIVED", reason: "failover" }));
    w.clock.advance(1_000);
    const build = value(w.ledger.done(w.add().open!.id, "one", { set: { risk: "high" } }));
    value(w.ledger.done(build.open!.id, "ok", { set: { pr: 7 } }));
    w.pull(7, { checks: GREEN });
    await w.pass();
    const writers: string[] = [];
    await createEngineEffects({ ...w, settings: () => NO_SETTINGS, stateDir: tempDir(), github: new GhEngineGitHub(w.ghExec),
      reviewer: async (r) => { writers.push(r.writer); return passing(r); } }).pass();
    expect(writers).toEqual(["codex"]);
  });

  it("3: keeps a review that cannot go back to ci going, says why, and takes it back once it can", async () => {
    const w = await flowWorld();
    const item = value(w.ledger.add({ projectId: "p1", title: "Fix", request: "fix", set: { pr: 7, risk: "high" } }));
    const review = value(w.ledger.observePr(item.id, { pr: 7, head: "old", draft: false, verdict: "pass" }));
    expect(review.node).toBe("review");
    const dir = join(w.checkouts["r1"]!, ".agent-control-plane", "flows");
    mkdirSync(dir, { recursive: true });
    const install = (inputs: string): void => writeFileSync(join(dir, "code.yaml"), `flow: code
start: build
nodes:
  build: { kind: task, to: cto, brief: briefs/build.md, in: [request], sets: [pr, ticket], next: { ok: ci }, max: 3, over: ceo }
  ci: { kind: wait, for: github.checks, in: [${inputs}], next: { pass: review, fail: build, conflict: build, closed: build } }
  review: { kind: review, in: [request, diff], next: { pass: merge, fail: build } }
  merge: { kind: merge, in: [pr], next: { merged: end, moved: ci, conflict: build }, max: 3, over: ceo }
  end: { kind: end, evidence: merged_pr }
`);
    install("pr, ticket");
    w.pull(7, { checks: GREEN, headRefOid: "new" });
    const runner = () => createEngineEffects({ ...w, settings: () => NO_SETTINGS, stateDir: tempDir(), github: new GhEngineGitHub(w.ghExec), reviewer: passing });
    await runner().pass();
    expect(w.item(item.id).open?.id).toBe(review.open!.id);
    const effect = w.db.get<{ state: string; failing: string | null }>(
      "SELECT state, json_extract(input_json, '$.failing') AS failing FROM work_effects WHERE kind = 'review'",
    )!;
    expect(effect.state).toBe("started");
    expect(effect.failing).toContain(`${review.open!.id} cannot go back to ci: ci is missing ticket`);
    install("pr");
    await runner().pass();
    expect(w.item(item.id).node).toBe("ci");
  });

  it("4: leaves out a run's optional diff that has no value", async () => {
    const w = engineWorld();
    const dir = join(w.checkout, ".agent-control-plane", "flows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "report.yaml"), `flow: report
start: report
nodes:
  report: { kind: run, with: cat, in: [request], maybe: [diff], next: { ok: done, fail: ceo } }
  done: { kind: end, evidence: answer }
`);
    writeFileSync(join(w.checkout, "summary"), "Summary\n");
    const item = value(w.ledger.add({ projectId: "p1", flow: "report", title: "Report", request: "summary", pr: 7, set: { answer: "made" } }));
    const runner = createEngineEffects({ ...w, settings: () => NO_SETTINGS });
    for (let round = 0; round < 150 && w.item(item.id).node === "report"; round += 1) {
      await runner.pass();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const log = String(w.item(item.id).vars["run_log"]);
    expect(log).toMatch(/Summary/u);
    expect(log).not.toMatch(/^null$/mu);
  }, 30_000);

  it("5: names the writer the session that held the role when the build ended, not one moved in within the same millisecond", async () => {
    const w = await flowWorld();
    const { sessionId } = w.core.sessions.create({ provider: "gpt", model: "gpt-test", effort: "high" });
    value(w.core.sessions.transition(sessionId, SessionLifecycle.READY, "ready"));
    const build = value(w.ledger.done(w.add().open!.id, "one", { set: { risk: "high" } }));
    w.clock.advance(1_000);
    value(w.ledger.done(build.open!.id, "ok", { set: { pr: 7 } }));
    value(w.core.bindings.switchTo({ role: Role.PRIMARY_CTO, projectId: "p1", sessionId, conversation: "SURVIVED", reason: "failover" }));
    w.clock.advance(1_000);
    w.pull(7, { checks: GREEN });
    await w.pass();
    const writers: string[] = [];
    await createEngineEffects({ ...w, settings: () => NO_SETTINGS, stateDir: tempDir(), github: new GhEngineGitHub(w.ghExec),
      reviewer: async (r) => { writers.push(r.writer); return passing(r); } }).pass();
    expect(writers).toEqual(["claude"]);
  });

  it("6: tells the CTO the flow file's own error when a review cannot go back to ci because the flow cannot be read", async () => {
    const w = await flowWorld();
    const item = value(w.ledger.add({ projectId: "p1", title: "Fix", request: "fix", set: { pr: 7, risk: "high" } }));
    expect(value(w.ledger.observePr(item.id, { pr: 7, head: "old", draft: false, verdict: "pass" })).node).toBe("review");
    const dir = join(w.checkouts["r1"]!, ".agent-control-plane", "flows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "code.yaml"), "flow: code\nnodes: [\n");
    // After a restart no good copy of the flow is left to fall back on.
    const restarted = w.make();
    w.pull(7, { checks: GREEN, headRefOid: "new" });
    await createEngineEffects({ db: w.db, ledger: restarted.ledger, stateDir: tempDir(), settings: () => NO_SETTINGS,
      github: new GhEngineGitHub(w.ghExec), reviewer: passing }).pass();
    w.clock.advance(HOUR);
    restarted.stall.pass();
    const text = String(JSON.parse(w.rows("work-ask:")[0]!.payload_json).text);
    expect(text).toContain("code.yaml");
    expect(text).not.toContain("no ci wait");
  });

  it("7: opens a run whose optional input is named like an object member and has no value", () => {
    const w = engineWorld();
    const dir = join(w.checkout, ".agent-control-plane", "flows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "report.yaml"), `flow: report
start: report
nodes:
  report: { kind: run, with: echo, in: [request], maybe: [constructor, toString, __proto__], next: { ok: done, fail: ceo } }
  done: { kind: end, evidence: answer }
`);
    const item = value(w.ledger.add({ projectId: "p1", flow: "report", title: "Report", request: "summary" }));
    expect(item.open?.node).toBe("report");
    const input = JSON.parse(w.db.get<{ input_json: string }>("SELECT input_json FROM work_effects WHERE kind = 'run'")!.input_json) as { names: string[] };
    expect(input.names).toEqual(["request"]);
  });
});
