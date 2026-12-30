import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { generateSecretKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it } from "vitest";

import { windowBacklog } from "../../src/buzz/buzz-channel-daemon-reads.ts";
import { parseTranscriptLines } from "../../src/cto/handover-transcript.ts";
import { BuzzChannelRelay } from "../../src/buzz/buzz-channel.ts";
import { createCtoPorts, runCtoCommand } from "../../src/cli/cto-command.ts";
import { ctoWorkMethods } from "../../src/cto/handover-daemon.ts";
import { HandoverFollower } from "../../src/cto/handover-follow.ts";
import { CtoReviver } from "../../src/cto/handover-revive.ts";
import { Role, SessionLifecycle } from "../../src/domain/types.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { ctoHandoffFile } from "../../src/runtime/cto-channel-launch.ts";
import { CLAUDE_TOKEN, CONVERSATION, CTO, OTHER_CONVERSATION, PROJECT, canonicalCtoFixture } from "../helpers/canonical-cto-reattach.ts";
import { at, backgroundAgent, backgroundBash, channel, notification, notified, result, tool, transcriptLines } from "../helpers/claude-transcript.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * The reviewer's findings on #1650 that hold up tonight's switch: the old channel stops at the move even mid-batch, and a
 * channel that does not know its conversation waits during a switch (2); a switch that fails undoes its pending transfer
 * and puts the handoff back on every way out (4); a reply that failed answers nothing (9); every end of a job is told (5).
 */

const notice = (cp: ReturnType<typeof canonicalCtoFixture>["h"]["cp"], sessionId: string, text: string): void => {
  expect(cp.outbox.enqueue({ roleKey: CTO, bindingGeneration: 1, targetSessionId: sessionId, runId: null, idempotencyKey: text,
    kind: MessageKind.CTO_NOTICE, payload: { notice: text, text } }).allowed).toBe(true);
};
const moveRole = (fixture: ReturnType<typeof canonicalCtoFixture>, conversation: string): void => {
  const { cp } = fixture.h;
  const next = cp.sessions.create({ provider: "scripted", model: "next" });
  cp.sessions.transition(next.sessionId, SessionLifecycle.READY);
  expect(cp.bindings.switchTo({ role: Role.PRIMARY_CTO, projectId: PROJECT, sessionId: next.sessionId, reason: "transfer", conversation: "REPLACED" }).allowed).toBe(true);
  cp.db.run(`INSERT INTO actor_target_bindings (target_binding_id, target_actor_id, executor_kind, target_locator, target_locator_digest, bound_at)
    SELECT ?, actor_id, 'claude-cli', ?, 'digest', ? FROM assignments WHERE project_id = ? AND status = 'ACTIVE'`, [conversation, conversation, fixture.h.clock.nowIso(), PROJECT]);
};

describe("2. the old channel after the move", () => {
  it("shows nothing more once the role moves while it shows a batch", async () => {
    const fixture = canonicalCtoFixture();
    const { cp } = fixture.h;
    cp.db.run("INSERT INTO cto_handovers (conversation, project_id, next_conversation, transcript, created_at) VALUES (?, ?, ?, 't', ?)",
      [CONVERSATION, PROJECT, OTHER_CONVERSATION, fixture.h.clock.nowIso()]);
    for (const text of ["first", "second"]) notice(cp, fixture.sessionId, text);
    const read = () => windowBacklog(cp.db, PROJECT, CONVERSATION);
    expect(read()).toHaveLength(2);
    const shown: string[] = [];
    const taken = new Set<string>();
    const relay = new BuzzChannelRelay({
      projectId: PROJECT, relayUrl: "wss://unused.invalid", rooms: ["room"], secretKey: generateSecretKey(), backlog: read,
      carry: { work: [], notified: [] }, transcriptCount: (id) => Number(taken.has(id)),
      onNotification: async (n) => {
        shown.push(n.content);
        taken.add(n.meta["message_id"]!);
        if (shown.length === 1) moveRole(fixture, OTHER_CONVERSATION);
      },
    });
    await relay.drain();
    relay.close();
    expect(shown).toEqual(["first"]);
  });

  it("waits during a switch when it does not know its own conversation, and shows as always when no switch is under way", () => {
    const fixture = canonicalCtoFixture();
    const { cp } = fixture.h;
    notice(cp, fixture.sessionId, "first");
    expect(windowBacklog(cp.db, PROJECT, null).map((row) => row.messageId)).toHaveLength(1);
    cp.db.run("INSERT INTO cto_handovers (conversation, project_id, next_conversation, transcript, created_at) VALUES (?, ?, ?, 't', ?)",
      [CONVERSATION, PROJECT, OTHER_CONVERSATION, fixture.h.clock.nowIso()]);
    expect(windowBacklog(cp.db, PROJECT, null)).toEqual([]);
  });
});

