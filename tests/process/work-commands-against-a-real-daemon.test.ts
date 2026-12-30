import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { Db } from "../../src/db/database.ts";
import { isWithin, LIVE_STATE_ROOT } from "../helpers/live-state-root.ts";

/**
 * `agentctl work` against a real daemon (`agentcpd` main, its own composition and sockets) in a temporary state root, and
 * the delivery pass across real processes: one killed between a committed transition and its delivery, and two passes run
 * at the same moment by two processes. Never the live state root, its sockets or a Buzz relay.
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

/** The daemon's composition, as `tests/helpers/run-agentcpd-main.ts` builds it, kept running until it is stopped. */
const RUNNER = `
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { main } from ${JSON.stringify(join(ROOT, "src/daemon/agentcpd.ts"))};
import { ControlPlane, defaultConfig } from ${JSON.stringify(join(ROOT, "src/app/control-plane.ts"))};
import { systemClock } from ${JSON.stringify(join(ROOT, "src/core/clock.ts"))};
import { Role, SessionLifecycle } from ${JSON.stringify(join(ROOT, "src/domain/types.ts"))};
import { AuditLog } from ${JSON.stringify(join(ROOT, "src/db/audit.ts"))};
import { Db } from ${JSON.stringify(join(ROOT, "src/db/database.ts"))};
import { FlowSource } from ${JSON.stringify(join(ROOT, "src/flow/flow-source.ts"))};
import { WorkLedger } from ${JSON.stringify(join(ROOT, "src/flow/ledger.ts"))};
import { StepDelivery } from ${JSON.stringify(join(ROOT, "src/flow/step-delivery.ts"))};
import { Outbox } from ${JSON.stringify(join(ROOT, "src/outbox/outbox.ts"))};
import { ScriptedAdapter } from ${JSON.stringify(join(ROOT, "tests/helpers/scripted-adapter.ts"))};
import { HeadlessRuntimeDouble } from ${JSON.stringify(join(ROOT, "tests/helpers/headless-runtime.ts"))};

class StartupAdapter extends ScriptedAdapter { isProduction = true; }
const [mode, root, at] = process.argv.slice(2);
const stateRoot = join(root, ".agent-control-plane");
const config = {
  ...defaultConfig(stateRoot),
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
  const session = cp.sessions.create({ provider: "claude", model: "scripted-cto", effort: "high" });
  cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "work test cto");
  const bound = cp.bindings.bind({ role: Role.PRIMARY_CTO, projectId: "p1", sessionId: session.sessionId });
  if (!bound.allowed) throw new Error(bound.message);
  cp.close();
  process.stdout.write("seeded\\n");
} else if (mode === "commit-and-die") {
  // A transition committed, and the process gone before any delivery pass ran.
  const cp = new ControlPlane(config);
  const added = cp.work.add({ projectId: "p1", title: "killed after its commit", request: "fix it" });
  if (!added.allowed) throw new Error(added.message);
  process.stdout.write("committed " + added.value.open.id + "\\n");
  process.kill(process.pid, "SIGKILL");
} else if (mode === "pass") {
  // A delivery pass in a process of its own, run at the instant \`at\` with the other one.
  const db = new Db(join(stateRoot, "state.sqlite"));
  const audit = new AuditLog(db, systemClock);
  const flows = new FlowSource({ db, onProblem: () => {} });
  const ledger = new WorkLedger({ db, clock: systemClock, audit, flows });
  const delivery = new StepDelivery({ db, clock: systemClock, outbox: new Outbox(db, systemClock, audit, () => false), ledger, flows });
  while (Date.now() < Number(at)) {}
  let enqueued = 0;
  for (let i = 0; i < 3; i += 1) enqueued += delivery.deliverOpenSteps().enqueued.length;
  db.close();
  process.stdout.write("enqueued " + enqueued + "\\n");
} else {
  await main({ config, waitForShutdown: async () => { process.stdout.write("work-test daemon ready\\n"); await new Promise(() => {}); } });
}
`;

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

