import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterAll, afterEach, expect, it } from "vitest";

import { type CtoPorts, type CtoRecord, runCtoCommand } from "../../src/cli/cto-command.ts";
import { allow } from "../../src/core/errors.ts";
import { readProcessStartToken } from "../../src/core/process-argv.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import {
  BUZZ_CHANNEL_SERVER, CHANNEL_DEV_FLAG, CTO_SWITCH_FACTS_MAX_BYTES, ctoHandoffFile, freshConversationPrompt,
} from "../../src/runtime/cto-channel-launch.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const stragglers: ChildProcess[] = [];
afterEach(() => {
  for (const child of stragglers.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

/**
 * `agentctl cto relaunch --fresh` SIGTERMs the old claude, and the jobs its conversation started die with it; the new
 * conversation used to learn only what the handoff said (myeotnyeon's renders died silently at a switch). ACP now reads
 * it at the switch and appends it to the new conversation's first prompt, after the handoff. The host is stated by the
 * test: a process table where the Bash tool started a render (ended by the stop) and an upload whose child survives it,
 * detach-run jobs (a real detached `sleep` that lives, a pid that is gone), and the old conversation's transcript.
 */

const PROJECT = "myeotnyeon";
const OLD = "77777777-7777-4777-8777-777777777777";
const NEW = "88888888-8888-4888-8888-888888888888";
const ACTOR = "a".repeat(64);
const FRESH = ["relaunch", PROJECT, "--fresh", "--apply"];
const HEADER = "--- ACP facts collected at the switch (machine-read, not the predecessor's notes) ---";
const ENDED = "Ended at the switch, outcome not verified:";
const KEPT = "Kept running (detached):";
const UNKNOWN = "Unknown:";
const AGENTS = "Background subagents that did not finish";
const COMPLETED = "Background tasks that completed in the last 2 hours";
const OWNER = "Owner's messages in the old conversation, oldest first:";
const AGENT_ID = "a1b2c3d4e5f60718";
const DO_NOT_RESTART = "running — do NOT restart, check its log";

// Fake pids sit above any pid macOS gives, so the kernel never has them; every lower pid is asked of the real kernel.
const CLAUDE = 900_100;
const RENDER_SHELL = 900_201;
const RENDER = 900_202;
const UPLOAD_SHELL = 900_301;
const UPLOAD = 900_302;
const MCP = 900_401;
const OTHER_SHELL = 900_501;
const GONE_DETACHED = 900_999;
const isFake = (pid: number): boolean => pid >= 900_000;

const snapshotShell = (command: string): string =>
  `/bin/zsh -c source /Users/x/.claude/shell-snapshots/snapshot-zsh-1.sh 2>/dev/null || true && eval '${command.replaceAll("'", `'"'"'`)}' < /dev/null && pwd -P >| /tmp/claude-1-cwd`;
const PS = [
  "    1     0 10-00:00:00 /sbin/launchd",
  `${CLAUDE}     1  2:00:00 /opt/claude/claude --resume ${OLD}`,
  `${RENDER_SHELL} ${CLAUDE}    41:07 ${snapshotShell("cd /work && ./render.sh --scene 3 > render.log 2>&1")}`,
  `${RENDER} ${RENDER_SHELL}    41:06 /bin/bash ./render.sh --scene 3`,
  `${UPLOAD_SHELL} ${CLAUDE}    12:00 ${snapshotShell("nohup ./upload.sh 'clip 3' > upload.log 2>&1 &")}`,
  `${UPLOAD} ${UPLOAD_SHELL}    11:59 /bin/bash ./upload.sh clip 3`,
  `${MCP} ${CLAUDE}  2:00:00 /usr/bin/node /opt/acp/mcp-server.js`,
  `${OTHER_SHELL}     1    05:00 ${snapshotShell("sleep 999")}`,
].join("\n");

const localTime = (at: Date): string => {
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
};

/** The old conversation's transcript, as Claude Code writes it, oldest entry first. */
const transcriptOf = (now: number, runs: string): string => {
  const ago = (minutes: number): string => new Date(now - minutes * 60_000).toISOString();
  const user = (minutes: number, content: unknown, extra: Record<string, unknown> = {}) => ({ type: "user", timestamp: ago(minutes), message: { role: "user", content }, ...extra });
  const owner = (minutes: number, text: string) => user(minutes, text, { origin: { kind: "human" } });
  const tool = (minutes: number, id: string, name: string, input: Record<string, unknown>, cwd = "/work") =>
    ({ type: "assistant", timestamp: ago(minutes), cwd, message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
  const result = (minutes: number, id: string, text: string) => user(minutes, [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }]);
  const note = (id: string, status: string, summary = "done") => `<task-notification>\n<task-id>t-${id}</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>`;
  const notified = (minutes: number, id: string, status: string, prefix = "", summary?: string) => user(minutes, `${prefix}${note(id, status, summary)}`, { origin: { kind: "task-notification" } });
  // What arrives while a turn runs: an attachment, not a user entry, its prompt a string or text blocks.
  const queued = (minutes: number, prompt: unknown, kind: string) =>
    ({ type: "attachment", timestamp: ago(minutes), attachment: { type: "queued_command", prompt, commandMode: kind === "human" ? "prompt" : kind, origin: { kind } } });
  return [
    // This conversation's own first prompt, from the switch before: not the owner's.
    user(300, `You are ${PROJECT}'s CTO, a fresh conversation replacing one whose context filled up.\n--- handoff ---\nolder notes\n--- end handoff ---`),
    owner(230, "owner message 1"),
    // More than 8 MB of tool output after the owner's first message: it is still read.
    result(229, "toolu_big", "z".repeat(9 * 1024 * 1024)),
    ...[2, 3, 4].map((n) => owner(240 - n * 10, `owner message ${n}`)),
    // Typed in the terminal or through Remote Control, the owner's words often arrive as text blocks.
    ...[5, 6].map((n) => user(240 - n * 10, [{ type: "text", text: `owner message ${n}` }])),
    user(175, "This session is being continued from a previous conversation that ran out of context. Summary...", { isCompactSummary: true }),
    user(165, "Another Claude session sent a message:\n<cross-session-message from=\"uds:/x.sock\">done</cross-session-message>"),
    owner(150, `owner message 7 ${"x".repeat(400)}`),
    queued(146, [{ type: "text", text: "queued owner 8" }], "human"),
    queued(145, "relayed from the channel", "channel"),
    queued(144, "a peer session says hi", "peer"),
    // The same message in both forms is shown once.
    queued(143, "owner message 9 twice", "human"),
    owner(142, "owner message 9 twice"),
    user(140, `<channel source="acp-buzz-channel" principal="owner">render the trailer</channel>`, { isMeta: true, origin: { kind: "channel" } }),
    tool(130, "toolu_d1", "Bash", { command: `W=${runs}; cd /tmp && ~/.local/bin/detach-run $W/render-a $W/render-a.log python3 render.py --final`, description: "Start the final render" }),
    tool(129, "toolu_d2", "Bash", { command: "detach-run render-b render-b.log ./upload-b.sh", description: "Start upload b" }, runs),
    tool(128, "toolu_d3", "Bash", { command: "detach-run $NOWHERE/x x.log ./never.sh", description: "Unresolvable" }),
    tool(120, "toolu_a1", "Agent", { description: "Review scene 3 timing", prompt: "review it" }),
    result(120, "toolu_a1", `Async agent launched successfully.\nagentId: ${AGENT_ID} (internal ID - do not mention to user.)`),
    // It stopped to wait for its own background command: notified as completed, and still at work.
    notified(118, "toolu_a1", "completed", "", `Agent "Review scene 3 timing" is waiting on its own background work`),
    tool(119, "toolu_a2", "Agent", { description: "Draft upload captions", prompt: "draft them", run_in_background: true }),
    result(119, "toolu_a2", "Async agent launched successfully."),
    tool(118, "toolu_a3", "Agent", { description: "Foreground lookup", prompt: "look", run_in_background: false }),
    tool(200, "toolu_b1", "Bash", { command: "pnpm test", description: "Run the unit tests", run_in_background: true }),
    notified(180, "toolu_b1", "completed"),
    tool(60, "toolu_b2", "Bash", { command: "gh pr checks --watch", description: "Watch CI", run_in_background: true }),
    notified(30, "toolu_b2", "completed", "[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event.\n\n"),
    tool(50, "toolu_b3", "Bash", { command: "./render.sh --scene 4", description: "Render scene 4", run_in_background: true }),
    notified(10, "toolu_a2", "completed"),
    // Its completion only in the queued form: finished, not unfinished.
    tool(9, "toolu_a4", "Agent", { description: "Check captions", prompt: "check", run_in_background: true }),
    result(9, "toolu_a4", "Async agent launched successfully."),
    queued(5, note("toolu_a4", "completed"), "task-notification"),
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
};

const host = (input: { psFails?: boolean; agentEndsAfter?: number; claudeStarted?: number } = {}) => {
  const home = tempDir("acp-cto-switch-");
  const stateDir = join(home, "state");
  const cwd = join(home, "work");
  const runs = join(home, "runs");
  for (const dir of [stateDir, cwd, join(runs, "render-a"), join(runs, "render-b")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [realpathSync(cwd)]: { hasTrustDialogAccepted: true } } }));
  mkdirSync(dirname(ctoHandoffFile(home, PROJECT)), { recursive: true });
  writeFileSync(ctoHandoffFile(home, PROJECT), "where the work stands");

  // A detach-run job that lives through the switch: a real process in its own session.
  const detached = spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" });
  detached.unref();
  stragglers.push(detached);
  writeFileSync(join(runs, "render-a", ".detach.pid"), JSON.stringify({
    pid: detached.pid, cmd: ["python3", "render.py", "--final"], log: join(runs, "render-a.log"), cwd: "/tmp", started: localTime(new Date()),
  }));
  writeFileSync(join(runs, "render-b", ".detach.pid"), JSON.stringify({
    pid: GONE_DETACHED, cmd: ["./upload-b.sh"], log: join(runs, "render-b.log"), cwd: runs, started: localTime(new Date(Date.now() - 3_600_000)),
  }));

  let clock = Date.now();
  // The old conversation, quiet for two minutes: the CTO is between turns.
  const transcripts = join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(transcripts, { recursive: true });
  writeFileSync(join(transcripts, `${OLD}.jsonl`), transcriptOf(clock, runs));
  const quiet = new Date(clock - 120_000);
  utimesSync(join(transcripts, `${OLD}.jsonl`), quiet, quiet);
  // The unfinished subagent's own transcript: its first entry is its full prompt, its last text what it said last.
  const subagent = join(transcripts, OLD, "subagents", `agent-${AGENT_ID}.jsonl`);
  mkdirSync(dirname(subagent), { recursive: true });
  writeFileSync(subagent, [
    { type: "user", message: { role: "user", content: "review it" } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "checked scenes 1 and 2" }] } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_s1", name: "Read", input: {} }] } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  utimesSync(subagent, new Date(clock - 3_600_000), new Date(clock - 3_600_000));
  // The old conversation's agent ends after this many of the agents step's polls: after a wait of its own, the notification
  // in the CTO's transcript names only the task.
  let polls = 0;
  const agentPoll = (): void => {
    if (++polls !== input.agentEndsAfter) return;
    const file = join(transcripts, `${OLD}.jsonl`);
    writeFileSync(file, readFileSync(file, "utf8") + JSON.stringify({ type: "user", timestamp: new Date(clock).toISOString(), origin: { kind: "task-notification" },
      message: { role: "user", content: `<task-notification>\n<task-id>${AGENT_ID}</task-id>\n<status>completed</status>\n<summary>Agent "Review scene 3 timing" finished</summary>\n</task-notification>` } }) + "\n");
    utimesSync(file, new Date(clock - 120_000), new Date(clock - 120_000));
  };

  const started = input.claudeStarted ?? CLAUDE;
  const record: CtoRecord = {
    projectId: PROJECT, name: PROJECT, retiredAt: null, kind: "canonical", repositories: [], conversation: OLD, generation: 4,
    session: { pid: CLAUDE, startedAt: `darwin-tv:${started}.000000`, workdir: cwd }, room: "843af167-67ce-48d8-8ed8-605252611cbc", actorId: ACTOR,
    resident: null, lastBuzzAt: null,
  };
  const uid = process.getuid!();
  const alive = new Set([CLAUDE, RENDER_SHELL, RENDER, UPLOAD_SHELL, UPLOAD, MCP, OTHER_SHELL]);
  const claudeArgv = ["/opt/claude/claude", "--resume", OLD, CHANNEL_DEV_FLAG, `server:${BUZZ_CHANNEL_SERVER}`, "--model", "opus"];
  const startToken = (pid: number): string | null => (isFake(pid) ? (alive.has(pid) ? `darwin-tv:${pid === CLAUDE ? started : pid}.000000` : null) : readProcessStartToken(pid));
  const kernelGone = (pid: number): boolean => {
    if (isFake(pid)) return !alive.has(pid);
    try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  };
  const seen = { lines: [] as Record<string, unknown>[], runs: [] as string[][] };
  const ports: CtoPorts = {
    home, stateDir, databasePath: join(stateDir, "state.sqlite"),
    env: { ACP_OPERATOR_TOKEN: "operator-token", ACP_CLAUDE_BINARY: "/opt/claude/claude", ACP_CTO_FRESH_DETACHED: "1" },
    operator: { request: async () => allow(ReasonCode.OK, {}) },
    state: {
      projects: () => [record], project: () => record, openRuns: () => [],
      roleScope: () => ({ projectId: PROJECT, conversationIds: [OLD, NEW], checkouts: [], bound: [] }),
      pendingTransfer: () => ({ from: OLD, to: NEW }),
    },
    run: (bin, args) => {
      seen.runs.push([bin, ...args]);
      if (bin === "/bin/ps") return input.psFails ? { status: 1, stdout: "", stderr: "ps: operation not permitted" } : { status: 0, stdout: PS, stderr: "" };
      // tmux starts nothing here, so every run ends at the launch step, after it wrote the launcher.
      return { status: 0, stdout: "", stderr: "" };
    },
    ctoProcesses: {
      table: async () => [{ pid: process.pid, ppid: 1, uid, startedAt: "Wed Dec  9 02:40:00 2026", command: "node agentctl" },
        ...(alive.has(CLAUDE) ? [{ pid: CLAUDE, ppid: 1, uid, startedAt: "Wed Dec  9 02:42:00 2026", command: claudeArgv.join(" ") }] : [])],
      argv: (pid) => (pid === CLAUDE && alive.has(CLAUDE) ? claudeArgv : null),
      cwds: async (pids) => new Map(pids.map((pid) => [pid, cwd])),
      tmuxPanes: async () => new Map(),
      alive: (pid) => !kernelGone(pid),
      startToken,
    },
    startToken,
    kernelGone,
    // SIGTERM to the old claude ends it and everything under it, but for the upload its Bash job detached.
    signal: (pid) => {
      if (pid !== CLAUDE) throw new Error(`only the old claude is signalled, not ${pid}`);
      for (const one of [CLAUDE, RENDER_SHELL, RENDER, UPLOAD_SHELL, MCP]) alive.delete(one);
    },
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
    sleep: async (ms) => { clock += ms; if (ms === 10_000) agentPoll(); },
    newUuid: () => randomUUID(),
    write: (line) => { seen.lines.push(line); },
    node: process.execPath,
    scripts: { provisioner: null },
    detach: () => { throw new Error("the run goes on inline here"); },
  };
  /** The first prompt the launcher would start the new conversation with: its recorded argv's last element. */
  const prompt = (): string => {
    const line = readFileSync(join(stateDir, `cto-launch-${PROJECT}.sh`), "utf8").split("\n").find((l) => l.startsWith("# cto-launch: "))!;
    const resume = (JSON.parse(line.slice("# cto-launch: ".length)) as { resume: string[] }).resume;
    expect(resume.slice(0, 2)).toEqual(["--session-id", NEW]);
    return resume.at(-1)!;
  };
  return { ports, seen, prompt, cwd, detached, alive, subagent, start: clock, clock: () => clock };
};

/** The lines of one facts section, without their "- ". */
const section = (prompt: string, title: string): string[] | null => {
  const lines = prompt.split("\n");
  const at = lines.findIndex((line) => line.startsWith(title));
  if (at < 0) return null;
  const items: string[] = [];
  for (let i = at + 1; i < lines.length && lines[i]!.startsWith("- "); i++) items.push(lines[i]!.slice(2));
  return items;
};
const stepLine = (seen: { lines: Record<string, unknown>[] }, step: string, run = 0) => seen.lines.filter((line) => line["step"] === step)[run];

it("the new conversation's first prompt names the jobs the switch ended, those that kept running, unfinished subagents and the owner's last words", async () => {
  const { ports, seen, prompt, cwd, detached, subagent } = host();
  expect(await runCtoCommand(FRESH, ports)).toBe(1);
  expect(stepLine(seen, "launch")).toMatchObject({ result: "failed", reason: expect.stringContaining("tmux could not start") });
  // The stop's own output counts them, so the cto-fresh log shows them.
  expect(stepLine(seen, "stop")).toMatchObject({ result: "done", detail: { pid: CLAUDE, jobs: { ended: 1, survived: 1, unknown: 0 } } });
  expect(seen.runs.filter(([bin]) => bin === "/bin/ps")).toEqual([["/bin/ps", "-A", "-o", "pid=,ppid=,etime=,command="]]);

  const text = prompt();
  expect(text.indexOf("--- end handoff ---")).toBeLessThan(text.indexOf(HEADER));
  expect(text.split(HEADER)).toHaveLength(2);
  expect(text.endsWith("--- end facts ---")).toBe(true);
  expect(text).toContain("Never rerun blindly.");
  expect(text).not.toContain("restart now");

  // The render the stop ended, and the detach-run job whose pid is gone: what they finished is not known.
  const ended = section(text, ENDED)!;
  expect(ended).toHaveLength(2);
  expect(ended[0]).toMatch(new RegExp(`^original command \\(for reference\\): \\./upload-b\\.sh \\(detach-run pid ${GONE_DETACHED}, started .+, log .+render-b\\.log\\)$`));
  expect(ended[1]).toBe(`original command (for reference): cd /work && ./render.sh --scene 3 > render.log 2>&1 (ran for 41:07, cwd ${cwd})`);
  // The upload's child the CTO detached, and the live detach-run render: running, never to be restarted.
  const kept = section(text, KEPT)!;
  expect(kept).toHaveLength(2);
  expect(kept[0]).toMatch(new RegExp(`^pid ${detached.pid}: python3 render\\.py --final \\(detach-run, started .+, log .+render-a\\.log\\) — ${DO_NOT_RESTART}$`));
  expect(kept[1]).toBe(`pid ${UPLOAD}: nohup ./upload.sh 'clip 3' > upload.log 2>&1 & (ran for 12:00, cwd ${cwd}) — ${DO_NOT_RESTART}`);
  expect(section(text, UNKNOWN)).toBeNull();
  // Neither the MCP server nor a Bash shell outside the old process, nor what the transcript shows still pending.
  for (const absent of ["mcp-server", "sleep 999", "never.sh", "Render scene 4"]) expect(text).not.toContain(absent);

  // The unfinished one with its cwd, last text and own transcript; the one whose completion was only queued is not unfinished.
  expect(text).toContain("The first entry of each one's transcript is its full original prompt");
  expect(section(text, AGENTS)).toEqual([`Review scene 3 timing (cwd /work); last said: checked scenes 1 and 2; transcript ${subagent}`]);
  const completed = section(text, COMPLETED)!;
  expect(completed).toEqual([expect.stringMatching(/^Watch CI \(completed .+\)$/), expect.stringMatching(/^Draft upload captions \(completed .+\)$/),
    expect.stringMatching(/^Check captions \(completed .+\)$/)]);
  expect(text).not.toContain("Run the unit tests");

  // Every owner message, typed or queued, in time order, the first one 9 MB before the end; a channel or peer message is not the owner's.
  const owner = section(text, OWNER)!;
  expect(owner.map((line) => line.replace(/^\S+: /, "").slice(0, 21))).toEqual([
    ...[1, 2, 3, 4, 5, 6].map((n) => `owner message ${n}`), `owner message 7 ${"x".repeat(5)}`, "queued owner 8", "owner message 9 twice"]);
  expect(owner[6]!.replace(/^\S+: /, "")).toHaveLength(416);
  for (const absent of ["relayed from the channel", "a peer session says hi"]) expect(text).not.toContain(absent);
  expect(text).not.toContain("render the trailer");
  expect(text).not.toContain("older notes");
});

it("a rerun after the stop keeps what the stop saw: the survivor is still kept running and the facts appear once", async () => {
  const { ports, seen, prompt, alive } = host();
  expect(await runCtoCommand(FRESH, ports)).toBe(1);
  const first = prompt();
  expect(alive.has(UPLOAD)).toBe(true);

  expect(await runCtoCommand(FRESH, ports)).toBe(1);
  expect(stepLine(seen, "stop", 1)).toMatchObject({ result: "skipped" });
  expect(seen.runs.filter(([bin]) => bin === "/bin/ps")).toHaveLength(1);
  const again = prompt();
  expect(again.split(HEADER)).toHaveLength(2);
  expect(again).toBe(first);
  expect(section(again, KEPT)!.filter((line) => line.startsWith(`pid ${UPLOAD}:`))).toHaveLength(1);
  expect(section(again, ENDED)!.some((line) => line.includes("upload.sh 'clip 3'"))).toBe(false);
});

it("a process table that cannot be read leaves the jobs unknown, said so, and the relaunch goes on", async () => {
  const { ports, seen, prompt } = host({ psFails: true });
  expect(await runCtoCommand(FRESH, ports)).toBe(1);
  expect(stepLine(seen, "stop")).toMatchObject({
    result: "done", detail: { pid: CLAUDE, jobs: { ended: 0, survived: 0, unknown: 0, processTable: "ps exited 1: ps: operation not permitted" } },
  });
  expect(stepLine(seen, "launch")).toMatchObject({ result: "failed", reason: expect.stringContaining("tmux could not start") });
  const text = prompt();
  expect(section(text, UNKNOWN)).toEqual([
    "the process table could not be read before the stop (ps exited 1: ps: operation not permitted), so which Bash background jobs ended with the old conversation is not known",
    "Render scene 4 (a Bash background job with no completion in the transcript)",
  ]);
  // The detach-run jobs are read from their pid files, not the process table.
  expect(section(text, KEPT)).toHaveLength(1);
  expect(section(text, ENDED)).toHaveLength(1);
});

it("the facts stay within their cap, the oldest lines going first, and no facts add nothing", () => {
  const empty = { ended: [], unknown: [], survived: [], agents: [], completed: [], owner: [] };
  expect(freshConversationPrompt(PROJECT, "notes", empty)).toBe(freshConversationPrompt(PROJECT, "notes"));
  expect(freshConversationPrompt(PROJECT, "notes")).not.toContain(HEADER);

  const owner = Array.from({ length: 60 }, (_, n) => `2026-12-15T0${n % 10}:00:00Z: message ${n} ${"y".repeat(200)}`);
  const text = freshConversationPrompt(PROJECT, "notes", { ...empty, ended: ["original command (for reference): ./render.sh (ran for 1:00)"], owner });
  const facts = text.slice(text.indexOf(HEADER));
  expect(Buffer.byteLength(facts)).toBeLessThanOrEqual(CTO_SWITCH_FACTS_MAX_BYTES);
  const kept = section(facts, OWNER)!;
  expect(kept[0]).toMatch(/^\(\d+ earlier not shown\)$/);
  expect(kept.at(-1)).toContain("message 59");
  expect(facts).not.toContain("message 0 ");
  expect(section(facts, ENDED)).toEqual(["original command (for reference): ./render.sh (ran for 1:00)"]);
});

it("long owner messages are cut to 300 characters before any is dropped", () => {
  const empty = { ended: [], unknown: [], survived: [], agents: [], completed: [], owner: [] };
  const owner = Array.from({ length: 15 }, (_, n) => `2026-12-15T00:${String(n).padStart(2, "0")}:00Z: long ${n} ${"w".repeat(990)}`);
  const facts = freshConversationPrompt(PROJECT, "notes", { ...empty, owner });
  const kept = section(facts, OWNER)!;
  expect(kept).toHaveLength(15);
  expect(kept[0]).toBe(`2026-12-15T00:00:00Z: long 0 ${"w".repeat(292)}…`);
});

it("about 200 short Korean owner messages: the newest that fit are shown and the block says how many are not", () => {
  const empty = { ended: [], unknown: [], survived: [], agents: [], completed: [], owner: [] };
  const owner = Array.from({ length: 200 }, (_, n) => `2026-12-15T00:00:${String(n).padStart(3, "0")}Z: 오너 메시지 ${n} 확인해 주세요 렌더 상태`);
  const text = freshConversationPrompt(PROJECT, "notes", { ...empty, owner });
  const facts = text.slice(text.indexOf(HEADER));
  expect(Buffer.byteLength(facts)).toBeLessThanOrEqual(CTO_SWITCH_FACTS_MAX_BYTES);
  const kept = section(facts, OWNER)!;
  const hidden = Number(/^\((\d+) earlier not shown\)$/.exec(kept[0]!)?.[1]);
  expect(hidden).toBeGreaterThan(0);
  expect(hidden + kept.length - 1).toBe(200);
  expect(kept.at(-1)).toContain("메시지 199 ");
});

it("relaunch --fresh waits while a subagent runs and goes on once it ends, then waits for the turn to end", async () => {
  const { ports, seen, prompt, start, clock } = host({ agentEndsAfter: 3 });
  expect(await runCtoCommand(FRESH, ports)).toBe(1);
  expect(stepLine(seen, "agents")).toMatchObject({ result: "done", detail: { waitedFor: 1, stillRunning: 0 } });
  expect(seen.lines.findIndex((line) => line["step"] === "agents")).toBeLessThan(seen.lines.findIndex((line) => line["step"] === "idle"));
  expect(stepLine(seen, "idle")).toMatchObject({ result: "done" });
  expect(clock() - start).toBeLessThan(5 * 60_000);
  expect(section(prompt(), AGENTS)).toBeNull();
});

it("relaunch --fresh goes on after 60 minutes with the subagent still running, and says so", async () => {
  const { ports, seen, start, clock } = host();
  expect(await runCtoCommand(FRESH, ports)).toBe(1);
  expect(stepLine(seen, "agents")).toMatchObject({ result: "done", detail: { waitedFor: 1, stillRunning: 1, agents: ["Review scene 3 timing"] } });
  expect(clock() - start).toBeGreaterThanOrEqual(60 * 60_000);
  expect(clock() - start).toBeLessThan(62 * 60_000);
  expect(stepLine(seen, "stop")).toMatchObject({ result: "done" });
});

it("relaunch --fresh does not wait for a subagent an earlier process of the conversation started: it ended with it", async () => {
  const { ports, seen, start, clock } = host({ claudeStarted: Math.floor(Date.now() / 1000) - 60 * 60 });
  expect(await runCtoCommand(FRESH, ports)).toBe(1);
  expect(stepLine(seen, "agents")).toMatchObject({ result: "done", detail: { waitedFor: 0, stillRunning: 0 } });
  expect(clock() - start).toBeLessThan(5 * 60_000);
});
