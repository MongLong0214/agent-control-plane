import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { type CtoPorts, createCtoPorts, runCtoCommand } from "../../src/cli/cto-command.ts";
import { ctoWorkMethods } from "../../src/cto/handover-daemon.ts";
import { HandoverFollower } from "../../src/cto/handover-follow.ts";
import { CanonicalSessionRegistry } from "../../src/registry/canonical-session-registry.ts";
import { ctoHandoffFile } from "../../src/runtime/cto-channel-launch.ts";
import { CLAUDE_TOKEN, CONVERSATION, OTHER_CONVERSATION, PROJECT, canonicalCtoFixture } from "../helpers/canonical-cto-reattach.ts";
import { at, backgroundAgent, backgroundBash, notification, notified, result, tool, transcriptLines } from "../helpers/claude-transcript.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

process.env["HOME"] = tempDir("switch-home-");
afterAll(cleanupTempDirs);

/**
 * The reviewer's five findings on #1682: in a CTO switch nothing is lost, doubled or ended wrongly. `finish --job` ends only
 * the job's writer (1) and not a job whose stop was refused as if it had ended (5); a failed switch undoes only its own
 * request (2) and keeps the old CTO's handoff across a retry that was cut off (3); a subagent still at work is not told as
 * finished (4).
 */

/** `finish --job` ports: one finishing conversation (pid 100) whose transcript is `transcript`; signals are only recorded. */
const finishPorts = (transcript: string, run: CtoPorts["run"], signals: number[]): CtoPorts => ({
  state: { project: () => ({ projectId: "p" }) },
  handovers: { unfinished: () => [{ pid: 100, startToken: "old", transcript: "t", movedAt: new Date().toISOString() }] },
  files: { read: () => transcript }, startToken: () => "old", now: Date.now,
  run, signal: (pid: number) => { signals.push(pid); }, write() {},
} as unknown as CtoPorts);

/** Ports for `relaunch --fresh` over a real control plane, with the daemon's own transfer methods answering. */
const switchPorts = async (fixture: ReturnType<typeof canonicalCtoFixture>, kind?: "resident") => {
  const { h } = fixture;
  h.cp.db.run("INSERT INTO canonical_session_entitlements (session_uuid, project_id, buzz_actor_id, buzz_address) VALUES (?, ?, ?, ?)",
    [CONVERSATION, PROJECT, "a".repeat(64), "room"]);
  const ports = await createCtoPorts({ databasePath: h.cp.config.databasePath, env: { HOME: h.root, ACP_CLAUDE_TMP_ROOT: h.root, ACP_CTO_FRESH_DETACHED: "1" } });
  const handle = ctoWorkMethods(h.cp, { async handleOperatorRequest() { throw new Error("unexpected"); } }, "owner");
  ports.operator.request = async (method, params) => handle(method.replace("canonicalCto.", "cto."), params)!;
  const record = ports.state.project(PROJECT)!;
  ports.state.project = () => ({ ...record, ...(kind ? { kind } : {}), session: { ...record.session!, workdir: h.repoPath } });
  ports.signal = () => { throw new Error("unexpected"); };
  ports.run = () => ({ status: 1, stdout: "", stderr: "" });
  ports.runAsync = async () => ({ status: 1, stdout: "", stderr: "" });
  ports.write = () => {};
  return { ports, handle };
};

