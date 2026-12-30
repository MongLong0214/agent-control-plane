import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { EffectRunner } from "../../src/flow/effects/runner.ts";
import { tellCtoHandler } from "../../src/flow/effects/tell-cto.ts";
import { WorkRuns, workRunsDir, type RunRecord } from "../../src/flow/work-runs.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { HOUR, flowWorld, value, type FlowWorld } from "../helpers/flow-world.ts";

afterAll(cleanupTempDirs);

/**
 * The engine's own steps beside quiet steps and `work run` (packet E1 join): an `ask` waits for the owner and is never asked
 * about; a review, run or merge is asked about only while its effect keeps failing, with the reason; and a `run` node's end is
 * told by the step that follows, not a second time by the `work run` folder.
 */

const asks = (w: FlowWorld) => w.rows("work-ask:");

const flows = (w: FlowWorld): void => {
  const checkout = w.db.get<{ checkout_path: string }>("SELECT checkout_path FROM repositories WHERE repository_id = 'r1'")!.checkout_path;
  const dir = join(checkout, ".agent-control-plane", "flows");
  mkdirSync(join(dir, "briefs"), { recursive: true });
  writeFileSync(join(dir, "briefs", "make.md"), "목표\nmake it\n");
  writeFileSync(join(dir, "look.yaml"), [
    "flow: look",
    "start: make",
    "nodes:",
    "  make: { kind: task, to: cto, brief: briefs/make.md, in: [request], maybe: [answer, run_log], sets: [draft_file, answer], next: { ok: look, run: go }, max: 3, over: ceo }",
    "  look: { kind: ask, send: draft_file, sets: [approved_file], next: { good: done, change: make } }",
    "  go:   { kind: run, with: [\"true\"], in: [], next: { ok: done, fail: make } }",
    "  done: { kind: end, evidence: answer }",
    "",
  ].join("\n"));
};

describe("the engine's steps and quiet steps", () => {
  it("never asks about a question the owner has not answered: only its due time speaks up", async () => {
    const w = await flowWorld();
    flows(w);
    const item = value(w.ledger.add({ projectId: "p1", title: "the cover", request: "make the cover", flow: "look" }));
    value(w.ledger.done(item.open!.id, "ok", { set: { draft_file: "a text", answer: "x" } }));
    expect(w.item(item.id).open).toMatchObject({ node: "look", roleKey: "OWNER" });
    w.clock.advance(5 * HOUR);
    expect(w.stall.pass()).toEqual({ asked: [], ceo: [], owner: [] });
    expect(asks(w)).toEqual([]);
  });

  it("asks about a merge only while its effect keeps failing, and says why", async () => {
    const w = await flowWorld();
    const item = w.atBuild();
    value(w.ledger.done(w.item(item.id).open!.id, "ok", { set: { pr: 7 } }));
    value(w.ledger.observePr(item.id, { pr: 7, head: "h1", draft: false, verdict: "pass" }));
    expect(w.item(item.id).open?.node).toBe("merge");
    w.clock.advance(2 * HOUR);
    expect(w.stall.pass().asked).toEqual([]);
    const effect = w.db.get<{ id: number }>("SELECT id FROM work_effects WHERE kind = 'merge'")!;
    w.ledger.noteEffectFailing(effect.id, "gh exited 1: HTTP 502");
    expect(w.stall.pass().asked).toHaveLength(1);
    expect(asks(w)[0]!.payload.text).toContain("This step cannot go on as it is: its merge keeps failing: gh exited 1: HTTP 502");
    // Going on again, it is not quiet: the next news would not be asked about.
    w.ledger.noteEffectFailing(effect.id, null);
    expect(w.db.get<{ failing: string | null }>("SELECT json_extract(input_json, '$.failing') AS failing FROM work_effects WHERE id = ?", [effect.id])?.failing).toBeNull();
  });

  it("tells a run node's end once, through the step that follows, and a work run's end to its holder", async () => {
    const w = await flowWorld();
    flows(w);
    const stateDir = tempDir("acp-runs-");
    const dir = workRunsDir(stateDir);
    mkdirSync(dir, { recursive: true });
    const record = (step: string, id: string): void => {
      const ended: RunRecord = {
        id, step, argv: ["true"], cwd: stateDir, pid: 999_999, pidStartedAt: null, startedAt: "2026-12-30T00:00:00.000Z",
        log: join(dir, `${id}.log`), exitCode: 0, signal: null, endedAt: "2026-12-30T00:00:01.000Z",
      };
      writeFileSync(join(dir, `${id}.json`), JSON.stringify(ended));
      writeFileSync(ended.log, "done\n");
    };
    const node = value(w.ledger.add({ projectId: "p1", title: "run it", request: "run it", flow: "look" }));
    value(w.ledger.done(node.open!.id, "run"));
    const runStep = w.item(node.id).open!.id;
    expect(w.item(node.id).open?.node).toBe("go");
    record(runStep, `${runStep}-1-aaaaaa`);
    const task = value(w.ledger.add({ projectId: "p1", title: "by hand", request: "run it by hand", flow: "look" }));
    record(task.open!.id, `${task.open!.id}-1-bbbbbb`);
    new WorkRuns({ stateDir, db: w.db, clock: w.clock, outbox: w.core.outbox, ledger: w.ledger }).scan();
    expect(w.rows("work-run:").map((row) => row.payload.workStep)).toEqual([task.open!.id]);
  });

  it("sends a passed review's opinions to the CTO once, as a notice that asks for nothing", async () => {
    const w = await flowWorld();
    const item = w.add();
    const step = item.open!.id;
    expect(w.ledger.tellCto(step, "p1", "- Name the constant: SESSION_TTL reads better")).toBe(true);
    // The review step closed before the notice went: a notice still goes.
    value(w.ledger.done(step, "one"));
    const runner = () => new EffectRunner({ ledger: w.ledger, handlers: { tell_cto: tellCtoHandler({ db: w.db, outbox: w.core.outbox }) }, onProblem: () => undefined });
    await runner().pass();
    await runner().pass();
    const notices = w.db.all<{ kind: string; payload_json: string }>("SELECT kind, payload_json FROM outbox WHERE kind = 'CTO_NOTICE'");
    expect(notices).toHaveLength(1);
    expect(JSON.parse(notices[0]!.payload_json)).toMatchObject({ project: "p1", pulls: [], text: expect.stringContaining("SESSION_TTL reads better") });
    expect(w.db.get<{ state: string }>("SELECT state FROM work_effects WHERE kind = 'tell_cto'")?.state).toBe("done");
  });
});
