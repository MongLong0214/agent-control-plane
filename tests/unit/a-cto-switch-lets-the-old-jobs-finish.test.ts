import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { type CtoPorts, type CtoRecord, openHandoverStore, runCtoCommand } from "../../src/cli/cto-command.ts";
import { bashJobsUnder } from "../../src/cli/cto-rotation-facts.ts";
import { HandoverFollower, noticeKey } from "../../src/cto/handover-follow.ts";
import { processStartToken } from "../../src/cto/one-cto-per-project.ts";
import { freshSocketOf } from "../../src/runtime/cto-channel-launch.ts";
import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import type { Outbox } from "../../src/outbox/outbox.ts";
import { at, backgroundAgent, backgroundBash, notification, notified, said, transcriptLines } from "../helpers/claude-transcript.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { makeHarness, registerFixtureProject } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);
const children: ChildProcess[] = [];
const shells: number[] = [];
afterEach(() => {
  for (const pid of shells.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

/**
 * PRD §13.16: a CTO is replaced while a subagent and a background job of its conversation run. The old process is not
 * stopped; both jobs run to their end; the new CTO is told each result once, also when the daemon dies before, between
 * and after the tellings; and once nothing of the old conversation runs, its process gets SIGTERM and is gone. A watch
 * loop that never ends keeps it alive until `agentctl cto finish`.
 *
 * The old claude is a real process with a real Bash-tool shell under it (its command line names a shell snapshot, as
 * Claude Code's do); its transcript is written here line by line as the real one is. The daemon's follower runs over the
 * real database; "killed" is a follower given up mid-pass and a new one made from nothing but the database.
 */

const OLD = "33333333-3333-4333-8333-333333333333";
const NEW = "44444444-4444-4444-8444-444444444444";
const BASE = Date.parse("2026-12-30T00:00:00Z");

/**
 * A stand-in claude: a node process with one Bash-tool shell per job under it, each running `script`. The shell's command
 * names a shell snapshot and ends as Claude Code's does (`&& pwd -P >| ...`), so the shell stays the job's parent instead
 * of exec'ing its last command. (`true` in place of `source`: a missing snapshot would end a POSIX shell.)
 */
const fakeClaude = (jobs: readonly string[]): { claude: ChildProcess; pid: number } => {
  const program = `
    const { spawn } = require("node:child_process");
    for (const script of JSON.parse(process.argv[1])) {
      spawn("/bin/sh", ["-c", "true /tmp/x/.claude/shell-snapshots/snapshot-sh-1.sh && eval '" + script + "' < /dev/null && pwd -P >| /dev/null"], { stdio: "ignore" });
    }
    process.on("SIGTERM", () => process.exit(0));
    setInterval(() => {}, 1000);`;
  const claude = spawn(process.execPath, ["-e", program, JSON.stringify(jobs)], { stdio: "ignore" });
  children.push(claude);
  return { claude, pid: claude.pid! };
};

const ps = (): string | null => {
  const answer = spawnSync("ps", ["-A", "-o", "pid=,ppid=,etime=,command="], { encoding: "utf8" });
  return answer.status === 0 ? answer.stdout : null;
};
/** The Bash-tool shells under a process, and every process under them, remembered for the cleanup. */
const jobsUnder = (pid: number): number[] => {
  const pids = (bashJobsUnder(ps() ?? "", pid) ?? []).flatMap((job) => job.pids.map((one) => one.pid));
  shells.push(...pids);
  return pids;
};

const waitFor = async (condition: () => boolean, what: string): Promise<void> => {
  for (const deadline = Date.now() + 20_000; !condition();) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

const world = async () => {
  const h = makeHarness();
  const { projectId } = await registerFixtureProject(h);
  const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId });
  const session = h.cp.sessions.create({ provider: "scripted", model: "cto", buzzAddress: "room" });
  h.cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "test");
  if (!h.cp.bindings.bind({ role: Role.PRIMARY_CTO, sessionId: session.sessionId, projectId }).allowed) throw new Error("bind failed");
  const dir = tempDir("acp-switch-follow-");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  const transcript = join(dir, `${OLD}.jsonl`);
  const tasks = join(dir, "tasks");
  mkdirSync(tasks, { recursive: true });
  let clock = BASE + 5 * 60_000;
  const tmux: string[][] = [];
  const signals: number[] = [];
  const follower = (outbox: Pick<Outbox, "enqueue"> = h.cp.outbox) => new HandoverFollower({
    db: h.cp.db, outbox, now: () => clock, stateDir, startToken: processStartToken,
    gone: (pid) => { try { process.kill(pid, 0); return false; } catch { return true; } },
    ps, signal: (pid, signal) => { signals.push(pid); process.kill(pid, signal); },
    tmux: (args) => { tmux.push([...args]); return { status: 0 }; },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 50))),
    report: () => undefined,
  });
  const record = (pid: number, open: string[]) => h.cp.db.run(
    `INSERT INTO cto_handovers (conversation, project_id, next_conversation, pid, start_token, tmux, transcript, socket, open_json, created_at, moved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [OLD, projectId, NEW, pid, processStartToken(pid), `finishing-${OLD}`, transcript, join(dir, "old.sock"), JSON.stringify(open), at(BASE, 1), at(BASE, 2)]);
  const notices = () => h.cp.db.all<{ idempotency_key: string; payload_json: string; target_session_id: string }>(
    "SELECT idempotency_key, payload_json, target_session_id FROM outbox WHERE kind = 'CTO_NOTICE' ORDER BY rowid");
  const handover = () => h.cp.db.get<{ told_json: string; finished_at: string | null; finish_reason: string | null }>(
    "SELECT told_json, finished_at, finish_reason FROM cto_handovers WHERE conversation = ?", [OLD])!;
  return { h, projectId, roleKey, session, dir, stateDir, transcript, tasks, follower, record, notices, handover, tmux, signals, advance: (ms: number) => { clock += ms; } };
};

/** The ports `agentctl cto finish` runs with, as the new CTO runs it, over the world's database; tmux is recorded with the follower's. */
const finishPorts = async (w: Awaited<ReturnType<typeof world>>, signal = (target: number, name: "SIGTERM") => { process.kill(target, name); },
  tmuxAnswer = { status: 0, stdout: "", stderr: "" }) => {
  const handovers = await openHandoverStore(w.h.cp.config.databasePath);
  const record: CtoRecord = {
    projectId: w.projectId, name: w.projectId, retiredAt: null, kind: "canonical", repositories: [], conversation: NEW, generation: 2,
    session: null, room: null, actorId: null, resident: null, lastBuzzAt: null,
  };
  const lines: Record<string, unknown>[] = [];
  const ports = {
    home: w.dir, stateDir: w.stateDir, databasePath: w.h.cp.config.databasePath, env: {},
    operator: { request: async () => allow(ReasonCode.OK, {}) },
    state: { projects: () => [record], project: () => record, openRuns: () => [], roleScope: () => ({ projectId: w.projectId, conversationIds: [], checkouts: [], bound: [] }), pendingTransfer: () => null },
    run: (bin: string, args: readonly string[]) => (bin === "tmux" ? (w.tmux.push([...args]), tmuxAnswer) : { status: 1, stdout: "", stderr: "" }),
    ctoProcesses: {} as CtoPorts["ctoProcesses"], startToken: processStartToken, kernelGone: () => false, signal,
    files: {} as CtoPorts["files"], publicKeyOf: () => null, now: () => Date.now(), sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    newUuid: () => "x", write: (line: Record<string, unknown>) => { lines.push(line); }, node: process.execPath, scripts: { provisioner: null }, handovers,
  } satisfies CtoPorts;
  return { ports, lines };
};

describe("the old conversation finishes beside the new one", () => {
  it("a subagent and a background job that run at the switch both end, the new CTO is told each once across daemon deaths, then the old process is gone", async () => {
    const w = await world();
    const { claude, pid } = fakeClaude(["sleep 30"]);
    await waitFor(() => jobsUnder(pid).length > 0 && processStartToken(pid) !== null, "the old claude and its job");
    writeFileSync(w.transcript, transcriptLines([
      ...backgroundBash(at(BASE, 0), "toolu_job", "bjob1", "sleep 30", w.tasks, "Render scene 3"),
      ...backgroundAgent(at(BASE, 0), "toolu_agent", "a1b2c3d4", "Review the parser", "Review src/parser.ts"),
      said(at(BASE, 1), "both started"),
    ]));
    w.record(pid, ["toolu_job", "toolu_agent"]);

    // At the switch nothing has ended: nothing is told and nothing is stopped.
    await w.follower().pass();
    expect(w.notices()).toEqual([]);
    expect(claude.exitCode).toBeNull();

    // The subagent ends; the daemon died before it noticed: a new follower tells it once.
    appendFileSync(w.transcript, transcriptLines([
      notified(at(BASE, 10), notification("toolu_agent", "a1b2c3d4", "completed", 'Agent "Review the parser" finished', "<result>two edge cases found</result>\n")),
      said(at(BASE, 10), "ok"),
    ]));
    await w.follower().pass();
    expect(w.notices().map((n) => n.idempotency_key)).toEqual([noticeKey(OLD, `toolu_agent@${at(BASE, 10)}`)]);
    const told = JSON.parse(w.notices()[0]!.payload_json) as { text: string };
    expect(told.text).toContain("subagent toolu_agent (task a1b2c3d4) of the previous conversation");
    expect(told.text).toContain("Result:\ntwo edge cases found");
    expect(told.text).toContain("For: Review src/parser.ts");
    expect(w.notices()[0]!.target_session_id).toBe(w.session.sessionId);

    // The job ends: its shell exits, its notification lands with its exit code and output.
    for (const one of jobsUnder(pid)) process.kill(one, "SIGKILL");
    writeFileSync(join(w.tasks, "bjob1.output"), `${"frame\n".repeat(1_000)}render done\n`);
    appendFileSync(w.transcript, transcriptLines([
      notified(at(BASE, 20), notification("toolu_job", "bjob1", "completed", 'Background command "Render scene 3" completed (exit code 0)', `<output-file>${join(w.tasks, "bjob1.output")}</output-file>\n`)),
      said(at(BASE, 20), "noted"),
    ]));
    await waitFor(() => jobsUnder(pid).length === 0, "the job's shell to end");
    // The daemon dies between: the enqueue never commits, so nothing is recorded as told.
    const dying = { enqueue: () => { throw new Error("the daemon was killed"); } } as unknown as Pick<Outbox, "enqueue">;
    await w.follower(dying).pass();
    expect(w.notices()).toHaveLength(1);
    expect(JSON.parse(w.handover().told_json)).toEqual([`toolu_agent@${at(BASE, 10)}`]);
    await w.follower().pass();
    // And after: passes over the same transcript tell nothing more.
    await w.follower().pass();
    await w.follower().pass();
    expect(w.notices().map((n) => n.idempotency_key)).toEqual([noticeKey(OLD, `toolu_agent@${at(BASE, 10)}`), noticeKey(OLD, `toolu_job@${at(BASE, 20)}`)]);
    const job = JSON.parse(w.notices()[1]!.payload_json) as { text: string };
    expect(job.text).toContain("has ended: completed (exit code 0)");
    expect(job.text).toContain("render done");
    expect(job.text).toContain(`Its log: ${join(w.tasks, "bjob1.output")}`);
    expect(existsSync(join(w.stateDir, "handover", OLD, "tasks", "bjob1.output"))).toBe(true);

    // Nothing of it runs now, but the new CTO has not had its check and the hour has not passed: it stays.
    expect(claude.exitCode).toBeNull();
    expect(w.handover().finished_at).toBeNull();
    // An hour after the switch it is stopped: SIGTERM to exactly its pid, its tmux session closed.
    w.advance(60 * 60_000);
    await w.follower().pass();
    await waitFor(() => claude.exitCode !== null || claude.signalCode !== null, "the old claude to exit");
    expect(w.signals).toEqual([pid]);
    expect(w.tmux).toEqual([["kill-session", "-t", `=finishing-${OLD}`]]);
    expect(w.handover()).toMatchObject({ finish_reason: "nothing of it runs and an hour has passed since the switch" });
    expect(w.handover().finished_at).not.toBeNull();
  }, 60_000);

  it("the new CTO's check ends the wait early; a watch loop keeps the old process alive past any hour until cto finish", async () => {
    const w = await world();
    const { claude, pid } = fakeClaude(["while true; do sleep 1; done"]);
    await waitFor(() => jobsUnder(pid).length > 0 && processStartToken(pid) !== null, "the old claude and its watch");
    writeFileSync(w.transcript, transcriptLines([
      ...backgroundBash(at(BASE, 0), "toolu_watch", "bwatch", "while true; do sleep 1; done", w.tasks, "Watch CI"),
      said(at(BASE, 1), "watching"),
      // The new CTO's check arrived and the old one answered it.
      { type: "user", timestamp: at(BASE, 3), isMeta: true, origin: { kind: "peer" }, message: { role: "user", content: `Another Claude session sent a message:\n<cross-session-message from="uds:${freshSocketOf(w.stateDir, w.projectId, NEW)}">goal: ship</cross-session-message>` } },
      { type: "assistant", timestamp: at(BASE, 4), message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_sm", name: "SendMessage", input: { to: `uds:${freshSocketOf(w.stateDir, w.projectId, NEW)}`, message: "missing: the deploy is at 9" } }], stop_reason: "tool_use" } },
      said(at(BASE, 5), "answered"),
    ]));
    w.record(pid, ["toolu_watch"]);
    w.advance(5 * 60 * 60_000);
    await w.follower().pass();
    expect(claude.exitCode).toBeNull();
    expect(w.handover().finished_at).toBeNull();
    // Written to it after that pass: a line the owner typed, and one it never read.
    appendFileSync(w.transcript, transcriptLines([
      { type: "user", timestamp: at(BASE, 6), origin: { kind: "human" }, message: { role: "user", content: "FINISH-LATE 롤백 확인" } },
      said(at(BASE, 6), "확인 중"),
      { type: "queue-operation", operation: "enqueue", timestamp: at(BASE, 7), sessionId: OLD },
    ]));

    // cto finish, as the new CTO runs it: the old conversation with all that is left.
    const { ports, lines } = await finishPorts(w);
    expect(await runCtoCommand(["finish", w.projectId], ports)).toBe(0);
    expect(claude.exitCode).toBeNull();
    expect(await runCtoCommand(["finish", w.projectId, "--apply"], ports)).toBe(0);
    await waitFor(() => claude.exitCode !== null || claude.signalCode !== null, "the old claude to exit");
    expect(lines.filter((line) => line["step"] === "finish").at(-1)).toMatchObject({ result: "done", detail: { ended: [OLD] } });
    // No daemon runs now: the record waits for the next one, which tells what was written to it and what it never read, once,
    // and finishes it with the reason the command gave. The watch the new CTO ended is not told as lost.
    expect(w.handover()).toMatchObject({ finish_reason: "agentctl cto finish", finished_at: null });
    expect(w.notices()).toEqual([]);
    await w.follower().pass();
    await w.follower().pass();
    const texts = w.notices().map((n) => (JSON.parse(n.payload_json) as { text: string }).text);
    expect(texts.filter((text) => text.includes("FINISH-LATE 롤백 확인"))).toHaveLength(1);
    expect(texts.filter((text) => text.includes(`a message the owner typed at ${at(BASE, 7)} was not read before the process ended`))).toHaveLength(1);
    expect(texts).toHaveLength(2);
    expect(w.handover()).toMatchObject({ finish_reason: "agentctl cto finish" });
    expect(w.handover().finished_at).not.toBeNull();
    // Its tmux session was closed once, by cto finish: a new tmux server may have given the name to another since.
    expect(w.tmux).toEqual([["kill-session", "-t", `=finishing-${OLD}`]]);
  }, 60_000);

  it.each([
    ["tmux failed to close it: it stays in the record and the daemon closes it", "error connecting to /private/tmp/lost server exited/default (Permission denied)", 2],
    ["tmux has no such session: it is gone, and nobody closes it again", `can't find session: finishing-${OLD}`, 1],
    ["the tmux server ended just then: a new one may give the name to another", "server exited unexpectedly", 1],
  ])("a tmux target cto finish could not close (%s)", async (_name, stderr, closes) => {
    const w = await world();
    const { claude, pid } = fakeClaude([]);
    await waitFor(() => processStartToken(pid) !== null, "the old claude");
    writeFileSync(w.transcript, transcriptLines([said(at(BASE, 0), "ok")]));
    w.record(pid, []);
    const { ports } = await finishPorts(w, undefined, { status: 1, stdout: "", stderr });
    expect(await runCtoCommand(["finish", w.projectId, "--apply"], ports)).toBe(0);
    await waitFor(() => claude.exitCode !== null || claude.signalCode !== null, "the old claude to exit");
    await w.follower().pass();
    expect(w.tmux).toEqual(Array.from({ length: closes }, () => ["kill-session", "-t", `=finishing-${OLD}`]));
    expect(w.handover().finished_at).not.toBeNull();
  }, 60_000);

  it("a cto finish whose signal is refused takes its reason back: when the old process dies later, what it still ran is told", async () => {
    const w = await world();
    const { claude, pid } = fakeClaude(["while true; do sleep 1; done"]);
    await waitFor(() => jobsUnder(pid).length > 0 && processStartToken(pid) !== null, "the old claude and its watch");
    writeFileSync(w.transcript, transcriptLines([
      ...backgroundBash(at(BASE, 0), "toolu_watch", "bwatch", "while true; do sleep 1; done", w.tasks, "Watch CI"),
      said(at(BASE, 1), "watching"),
    ]));
    w.record(pid, ["toolu_watch"]);
    const { ports } = await finishPorts(w, () => { throw Object.assign(new Error("operation not permitted"), { code: "EPERM" }); });
    expect(await runCtoCommand(["finish", w.projectId, "--apply"], ports)).toBe(1);
    expect(w.handover()).toMatchObject({ finish_reason: null, finished_at: null });
    expect(w.tmux).toEqual([]);
    // It dies some other way, its watch unfinished.
    claude.kill("SIGKILL");
    await waitFor(() => claude.exitCode !== null || claude.signalCode !== null, "the old claude to die");
    await w.follower().pass();
    const texts = w.notices().map((n) => (JSON.parse(n.payload_json) as { text: string }).text);
    expect(texts.filter((text) => text.includes("bash toolu_watch") && text.includes("ended with the old process"))).toHaveLength(1);
    expect(w.handover()).toMatchObject({ finish_reason: "its process has ended" });
  }, 60_000);

  it.each([["the daemon finishes the record", false], ["the daemon is killed between the stop and the record", true]])(
    "the daemon ends the old process itself: what was written to it and what it never read are told once (%s)", async (_name, killed) => {
      const w = await world();
      const { claude, pid } = fakeClaude([]);
      await waitFor(() => processStartToken(pid) !== null, "the old claude");
      // After the handover was written (at minute 1): a typed line the old turn took in, and one the owner typed that it never read.
      writeFileSync(w.transcript, transcriptLines([
        said(at(BASE, 0), "ok"),
        { type: "user", timestamp: at(BASE, 3), origin: { kind: "human" }, message: { role: "user", content: "WRITTEN-LATE 배포 보류" } },
        said(at(BASE, 3), "보류합니다."),
        { type: "queue-operation", operation: "enqueue", timestamp: at(BASE, 4), sessionId: OLD },
      ]));
      w.record(pid, []);
      w.advance(60 * 60_000);
      // Killed after the process is gone, before the unread one is told: its notice never commits.
      const dying: Pick<Outbox, "enqueue"> = { enqueue: (message) => {
        if (message.idempotencyKey.includes(":unread@")) throw new Error("the daemon was killed");
        return w.h.cp.outbox.enqueue(message);
      } };
      await w.follower(killed ? dying : undefined).pass();
      await waitFor(() => claude.exitCode !== null || claude.signalCode !== null, "the old claude to exit");
      expect(w.handover().finished_at === null).toBe(killed);
      await w.follower().pass();
      await w.follower().pass();
      const texts = w.notices().map((n) => (JSON.parse(n.payload_json) as { text: string }).text);
      expect(texts.filter((text) => text.includes("WRITTEN-LATE 배포 보류"))).toHaveLength(1);
      expect(texts.filter((text) => text.includes(`a message the owner typed at ${at(BASE, 4)} was not read before the process ended`))).toHaveLength(1);
      expect(w.handover()).toMatchObject({ finish_reason: killed ? "its process has ended" : "nothing of it runs and an hour has passed since the switch" });
    }, 60_000);
});
