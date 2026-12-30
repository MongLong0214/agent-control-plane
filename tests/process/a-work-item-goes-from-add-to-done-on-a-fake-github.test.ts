import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { isWithin, LIVE_STATE_ROOT } from "../helpers/live-state-root.ts";
import type { MergeGitHub, MergePull } from "./fake-gh-merge.ts";
import type { ReviewPlan } from "./fake-review-module.ts";

/**
 * The whole pass against a real daemon (`agentcpd` main, its own composition) in a temporary state root, with a fake `gh`
 * first on its PATH (`fake-gh-merge.ts`) and a fake reviewer (`fake-review-module.ts`): an item goes from `work add` to merged and
 * done on what that GitHub shows, the engine merging it, and the daemon is killed at each node on the way and in the middle of
 * the merge. A second item changes a high-risk path and is reviewed before it merges. Never the live state root, its sockets,
 * a Buzz relay, a model or the real GitHub.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const roots: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const RUNNER = `
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { main } from ${JSON.stringify(join(ROOT, "src/daemon/agentcpd.ts"))};
import { ControlPlane, defaultConfig } from ${JSON.stringify(join(ROOT, "src/app/control-plane.ts"))};
import { systemClock } from ${JSON.stringify(join(ROOT, "src/core/clock.ts"))};
import { Role, SessionLifecycle } from ${JSON.stringify(join(ROOT, "src/domain/types.ts"))};
import { ScriptedAdapter } from ${JSON.stringify(join(ROOT, "tests/helpers/scripted-adapter.ts"))};
import { HeadlessRuntimeDouble } from ${JSON.stringify(join(ROOT, "tests/helpers/headless-runtime.ts"))};

class StartupAdapter extends ScriptedAdapter { isProduction = true; }
const [mode, root] = process.argv.slice(2);
const stateRoot = join(root, ".agent-control-plane");
const config = {
  ...defaultConfig(stateRoot),
  ...(process.env.FAKE_REVIEWER ? { reviewModule: process.env.FAKE_REVIEWER } : {}),
  adapters: [new HeadlessRuntimeDouble(systemClock, "claude"), new StartupAdapter(systemClock, "gpt")],
  ctoPreference: { provider: "claude", model: "scripted-cto", effort: null },
};

if (mode === "seed") {
  const credentials = join(stateRoot, "credentials");
  mkdirSync(credentials, { recursive: true, mode: 0o700 });
  chmodSync(credentials, 0o700);
  const key = join(credentials, "github-app.private-key.pem");
  writeFileSync(key, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }), { mode: 0o600 });
  writeFileSync(join(credentials, "github-app.env"), ["GITHUB_APP_ID=4586878", "GITHUB_APP_INSTALLATION_ID=153553922", "GITHUB_APP_PRIVATE_KEY_PATH=" + key].join("\\n"), { mode: 0o600 });
  const cp = new ControlPlane(config);
  const project = cp.projects.register({ name: "work-test", projectId: "p1" });
  if (!project.allowed) throw new Error(project.message);
  const checkout = join(root, "checkout");
  mkdirSync(checkout, { recursive: true });
  cp.db.run(
    "INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r1', 'github:acme/widget', ?, 'p1', 'primary', ?)",
    [checkout, new Date().toISOString()],
  );
  const session = cp.sessions.create({ provider: "claude", model: "scripted-cto", effort: "high" });
  cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "work test cto");
  const bound = cp.bindings.bind({ role: Role.PRIMARY_CTO, projectId: "p1", sessionId: session.sessionId });
  if (!bound.allowed) throw new Error(bound.message);
  cp.close();
  process.stdout.write("seeded\\n");
} else {
  await main({ config, waitForShutdown: async () => { process.stdout.write("flow daemon ready\\n"); await new Promise(() => {}); } });
}
`;

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface Root {
  root: string;
  runner: string;
  env: NodeJS.ProcessEnv;
  state: string;
}

/** A short state root under /tmp (a Unix socket path must fit in sockaddr_un), with the fake `gh` first on PATH. */
const stateRoot = (): Root => {
  const root = mkdtempSync(join("/tmp", "acp-flow-"));
  roots.push(root);
  expect(isWithin(root, LIVE_STATE_ROOT)).toBe(false);
  const runner = join(root, "runner.mts");
  writeFileSync(runner, RUNNER);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const gh = join(bin, "gh");
  writeFileSync(gh, `#!/bin/sh\ncd ${JSON.stringify(ROOT)} && exec ${JSON.stringify(process.execPath)} --import tsx ${JSON.stringify(join(ROOT, "tests/process/fake-gh-merge.ts"))} "$@"\n`);
  chmodSync(gh, 0o755);
  const state = join(root, "gh-state.json");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    USER: "flow-test-owner",
    PATH: `${bin}:${process.env["PATH"] ?? ""}`,
    FAKE_GH_STATE: state,
    FAKE_REVIEWER: join(ROOT, "tests/process/fake-review-module.ts"),
    FAKE_REVIEW_PLAN: join(root, "review-plan.json"),
    ACP_MCP_TOKEN: "flow-test-mcp-token",
    ACP_OPERATOR_TOKEN: "flow-test-operator-token",
    ACP_OPERATOR_ACTOR: "flow-test-owner",
    ACP_BUZZ_BINARY: "/usr/bin/false",
  };
  for (const name of [
    "ACP_STATE_DIR", "ACP_BUZZ_INGRESS_SECRET", "ACP_BUZZ_ALLOWED_ACTORS", "BUZZ_PRIVATE_KEY", "ACP_BUZZ_CHANNEL",
    "ACP_CANONICAL_SESSIONS_JSON", "ACP_CANONICAL_CTO_PEER_PROTOCOL", "ACP_CANONICAL_CTO_BUZZ_PURPOSE", "ACP_GITHUB_APP_ENV_FILE",
    "ACP_GITHUB_APP_PRIVATE_KEY_PATH", "ACP_OPERATOR_TOKEN_FILE", "GH_TOKEN", "GITHUB_TOKEN",
  ]) delete env[name];
  return { root, runner, env, state };
};

