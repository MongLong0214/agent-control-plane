import { spawn } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { ExamRun } from "../../src/exam/run.ts";
import { examWorld, requestOf } from "../helpers/exam-world.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

const until = async (what: () => boolean, ms = 30_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

/**
 * An exam killed in the middle and started again: what finished stays finished, the model run that was still going when it
 * died is waited for rather than started again, and every run reaches the model exactly once.
 */
describe("an exam stopped and started again", () => {
  it("runs nothing twice", async () => {
    const world = examWorld([
      { id: "a", file: "a.mjs", split: "held_out" },
      { id: "b", file: "b.mjs", split: "held_out" },
      { id: "c", file: "c.mjs", split: "practice" },
    ]);
    await world.check();
    const go = join(world.root, "go");
    world.setScript({
      rules: ["a.mjs", "b.mjs", "c.mjs"].map((file) => ({ file, when: [], request: requestOf(file) })),
      wait: { request: requestOf("b.mjs"), until: go },
    });
    const config = join(world.root, "runner.json");
    writeFileSync(config, JSON.stringify({
      stateDir: world.stateDir, casesDir: world.casesDir, flowsDir: world.flowsDir, repo: world.repo, fake: world.choice.command, times: 1, parallel: 2,
    }));
    const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "tests/helpers/exam-runner.ts"), config], {
      cwd: ROOT, env: process.env, stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const unitsOf = (): string[] => {
      const exam = join(world.stateDir, "exam");
      if (!existsSync(exam)) return [];
      return readdirSync(exam).flatMap((run) => ["a", "b", "c"].filter((id) => existsSync(join(exam, run, "units", id, "present-1.json"))));
    };
    // b's model run is waiting; one other case has finished: kill the exam there, as a crash would.
    await until(() => world.callsMade().some((call) => call.prompt.includes(requestOf("b.mjs"))) && unitsOf().length >= 1);
    child.kill("SIGKILL");
    await exited;
    expect(unitsOf()).not.toContain("b");
    const callsBefore = world.callsMade().length;

    // The waiting model run is still alive in its own process group; let it finish while the exam is down.
    writeFileSync(go, "");
    const report = await new ExamRun(world.options()).run();

    expect(report.verdict).toMatchObject({ present: { held_out: 2, practice: 1 } });
    const prompts = world.callsMade().map((call) => ["a.mjs", "b.mjs", "c.mjs"].find((file) => call.prompt.includes(requestOf(file))));
    expect(prompts.sort()).toEqual(["a.mjs", "b.mjs", "c.mjs"]);
    expect(world.callsMade().length).toBeGreaterThanOrEqual(callsBefore);
  });
});
