import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { GhEngineGitHub } from "../../src/flow/effects/github.ts";
import { mergeHandler } from "../../src/flow/effects/merge.ts";
import { reviewHandler, type Finding, type Reviewer, type ReviewRecord } from "../../src/flow/effects/review-step.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { engineWorld, toMerge, type EngineWorld } from "../helpers/flow-engine-world.ts";
import { fakeMergeExec, type MergeGitHub } from "../process/fake-gh-merge.ts";
import type { ReviewPlan } from "../process/fake-review-module.ts";

afterAll(cleanupTempDirs);

/**
 * The `review` step (PRD §8, §13.11, ADR-0013) over a real SQLite file and the real runner, with a fake reviewer that has the
 * interface `src/flow/review/index.ts` declares. Nothing here starts a model.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

const pull = () => ({
  number: 7, state: "OPEN" as const, isDraft: false, mergeable: "MERGEABLE" as const, headRefOid: "h1", headRefName: "feat/w1-login", title: "Fix the login bug",
  body: "w1", createdAt: "2026-12-30T00:00:00Z", author: "owner", files: ["src/login.ts"],
  checks: [{
    __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-30T00:00:00Z", completedAt: "2026-12-30T00:05:00Z",
    detailsUrl: null, steps: { totalCount: 4 }, checkSuite: { workflowRun: { databaseId: 1 } },
  }],
});

const failed: Finding = {
  title: "A logout keeps the session", detail: "logout() never clears the cookie", repro: { dir: "/tmp/repro-1", command: "pnpm vitest run tests/logout.test.ts" },
  failed: true, tail: "AssertionError: expected 'abc' to be undefined",
};
const opinion: Finding = { title: "Name the constant", detail: "SESSION_TTL reads better than 3600", repro: null, failed: false, tail: null };

const setup = (reviewer: Reviewer) => {
  const world = engineWorld();
  const gh: MergeGitHub = { viewer: "owner", repositories: { "acme/widget": [pull()] }, runs: {} };
  const calls: string[][] = [];
  const github = new GhEngineGitHub(fakeMergeExec(gh, calls));
  const runner = () => world.runner({
    review: reviewHandler({ db: world.db, ledger: world.ledger, stateDir: world.stateDir, github, reviewer, tellCto: (step, project, text) => world.ledger.tellCto(step, project, text) }),
    merge: mergeHandler({ db: world.db, ledger: world.ledger, settings: (id) => world.settings.forRepository(id), github }),
  });
  return { world, gh, calls, runner };
};

const record = (verdict: "pass" | "fail", findings: Finding[], head = "h1"): ReviewRecord =>
  ({ step: "", head, base: "main", patchId: `patch-${head}`, ranReviewer: true, findings, verdict });

const settle = async (world: EngineWorld, runner: ReturnType<ReturnType<typeof setup>["runner"]>, id: number, leave: string): Promise<void> => {
  for (let round = 0; round < 100 && world.item(id).node === leave; round += 1) {
    await runner.pass();
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
};

describe("the review step", () => {
  it("passes to the merge, and tells the CTO the opinions once, asking for nothing", async () => {
    const seen: Parameters<Reviewer>[0][] = [];
    const t = setup(async (request) => {
      seen.push(request);
      return { done: true, record: { ...record("pass", [opinion]), step: request.step } };
    });
    const item = toMerge(t.world, { risk: "high" });
    expect(item.open?.node).toBe("review");
    await t.runner().pass();
    await t.runner().pass();
    expect(t.world.item(item.id)).toMatchObject({ state: "done", evidence: "pr:7" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      step: "w1.4", repository: { checkout: t.world.checkout, name: "acme/widget" }, pr: 7, base: "main", head: "h1", request: "fix the login bug",
      writer: "unknown", previous: [], dir: join(t.world.stateDir, "reviews", "w1.4"),
    });
    expect(existsSync(seen[0]!.dir)).toBe(true);
    const told = t.world.effects().filter((effect) => effect.kind === "tell_cto");
    expect(told).toHaveLength(1);
    expect(JSON.parse(told[0]!.input_json)).toMatchObject({ step: "w1.4", project: "p1", text: expect.stringContaining("Name the constant: SESSION_TTL reads better than 3600") });
    expect(t.world.ledger.tellCto("w1.4", "p1", "again")).toBe(false);
    const review = t.world.steps(item.id).find((step) => step.node === "review")!;
    expect(review).toMatchObject({ outcome: "pass", note: "0 failed, 1 opinions" });
    expect(JSON.parse(review.output_json!).review.verdict).toBe("pass");
  });

  it("fails back to build with the failed reproductions and, apart, the opinions; the next review gets the first", async () => {
    const seen: Parameters<Reviewer>[0][] = [];
    const t = setup(async (request) => {
      seen.push(request);
      return { done: true, record: { ...record(seen.length === 1 ? "fail" : "pass", seen.length === 1 ? [failed, opinion] : [], request.head), step: request.step } };
    });
    const item = toMerge(t.world, { risk: "high" });
    await t.runner().pass();
    const atBuild = t.world.item(item.id);
    expect(atBuild.node).toBe("build");
    const findings = String(atBuild.vars["findings"]);
    for (const part of ["A logout keeps the session", "logout() never clears the cookie", "pnpm vitest run tests/logout.test.ts", "/tmp/repro-1", "AssertionError: expected 'abc' to be undefined"]) {
      expect(findings).toContain(part);
    }
    expect(findings.indexOf("opinions")).toBeGreaterThan(findings.indexOf("AssertionError"));
    expect(t.world.effects().filter((effect) => effect.kind === "tell_cto")).toEqual([]);

    // The CTO fixes it; CI passes on the new head and the second review is given the first.
    t.gh.repositories["acme/widget"]![0]!.headRefOid = "h2";
    t.world.ledger.done(atBuild.open!.id, "ok");
    t.world.ledger.observePr(item.id, { pr: 7, head: "h2", draft: false, verdict: "pass" });
    expect(t.world.item(item.id).node).toBe("review");
    await t.runner().pass();
    await t.runner().pass();
    expect(seen[1]!.previous).toHaveLength(1);
    expect(seen[1]!.previous[0]).toMatchObject({ verdict: "fail", head: "h1" });
    expect(t.world.item(item.id)).toMatchObject({ state: "done", evidence: "pr:7" });
  });

  it("runs a review that ended without a verdict again, and says so on the step once", async () => {
    let calls = 0;
    const t = setup(async (request) => {
      calls += 1;
      return calls <= 2 ? { done: false, why: "the reviewer's session ended" } : { done: true, record: { ...record("pass", []), step: request.step } };
    });
    const item = toMerge(t.world, { risk: "high" });
    const runner = t.runner();
    await settle(t.world, runner, item.id, "review");
    expect(calls).toBe(3);
    expect(t.world.item(item.id).node).not.toBe("review");
    // A failure the engine tries again is kept on the effect and said in the log, not written on the step for the CEO.
    expect(t.world.db.all("SELECT 1 FROM audit_events WHERE kind = 'WORK_PROBLEM'")).toEqual([]);
    expect(t.world.problems.filter((problem) => problem.startsWith("review for"))).toEqual(["review for w1.4 failed and is tried again: the review ended without a verdict and runs again: the reviewer's session ended"]);
  });

  it("does not start a second reviewer while the one a killed daemon started still runs", { timeout: 60_000 }, async () => {
    const world = engineWorld();
    const item = toMerge(world, { risk: "high" });
    const plan = join(world.stateDir, "plan.json");
    writeFileSync(plan, JSON.stringify({ ms: 3_000, answers: [{ verdict: "pass" }] } satisfies ReviewPlan));
    const ghState = join(world.stateDir, "gh.json");
    writeFileSync(ghState, JSON.stringify({ viewer: "owner", repositories: { "acme/widget": [pull()] }, runs: {} }));
    const daemon = join(world.stateDir, "daemon.mts");
    writeFileSync(daemon, `
      import { readFileSync } from "node:fs";
      import { join } from "node:path";
      import { systemClock } from ${JSON.stringify(join(ROOT, "src/core/clock.ts"))};
      import { AuditLog } from ${JSON.stringify(join(ROOT, "src/db/audit.ts"))};
      import { Db } from ${JSON.stringify(join(ROOT, "src/db/database.ts"))};
      import { FlowSource } from ${JSON.stringify(join(ROOT, "src/flow/flow-source.ts"))};
      import { WorkLedger } from ${JSON.stringify(join(ROOT, "src/flow/ledger.ts"))};
      import { EffectRunner } from ${JSON.stringify(join(ROOT, "src/flow/effects/runner.ts"))};
      import { GhEngineGitHub } from ${JSON.stringify(join(ROOT, "src/flow/effects/github.ts"))};
      import { reviewHandler } from ${JSON.stringify(join(ROOT, "src/flow/effects/review-step.ts"))};
      import { fakeMergeExec } from ${JSON.stringify(join(ROOT, "tests/process/fake-gh-merge.ts"))};
      import { review } from ${JSON.stringify(join(ROOT, "tests/process/fake-review-module.ts"))};
      const [stateDir, ghState] = process.argv.slice(2);
      const db = new Db(join(stateDir, "state.sqlite"));
      const ledger = new WorkLedger({ db, clock: systemClock, audit: new AuditLog(db, systemClock), flows: new FlowSource({ db }) });
      const github = new GhEngineGitHub(fakeMergeExec(JSON.parse(readFileSync(ghState, "utf8"))));
      new EffectRunner({ ledger, handlers: { review: reviewHandler({ db, ledger, stateDir, github, reviewer: review, tellCto: () => {} }) } }).start();
      process.stdout.write("running\\n");
    `);
    const child = spawn(process.execPath, ["--import", "tsx", daemon, world.stateDir, ghState], { cwd: ROOT, env: { ...process.env, FAKE_REVIEW_PLAN: plan }, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const pidFile = join(world.stateDir, "reviews", "w1.4", "reviewer.pid");
    const deadline = Date.now() + 30_000;
    while (!existsSync(pidFile)) {
      if (Date.now() > deadline || child.exitCode !== null) throw new Error(`the first daemon started no reviewer\n${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    expect(world.effects().find((effect) => effect.kind === "review")?.state).toBe("started");

    // The next daemon: the same review directory, the reviewer still running.
    world.restart();
    process.env["FAKE_REVIEW_PLAN"] = plan;
    const { review } = await import("../process/fake-review-module.ts");
    const github = new GhEngineGitHub(fakeMergeExec(JSON.parse(readFileSync(ghState, "utf8")) as MergeGitHub));
    const runner = world.runner({ review: reviewHandler({ db: world.db, ledger: world.ledger, stateDir: world.stateDir, github, reviewer: review, tellCto: () => {} }) });
    await settle(world, runner, item.id, "review");
    expect(world.item(item.id).node).toBe("merge");
    expect(readFileSync(`${plan}.started`, "utf8").trim().split("\n")).toEqual(["w1.4 h1 previous=0"]);
  });
});