const lsof = existsSync("/usr/sbin/lsof") || existsSync("/usr/bin/lsof");
describe.runIf(lsof)("1. finish --job and the job's output file", () => {
  it("leaves a different job that only reads the log, after the writer exited before its notification", async () => {
    const dir = tempDir("log-reader-");
    const log = join(dir, "b1.output");
    writeFileSync(log, "done");
    const now = new Date().toISOString();
    const transcript = transcriptLines([...backgroundBash(now, "build", "b1", "make", dir), ...backgroundBash(now, "reader", "b2", `tail -f ${log}`, dir)]);
    const signals: number[] = [];
    // This worker stands in for tail, with a descriptor open for reading only.
    const fd = openSync(log, "r");
    try {
      const ps = `101 100 00:01 /bin/sh -c source shell-snapshots/x && eval 'tail -f ${log}'\n${process.pid} 101 00:01 tail -f ${log}`;
      const run = ((bin: string, args: string[]) => (bin.endsWith("lsof") ? spawnSync(bin, args, { encoding: "utf8" }) : { status: 0, stdout: ps, stderr: "" })) as unknown as CtoPorts["run"];
      await runCtoCommand(["finish", "p", "--job", "build", "--apply"], finishPorts(transcript, run, signals));
      expect(signals).toEqual([]);
    } finally { closeSync(fd); }
  });
});

describe("2. a switch that fails", () => {
  it("leaves the operator's later transfer pending: it withdraws only the request it began with", async () => {
    const fixture = canonicalCtoFixture();
    const { h } = fixture;
    const { ports, handle } = await switchPorts(fixture);
    let replaced = false;
    // While the start runs, the operator withdraws its transfer and asks for another one, to a conversation of their own.
    ports.ctoProcesses.table = async () => {
      if (!replaced) {
        const first = ports.state.pendingTransfer(PROJECT)!;
        const registry = new CanonicalSessionRegistry(h.cp.db);
        const id = registry.pendingTransferTo(first.to)!.transferId;
        if (h.cp.db.txDecision(() => registry.cancel(PROJECT, id, h.clock.nowIso())).allowed) {
          replaced = (await handle("cto.transfer", { projectId: PROJECT, fromSessionUuid: CONVERSATION, toSessionUuid: OTHER_CONVERSATION })!).allowed;
        }
      }
      throw new Error("process table unavailable");
    };
    expect(await runCtoCommand(["relaunch", PROJECT, "--fresh", "--apply"], ports)).toBe(1);
    expect(replaced).toBe(true);
    expect(ports.state.pendingTransfer(PROJECT)?.to).toBe(OTHER_CONVERSATION);
  });
});

describe("3. a retry of a switch that was cut off", () => {
  it("keeps the old CTO's handoff, once, when it fails too", async () => {
    const fixture = canonicalCtoFixture();
    const { h } = fixture;
    const { ports } = await switchPorts(fixture, "resident");
    ports.ctoProcesses.table = async () => [{ pid: process.pid, ppid: 1, uid: 0, startedAt: "now", command: "node" }];
    ports.ctoProcesses.tmuxPanes = async () => new Map();
    ports.startToken = () => CLAUDE_TOKEN;
    const handoff = ctoHandoffFile(h.root, PROJECT);
    const request = join(h.root, ".claude", "watchers", "fleet", `acp-${PROJECT}.resident.json`);
    const document = () => readFileSync(join(ports.stateDir, "handover", CONVERSATION, "handover.md"), "utf8");
    const times = () => document().split("Do not publish the migration").length - 1;
    mkdirSync(dirname(handoff), { recursive: true });
    mkdirSync(dirname(request), { recursive: true });
    writeFileSync(handoff, "Do not publish the migration");
    const attempt = () => runCtoCommand(["relaunch", PROJECT, "--fresh", "--apply"], ports);
    // A request file that cannot be read cuts the start off after the handoff was moved aside.
    writeFileSync(request, "{");
    expect(await attempt()).toBe(1);
    expect(times()).toBe(1);
    // The retry finds no request at all and is undone.
    unlinkSync(request);
    expect(await attempt()).toBe(1);
    expect(readFileSync(handoff, "utf8")).toBe("Do not publish the migration");
    writeFileSync(request, JSON.stringify({ allocation: { sessionUuid: CONVERSATION } }));
    await attempt();
    expect(times()).toBe(1);
  });
});

