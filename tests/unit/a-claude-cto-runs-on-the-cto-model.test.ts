import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { type CtoPorts, type CtoRecord, runCtoCommand } from "../../src/cli/cto-command.ts";
import { ManualClock } from "../../src/core/clock.ts";
import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { ClaudeCliAdapter, __testing } from "../../src/runtime/cli-adapters.ts";
import { BUZZ_CHANNEL_SERVER, CHANNEL_DEV_FLAG, CTO_CLAUDE_EFFORT, CTO_CLAUDE_MODEL, ctoCommandLine, ctoModelArgs } from "../../src/runtime/cto-channel-launch.ts";
import { withBootstrapRuntime } from "../helpers/bootstrap-cto-fixture.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);
afterEach(() => __testing.setRunCli(null));

/**
 * Every Claude CTO runs on the CTO model at the CTO effort (owner instruction of 2026-12-22). A relaunch used to copy
 * --model and --effort from the running session, so a CTO started on another model kept it at every relaunch.
 */

const PROJECT = "pinned";
const CONVERSATION = "77777777-7777-4777-8777-777777777777";
const ACTOR = "a".repeat(64);
const ROOM = "843af167-67ce-48d8-8ed8-605252611cbc";
const CLAUDE = 900_100;
const PINNED = ["--model", CTO_CLAUDE_MODEL, "--effort", CTO_CLAUDE_EFFORT];

/** A canonical CTO whose claude runs with `argv`, or runs nowhere (null); `launcher` is a launcher an earlier run left. */
const host = (input: { argv: string[] | null; launcher?: (cwd: string) => Record<string, unknown> }) => {
  const home = tempDir("acp-cto-model-");
  const stateDir = join(home, "state");
  const cwd = join(home, "work");
  for (const dir of [stateDir, cwd]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [realpathSync(cwd)]: { hasTrustDialogAccepted: true } } }));
  const clock = Date.now();
  // The conversation has been quiet for two minutes: the CTO is between turns.
  const transcripts = join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(transcripts, { recursive: true });
  writeFileSync(join(transcripts, `${CONVERSATION}.jsonl`), "{}\n");
  const quiet = new Date(clock - 120_000);
  utimesSync(join(transcripts, `${CONVERSATION}.jsonl`), quiet, quiet);
  const launcher = join(stateDir, `cto-launch-${PROJECT}.sh`);
  if (input.launcher) writeFileSync(launcher, `#!/bin/sh\n# cto-launch: ${JSON.stringify(input.launcher(cwd))}\nexec /bin/false\n`, { mode: 0o700 });

  const record: CtoRecord = {
    projectId: PROJECT, name: PROJECT, retiredAt: null, kind: "canonical", repositories: [], conversation: CONVERSATION, generation: 4,
    session: { pid: CLAUDE, startedAt: `darwin-tv:${CLAUDE}.000000`, workdir: cwd }, room: ROOM, actorId: ACTOR,
    resident: null, lastBuzzAt: null,
  };
  const uid = process.getuid!();
  const alive = new Set(input.argv ? [CLAUDE] : []);
  const startToken = (pid: number): string | null => (alive.has(pid) ? `darwin-tv:${pid}.000000` : null);
  const lines: Record<string, unknown>[] = [];
  const ports: CtoPorts = {
    home, stateDir, databasePath: join(stateDir, "state.sqlite"),
    env: { ACP_OPERATOR_TOKEN: "operator-token", ACP_CLAUDE_BINARY: "/opt/claude/claude" },
    operator: { request: async () => allow(ReasonCode.OK, {}) },
    state: {
      projects: () => [record], project: () => record, openRuns: () => [],
      roleScope: () => ({ projectId: PROJECT, conversationIds: [CONVERSATION], checkouts: [], bound: [] }),
      pendingTransfer: () => null,
    },
    // tmux starts nothing here, so every run ends at the launch step, after it wrote the launcher it would start.
    run: () => ({ status: 0, stdout: "", stderr: "" }),
    ctoProcesses: {
      table: async () => [{ pid: process.pid, ppid: 1, uid, startedAt: "Wed Dec  9 02:40:00 2026", command: "node agentctl" },
        ...(alive.has(CLAUDE) ? [{ pid: CLAUDE, ppid: 1, uid, startedAt: "Wed Dec  9 02:42:00 2026", command: input.argv!.join(" ") }] : [])],
      argv: (pid) => (pid === CLAUDE && alive.has(CLAUDE) ? input.argv : null),
      cwds: async (pids) => new Map(pids.map((pid) => [pid, cwd])),
      tmuxPanes: async () => new Map(),
      alive: (pid) => alive.has(pid),
      startToken,
    },
    startToken,
    kernelGone: (pid) => !alive.has(pid),
    signal: (pid) => { alive.delete(pid); },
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
    sleep: async () => {},
    newUuid: () => randomUUID(),
    write: (line) => { lines.push(line); },
    node: process.execPath,
    scripts: { provisioner: null },
    detach: () => { throw new Error("the run goes on inline here"); },
  };
  /** What the launcher records and what the line after its `cd` starts, each element unquoted. */
  const launched = (): { resume: string[]; argv: string[] } => {
    const body = readFileSync(launcher, "utf8").split("\n");
    const recorded = JSON.parse(body.find((l) => l.startsWith("# cto-launch: "))!.slice("# cto-launch: ".length)) as { resume: string[] };
    const exec = body[body.findIndex((l) => l.startsWith("cd ")) + 1]!;
    const argv = [...exec.matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) => m[1]!.replaceAll("'\\''", "'"));
    return { resume: recorded.resume, argv };
  };
  const step = (id: string) => lines.find((line) => line["step"] === id);
  return { ports, launched, step };
};

