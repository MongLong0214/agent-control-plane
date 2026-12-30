import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { isWithin, LIVE_STATE_ROOT } from "../helpers/live-state-root.ts";
import type { FakeGitHub, FakePull } from "./fake-gh.ts";

/**
 * Everything together against a real daemon (`agentcpd` main, its own composition) in a temporary state root, with a fake
 * `gh` and a fake `hermes` first on its PATH (packet A5 tests; PRD §13.1, §13.8, §13.10): one `code` item goes from
 * `work add` to the owner's notice, the daemon is killed at every node, the CTO is replaced twice, and the daemon is killed
 * again right after the item closed, in the middle of the send. The notice still goes out, through `hermes send` and not a
 * model or Buzz; the late notice goes once. Never the live state root, a Buzz relay, Telegram or the real GitHub.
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
import { Role, SessionLifecycle, roleKeyFor } from ${JSON.stringify(join(ROOT, "src/domain/types.ts"))};
import { ScriptedAdapter } from ${JSON.stringify(join(ROOT, "tests/helpers/scripted-adapter.ts"))};
import { HeadlessRuntimeDouble } from ${JSON.stringify(join(ROOT, "tests/helpers/headless-runtime.ts"))};

class StartupAdapter extends ScriptedAdapter { isProduction = true; }
const [mode, root] = process.argv.slice(2);
const stateRoot = join(root, ".agent-control-plane");
const config = {
  ...defaultConfig(stateRoot),
  adapters: [new HeadlessRuntimeDouble(systemClock, "claude"), new StartupAdapter(systemClock, "gpt")],
  ctoPreference: { provider: "claude", model: "scripted-cto", effort: null },
};
const bindCto = (cp) => {
  const session = cp.sessions.create({ provider: "claude", model: "scripted-cto", effort: "high" });
  cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "work test cto");
  const bound = cp.bindings.bind({ role: Role.PRIMARY_CTO, projectId: "p1", sessionId: session.sessionId });
  if (!bound.allowed) throw new Error(bound.message);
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
  bindCto(cp);
  cp.close();
  process.stdout.write("seeded\\n");
} else if (mode === "replace") {
  const cp = new ControlPlane(config);
  const revoked = cp.bindings.revoke(roleKeyFor(Role.PRIMARY_CTO, { projectId: "p1" }), "work test: the CTO is replaced");
  if (!revoked.allowed) throw new Error(revoked.message);
  bindCto(cp);
  cp.close();
  process.stdout.write("replaced\\n");
} else {
  await main({
    config,
    waitForShutdown: async (_shutdown, { cp }) => {
      // The daemon's own tick is a minute; a test does not wait for it.
      setInterval(() => void cp.workTick().catch(() => undefined), 300).unref();
      process.stdout.write("flow daemon ready\\n");
      await new Promise(() => {});
    },
  });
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
  hermesLog: string;
  hermesHold: string;
}

/** A short state root under /tmp with the fake `gh` and `hermes` first on PATH, and settings naming that `hermes`. */
const stateRoot = (): Root => {
  const root = mkdtempSync(join("/tmp", "acp-notice-"));
  roots.push(root);
  expect(isWithin(root, LIVE_STATE_ROOT)).toBe(false);
  const runner = join(root, "runner.mts");
  writeFileSync(runner, RUNNER);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const gh = join(bin, "gh");
  writeFileSync(gh, `#!/bin/sh\ncd ${JSON.stringify(ROOT)} && exec ${JSON.stringify(process.execPath)} --import tsx ${JSON.stringify(join(ROOT, "tests/process/fake-gh.ts"))} "$@"\n`);
  chmodSync(gh, 0o755);
  const hermesLog = join(root, "hermes.log");
  const hermesHold = join(root, "hermes.hold");
  const hermes = join(bin, "hermes");
  // Records what it got; while the hold file exists it waits and then fails, as a send cut short would.
  writeFileSync(hermes, [
    "#!/bin/sh",
    `if [ -f ${JSON.stringify(hermesHold)} ]; then touch ${JSON.stringify(`${hermesHold}.seen`)}; while [ -f ${JSON.stringify(hermesHold)} ]; do sleep 0.1; done; exit 1; fi`,
    `{ printf '%s\\n' "$*"; cat; printf '\\n-----\\n'; } >> ${JSON.stringify(hermesLog)}`,
    "",
  ].join("\n"));
  chmodSync(hermes, 0o755);
  mkdirSync(join(root, ".agent-control-plane"), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, ".agent-control-plane", "settings.json"), JSON.stringify({ hermes }));
  const state = join(root, "gh-state.json");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    USER: "flow-test-owner",
    PATH: `${bin}:${process.env["PATH"] ?? ""}`,
    FAKE_GH_STATE: state,
    ACP_MCP_TOKEN: "flow-test-mcp-token",
    ACP_OPERATOR_TOKEN: "flow-test-operator-token",
    ACP_OPERATOR_ACTOR: "flow-test-owner",
    ACP_BUZZ_BINARY: "/usr/bin/false",
  };
  for (const name of [
    "ACP_STATE_DIR", "ACP_BUZZ_INGRESS_SECRET", "ACP_BUZZ_ALLOWED_ACTORS", "BUZZ_PRIVATE_KEY", "ACP_BUZZ_CHANNEL",
    "ACP_CANONICAL_SESSIONS_JSON", "ACP_CANONICAL_CTO_PEER_PROTOCOL", "ACP_CANONICAL_CTO_BUZZ_PURPOSE", "ACP_GITHUB_APP_ENV_FILE",
    "ACP_GITHUB_APP_PRIVATE_KEY_PATH", "ACP_OPERATOR_TOKEN_FILE", "GH_TOKEN", "GITHUB_TOKEN", "CLAUDE_CONFIG_DIR",
  ]) delete env[name];
  return { root, runner, env, state, hermesLog, hermesHold };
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
const item = (root: string): ItemRow | undefined =>
  query<ItemRow>(root, "SELECT node, state, pr_number AS pr, evidence FROM work_items WHERE id = 1")[0];
