import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { startWorkSocket, type LocalWorkListener } from "../../src/daemon/agentcpd.ts";
import type { ControlPlane } from "../../src/app/control-plane.ts";
import { WorkRuns, type RunRecord } from "../../src/flow/work-runs.ts";
import { WorkService } from "../../src/flow/work-service.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { flowWorld, value, type FlowWorld } from "../helpers/flow-world.ts";
import { isWithin, LIVE_STATE_ROOT } from "../helpers/live-state-root.ts";

/**
 * `agentctl work run` with real processes (PRD §12; packet A5 §3): the real CLI asks a real work socket, a detached
 * supervisor runs the command and pokes the socket at its end. The asking process dies, the daemon dies and comes back, the
 * supervisor is killed: each time the step's holder is told exactly once. Never the live state root.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const roots: string[] = [];
const children: ChildProcess[] = [];
const groups: number[] = [];

afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const group of groups.splice(0)) {
    try {
      process.kill(-group, "SIGKILL");
    } catch {
      /* gone */
    }
  }
});
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  cleanupTempDirs();
});

/** A daemon's part of `work run`: the work socket and the runs folder over the world's database. */
const daemon = async (w: FlowWorld, stateDir: string): Promise<{ runs: WorkRuns; listener: LocalWorkListener }> => {
  const runs = new WorkRuns({ stateDir, db: w.db, clock: w.clock, outbox: w.core.outbox, ledger: w.ledger, onProblem: () => undefined });
  const workService = new WorkService({ db: w.db, audit: w.core.audit, ledger: w.ledger, delivery: w.delivery, runs });
  const cp = { workService, stepDelivery: w.delivery, bindings: w.core.bindings } as unknown as Pick<ControlPlane, "workService" | "stepDelivery" | "bindings">;
  const listener = await startWorkSocket(cp, stateDir, { lock: { held: () => true } });
  runs.scan();
  return { runs, listener };
};

const setup = async () => {
  const w = await flowWorld();
  // A short root under /tmp: a Unix socket path must fit in sockaddr_un.
  const stateDir = mkdtempSync(join("/tmp", "acp-run-"));
  roots.push(stateDir);
  expect(isWithin(stateDir, LIVE_STATE_ROOT)).toBe(false);
  const env: NodeJS.ProcessEnv = { ...process.env, ACP_STATE_DIR: stateDir, HOME: stateDir };
  delete env["ACP_OPERATOR_TOKEN"];
  return { w, stateDir, env };
};

/** The CLI, in a process group of its own that also holds a shell which outlives it, as a session would. */
const cli = (env: NodeJS.ProcessEnv, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string; group: number }> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "src/cli/agentctl.ts"), "work", ...args], { cwd: ROOT, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    groups.push(child.pid!);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, stdout, stderr, group: child.pid! }));
  });

