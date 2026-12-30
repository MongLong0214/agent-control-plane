import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, expect, it } from "vitest";

import { type CtoPorts, type CtoRecord, type HandoverRecord, runCtoCommand } from "../../src/cli/cto-command.ts";
import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { SingleInstanceLock } from "../../src/db/single-instance.ts";
import { ctoHandoffFile } from "../../src/runtime/cto-channel-launch.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const stragglers: ChildProcess[] = [];
afterEach(() => {
  for (const child of stragglers.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

/**
 * #1596 — the CTO's own operator message and the rotation hook both ran `agentctl cto relaunch x-brain --fresh --apply`;
 * each stopped the old claude and each started the new conversation, so two claudes ran one session id. One applied
 * fresh run per project at a time: another changes nothing and names the one running. The host is stated by the test;
 * the lock is the real one, in the run's state directory.
 */

const PROJECT = "x-brain";
const OLD = "77777777-7777-4777-8777-777777777777";
const NEW = "88888888-8888-4888-8888-888888888888";
const ACTOR = "a".repeat(64);
const FRESH = ["relaunch", PROJECT, "--fresh", "--apply"];
const HOLDER = fileURLToPath(new URL("../helpers/lock-holder-process.ts", import.meta.url));

const host = (claude: Array<{ pid: number; argv: string[] }> = []) => {
  const home = tempDir("acp-cto-fresh-");
  const stateDir = join(home, "state");
  const cwd = join(home, "work");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [realpathSync(cwd)]: { hasTrustDialogAccepted: true } } }));
  mkdirSync(dirname(ctoHandoffFile(home, PROJECT)), { recursive: true });
  writeFileSync(ctoHandoffFile(home, PROJECT), "where the work stands");
  // The old conversation's transcript, quiet for two minutes: the CTO is between turns.
  const transcripts = join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(transcripts, { recursive: true });
  writeFileSync(join(transcripts, `${OLD}.jsonl`), "{}\n");
  const quiet = new Date(Date.now() - 120_000);
  utimesSync(join(transcripts, `${OLD}.jsonl`), quiet, quiet);
  const record: CtoRecord = {
    projectId: PROJECT, name: PROJECT, retiredAt: null, kind: "canonical", repositories: [], conversation: OLD, generation: 4,
    // The bound session's process is gone: nothing is left to stop.
    session: { pid: 999_999, startedAt: "darwin-tv:1.000000", workdir: cwd }, room: "843af167-67ce-48d8-8ed8-605252611cbc", actorId: ACTOR,
    resident: null, lastBuzzAt: null,
  };
  const uid = process.getuid!();
  const running = (pid: number) => claude.find((one) => one.pid === pid);
  // A clock the waits advance, so a step that waits gives up at once instead of polling for minutes.
  let clock = Date.now();
  const seen = { lines: [] as Record<string, unknown>[], methods: [] as string[], runs: [] as string[][], detached: [] as string[] };
  const handovers = new Map<string, HandoverRecord>();
  const ports: CtoPorts = {
    home, stateDir, databasePath: join(stateDir, "state.sqlite"),
    env: { ACP_OPERATOR_TOKEN: "operator-token", ACP_CLAUDE_BINARY: "/opt/claude/claude" },
    operator: { request: async (method) => { seen.methods.push(method); return allow(ReasonCode.OK, {}); } },
    state: {
      projects: () => [record], project: () => record, openRuns: () => [],
      // The database's scope: every conversation a transfer of the project names.
      roleScope: () => ({ projectId: PROJECT, conversationIds: [OLD, NEW], checkouts: [], bound: [] }),
      pendingTransfer: () => ({ from: OLD, to: NEW }),
    },
    run: (bin, args) => { seen.runs.push([bin, ...args]); return { status: 0, stdout: "", stderr: "" }; },
    ctoProcesses: {
      table: async () => [{ pid: process.pid, ppid: 1, uid, startedAt: "Wed Dec  9 02:40:00 2026", command: "node agentctl" },
        ...claude.map((one) => ({ pid: one.pid, ppid: 1, uid, startedAt: "Wed Dec  9 02:42:00 2026", command: one.argv.join(" ") }))],
      argv: (pid) => running(pid)?.argv ?? null,
      cwds: async (pids) => new Map(pids.map((pid) => [pid, cwd])),
      tmuxPanes: async () => new Map(),
      alive: (pid) => running(pid) !== undefined,
      startToken: (pid) => (running(pid) ? `darwin-tv:${pid}.000000` : null),
    },
    startToken: (pid) => (running(pid) ? `darwin-tv:${pid}.000000` : null),
    kernelGone: (pid) => running(pid) === undefined,
    signal: () => { throw new Error("nothing is signalled here"); },
    files: {
      exists: existsSync,
      read: (path) => readFileSync(path, "utf8"),
      replace: (path, body, mode = 0o600) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body, { mode }); },
      move: (from, to) => renameSync(from, to),
      remove: (path) => rmSync(path, { recursive: true, force: true }),
      mtimeMs: (path) => { try { return statSync(path).mtimeMs; } catch { return null; } },
      real: (path) => { try { const at = realpathSync(path); return { path: at, directory: statSync(at).isDirectory() }; } catch { return null; } },
    },
    publicKeyOf: () => ACTOR,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    newUuid: () => randomUUID(),
    write: (line) => { seen.lines.push(line); },
    handovers: {
      get: (conversation) => handovers.get(conversation) ?? null,
      record: (row) => { handovers.set(row.conversation, { ...row, movedAt: null, finishedAt: null }); },
      moved: (conversation, at) => { const row = handovers.get(conversation); if (row) row.movedAt = at; },
      remove: (conversation) => { if (handovers.get(conversation)?.movedAt == null) handovers.delete(conversation); },
      ended: (conversation, reason) => { const row = handovers.get(conversation); if (row) row.finishReason = reason; },
      tmuxClosed: (conversation) => { const row = handovers.get(conversation); if (row) row.tmux = null; },
      unfinished: () => [...handovers.values()].filter((row) => row.finishedAt == null),
    },
    node: process.execPath,
    scripts: { provisioner: null },
    detach: (log) => { seen.detached.push(log); return 4242; },
  };
  const lockPath = join(stateDir, `cto-fresh-${PROJECT}.lock`);
  return { ports, seen, lockPath, log: join(stateDir, `cto-fresh-${PROJECT}.log`) };
};