const effects = (root: string) => query<{ kind: string; state: string }>(root, "SELECT kind, state FROM work_effects ORDER BY id");

const until = async (what: string, check: () => boolean, detail: () => string, timeoutMs = 60_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen in ${timeoutMs / 1000}s\n${detail()}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
};

const github = (state: string, pulls: FakePull[]): void => {
  const gh: FakeGitHub = { viewer: "flow-test-owner", repositories: { "acme/widget": pulls }, runs: {} };
  writeFileSync(`${state}.next`, JSON.stringify(gh));
  renameSync(`${state}.next`, state);
};

const pr = (more: Partial<FakePull>): FakePull => ({
  number: 7, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefOid: "c0ffee1", headRefName: "feat/w1-login", title: "Fix the login bug",
  body: "w1", createdAt: new Date().toISOString(), author: "flow-test-owner", checks: [], ...more,
});

const check = (conclusion: string | null) => ({
  __typename: "CheckRun", name: "test", status: conclusion === null ? "IN_PROGRESS" : "COMPLETED", conclusion,
  startedAt: "2026-12-30T00:00:00Z", completedAt: conclusion === null ? null : "2026-12-30T00:05:00Z",
  detailsUrl: "https://github.com/acme/widget/actions/runs/1/job/1", steps: { totalCount: 4 }, checkSuite: { workflowRun: { databaseId: 1 } },
});

const notices = (log: string): string[] => (existsSync(log) ? readFileSync(log, "utf8").split("\n-----\n").filter((one) => one.trim() !== "") : []);