const until = async (what: string, check: () => boolean, timeoutMs = 60_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen in ${timeoutMs / 1000}s`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

const record = (stateDir: string, id: string): RunRecord => JSON.parse(readFileSync(join(stateDir, "work-runs", `${id}.json`), "utf8")) as RunRecord;
const told = (w: FlowWorld, id: string) => w.rows(`work-run:${id}:`);
const idOf = (stdout: string): string => /^started (\S+) on /.exec(stdout)?.[1] ?? "";
/** The supervisor writes its record once it runs, a moment after the CLI returned. */
const recorded = async (stateDir: string, id: string): Promise<RunRecord> => {
  await until("the run's record", () => existsSync(join(stateDir, "work-runs", `${id}.json`)));
  return record(stateDir, id);
};

describe("agentctl work run", () => {
  it("survives the session that asked, and its holder is told once with the exit code, duration, end of the log and its path", { timeout: 120_000 }, async () => {
    const { w, stateDir, env } = await setup();
    const { runs, listener } = await daemon(w, stateDir);
    const item = w.add();
    const step = `w${item.id}.1`;
    const started = await cli(env, ["run", step, "--", "sh", "-c", "sleep 2; echo the build passed; exit 0"]);
    expect(started.code, started.stderr).toBe(0);
    const id = idOf(started.stdout);
    expect(started.stdout).toContain(`log: ${join(stateDir, "work-runs", `${id}.log`)}`);
    // The session that asked goes away with its whole process group.
    try {
      process.kill(-started.group, "SIGKILL");
    } catch {
      /* already gone */
    }
    const file = join(stateDir, "work-runs", `${id}.json`);
    await recorded(stateDir, id);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(record(stateDir, id)).toMatchObject({ step, argv: ["sh", "-c", "sleep 2; echo the build passed; exit 0"] });
    runs.scan();
    expect(runs.running(step)).toBe(true);

    await until("the end told", () => told(w, id).length === 1);
    expect(record(stateDir, id)).toMatchObject({ exitCode: 0 });
    expect(runs.running(step)).toBe(false);
    expect(runs.lastEnd(step)).toBe(record(stateDir, id).endedAt);
    const text = told(w, id)[0]!.payload.text;
    expect(text).toContain(`[work run ${id}] ${step}: sh -c sleep 2; echo the build passed; exit 0`);
    expect(text).toMatch(/ended with exit code 0, after \d+s\./);
    expect(text).toContain(`log: ${join(stateDir, "work-runs", `${id}.log`)}`);
    expect(text).toContain("the build passed");
    expect(told(w, id)[0]).toMatchObject({ kind: "WORK_STEP" });
    runs.scan();
    runs.scan();
    expect(told(w, id)).toHaveLength(1);
    await listener.close();
  });

  it("tells once a run that ended while no daemon ran, at the next start, and not again after another", { timeout: 120_000 }, async () => {
    const { w, stateDir, env } = await setup();
    let up = await daemon(w, stateDir);
    const item = w.add();
    const step = `w${item.id}.1`;
    const started = await cli(env, ["run", step, "--", "sh", "-c", "sleep 2; echo broken >&2; exit 3"]);
    const id = idOf(started.stdout);
    // The daemon dies before the command ends; the supervisor's poke reaches nobody.
    await up.listener.close();
    await recorded(stateDir, id);
    await until("the run's end written", () => record(stateDir, id).endedAt !== undefined);
    expect(told(w, id)).toEqual([]);
    up = await daemon(w, stateDir);
    expect(told(w, id)).toHaveLength(1);
    expect(told(w, id)[0]!.payload.text).toContain("ended with exit code 3");
    expect(told(w, id)[0]!.payload.text).toContain("broken");
    await up.listener.close();
    up = await daemon(w, stateDir);
    up.runs.scan();
    expect(told(w, id)).toHaveLength(1);
    await up.listener.close();
  });

  it("tells once that the result is unknown when the supervisor is killed", { timeout: 120_000 }, async () => {
    const { w, stateDir, env } = await setup();
    const { runs, listener } = await daemon(w, stateDir);
    const item = w.add();
    const step = `w${item.id}.1`;
    const started = await cli(env, ["run", step, "--", "sleep", "60"]);
    const id = idOf(started.stdout);
    const supervisor = (await recorded(stateDir, id)).pid;
    groups.push(supervisor);
    runs.scan();
    expect(runs.running(step)).toBe(true);
    // The supervisor and its command go together: they share its process group.
    process.kill(-supervisor, "SIGKILL");
    await until("the supervisor gone", () => {
      try {
        process.kill(supervisor, 0);
        return false;
      } catch {
        return true;
      }
    });
    runs.scan();
    runs.scan();
    expect(told(w, id)).toHaveLength(1);
    expect(told(w, id)[0]!.payload.text).toContain("ended without a result: its supervisor is gone, so the exit code is unknown");
    expect(record(stateDir, id)).toMatchObject({ unknown: true, exitCode: null });
    expect(runs.running(step)).toBe(false);
    await listener.close();
  });

  it("refuses a step that is no longer open, and tells the item's open step when the step closed meanwhile", { timeout: 120_000 }, async () => {
    const { w, stateDir, env } = await setup();
    const { runs, listener } = await daemon(w, stateDir);
    const item = w.add();
    const step = `w${item.id}.1`;
    const started = await cli(env, ["run", step, "--", "sh", "-c", "sleep 2"]);
    const id = idOf(started.stdout);
    value(w.ledger.done(step, "one"));
    const refused = await cli(env, ["run", step, "--", "true"]);
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain(`refused (CONFLICT): ${step} is not open; the open step is w${item.id}.2`);
    expect(readdirSync(join(stateDir, "work-runs")).filter((name) => name.endsWith(".json"))).toHaveLength(1);
    await until("the end told", () => told(w, id).length === 1);
    expect(told(w, id)[0]!.payload).toMatchObject({ workStep: `w${item.id}.2` });
    expect(told(w, id)[0]!.payload.text).toContain(`${step} has closed since; the item's open step is w${item.id}.2`);
    runs.scan();
    expect(told(w, id)).toHaveLength(1);

    const empty = mkdtempSync(join("/tmp", "acp-none-"));
    roots.push(empty);
    const none = await cli({ ...env, ACP_STATE_DIR: empty }, ["run", `w${item.id}.2`, "--", "true"]);
    expect(none.code).toBe(1);
    expect(none.stderr).toContain("nothing was started");
    await listener.close();
  });
});
