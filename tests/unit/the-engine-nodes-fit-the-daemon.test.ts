import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { GhEngineGitHub } from "../../src/flow/effects/github.ts";
import { mergeHandler } from "../../src/flow/effects/merge.ts";
import { reviewHandler } from "../../src/flow/effects/review-step.ts";
import { EffectRunner } from "../../src/flow/effects/runner.ts";
import { runHandler } from "../../src/flow/effects/run.ts";
import type { GhExec } from "../../src/flow/github-state.ts";
import { projectEnv, projectPath } from "../../src/flow/project-path.ts";
import { cleanEnv } from "../../src/flow/review/git.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { engineWorld, toMerge, value, type EngineWorld } from "../helpers/flow-engine-world.ts";
import { HOUR, flowWorld } from "../helpers/flow-world.ts";
import { mergeAnswer, type MergeGitHub, type MergePull } from "../process/fake-gh-merge.ts";

/**
 * The engine's own steps as the daemon runs them (packet N, the final review of #1658): what they start finds the owner's
 * tools though the daemon's PATH is short; a stop does not wait for a review; a failure the engine tries again wakes nobody
 * at once and is the quiet rule's; a branch behind a strict base goes to sync; and a run started again says so.
 */

/** The PATH deploy/install-launchd.sh gives the daemon, node's directory aside. */
const DAEMON_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin";
// The supervisor starts itself with this process's flags; from the sources it needs the TypeScript loader the daemon runs with.
const LOADER = ["--import", import.meta.resolve("tsx")];
const saved = { PATH: process.env["PATH"], HOME: process.env["HOME"], CODEX: process.env["ACP_CODEX_BINARY"] };
beforeAll(() => {
  process.execArgv.push(...LOADER);
});
afterEach(() => {
  process.env["PATH"] = saved.PATH;
  process.env["HOME"] = saved.HOME;
  if (saved.CODEX === undefined) delete process.env["ACP_CODEX_BINARY"];
  else process.env["ACP_CODEX_BINARY"] = saved.CODEX;
});
afterAll(() => {
  process.execArgv.splice(process.execArgv.length - LOADER.length, LOADER.length);
  cleanupTempDirs();
});

const pull = (more: Partial<MergePull> = {}): MergePull => ({
  number: 7, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefOid: "h1", headRefName: "feat/w1-login", title: "Fix the login bug",
  body: "w1", createdAt: "2026-12-30T00:00:00Z", author: "owner", files: ["src/login.ts"],
  checks: [{
    __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-30T00:00:00Z", completedAt: "2026-12-30T00:05:00Z",
    detailsUrl: null, steps: { totalCount: 4 }, checkSuite: { workflowRun: { databaseId: 1 } },
  }],
  ...more,
});

/** A flow of the test's own in the repository's checkout: run `command`, and go back to write when it fails. */
const runFlow = (world: EngineWorld, command: string): number => {
  const dir = join(world.checkout, ".agent-control-plane", "flows");
  mkdirSync(join(dir, "briefs"), { recursive: true });
  writeFileSync(join(dir, "briefs", "write.md"), "목표\nwrite it\n");
  writeFileSync(join(dir, "job.yaml"), [
    "flow: job",
    "start: write",
    "nodes:",
    "  write: { kind: task, to: cto, brief: briefs/write.md, in: [request], maybe: [run_log], sets: [answer], next: { ok: go }, max: 3, over: ceo }",
    `  go:    { kind: run, with: [${JSON.stringify(command)}], in: [], next: { ok: done, fail: write } }`,
    "  done:  { kind: end, evidence: answer }",
    "",
  ].join("\n"));
  const item = value(world.ledger.add({ projectId: "p1", title: "Run it", request: "run it", flow: "job" }));
  value(world.ledger.done(item.open!.id, "ok", { set: { answer: "ran" } }));
  expect(world.item(item.id).node).toBe("go");
  return item.id;
};

