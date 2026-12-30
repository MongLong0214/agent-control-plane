import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { runHandler } from "../../src/flow/effects/run.ts";
import type { RunRecord } from "../../src/flow/work-runs.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { engineWorld, value, type EngineWorld } from "../helpers/flow-engine-world.ts";

/**
 * The `run` step (PRD §6.4, §6.6) over a real SQLite file and the real supervisor of `agentctl work run` (`work-runs.ts`), which
 * runs detached: it ends `ok` or `fail` by exit code with the end of the log, a daemon killed while it runs finds it again, and a
 * run whose supervisor was killed is run again.
 */

// The supervisor starts itself with this process's flags; from the sources it needs the TypeScript loader the daemon runs with.
const LOADER = ["--import", import.meta.resolve("tsx")];
beforeAll(() => {
  process.execArgv.push(...LOADER);
});
afterAll(() => {
  process.execArgv.splice(process.execArgv.length - LOADER.length, LOADER.length);
});

const pids: number[] = [];
afterEach(() => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
});
afterAll(cleanupTempDirs);

/** A flow of the test's own, in the repository's checkout: write a script, run it, and go back to write when it fails. */
const withFlow = (world: EngineWorld): void => {
  const dir = join(world.checkout, ".agent-control-plane", "flows");
  mkdirSync(join(dir, "briefs"), { recursive: true });
  writeFileSync(join(dir, "briefs", "write.md"), "목표\nwrite the script\n");
  writeFileSync(join(dir, "job.yaml"), [
    "flow: job",
    "start: write",
    "nodes:",
    "  write: { kind: task, to: cto, brief: briefs/write.md, in: [request], maybe: [run_log], sets: [script, answer], next: { ok: go }, max: 3, over: ceo }",
    `  go:    { kind: run, with: [${JSON.stringify(process.execPath)}], in: [script], next: { ok: done, fail: write } }`,
    "  done:  { kind: end, evidence: answer }",
    "",
  ].join("\n"));
};

const start = (world: EngineWorld, script: string): number => {
  withFlow(world);
  const path = join(world.stateDir, `script-${Date.now()}.cjs`);
  writeFileSync(path, script);
  const item = value(world.ledger.add({ projectId: "p1", title: "Run it", request: "run the script", flow: "job" }));
  value(world.ledger.done(item.open!.id, "ok", { set: { script: path, answer: "ran" } }));
  expect(world.item(item.id).node).toBe("go");
  return item.id;
};

const records = (world: EngineWorld): RunRecord[] => {
  const dir = join(world.stateDir, "work-runs");
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as RunRecord) : [];
};

const untilLeft = async (world: EngineWorld, id: number, pass: () => Promise<void>, timeoutMs = 30_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (world.item(id).node === "go") {
    if (Date.now() > deadline) throw new Error(`w${id} is still at go: ${JSON.stringify(records(world))} ${world.problems.join("; ")}`);
    await pass();
    for (const record of records(world)) if (!pids.includes(record.pid)) pids.push(record.pid);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

describe("the run step", () => {
  it("ends ok on exit code 0, with the end of the output and the whole log's path in run_log", { timeout: 60_000 }, async () => {
    const world = engineWorld();
    const id = start(world, "console.log('hello from the run'); console.log(process.cwd());");
    const runner = world.runner({ run: runHandler({ db: world.db, stateDir: world.stateDir }) });
    await untilLeft(world, id, () => runner.pass());
    expect(world.item(id)).toMatchObject({ state: "done", evidence: "answer:ran" });
    const go = world.steps(id).find((step) => step.node === "go")!;
    expect(go).toMatchObject({ outcome: "ok", note: "exit code 0" });
    const log = String(world.item(id).vars["run_log"]);
    expect(log).toContain("hello from the run");
    // It ran in the item's repository checkout.
    expect(log).toContain(world.checkout.replace(/^\/private/u, ""));
    expect(log).toMatch(/the whole log: .*work-runs\/w1\.2-.*\.log$/u);
    expect(records(world)).toHaveLength(1);
  });

  it("ends fail on another exit code and goes back with the log", { timeout: 60_000 }, async () => {
    const world = engineWorld();
    const id = start(world, "console.error('no such owner: acme'); process.exit(3);");
    const runner = world.runner({ run: runHandler({ db: world.db, stateDir: world.stateDir }) });
    await untilLeft(world, id, () => runner.pass());
    expect(world.item(id).node).toBe("write");
    expect(String(world.item(id).vars["run_log"])).toMatch(/^exit code 3\nno such owner: acme/u);
  });

  it("is found again by a daemon started after the one that started it was killed, and runs once", { timeout: 60_000 }, async () => {
    const world = engineWorld();
    const id = start(world, "setTimeout(() => console.log('slow and done'), 1500);");
    const first = world.runner({ run: runHandler({ db: world.db, stateDir: world.stateDir }) });
    await first.pass();
    expect(world.effects().find((effect) => effect.kind === "run")?.state).toBe("started");
    // The daemon is gone; the supervisor is not.
    world.restart();
    const second = world.runner({ run: runHandler({ db: world.db, stateDir: world.stateDir }) });
    await untilLeft(world, id, () => second.pass());
    expect(world.item(id).state).toBe("done");
    expect(records(world)).toHaveLength(1);
    expect(String(world.item(id).vars["run_log"])).toContain("slow and done");
  });

  it("runs again when its supervisor was killed, and says so on the step", { timeout: 60_000 }, async () => {
    const world = engineWorld();
    const marker = join(world.stateDir, "ran-once");
    const id = start(world, `
      const fs = require("node:fs");
      if (fs.existsSync(${JSON.stringify(marker)})) { console.log("second run"); } else { fs.writeFileSync(${JSON.stringify(marker)}, ""); setTimeout(() => {}, 20000); }
    `);
    const runner = world.runner({ run: runHandler({ db: world.db, stateDir: world.stateDir }) });
    for (let round = 0; round < 100 && !(records(world).length === 1 && existsSync(marker)); round += 1) {
      await runner.pass();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const first = records(world)[0]!;
    pids.push(first.pid);
    process.kill(first.pid, "SIGKILL");
    await untilLeft(world, id, () => runner.pass());
    expect(world.item(id).state).toBe("done");
    expect(records(world)).toHaveLength(2);
    expect(String(world.item(id).vars["run_log"])).toContain("second run");
    // A failure the engine tries again is kept on the effect and said in the log, not written on the step for the CEO.
    expect(world.db.all("SELECT 1 FROM audit_events WHERE kind = 'WORK_PROBLEM'")).toEqual([]);
    expect(world.problems).toContain(`run for w1.2 failed and is tried again: started 2 times: its supervisor ${first.pid} is gone without a result`);
  });
});