it("a second relaunch --fresh while one runs changes nothing and names the running one; once it ends, the next runs", async () => {
  const { ports, seen, lockPath, log } = host();
  const first = new SingleInstanceLock(lockPath);
  expect(first.acquire(new Date().toISOString()).allowed).toBe(true);

  // Asked from the CTO's shell, and in the detached child: neither detaches, transfers, stops or starts anything.
  expect(await runCtoCommand(FRESH, ports)).toBe(0);
  expect(await runCtoCommand(FRESH, { ...ports, env: { ...ports.env, ACP_CTO_FRESH_DETACHED: "1" } })).toBe(0);
  for (const line of seen.lines) expect(line).toMatchObject({ alreadyRunning: { pid: process.pid }, log, nothingChanged: true });
  expect(seen.lines).toHaveLength(2);
  expect(seen.detached).toEqual([]);
  // No token, so nothing is asked of the daemon before the lock is seen held.
  expect(seen.methods).toEqual([]);
  expect(seen.runs).toEqual([]);

  first.release();
  expect(await runCtoCommand(FRESH, ports)).toBe(0);
  expect(seen.detached).toEqual([log]);
});

it("a fresh run that crashed while holding the lock leaves nothing to clear", async () => {
  const { ports, seen, lockPath, log } = host();
  // A run in its own process holding the real lock, then killed mid-plan.
  const state = tempDir("acp-cto-fresh-holder-");
  const holder = spawn(process.execPath, ["--experimental-transform-types", HOLDER, state, "run", "lock", lockPath], {
    cwd: process.cwd(), env: { ...process.env, TMPDIR: "/private/tmp" }, stdio: ["ignore", "ignore", "inherit"],
  });
  stragglers.push(holder);
  writeFileSync(join(state, "go"), "go");
  for (const deadline = Date.now() + 60_000; !existsSync(join(state, "run.result"));) {
    if (Date.now() > deadline) throw new Error("the holder never reported");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(JSON.parse(readFileSync(join(state, "run.result"), "utf8"))).toMatchObject({ allowed: true, held: true });

  expect(await runCtoCommand(FRESH, ports)).toBe(0);
  expect(seen.lines).toEqual([expect.objectContaining({ alreadyRunning: expect.objectContaining({ pid: holder.pid }), log })]);
  expect(seen.detached).toEqual([]);

  holder.kill("SIGKILL");
  await once(holder, "exit");
  expect(await runCtoCommand(FRESH, ports)).toBe(0);
  expect(seen.detached).toEqual([log]);
});

it("the launch starts no claude while a process already runs the new conversation", async () => {
  // An earlier attempt's claude on the new conversation, without its channel: the launch is neither skipped nor repeated.
  const { ports, seen } = host([{ pid: 70_001, argv: ["/opt/claude/claude", "--session-id", NEW, "--permission-mode", "bypassPermissions"] }]);
  expect(await runCtoCommand(FRESH, { ...ports, env: { ...ports.env, ACP_CTO_FRESH_DETACHED: "1" } })).toBe(1);
  expect(seen.lines).toContainEqual(expect.objectContaining({ step: "launch", result: "failed", reason: expect.stringContaining(`pid=70001`) }));
  expect(seen.lines).toContainEqual(expect.objectContaining({ step: "launch", result: "failed", reason: expect.stringContaining(`conversation=${NEW}`) }));
  expect(seen.runs.filter(([bin, verb]) => bin === "tmux" && (verb === "new-session" || verb === "new-window"))).toEqual([]);
});