describe("what the engine starts for a project", () => {
  it("finds the owner's tools in ~/.local/bin and beside the reviewer binaries the launcher names, on the daemon's short PATH", async () => {
    const home = tempDir("acp-home-");
    process.env["HOME"] = home;
    process.env["PATH"] = DAEMON_PATH;
    process.env["ACP_CODEX_BINARY"] = "/Applications/Codex.app/Contents/bin/codex";
    const given = projectEnv({ PATH: "/bin", HOME: "/home/x", ACP_MCP_TOKEN: "secret", GH_TOKEN: "secret", ACP_STATE_DIR: "/state" });
    expect(Object.values(given)).not.toContain("secret");
    expect(given).toMatchObject({ HOME: "/home/x", ACP_STATE_DIR: "/state" });
    for (const path of [projectPath(), cleanEnv().PATH!]) {
      expect(path.split(":")).toEqual(expect.arrayContaining([join(home, ".local", "bin"), "/Applications/Codex.app/Contents/bin", ...DAEMON_PATH.split(":")]));
    }
    // A `run` node's command: the project flow's agentctl, here a stand-in that says where it ran.
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "agentctl"), "#!/bin/sh\necho agentctl found\n");
    chmodSync(join(bin, "agentctl"), 0o755);
    const world = engineWorld();
    const id = runFlow(world, "agentctl");
    const runner = world.runner({ run: runHandler({ db: world.db, stateDir: world.stateDir }) });
    for (let round = 0; round < 100 && world.item(id).node === "go"; round += 1) {
      await runner.pass();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(world.item(id)).toMatchObject({ state: "done" });
    expect(String(world.item(id).vars["run_log"])).toContain("agentctl found");
  }, 60_000);
});

describe("a stop", () => {
  it("does not wait for a review, which runs as a job of its own", async () => {
    const world = engineWorld();
    const gh: MergeGitHub = { viewer: "owner", repositories: { "acme/widget": [pull()] }, runs: {} };
    const exec: GhExec = async (args) => mergeAnswer(gh, args);
    toMerge(world, { risk: "high" });
    const runner = world.runner({
      review: reviewHandler({ db: world.db, ledger: world.ledger, stateDir: world.stateDir, github: new GhEngineGitHub(exec), reviewer: () => new Promise(() => undefined), tellCto: () => undefined }),
    });
    runner.start();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const stopped = await Promise.race([runner.stop().then(() => "stopped"), new Promise((resolve) => setTimeout(() => resolve("still waiting"), 3_000))]);
    expect(stopped).toBe("stopped");
    expect(world.effects().find((effect) => effect.kind === "review")?.state).toBe("started");
  });
});

describe("a failure the engine tries again", () => {
  it("wakes nobody at once however its texts differ, and is asked about by the quiet rule with its reason", async () => {
    const w = await flowWorld();
    const item = w.atBuild();
    value(w.ledger.done(w.item(item.id).open!.id, "ok", { set: { pr: 7 } }));
    value(w.ledger.observePr(item.id, { pr: 7, head: "h1", draft: false, verdict: "pass" }));
    let n = 0;
    const exec: GhExec = async () => ({ code: 1, stdout: "", stderr: `gh: HTTP 502: Bad gateway (request ${(0xabc + ++n).toString(16)})`, failure: null });
    const runner = new EffectRunner({
      ledger: w.ledger,
      handlers: { merge: mergeHandler({ db: w.db, ledger: w.ledger, settings: () => ({ ci: null, cto: null, clean: [], high: null }) as never, github: new GhEngineGitHub(exec) }) },
      onProblem: () => undefined, firstRetryMs: 1, passMs: 5,
    });
    let ceo = 0;
    for (let round = 0; round < 6; round += 1) {
      await runner.pass();
      await new Promise((resolve) => setTimeout(resolve, 2 ** round + 5));
      w.clock.advance(20_000);
      ceo += w.stall.pass().ceo.length;
    }
    expect(n).toBeGreaterThanOrEqual(6);
    expect(ceo).toBe(0);
    expect(w.rows("work-problem:")).toEqual([]);
    expect(w.db.all("SELECT 1 FROM audit_events WHERE kind = 'WORK_PROBLEM'")).toEqual([]);
    w.clock.advance(HOUR);
    const asked = w.stall.pass().asked;
    expect(asked).toHaveLength(1);
    expect(w.rows("work-ask:")[0]!.payload.text).toMatch(/its merge keeps failing: PR 7 of acme\/widget could not be read: gh exited 1: gh: HTTP 502/u);
  });

  it("counts an ask whose sending keeps failing as quiet, and asks the CTO why", async () => {
    const w = await flowWorld();
    const checkout = w.db.get<{ checkout_path: string }>("SELECT checkout_path FROM repositories WHERE repository_id = 'r1'")!.checkout_path;
    const dir = join(checkout, ".agent-control-plane", "flows");
    mkdirSync(join(dir, "briefs"), { recursive: true });
    writeFileSync(join(dir, "briefs", "make.md"), "목표\nmake it\n");
    writeFileSync(join(dir, "look.yaml"), [
      "flow: look", "start: make", "nodes:",
      "  make: { kind: task, to: cto, brief: briefs/make.md, in: [request], maybe: [answer], sets: [draft_file], next: { ok: look } }",
      "  look: { kind: ask, send: draft_file, sets: [approved_file], next: { good: done, change: make } }",
      "  done: { kind: end, evidence: answer }", "",
    ].join("\n"));
    const item = value(w.ledger.add({ projectId: "p1", title: "the cover", request: "make the cover", flow: "look" }));
    value(w.ledger.done(item.open!.id, "ok", { set: { draft_file: "a text" } }));
    w.clock.advance(2 * HOUR);
    expect(w.stall.pass().asked).toEqual([]);
    const effect = w.db.get<{ id: number }>("SELECT id FROM work_effects WHERE kind = 'ask_owner'")!;
    w.ledger.noteEffectFailing(effect.id, "hermes send exited 1: no telegram");
    expect(w.stall.pass().asked).toHaveLength(1);
    expect(w.rows("work-ask:")[0]!.payload.text).toContain("its look keeps failing: hermes send exited 1: no telegram");
  });
});