const run = (args: string[], env: NodeJS.ProcessEnv, input?: string): Promise<Run> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", ...args], { cwd: ROOT, env, stdio: ["pipe", "pipe", "pipe"] });
    children.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ?? "");
  });

const startDaemon = async ({ runner, root, env }: Root): Promise<{ kill(): Promise<void>; stop(): Promise<Run>; output(): string }> => {
  const child = spawn(process.execPath, ["--import", "tsx", runner, "daemon", root], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let stdout = "";
  let stderr = "";
  const exited = new Promise<Run>((resolve) => child.once("exit", (code) => resolve({ code, stdout, stderr })));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the daemon did not start\nstdout:\n${stdout}\nstderr:\n${stderr}`)), 90_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes("flow daemon ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    void exited.then(() => {
      clearTimeout(timer);
      reject(new Error(`the daemon exited before it was ready\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });
  });
  return {
    kill: async () => {
      child.kill("SIGKILL");
      await exited;
    },
    stop: async () => {
      child.kill("SIGTERM");
      return exited;
    },
    output: () => `stdout:\n${stdout}\nstderr:\n${stderr}`,
  };
};

const query = <T>(root: string, sql: string, params: unknown[] = []): T[] => {
  const db = new Database(join(root, ".agent-control-plane", "state.sqlite"));
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
};

type ItemRow = { node: string; state: string; pr: number | null; evidence: string | null };
const item = (root: string, id = 1): ItemRow | undefined =>
  query<ItemRow>(root, "SELECT node, state, pr_number AS pr, evidence FROM work_items WHERE id = ?", [id])[0];

const until = async (what: string, check: () => boolean, detail: () => string, timeoutMs = 60_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen in ${timeoutMs / 1000}s\n${detail()}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
};

const github = (state: string, pulls: MergePull[], more: Partial<MergeGitHub> = {}): void => {
  const gh: MergeGitHub = { viewer: "flow-test-owner", repositories: { "acme/widget": pulls }, runs: {}, ...more };
  writeFileSync(`${state}.next`, JSON.stringify(gh));
  renameSync(`${state}.next`, state);
};
const pulls = (state: string): MergePull[] => (JSON.parse(readFileSync(state, "utf8")) as MergeGitHub).repositories["acme/widget"]!;
const ghCalls = (state: string): string[][] =>
  existsSync(`${state}.calls`) ? readFileSync(`${state}.calls`, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]) : [];

