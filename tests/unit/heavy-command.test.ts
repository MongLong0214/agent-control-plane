import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Db } from "../../src/db/database.ts";
import { runLoadCommand } from "../../src/cli/load-command.ts";
import { startWorkSocket, type LocalWorkListener } from "../../src/daemon/agentcpd.ts";
import { GB } from "../../src/load/load-policy.ts";
import { LoadService } from "../../src/load/load-service.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

/** The real `deploy/heavy` against a real work socket, with small real commands. */

const HEAVY = fileURLToPath(new URL("../../deploy/heavy", import.meta.url));
const PYTHON = existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
const NOW = new Date().toISOString();

let db: Db;
let svc: LoadService;
let socket: LocalWorkListener;
let stateDir: string;
let checkout: string;

/** The environment of a caller outside any heavy job: an inherited HEAVY_INSIDE would skip the daemon. */
const env = (over: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("HEAVY_")));
  return { ...base, ACP_STATE_DIR: stateDir, HEAVY_ASK_S: "0.2", HEAVY_SAMPLE_S: "0.2", ...over };
};

const heavy = (args: string[], over: Record<string, string> = {}, cwd = checkout) => {
  const child = spawn(PYTHON, [HEAVY, ...args], { cwd, env: env(over), stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  const done = new Promise<{ code: number | null; stderr: string; stdout: string }>((resolve) => {
    child.once("close", (code) => resolve({ code, stderr, stdout }));
  });
  return { child, done, stderr: () => stderr };
};

const until = async (what: () => boolean, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

const running = (): { job: string; footprint: number }[] => (svc.status() as { running: { job: string; footprint: number }[] }).running;

beforeAll(async () => {
  db = new Db(":memory:");
  checkout = tempDir("acp-heavy-checkout-");
  stateDir = tempDir("acp-heavy-state-");
  db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('p1', 'p1', ?)", [NOW]);
  db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('p2', 'p2', ?)", [NOW]);
  db.run(
    `INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at)
     VALUES ('r1', 'github:acme/one', ?, 'p1', 'primary', ?)`,
    [checkout, NOW],
  );
  let ticks = 0;
  let ahead = 0;
  // A quiet machine, and a daemon past its first ten seconds, so admission depends only on the settings a test changes.
  svc = new LoadService({
    db,
    clock: { now: () => new Date(Date.now() + ahead), nowIso: () => new Date(Date.now() + ahead).toISOString() },
    machine: { read: () => Promise.resolve({ free: 40 * GB, pressure: "normal", swap: 0, cpu: { idle: 95 * (ticks += 1), total: 100 * ticks } }) },
  });
  svc.handle("load.ask", { job: "j1", pid: 1, cwd: "/", argv: ["true"], since: 0 });
  ahead = 20_000;
  svc.sweep();
  await svc.sample();
  await svc.sample();
  svc.start();
  const cp = {
    workService: { handle: () => ({ allowed: false, reasonCode: "INVALID_ARGUMENT", message: "not here" }) },
    stepDelivery: { deliverOpenSteps: () => ({ enqueued: [], withdrawn: [] }) },
    bindings: { onSwitch: () => () => undefined },
    loadService: svc,
  } as unknown as Parameters<typeof startWorkSocket>[0];
  socket = await startWorkSocket(cp, stateDir, { lock: { held: () => true } });
});

afterAll(async () => {
  await socket.close();
  svc.stop();
  db.close();
  cleanupTempDirs();
});

describe("heavy", () => {
  it("passes the exit code on, and the daemon records the job", async () => {
    const { done } = heavy(["sh", "-c", "exit 7"]);
    expect((await done).code).toBe(7);
    expect(db.all("SELECT project_id, kind, exit_code FROM load_jobs")).toEqual([{ project_id: "p1", kind: "exit", exit_code: 7 }]);
  }, 20_000);

  it("passes a signal on to the job and exits as the job did", async () => {
    const run = heavy(["sleep", "30"]);
    // The first beat comes once the job runs and its signals are passed on.
    await until(() => (running()[0]?.footprint ?? 0) > 0);
    run.child.kill("SIGTERM");
    expect((await run.done).code).toBe(128 + 15);
    await until(() => running().length === 0);
  }, 20_000);

  it("passes a signal on to a child in a process group of its own", async () => {
    const file = join(tempDir("acp-heavy-group-"), "pid");
    const parent = `import subprocess, sys; p = subprocess.Popen(["sleep", "30"], start_new_session=True); open(sys.argv[1], "w").write(str(p.pid)); p.wait()`;
    const run = heavy([PYTHON, "-c", parent, file]);
    await until(() => existsSync(file) && readFileSync(file, "utf8") !== "" && (running()[0]?.footprint ?? 0) > 0);
    const pid = Number(readFileSync(file, "utf8"));
    run.child.kill("SIGTERM");
    await run.done;
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
  }, 20_000);

  it("stays with its job when the process table cannot be read", async () => {
    const run = heavy(["/bin/sh", "-c", "/bin/sleep 1; exit 6"], { PATH: tempDir("acp-heavy-nopath-") });
    expect((await run.done).code).toBe(6);
    expect(db.get("SELECT exit_code FROM load_jobs ORDER BY id DESC LIMIT 1")).toEqual({ exit_code: 6 });
  }, 20_000);

  it("runs a nested heavy at once, inside the job that holds the only place", async () => {
    expect(svc.handle("load.set", { at_once: 1 }).allowed).toBe(true);
    try {
      const { done } = heavy(["sh", "-c", `"${PYTHON}" "${HEAVY}" sh -c 'exit 3'`]);
      expect((await done).code).toBe(3);
    } finally {
      svc.handle("load.set", { at_once: 8 });
    }
  }, 20_000);

  it("kills the whole process tree over HEAVY_MAX_GB", async () => {
    const { done } = heavy([PYTHON, "-c", "import time; b = b'x' * (200 * 1024 * 1024); time.sleep(30)"], { HEAVY_MAX_GB: "0.05" });
    const result = await done;
    expect(result.code, result.stderr).toBe(137);
    expect(result.stderr).toMatch(/heavy: KILLED: process tree memory .* > limit 0.05 GB/u);
  }, 20_000);

  it("waits while new jobs are held, says why, and resumes when they are released", async () => {
    expect(svc.handle("load.hold", {}).allowed).toBe(true);
    const run = heavy(["true"]);
    try {
      await until(() => run.stderr().includes("heavy: waiting: new jobs are held"));
      const status = heavy(["--status"]);
      expect((await status.done).stdout).toMatch(/waiting 1\n {2}j\d+ p1 true .*: new jobs are held/u);
    } finally {
      svc.handle("load.release", {});
    }
    const result = await run.done;
    expect(result.code).toBe(0);
    expect(result.stderr).toMatch(/heavy: resumed \(waited \d+s\)/u);
  }, 20_000);

  it("names its project from ACP_PROJECT_ID, else from the git directory of a worktree outside the checkout", async () => {
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
    git(checkout, "init", "-q");
    git(checkout, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "first");
    const worktree = join(tempDir("acp-heavy-wt-"), "wt");
    git(checkout, "worktree", "add", "-q", worktree);
    expect((await heavy(["sh", "-c", "exit 4"], {}, worktree).done).code).toBe(4);
    expect((await heavy(["sh", "-c", "exit 5"], { ACP_PROJECT_ID: "p2" }, worktree).done).code).toBe(5);
    expect(db.all("SELECT project_id, exit_code FROM load_jobs WHERE exit_code IN (4, 5) ORDER BY exit_code")).toEqual([
      { project_id: "p1", exit_code: 4 },
      { project_id: "p2", exit_code: 5 },
    ]);
  }, 20_000);

  it("agentctl load changes the settings and shows them", async () => {
    const out: string[] = [];
    const io = { socketPath: socket.socketPath, stdout: { write: (text: string) => out.push(text) }, stderr: { write: (text: string) => out.push(text) } };
    expect(await runLoadCommand(["set", "at_once=6"], io)).toBe(0);
    expect(await runLoadCommand(["project", "p1", "priority=1", "cap=2"], io)).toBe(0);
    expect(await runLoadCommand(["hold", "p1"], io)).toBe(0);
    expect(await runLoadCommand(["stop", "j1"], io)).toBe(1);
    expect(await runLoadCommand(["set", "six"], io)).toBe(2);
    out.length = 0;
    expect(await runLoadCommand([], io)).toBe(0);
    expect(out.join("")).toMatch(/^running 0 of 6 at once\nwaiting 0\nmachine: free 40.0 GB, pressure normal, swap grew 0.0 GB in 10 minutes, CPU idle 95%\ntoday: \d+ jobs/u);
    expect(out.join("")).toMatch(/settings: at_once=6\n {2}p1: priority=1 cap=2 held\n$/u);
    await runLoadCommand(["release"], io);
    await runLoadCommand(["project", "p1", "cap=none"], io);
    await runLoadCommand(["set", "at_once=8"], io);
  });

  it("falls back to one job at a time behind a file lock when no daemon answers", async () => {
    const away = tempDir("acp-heavy-away-");
    const file = join(away, "order");
    const job = ["sh", "-c", `echo start >> "${file}"; sleep 1; echo end >> "${file}"`];
    const runs = [heavy(job, { ACP_STATE_DIR: away, HEAVY_AWAY_S: "0.3" }), heavy(job, { ACP_STATE_DIR: away, HEAVY_AWAY_S: "0.3" })];
    const results = await Promise.all(runs.map((run) => run.done));
    expect(results.map((result) => result.code)).toEqual([0, 0]);
    expect(readFileSync(file, "utf8")).toBe("start\nend\nstart\nend\n");
    expect(results.some((result) => /heavy: the daemon has not answered for \d+s; running one job at a time behind/u.test(result.stderr))).toBe(true);
  }, 20_000);
});