describe("a strict base", () => {
  it("sends a merge refused because the branch is behind to sync, read from GitHub, on one visit", async () => {
    const world = engineWorld();
    const gh: MergeGitHub = { viewer: "owner", repositories: { "acme/widget": [pull({ mergeState: "behind" })] }, runs: {} };
    const exec: GhExec = async (args) => mergeAnswer(gh, args);
    const item = toMerge(world);
    await world.runner({ merge: mergeHandler({ db: world.db, ledger: world.ledger, settings: (id) => world.settings.forRepository(id), github: new GhEngineGitHub(exec) }) }).pass();
    expect(world.item(item.id).open?.node).toBe("sync");
    expect(world.steps(item.id).filter((step) => step.node === "merge").map((step) => [step.outcome, step.note]))
      .toEqual([["conflict", "PR 7 of acme/widget is behind main, which this repository wants it up to date with"]]);
  });
});

describe("a run started again", () => {
  it("says so on its effect from the second start on, when its supervisor never wrote a record", async () => {
    const world = engineWorld();
    const id = runFlow(world, "true");
    let starts = 0;
    // A supervisor that dies before it writes its record, as on a full disk.
    const runner = world.runner({ run: runHandler({ db: world.db, stateDir: world.stateDir, start: async () => ({ id: `x${++starts}`, log: "/dev/null" }) }) });
    const marker = join(world.stateDir, "runs", `w${id}.2`, "started");
    const failing = (): unknown => JSON.parse(world.effects().find((effect) => effect.kind === "run")!.input_json).failing;
    await runner.pass();
    expect(starts).toBe(1);
    expect(failing()).toBeUndefined();
    const older = (): void => {
      const written = JSON.parse(readFileSync(marker, "utf8")) as { at: number };
      writeFileSync(marker, JSON.stringify({ ...written, at: written.at - 31_000 }));
    };
    older();
    await world.runner({ run: runHandler({ db: world.db, stateDir: world.stateDir, start: async () => ({ id: `x${++starts}`, log: "/dev/null" }) }) }).pass();
    expect(starts).toBe(2);
    expect(failing()).toBe("started 2 times: its supervisor wrote no record within 30s");
    // Waiting for the next one to write its record, it keeps saying so.
    await world.runner({ run: runHandler({ db: world.db, stateDir: world.stateDir }) }).pass();
    expect(failing()).toBe("started 2 times: its supervisor wrote no record within 30s");
  });
});
