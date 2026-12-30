import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { join } from "node:path";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { transcriptFolderOf } from "../../src/buzz/session-transcript.ts";
import { ManualClock } from "../../src/core/clock.ts";
import { processStartedAt } from "../../src/core/process-identity.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { TRANSCRIPT_TAIL_BYTES, ctoActivity, roleActivity, roleProcessGone, transcriptActivity, turnStateOf } from "../../src/flow/session-activity.ts";
import { cleanupTempDirs, makeCore, tempDir } from "../helpers/fixtures.ts";
import { value } from "../helpers/flow-world.ts";

/**
 * Whether a Claude CTO is in the middle of a turn, from the end of its transcript (packet A5 §1): fixtures for a running
 * turn, an ended one, a half-written last line, an unreadable file, and a live and a dead process behind the session.
 */

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
});
afterAll(cleanupTempDirs);

const line = (record: Record<string, unknown>): string => `${JSON.stringify(record)}\n`;
const user = (text: string) => line({ type: "user", message: { role: "user", content: text } });
const toolResult = () => line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } });
const assistant = (stop: string | null) => line({ type: "assistant", message: { role: "assistant", stop_reason: stop, content: [{ type: "text", text: "…" }] } });
const turnDuration = () => line({ type: "system", subtype: "turn_duration", durationMs: 1200 });
const noise = () => line({ type: "queue-operation", operation: "dequeue" }) + line({ type: "attachment" }) + line({ type: "system", subtype: "stop_hook_summary" });

describe("the end of a transcript", () => {
  it("says running while the last user or assistant record has not ended its turn", () => {
    expect(turnStateOf(user("fix it") + noise())).toBe("running");
    expect(turnStateOf(user("fix it") + assistant("tool_use"))).toBe("running");
    expect(turnStateOf(user("fix it") + assistant("tool_use") + toolResult() + noise())).toBe("running");
  });

  it("says idle after an assistant record that ended the turn, a turn_duration after the last one, or an interruption", () => {
    expect(turnStateOf(user("fix it") + assistant("end_turn") + noise())).toBe("idle");
    expect(turnStateOf(user("fix it") + assistant("tool_use") + turnDuration() + noise())).toBe("idle");
    expect(turnStateOf(user("fix it") + assistant("tool_use") + toolResult() + user("[Request interrupted by user for tool use]"))).toBe("idle");
    // A new prompt after an ended turn starts the next one.
    expect(turnStateOf(user("one") + assistant("end_turn") + turnDuration() + user("two"))).toBe("running");
  });

  it("passes over a half-written last line and the cut first line of a tail", () => {
    const half = '{"type":"user","message":{"role":"user","content":"st';
    expect(turnStateOf(user("fix it") + assistant("end_turn") + half)).toBe("idle");
    expect(turnStateOf(user("fix it") + assistant("tool_use") + half)).toBe("running");
    expect(turnStateOf(`ype":"assistant"}\n${assistant("end_turn")}`)).toBe("idle");
    expect(turnStateOf("")).toBe("unknown");
    expect(turnStateOf(noise())).toBe("unknown");
  });

  it("reads at most the last 512 KB of a file, and answers unknown for a file that cannot be read", () => {
    const dir = tempDir("acp-transcript-");
    const big = join(dir, "big.jsonl");
    writeFileSync(big, user("x".repeat(TRANSCRIPT_TAIL_BYTES)) + assistant("end_turn"));
    expect(transcriptActivity(big)).toBe("idle");
    const buried = join(dir, "buried.jsonl");
    writeFileSync(buried, assistant("tool_use") + line({ type: "attachment", body: "y".repeat(TRANSCRIPT_TAIL_BYTES) }));
    expect(transcriptActivity(buried)).toBe("unknown");
    expect(transcriptActivity(join(dir, "missing.jsonl"))).toBe("unknown");
    expect(transcriptActivity(dir)).toBe("unknown");
  });
});