describe("a work item reaches the owner's notice through kills and handovers (PRD §13.1, §13.8, §13.10)", () => {
  it("goes from add to the notice with the daemon killed at every node and in the send, and the CTO replaced twice", { timeout: 900_000 }, async () => {
    const at = stateRoot();
    expect((await run([at.runner, "seed", at.root], at.env)).stdout).toContain("seeded");
    github(at.state, []);
    const cliEnv: NodeJS.ProcessEnv = { ...at.env, ACP_STATE_DIR: join(at.root, ".agent-control-plane") };
    delete cliEnv["ACP_OPERATOR_TOKEN"];
    const work = (args: string[], input?: string) => run([join(ROOT, "src/cli/agentctl.ts"), "work", ...args], cliEnv, input);
    const replace = async () => expect((await run([at.runner, "replace", at.root], at.env)).stdout).toContain("replaced");

    // triage; due in a few seconds, so it is late before it ends.
    let daemon = await startDaemon(at);
    const due = new Date(Date.now() + 3_000).toISOString();
    const added = await work(["add", "login bug", "--project", "work-test", "--due", due, "--request", "-"], "fix the login bug\n");
    expect(added.stdout, added.stderr).toContain("w1 open at triage, open step w1.1");
    await daemon.kill();

    // The CTO is replaced while the step is open: the new one is shown it.
    await replace();
    daemon = await startDaemon(at);
    await until("w1 late", () => effects(at.root).some((one) => one.kind === "tell_late" && one.state === "done"), daemon.output);
    const done = await work(["done", "w1.1", "one"]);
    expect(done.stdout, done.stderr).toContain("w1 open at build, open step w1.2");
    await daemon.kill();

    // ci: the CTO opened a ready PR naming w1; its CI runs.
    github(at.state, [pr({ checks: [check(null)] })]);
    daemon = await startDaemon(at);
    await until("w1 reaching ci", () => item(at.root)?.node === "ci", daemon.output);
    await daemon.kill();

    // The CTO is replaced again while the item waits; CI passes.
    await replace();
    github(at.state, [pr({ checks: [check("SUCCESS")] })]);
    daemon = await startDaemon(at);
    await until("w1 reaching the merge", () => item(at.root)?.node === "merge", daemon.output);
    await daemon.kill();

    // The PR merged; the daemon dies right after the item closed, while its notice is being sent.
    writeFileSync(at.hermesHold, "");
    github(at.state, [pr({ state: "MERGED", checks: [check("SUCCESS")] })]);
    daemon = await startDaemon(at);
    await until("w1 done", () => item(at.root)?.state === "done", daemon.output);
    await until("the notice in its send", () => existsSync(`${at.hermesHold}.seen`), daemon.output);
    expect(effects(at.root).find((one) => one.kind === "tell_done")?.state).toBe("started");
    await daemon.kill();
    rmSync(at.hermesHold);

    // After the restart it goes out.
    daemon = await startDaemon(at);
    await until("the notice sent", () => effects(at.root).find((one) => one.kind === "tell_done")?.state === "done", daemon.output);
    const stopped = await daemon.stop();
    expect(stopped.stderr).not.toContain("the stop did not complete");

    expect(item(at.root)).toEqual({ node: "end", state: "done", pr: 7, evidence: "pr:7" });
    expect(effects(at.root)).toEqual([{ kind: "tell_late", state: "done" }, { kind: "merge", state: "done" }, { kind: "tell_done", state: "done" }]);
    const sent = notices(at.hermesLog);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatch(/^send --to telegram --quiet\nw1 login bug — 약속한 시각\(\d\d-\d\d \d\d:\d\d\)을 넘겼습니다\. 지금 CTO의 결과를 기다립니다\.\nw1\.1$/u);
    expect(sent[1]).toBe("send --to telegram --quiet\nw1 login bug — 끝났습니다.\nPR: https://github.com/acme/widget/pull/7\nw1.4");
    // Each step was shown once to each holder that held it while it was open, and nothing went to the CEO or through Buzz.
    const shown = query<{ step: string; session: string }>(at.root,
      "SELECT json_extract(payload_json, '$.workStep') AS step, target_session_id AS session FROM outbox WHERE kind = 'WORK_STEP' ORDER BY rowid");
    expect(shown.map((row) => row.step)).toEqual(["w1.1", "w1.1", "w1.2"]);
    expect(new Set(shown.map((row) => `${row.step}|${row.session}`)).size).toBe(3);
    expect(shown[0]!.session).not.toBe(shown[1]!.session);
    expect(query(at.root, "SELECT kind FROM outbox WHERE kind <> 'WORK_STEP'")).toEqual([]);
  });
});