describe("4. a switch that fails", () => {
  it("withdraws its pending transfer, so a dead old CTO is started again, and puts the handoff back for the next try", async () => {
    const { h } = canonicalCtoFixture();
    const { db } = h.cp;
    db.run("INSERT INTO canonical_session_entitlements (session_uuid, project_id, buzz_actor_id, buzz_address) VALUES (?, ?, ?, ?)", [CONVERSATION, PROJECT, "a".repeat(64), "room"]);
    const handoff = ctoHandoffFile(h.root, PROJECT);
    mkdirSync(dirname(handoff), { recursive: true });
    writeFileSync(handoff, "Preserve blue widgets");
    const ports = await createCtoPorts({ databasePath: h.cp.config.databasePath, env: { HOME: h.root, ACP_CTO_FRESH_DETACHED: "1", ACP_CLAUDE_TMP_ROOT: h.root } });
    const handle = ctoWorkMethods(h.cp, { async handleOperatorRequest() { throw new Error("unexpected"); } }, "owner");
    ports.operator.request = async (method, params) =>
      handle(method === "canonicalCto.transfer" ? "cto.transfer" : method === "canonicalCto.cancelTransfer" ? "cto.cancelTransfer" : method, params)!;
    const record = ports.state.project(PROJECT)!;
    ports.state.project = () => ({ ...record, session: { ...record.session!, workdir: h.repoPath } });
    ports.ctoProcesses.table = async () => [{ pid: process.pid, ppid: 1, uid: 0, startedAt: "now", command: "node" }];
    ports.ctoProcesses.tmuxPanes = async () => new Map();
    ports.startToken = () => CLAUDE_TOKEN;
    ports.signal = () => { throw new Error("unexpected"); };
    ports.publicKeyOf = () => null;
    // tmux cannot start anything here: the start fails at its channel step.
    ports.run = () => ({ status: 1, stdout: "", stderr: "" });
    const output: Record<string, unknown>[] = [];
    ports.write = (line) => { output.push(line as Record<string, unknown>); };
    expect(await runCtoCommand(["relaunch", PROJECT, "--fresh", "--apply"], ports)).toBe(1);
    expect(output.some((line) => line["result"] === "failed")).toBe(true);
    expect(db.get("SELECT 1 AS one FROM canonical_entitlement_transfers WHERE project_id = ? AND claimed_at IS NULL AND revoked_at IS NULL", [PROJECT])).toBeUndefined();
    expect(readFileSync(handoff, "utf8")).toBe("Preserve blue widgets");
    const starts: string[] = [];
    new CtoReviver({ db, stateDir: h.root, now: Date.now, startToken: () => null, gone: () => true,
      relaunch: (project) => { starts.push(project); return null; }, tellCeo() {}, report: () => undefined }).pass();
    expect(starts).toEqual([PROJECT]);
    await runCtoCommand(["relaunch", PROJECT, "--fresh", "--apply"], ports);
    expect(readFileSync(join(h.root, "handover", CONVERSATION, "handover.md"), "utf8")).toContain("Preserve blue widgets");
  });

  it("undoes the same when a step throws", async () => {
    const { h } = canonicalCtoFixture();
    const { db } = h.cp;
    db.run("INSERT INTO canonical_session_entitlements (session_uuid, project_id, buzz_actor_id, buzz_address) VALUES (?, ?, ?, ?)", [CONVERSATION, PROJECT, "a".repeat(64), "room"]);
    const handoff = ctoHandoffFile(h.root, PROJECT);
    mkdirSync(dirname(handoff), { recursive: true });
    writeFileSync(handoff, "Preserve blue widgets");
    const ports = await createCtoPorts({ databasePath: h.cp.config.databasePath, env: { HOME: h.root, ACP_CTO_FRESH_DETACHED: "1", ACP_CLAUDE_TMP_ROOT: h.root } });
    const handle = ctoWorkMethods(h.cp, { async handleOperatorRequest() { throw new Error("unexpected"); } }, "owner");
    ports.operator.request = async (method, params) =>
      handle(method === "canonicalCto.transfer" ? "cto.transfer" : method === "canonicalCto.cancelTransfer" ? "cto.cancelTransfer" : method, params)!;
    const record = ports.state.project(PROJECT)!;
    ports.state.project = () => ({ ...record, session: { ...record.session!, workdir: h.repoPath } });
    ports.ctoProcesses.table = async () => [{ pid: process.pid, ppid: 1, uid: 0, startedAt: "now", command: "node" }];
    ports.ctoProcesses.tmuxPanes = async () => new Map();
    ports.startToken = () => CLAUDE_TOKEN;
    ports.publicKeyOf = () => null;
    // Trusting the folder throws: a step that goes out by an exception.
    ports.run = () => { throw new Error("spawn failed"); };
    ports.write = () => undefined;
    expect(await runCtoCommand(["relaunch", PROJECT, "--fresh", "--apply"], ports)).toBe(1);
    expect(db.get("SELECT 1 AS one FROM canonical_entitlement_transfers WHERE project_id = ? AND claimed_at IS NULL AND revoked_at IS NULL", [PROJECT])).toBeUndefined();
    expect(readFileSync(handoff, "utf8")).toBe("Preserve blue widgets");
  });

  it("undoes the same when a step's check of what is done throws", async () => {
    const { h } = canonicalCtoFixture();
    const { db } = h.cp;
    db.run("INSERT INTO canonical_session_entitlements (session_uuid, project_id, buzz_actor_id, buzz_address) VALUES (?, ?, ?, ?)", [CONVERSATION, PROJECT, "a".repeat(64), "room"]);
    const ports = await createCtoPorts({ databasePath: h.cp.config.databasePath, env: { HOME: h.root, ACP_CTO_FRESH_DETACHED: "1", ACP_CLAUDE_TMP_ROOT: h.root } });
    const handle = ctoWorkMethods(h.cp, { async handleOperatorRequest() { throw new Error("unexpected"); } }, "owner");
    ports.operator.request = async (method, params) =>
      handle(method === "canonicalCto.transfer" ? "cto.transfer" : method === "canonicalCto.cancelTransfer" ? "cto.cancelTransfer" : method, params)!;
    const record = ports.state.project(PROJECT)!;
    ports.state.project = () => ({ ...record, session: { ...record.session!, workdir: h.repoPath } });
    ports.ctoProcesses.table = async () => [{ pid: process.pid, ppid: 1, uid: 0, startedAt: "now", command: "node" }];
    ports.ctoProcesses.tmuxPanes = async () => new Map();
    ports.startToken = () => CLAUDE_TOKEN;
    ports.signal = () => { throw new Error("unexpected"); };
    ports.run = () => ({ status: 1, stdout: "", stderr: "" });
    ports.write = () => undefined;
    // Once the transfer stands, reading the handover record throws (a locked database): the record step's check goes out by it.
    const get = ports.handovers!.get;
    ports.handovers!.get = (conversation) => {
      if (ports.state.pendingTransfer(PROJECT) !== null) throw new Error("database is locked");
      return get(conversation);
    };
    expect(await runCtoCommand(["relaunch", PROJECT, "--fresh", "--apply"], ports)).toBe(1);
    expect(db.get("SELECT 1 AS one FROM canonical_entitlement_transfers WHERE project_id = ? AND claimed_at IS NULL AND revoked_at IS NULL", [PROJECT])).toBeUndefined();
  });
});