describe("a project's CTO", () => {
  const world = async (transcript: string) => {
    const core = makeCore({ clock: new ManualClock("2026-12-30T00:00:00.000Z") });
    const claudeDir = tempDir("acp-claude-");
    const workdir = tempDir("acp-cto-workdir-");
    const conversation = "6f1c2a52-8c0e-4c55-9d7c-2f5a4f7b9a10";
    const folder = transcriptFolderOf(claudeDir, workdir);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${conversation}.jsonl`), transcript);
    const sleeper = spawn("sleep", ["60"], { stdio: "ignore" });
    children.push(sleeper);
    await new Promise((resolve) => sleeper.once("spawn", resolve));
    const startedAt = processStartedAt(sleeper.pid!);
    expect(startedAt).not.toBeNull();
    core.db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('p1', 'p1', ?)", [core.clock.nowIso()]);
    const session = core.sessions.create({ provider: "claude", model: "claude-test", effort: "high", workdir, osPid: sleeper.pid!, osStartedAt: startedAt });
    value(core.sessions.transition(session.sessionId, SessionLifecycle.READY, "test"));
    value(core.bindings.bind({ role: Role.PRIMARY_CTO, projectId: "p1", sessionId: session.sessionId }));
    const actor = core.db.get<{ actor_id: string }>("SELECT actor_id FROM assignments WHERE role_key = ? AND status = 'ACTIVE'", [roleKeyFor(Role.PRIMARY_CTO, { projectId: "p1" })])!;
    core.db.run(
      `INSERT INTO actor_target_bindings (target_binding_id, target_actor_id, executor_kind, target_locator, target_locator_digest, bound_at)
       VALUES ('tb1', ?, 'claude-cli', ?, 'sha256:test', ?)`,
      [actor.actor_id, conversation, core.clock.nowIso()],
    );
    return { core, claudeDir, sleeper, sessionId: session.sessionId, conversationFolder: join(folder, conversation) };
  };

  it("is running mid-turn and idle after it while its process lives, and unknown once the process is gone", async () => {
    const running = await world(user("fix it") + assistant("tool_use"));
    expect(ctoActivity(running.core.db, "p1", { claudeDir: running.claudeDir })).toBe("running");
    const idle = await world(user("fix it") + assistant("end_turn"));
    expect(ctoActivity(idle.core.db, "p1", { claudeDir: idle.claudeDir })).toBe("idle");

    running.sleeper.kill("SIGKILL");
    await new Promise((resolve) => running.sleeper.once("exit", resolve));
    expect(ctoActivity(running.core.db, "p1", { claudeDir: running.claudeDir })).toBe("unknown");
  });

  it("is running after its turn while a subagent of it writes, and idle once the subagent has been silent for a while", async () => {
    const w = await world(user("fix it") + assistant("end_turn"));
    const subagents = join(w.conversationFolder, "subagents");
    mkdirSync(subagents, { recursive: true });
    const transcript = join(subagents, "agent-a1.jsonl");
    writeFileSync(transcript, assistant("tool_use"));
    expect(ctoActivity(w.core.db, "p1", { claudeDir: w.claudeDir })).toBe("running");
    const longAgo = new Date(Date.now() - 20 * 60_000);
    utimesSync(transcript, longAgo, longAgo);
    expect(ctoActivity(w.core.db, "p1", { claudeDir: w.claudeDir })).toBe("idle");
  });

  it("is unknown for a pid whose start time is not the recorded one, for the CEO, and for a project with no Claude holder", async () => {
    const w = await world(user("fix it") + assistant("tool_use"));
    expect(ctoActivity(w.core.db, "p1", { claudeDir: w.claudeDir, liveness: () => "DEAD" })).toBe("unknown");
    expect(ctoActivity(w.core.db, "p1", { claudeDir: w.claudeDir, liveness: () => "UNKNOWN" })).toBe("unknown");
    expect(roleActivity(w.core.db, roleKeyFor(Role.CEO), { claudeDir: w.claudeDir })).toBe("unknown");
    expect(ctoActivity(w.core.db, "p2", { claudeDir: w.claudeDir })).toBe("unknown");
    // Another folder: the transcript cannot be read.
    expect(ctoActivity(w.core.db, "p1", { claudeDir: tempDir("acp-other-claude-") })).toBe("unknown");
  });

  it("is proven gone only when its recorded process is dead, not for a live one, the CEO or a session with no process", async () => {
    const w = await world(user("fix it") + assistant("tool_use"));
    const cto = roleKeyFor(Role.PRIMARY_CTO, { projectId: "p1" });
    expect(roleProcessGone(w.core.db, cto)).toBe(false);
    expect(roleProcessGone(w.core.db, roleKeyFor(Role.CEO))).toBe(false);
    expect(roleProcessGone(w.core.db, cto, () => "UNKNOWN")).toBe(false);
    w.sleeper.kill("SIGKILL");
    await new Promise((resolve) => w.sleeper.once("exit", resolve));
    expect(roleProcessGone(w.core.db, cto)).toBe(true);
  });
});