const relaunch = ["relaunch", PROJECT, "--apply"];
/** How many times `flag` appears as an element. */
const count = (argv: readonly string[], flag: string): number => argv.filter((one) => one === flag).length;
/** The pinned pair, once each, right after the conversation; nothing else names a model or effort. */
const expectPinned = (argv: readonly string[]): void => {
  expect(count(argv, "--model")).toBe(1);
  expect(count(argv, "--effort")).toBe(1);
  expect(argv.filter((one) => one.startsWith("--model=") || one.startsWith("--effort="))).toEqual([]);
  const at = argv.indexOf("--resume");
  expect(argv.slice(at, at + 2 + PINNED.length)).toEqual(["--resume", CONVERSATION, ...PINNED]);
};

describe("a canonical relaunch starts the CTO model and effort", () => {
  it("replaces the model and effort the running session was started with, and keeps its other options", async () => {
    const { ports, launched, step } = host({
      argv: ["/opt/claude/claude", "--resume", CONVERSATION, CHANNEL_DEV_FLAG, `server:${BUZZ_CHANNEL_SERVER}`,
        "--model", "claude-opus-5-5", "--effort", "medium", "--name", "pinned CTO", "--permission-mode", "bypassPermissions"],
    });
    expect(await runCtoCommand(relaunch, ports)).toBe(1);
    expect(step("launch")).toMatchObject({ result: "failed", reason: expect.stringContaining("tmux could not start") });
    const { resume, argv } = launched();
    expectPinned(resume);
    expectPinned(argv);
    expect(resume).toEqual(["--resume", CONVERSATION, ...PINNED, "--name", "pinned CTO", "--permission-mode", "bypassPermissions"]);
    expect(argv.slice(-resume.length)).toEqual(resume);
  });

  it("adds them to a session started with none", async () => {
    const { ports, launched } = host({ argv: ["/opt/claude/claude", "--resume", CONVERSATION, CHANNEL_DEV_FLAG, `server:${BUZZ_CHANNEL_SERVER}`] });
    expect(await runCtoCommand(relaunch, ports)).toBe(1);
    expect(launched().resume).toEqual(["--resume", CONVERSATION, ...PINNED, "--permission-mode", "bypassPermissions"]);
    expectPinned(launched().argv);
  });

  it("names each once when the running session repeated them or attached their values", async () => {
    const { ports, launched } = host({
      argv: ["/opt/claude/claude", "--model", "opus", "--resume", CONVERSATION, "--model", "sonnet", "--effort", "low", "--effort", "high",
        "--model=claude-opus-5-5", "--effort=max"],
    });
    expect(await runCtoCommand(relaunch, ports)).toBe(1);
    expectPinned(launched().resume);
    expectPinned(launched().argv);
  });

  it("rewrites a kept launcher an earlier run left with another model when nothing runs the conversation", async () => {
    const { ports, launched, step } = host({
      argv: null,
      launcher: (cwd) => ({
        tmux: `cto-${PROJECT}`, cwd, claude: "/opt/claude/claude", keyFile: "/k/cto-pinned.priv", roomId: ROOM,
        resume: ["--resume", CONVERSATION, "--model", "claude-opus-5-5", "--effort", "medium", "--name", "pinned CTO", "--permission-mode", "bypassPermissions"],
      }),
    });
    expect(await runCtoCommand(relaunch, ports)).toBe(1);
    // The launcher step keeps the earlier launcher; the launch step writes the one it starts.
    expect(step("launcher")).toMatchObject({ result: "skipped" });
    const { resume, argv } = launched();
    expect(resume).toEqual(["--resume", CONVERSATION, ...PINNED, "--name", "pinned CTO", "--permission-mode", "bypassPermissions"]);
    expectPinned(argv);
  });

  it("does not keep the model a legacy launcher's argv carried", async () => {
    const { ports, launched, step } = host({
      argv: null,
      launcher: () => ({
        tmux: `cto-${PROJECT}`,
        argv: ["/opt/claude/claude", "--resume", CONVERSATION, "--model", "opus", "--effort", "medium", "--name", "pinned CTO"],
      }),
    });
    expect(await runCtoCommand(relaunch, ports)).toBe(1);
    expect(step("launcher")).toMatchObject({ result: "done" });
    expect(launched().resume).toEqual(["--resume", CONVERSATION, ...PINNED, "--name", "pinned CTO", "--permission-mode", "bypassPermissions"]);
    expectPinned(launched().argv);
  });
});