const pr = (more: Partial<MergePull>): MergePull => ({
  number: 7, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefOid: "c0ffee1", headRefName: "feat/w1-login", title: "Fix the login bug",
  body: "w1", createdAt: new Date().toISOString(), author: "flow-test-owner", checks: [], ...more,
});

const check = (conclusion: string | null) => ({
  __typename: "CheckRun", name: "test", status: conclusion === null ? "IN_PROGRESS" : "COMPLETED", conclusion,
  startedAt: "2026-12-30T00:00:00Z", completedAt: conclusion === null ? null : "2026-12-30T00:05:00Z",
  detailsUrl: "https://github.com/acme/widget/actions/runs/1/job/1", steps: { totalCount: 4 }, checkSuite: { workflowRun: { databaseId: 1 } },
});

describe("a work item from add to done on what GitHub shows (PRD §6.6, §8, §13.1, §13.12)", () => {
  it("goes triage, build, ci, merge, end, with the daemon killed at each node and in the middle of the merge", { timeout: 600_000 }, async () => {
    const at = stateRoot();
    expect((await run([at.runner, "seed", at.root], at.env)).stdout).toContain("seeded");
    github(at.state, []);
    const cliEnv: NodeJS.ProcessEnv = { ...at.env, ACP_STATE_DIR: join(at.root, ".agent-control-plane") };
    delete cliEnv["ACP_OPERATOR_TOKEN"];
    const work = (args: string[], input?: string) => run([join(ROOT, "src/cli/agentctl.ts"), "work", ...args], cliEnv, input);

    // triage
    let daemon = await startDaemon(at);
    const added = await work(["add", "login bug", "--project", "work-test", "--request", "-"], "fix the login bug\n");
    expect(added.stdout, added.stderr).toContain("w1 open at triage, open step w1.1");
    await daemon.kill();

    // build
    daemon = await startDaemon(at);
    const done = await work(["done", "w1.1", "one"]);
    expect(done.stdout, done.stderr).toContain("w1 open at build, open step w1.2");
    await daemon.kill();

    // ci: the CTO opened a ready PR naming w1; its CI runs.
    github(at.state, [pr({ checks: [check(null)] })]);
    daemon = await startDaemon(at);
    await until("w1 reaching ci", () => item(at.root)?.node === "ci", daemon.output);
    expect(item(at.root)).toMatchObject({ pr: 7, state: "open" });
    await daemon.kill();

    // merge: CI passed and the engine merges; the daemon is killed while gh pr merge runs.
    github(at.state, [pr({ checks: [check("SUCCESS")] })], { mergeDelayMs: 4_000 });
    daemon = await startDaemon(at);
    await until("the merge asked for", () => ghCalls(at.state).some((call) => call[0] === "pr" && call[1] === "merge"), daemon.output);
    expect(item(at.root)?.node).toBe("merge");
    await daemon.kill();
    // The gh the killed daemon ran merges on GitHub; the next daemon reads that before it does anything.
    await until("GitHub merging it", () => pulls(at.state)[0]?.state === "MERGED", () => JSON.stringify(ghCalls(at.state)));
    daemon = await startDaemon(at);
    await until("w1 done", () => item(at.root)?.state === "done", daemon.output);
    const stopped = await daemon.stop();
    expect(stopped.stderr).not.toContain("the stop did not complete");

    expect(item(at.root)).toEqual({ node: "end", state: "done", pr: 7, evidence: "pr:7" });
    expect(query<{ node: string; outcome: string | null }>(at.root, "SELECT node, outcome FROM work_steps WHERE item_id = 1 ORDER BY rowid"))
      .toEqual([{ node: "triage", outcome: "one" }, { node: "build", outcome: "ok" }, { node: "ci", outcome: "pass" }, { node: "merge", outcome: "merged" }]);
    // The engine's merge, done, and one notice for the owner not sent: this root has no hermes.
    const effects = query<{ kind: string; state: string }>(at.root, "SELECT kind, state FROM work_effects ORDER BY id");
    expect(effects.map((row) => row.kind)).toEqual(["merge", "tell_done"]);
    expect(effects[0]!.state).toBe("done");
    expect(["pending", "started"]).toContain(effects[1]!.state);
    expect(query<{ step: string }>(at.root, "SELECT json_extract(payload_json, '$.workStep') AS step FROM outbox WHERE kind = 'WORK_STEP' ORDER BY rowid").map((row) => row.step))
      .toEqual(["w1.1", "w1.2"]);
    const calls = ghCalls(at.state);
    expect(calls.filter((call) => call[0] === "pr" && call[1] === "merge")).toEqual([
      ["pr", "merge", "7", "-R", "acme/widget", "--merge", "--match-head-commit", "c0ffee1", "--subject", "Fix the login bug", "--body", "w1"],
    ]);
    expect(pulls(at.state)[0]?.mergedWith).toEqual({ method: "merge", subject: "Fix the login bug", body: "w1" });
    expect(calls.filter((call) => call[0] === "run")).toEqual([]);
  });

  it("reviews a pull request that changes a high-risk path before it merges it", { timeout: 600_000 }, async () => {
    const at = stateRoot();
    expect((await run([at.runner, "seed", at.root], at.env)).stdout).toContain("seeded");
    writeFileSync(join(at.root, "review-plan.json"), JSON.stringify({
      answers: [{ verdict: "pass", findings: [{ title: "Index the new column", detail: "lookups by token scan the table", repro: null, failed: false, tail: null }] }],
    } satisfies ReviewPlan));
    github(at.state, []);
    const cliEnv: NodeJS.ProcessEnv = { ...at.env, ACP_STATE_DIR: join(at.root, ".agent-control-plane") };
    delete cliEnv["ACP_OPERATOR_TOKEN"];
    const work = (args: string[], input?: string) => run([join(ROOT, "src/cli/agentctl.ts"), "work", ...args], cliEnv, input);

    let daemon = await startDaemon(at);
    expect((await work(["add", "sessions table", "--project", "work-test", "--request", "-"], "keep sessions in the database\n")).stdout).toContain("open step w1.1");
    expect((await work(["done", "w1.1", "one"])).stdout).toContain("open step w1.2");
    await daemon.kill();
    // The PR is there and green; the daemon reads it when it starts.
    github(at.state, [pr({ title: "Keep sessions in the database", checks: [check("SUCCESS")], files: ["src/session.ts", "src/db/migrations/0042-sessions.sql"] })]);
    daemon = await startDaemon(at);
    await until("w1 done", () => item(at.root)?.state === "done", () => [
      daemon.output(),
      JSON.stringify(query(at.root, "SELECT id, node, outcome, note FROM work_steps ORDER BY rowid")),
      JSON.stringify(query(at.root, "SELECT step_id, kind, state FROM work_effects ORDER BY id")),
      JSON.stringify(query(at.root, "SELECT evidence_json FROM audit_events WHERE kind = 'WORK_PROBLEM'")),
      JSON.stringify(ghCalls(at.state).map((call) => call.slice(0, 3))),
    ].join("\n"), 120_000);
    await daemon.stop();

    expect(query<{ node: string; outcome: string | null }>(at.root, "SELECT node, outcome FROM work_steps WHERE item_id = 1 ORDER BY rowid")).toEqual([
      { node: "triage", outcome: "one" }, { node: "build", outcome: "ok" }, { node: "ci", outcome: "pass" }, { node: "merge", outcome: "moved" },
      { node: "ci", outcome: "pass" }, { node: "review", outcome: "pass" }, { node: "merge", outcome: "merged" },
    ]);
    expect(query<{ risk: string }>(at.root, "SELECT json_extract(vars_json, '$.risk') AS risk FROM work_items WHERE id = 1")[0]?.risk).toBe("high");
    expect(readFileSync(join(at.root, "review-plan.json.started"), "utf8").trim().split("\n")).toEqual(["w1.6 c0ffee1 previous=0"]);
    expect(query<{ text: string }>(at.root, "SELECT json_extract(input_json, '$.text') AS text FROM work_effects WHERE kind = 'tell_cto'").map((row) => row.text))
      .toEqual([expect.stringContaining("Index the new column: lookups by token scan the table")]);
    expect(query<{ text: string }>(at.root, "SELECT json_extract(payload_json, '$.text') AS text FROM outbox WHERE kind = 'CTO_NOTICE'").map((row) => row.text))
      .toEqual([expect.stringContaining("Index the new column: lookups by token scan the table")]);
    expect(ghCalls(at.state).filter((call) => call[0] === "pr" && call[1] === "merge")).toHaveLength(1);
  });
});