const environment = (root: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    USER: "work-test-owner",
    ACP_MCP_TOKEN: "work-test-mcp-token",
    ACP_OPERATOR_TOKEN: "work-test-operator-token",
    ACP_OPERATOR_ACTOR: "work-test-owner",
    // Nothing here may reach a Buzz relay: the daemon's Buzz CLI is one that does nothing.
    ACP_BUZZ_BINARY: "/usr/bin/false",
  };
  for (const name of [
    "ACP_STATE_DIR", "ACP_BUZZ_INGRESS_SECRET", "ACP_BUZZ_ALLOWED_ACTORS", "BUZZ_PRIVATE_KEY", "ACP_BUZZ_CHANNEL",
    "ACP_CANONICAL_SESSIONS_JSON", "ACP_CANONICAL_CTO_PEER_PROTOCOL", "ACP_CANONICAL_CTO_BUZZ_PURPOSE", "ACP_GITHUB_APP_ENV_FILE",
    "ACP_GITHUB_APP_PRIVATE_KEY_PATH", "ACP_OPERATOR_TOKEN_FILE",
  ]) delete env[name];
  return env;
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

/** A short state root under /tmp: a Unix socket path must fit in sockaddr_un. Never the live one. */
const stateRoot = (): { root: string; runner: string; env: NodeJS.ProcessEnv } => {
  const root = mkdtempSync(join("/tmp", "acp-work-"));
  roots.push(root);
  expect(isWithin(root, LIVE_STATE_ROOT)).toBe(false);
  const runner = join(root, "runner.mts");
  writeFileSync(runner, RUNNER);
  return { root, runner, env: environment(root) };
};