describe("the other CTO launches", () => {
  it("a resident's launch argv starts with the CTO model and effort and names no other", () => {
    // ensure-resident needs a whole provisioned host to reach its launch; its argv is read where it is built.
    const source = readFileSync(resolve(import.meta.dirname, "../../scripts/host-project-provisioner.mjs"), "utf8");
    // The one CTO command line every launch uses (ctoCommandLine): the model and effort, once, right after the session id.
    const launch = source.split("\n").filter((line) => line.includes("const args = ctoCommandLine(resolvedBinary('claude'),"));
    expect(launch).toHaveLength(1);
    const line = ctoCommandLine("/c/claude", { runtimeNode: "/n", runtimeCli: "/c.js", projectId: "p", keyFile: "/k", roomId: "r", stateDir: "/s" }, ["--resume", "x", "--model", "old", "--name", "p CTO"]);
    expect(line.slice(line.indexOf("--resume"))).toEqual(["--resume", "x", "--model", "claude-opus-5-6", "--effort", "xhigh", "--name", "p CTO"]);
    expect(line).toContain("--append-system-prompt");
    expect(source).not.toMatch(/'--model'|'--effort'/);
    expect(ctoModelArgs()).toEqual(["--model", "claude-opus-5-6", "--effort", "xhigh"]);
  });

  it("a Claude session turn passes the effort its handle names, and none when it names none", async () => {
    const id = "99999999-9999-4999-8999-999999999999";
    let seen: string[] = [];
    __testing.setRunCli(async (_file, args) => {
      seen = [...args];
      return { stdout: JSON.stringify({ session_id: id, result: "ok" }), stderr: "", exitCode: 0, timedOut: false, isolationEnforced: false };
    });
    const adapter = new ClaudeCliAdapter({ clock: new ManualClock(), capacityFile: "/nonexistent/claude.json", binary: process.execPath });
    const turn = (model: string, effort: string | null) => adapter.runSessionTurn({
      handle: { externalSessionId: id, provider: "claude", model, effort, pid: null, workdir: tempDir("acp-cto-turn-") },
      conversation: "resume", prompt: "p", timeoutMs: 1_000, correlationId: "c", relay: null,
    });
    await turn(CTO_CLAUDE_MODEL, CTO_CLAUDE_EFFORT);
    expect(seen.slice(seen.indexOf("--model"), seen.indexOf("--model") + 4)).toEqual(PINNED);
    await turn("sonnet", null);
    expect(seen.includes("--effort")).toBe(false);
    expect(seen[seen.indexOf("--model") + 1]).toBe("sonnet");
  });

  it("a driven bootstrap CTO's turn runs the CTO model and effort while its row keeps what it was constituted with", async () => {
    await withBootstrapRuntime(async (f) => {
      const { ownerSessionId } = await f.dispatchBootstrap();
      await f.awaitFinishedTurns(ownerSessionId, 1);
      const turn = f.claude.turns.find((one) => one.handle.externalSessionId === f.harness.cp.sessions.require(ownerSessionId).incarnation.split("#")[0]);
      expect(turn?.handle).toMatchObject({ model: CTO_CLAUDE_MODEL, effort: CTO_CLAUDE_EFFORT });
      expect(f.harness.cp.sessions.require(ownerSessionId)).toMatchObject({ provider: "claude", model: "opus", effort: null });
    });
  });
});