describe("9. a reply that failed", () => {
  it("answers nothing; one whose result came back without an error answers its message and the ones it names too", () => {
    const now = "2026-12-30T00:00:00.000Z";
    const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(64)) as [string, string, string];
    const read = parseTranscriptLines([
      channel(now, "owner", "m1", "room", a, "Should we ship Friday?"),
      channel(now, "ceo", "m2", "room", b, "and the flag?"),
      channel(now, "ceo", "m3", "room", c, "and the docs?"),
      tool(now, "r1", "mcp__acp-buzz-channel__reply", { room: "room", event_id: a, kind: "report", text: "yes" }),
      { type: "user", timestamp: now, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", is_error: true, content: "failed to post" }] } },
      tool(now, "r2", "mcp__acp-buzz-channel__reply", { room: "room", event_id: b, also_answers: [c], kind: "report", text: "dropped; done" }),
      result(now, "r2", "posted"),
      // Still on its way when the transcript was read: not an answer yet.
      tool(now, "r3", "mcp__acp-buzz-channel__acknowledge", { room: "room", event_id: a }),
    ].map((entry) => JSON.stringify(entry)), "p");
    expect([...read.answered].sort()).toEqual([b, c].sort());
  });
});

describe("5. every end of a job after the switch", () => {
  it("reaches the new CTO once each: two ends of one subagent while the daemon was down, a command moved to the background after the switch, and a job begun while the file was put together", async () => {
    const { h } = canonicalCtoFixture();
    const { db, outbox } = h.cp;
    const path = join(h.root, "old.jsonl");
    const agent = "abc12345";
    const end = (n: number, text: string) => notified(at(0, n), notification("job", agent, "completed", "done", `<result>${text}</result>`));
    writeFileSync(path, transcriptLines([
      tool(at(0, 0), "build", "Bash", { command: "make" }),
      ...backgroundAgent(at(0, 0), "job", agent, "review", "check"),
      // Begun after the moment the handover was taken (minute 1), before its record was written: in no open list.
      ...backgroundBash(at(0, 1.5), "late", "blate", "pnpm lint", h.root),
      end(3, "first verdict"),
      tool(at(0, 4), "more", "SendMessage", { to: agent, message: "continue" }),
      result(at(0, 4), "more", JSON.stringify({ resumedAgentId: agent })),
      end(5, "second verdict"),
      result(at(0, 6), "build", `Command was moved to the background (ID: b123) after running for 360s. Output is being written to: ${h.root}/b123.output. You will be notified when it completes.`),
      notified(at(0, 7), notification("build", "b123", "completed", "Build completed (exit code 0)")),
      notified(at(0, 8), notification("late", "blate", "completed", "Lint completed (exit code 3)")),
    ]));
    db.run(`INSERT INTO cto_handovers (conversation, project_id, next_conversation, transcript, created_at, moved_at, open_json, pid, start_token)
      VALUES (?, ?, ?, ?, ?, ?, ?, 100, 'old')`, [OTHER_CONVERSATION, PROJECT, CONVERSATION, path, at(0, 1), at(0, 2), JSON.stringify(["job"])]);
    for (let n = 0; n < 2; n++) {
      await new HandoverFollower({ db, outbox, stateDir: h.root, now: () => 600_000, startToken: () => "old", gone: () => false,
        ps: () => null, signal() {}, tmux: () => ({ status: 0 }), sleep: async () => {}, report: () => undefined }).pass();
    }
    const notices = db.all<{ payload_json: string }>("SELECT payload_json FROM outbox WHERE kind = 'CTO_NOTICE' ORDER BY rowid");
    for (const outcome of ["first verdict", "second verdict", "Build completed (exit code 0)", "Lint completed (exit code 3)"]) {
      expect(notices.filter((row) => row.payload_json.includes(outcome)), outcome).toHaveLength(1);
    }
  });
});