describe("4. a subagent of the old conversation", () => {
  const follow = async (fixture: ReturnType<typeof canonicalCtoFixture>, parent: unknown[], own: unknown[]) => {
    const { db, outbox } = fixture.h.cp;
    const path = join(fixture.h.root, "old.jsonl");
    writeFileSync(path, transcriptLines(parent as never));
    const dir = join(fixture.h.root, "old", "subagents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "agent-abc12345.jsonl"), transcriptLines(own as never));
    db.run(`INSERT INTO cto_handovers (conversation, project_id, next_conversation, transcript, created_at, moved_at, open_json, pid, start_token)
      VALUES (?, ?, ?, ?, ?, ?, '["job"]', 100, 'old')`, [OTHER_CONVERSATION, PROJECT, CONVERSATION, path, at(0, 1), at(0, 2)]);
    for (let n = 0; n < 2; n++) {
      await new HandoverFollower({ db, outbox, stateDir: fixture.h.root, now: () => 600_000, startToken: () => "old", gone: () => false,
        ps: () => null, signal() {}, tmux: () => ({ status: 0 }), sleep: async () => {}, report: (line) => { throw new Error(line); } }).pass();
    }
    return db.all<{ payload_json: string }>("SELECT payload_json FROM outbox WHERE kind = 'CTO_NOTICE' ORDER BY rowid").map((row) => JSON.parse(row.payload_json) as { text: string });
  };

  it("is not told as finished while its own turn still runs", async () => {
    const notices = await follow(canonicalCtoFixture(), [
      ...backgroundAgent(at(0, 0), "job", "abc12345", "review", "check"),
      notified(at(0, 3), notification("job", "abc12345", "completed", "Review finished")),
    ], [tool(at(0, 4), "verify", "Bash", { command: "make" })]);
    expect(notices).toEqual([]);
  });

  it("resumed and at work again: its earlier run's end is told once, as that earlier end, and not as its last", async () => {
    const notices = await follow(canonicalCtoFixture(), [
      ...backgroundAgent(at(0, 0), "job", "abc12345", "review", "check"),
      notified(at(0, 3), notification("job", "abc12345", "completed", "done", "<result>first verdict</result>")),
      tool(at(0, 4), "more", "SendMessage", { to: "abc12345", message: "continue" }),
      result(at(0, 4), "more", JSON.stringify({ resumedAgentId: "abc12345" })),
    ], [tool(at(0, 5), "verify", "Bash", { command: "make" })]);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.text).toContain("first verdict");
    expect(notices[0]!.text).toContain("an earlier run");
    expect(notices[0]!.text).not.toContain("has ended");
  });
});

describe("5. finish --job after a stop", () => {
  const stopped = (isError: boolean) => {
    const now = new Date().toISOString();
    return transcriptLines([
      ...backgroundBash(new Date(Date.now() - 60_000).toISOString(), "build", "b1", "make", tempDir()),
      tool(now, "stop", "TaskStop", { task_id: "b1" }),
      { type: "user", timestamp: now, message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "stop", ...(isError ? { is_error: true } : {}), content: isError ? "Permission denied" : "Stopped task b1" },
      ] } },
    ]);
  };
  // The job runs: its shell writes its output file.
  const run = ((bin: string) => ({ status: 0, stderr: "", stdout: bin.endsWith("lsof") ? "p101\nf1\naw\n" : "101 100 01:00 /bin/sh -c source shell-snapshots/x && eval 'make'" })) as unknown as CtoPorts["run"];

  it("that was refused still ends the job, which runs", async () => {
    const signals: number[] = [];
    expect(await runCtoCommand(["finish", "p", "--job", "build", "--apply"], finishPorts(stopped(true), run, signals))).toBe(0);
    expect(signals).toEqual([101]);
  });

  it("that came back without an error has ended it: nothing is signalled", async () => {
    const signals: number[] = [];
    expect(await runCtoCommand(["finish", "p", "--job", "build", "--apply"], finishPorts(stopped(false), run, signals))).toBe(0);
    expect(signals).toEqual([]);
  });
});