const startDaemon = async (runner: string, root: string, env: NodeJS.ProcessEnv): Promise<{ stop(): Promise<Run> }> => {
  const child = spawn(process.execPath, ["--import", "tsx", runner, "daemon", root], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let stdout = "";
  let stderr = "";
  const exited = new Promise<Run>((resolve) => child.once("exit", (code) => resolve({ code, stdout, stderr })));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the daemon did not start\nstdout:\n${stdout}\nstderr:\n${stderr}`)), 60_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes("work-test daemon ready")) {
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
    stop: async () => {
      child.kill("SIGTERM");
      return exited;
    },
  };
};

type StepRow = { kind: string; status: string; target_session_id: string };
const stepRows = (root: string, step: string): StepRow[] => {
  const db = new Db(join(root, ".agent-control-plane", "state.sqlite"));
  try {
    return db.all<StepRow>(
      "SELECT kind, status, target_session_id FROM outbox WHERE json_extract(payload_json, '$.workStep') = ? ORDER BY rowid",
      [step],
    );
  } finally {
    db.close();
  }
};

describe("agentctl work against a real daemon (PRD §12)", () => {
  it("adds, lists, finishes a step, answers a repeated done, refuses a late one and an unknown step, and says when no daemon runs", { timeout: 240_000 }, async () => {
    const { root, runner, env } = stateRoot();
    expect((await run([runner, "seed", root], env)).stdout).toContain("seeded");
    const daemon = await startDaemon(runner, root, env);
    // The CLI reads no token: the operator credential is not in its environment at all.
    const cliEnv: NodeJS.ProcessEnv = { ...env, ACP_STATE_DIR: join(root, ".agent-control-plane") };
    delete cliEnv["ACP_OPERATOR_TOKEN"];
    const work = (args: string[], input?: string) => run([join(ROOT, "src/cli/agentctl.ts"), "work", ...args], cliEnv, input);

    const added = await work(["add", "login bug", "--project", "work-test", "--request", "-"], "fix the login bug\n");
    expect(added, added.stderr).toMatchObject({ code: 0 });
    expect(added.stdout).toContain("w1 open at triage, open step w1.1");

    const listed = await work(["list"]);
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stdout).toMatch(/w1\s+p1\s+triage\s+w1\.1\s+cto/);

    // The disk clean-up is off in the daemon as it is made: whoever starts it, nothing is removed.
    const clean = await run([join(ROOT, "src/cli/agentctl.ts"), "disk", "clean"], cliEnv);
    expect(clean.code, clean.stdout).not.toBe(0);
    expect(clean.stdout + clean.stderr).toContain("the disk clean-up is off: nothing was removed");
    const json = JSON.parse((await work(["list", "--json"])).stdout) as Array<{ item: string; step: string; waiting: string }>;
    expect(json).toEqual([expect.objectContaining({ item: "w1", step: "w1.1", waiting: "cto" })]);

    // The step was queued for the project's CTO as the add committed.
    expect(stepRows(root, "w1.1").map((row) => row.kind)).toEqual(["WORK_STEP"]);

    const done = await work(["done", "w1.1", "one", "--note", "one PR"]);
    expect(done.code, done.stderr).toBe(0);
    expect(done.stdout).toContain("w1 open at build, open step w1.2");

    const again = await work(["done", "w1.1", "one"]);
    expect(again.code, again.stdout).toBe(0);
    expect(again.stdout).toContain("w1.1 was already closed with one");

    const late = await work(["done", "w1.1", "many"]);
    expect(late.code).toBe(1);
    expect(late.stdout).toMatch(/refused \(CONFLICT\): w1\.1 is not open; it ended with one at \S+; the open step is w1\.2/u);

    const unknown = await work(["done", "w9.1", "ok"]);
    expect(unknown.code).toBe(1);
    expect(unknown.stdout).toContain("refused (NOT_FOUND): there is no step w9.1");

    const shown = await work(["show", "w1"]);
    expect(shown.code, shown.stderr).toBe(0);
    expect(shown.stdout).toMatch(/w1\.1\s+triage\s+one/);
    expect(shown.stdout).toContain("request: fix the login bug");

    const problem = await work(["problem", "w1.2", "the test login does not work"]);
    expect(problem.stdout).toContain("recorded on w1.2");

    const stopped = await daemon.stop();
    expect(stopped.stderr).not.toContain("the stop did not complete");

    const none = await work(["list"]);
    expect(none.code).toBe(1);
    expect(none.stderr).toContain("agentcpd is not running or not answering");
    expect(none.stderr).toContain("agentcpd.work.sock");
  });
});

describe("the delivery pass across processes (PRD §9)", () => {
  it("heals at the next start a step committed by a process killed before its delivery, and adds nothing at the start after", { timeout: 240_000 }, async () => {
    const { root, runner, env } = stateRoot();
    await run([runner, "seed", root], env);
    const killed = await run([runner, "commit-and-die", root], env);
    expect(killed.stdout).toContain("committed w1.1");
    expect(stepRows(root, "w1.1")).toEqual([]);

    const first = await startDaemon(runner, root, env);
    await first.stop();
    const after = stepRows(root, "w1.1");
    expect(after.map((row) => [row.kind, row.status])).toEqual([["WORK_STEP", "PENDING"]]);

    const second = await startDaemon(runner, root, env);
    await second.stop();
    expect(stepRows(root, "w1.1")).toEqual(after);
  });

  it("gives one row for two passes run at the same moment by two processes", { timeout: 240_000 }, async () => {
    const { root, runner, env } = stateRoot();
    await run([runner, "seed", root], env);
    const killed = await run([runner, "commit-and-die", root], env);
    expect(killed.stdout).toContain("committed w1.1");
    const at = String(Date.now() + 4_000);
    const [a, b] = await Promise.all([run([runner, "pass", root, at], env), run([runner, "pass", root, at], env)]);
    expect([a.code, b.code], `${a.stderr}\n${b.stderr}`).toEqual([0, 0]);
    const enqueued = [a, b].map((one) => Number(/enqueued (\d+)/.exec(one.stdout)?.[1]));
    expect(enqueued.reduce((sum, n) => sum + n, 0)).toBe(1);
    expect(stepRows(root, "w1.1")).toHaveLength(1);
  });
});
