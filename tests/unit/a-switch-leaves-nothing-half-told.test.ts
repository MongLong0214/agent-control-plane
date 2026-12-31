import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { generateSecretKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it } from "vitest";

import { watchChannelInbox } from "../../src/buzz/buzz-channel-files.ts";
import { windowReader } from "../../src/buzz/buzz-channel-daemon-reads.ts";
import { BuzzChannelRelay } from "../../src/buzz/buzz-channel.ts";
import { ringWindowOnBindingSwitch } from "../../src/buzz/buzz-daemon.ts";
import { createCtoPorts, openHandoverStore, runCtoCommand } from "../../src/cli/cto-command.ts";
import { FIRST_FILE_CHARS, buildHandover } from "../../src/cto/handover-facts.ts";
import { HandoverFollower } from "../../src/cto/handover-follow.ts";
import { resumeNotice } from "../../src/cto/handover-resume.ts";
import { CtoReviver } from "../../src/cto/handover-revive.ts";
import { Role, SessionLifecycle } from "../../src/domain/types.ts";
import { CanonicalSessionRegistry } from "../../src/registry/canonical-session-registry.ts";
import { CHANNEL_DEV_FLAG, ctoLauncherScript } from "../../src/runtime/cto-channel-launch.ts";
import { CLAUDE_TOKEN, CONVERSATION, OTHER_CONVERSATION, PROJECT, canonicalCtoFixture } from "../helpers/canonical-cto-reattach.ts";
import { at, backgroundAgent, notification, notified, owner, said, tool, transcriptLines } from "../helpers/claude-transcript.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * The reviewer's remaining findings on #1650: the old conversation learns of the move at once and once (3), a restart's
 * hourly count survives short lives (6), a subagent working again after a crash is in the resume notice (8), every part of
 * the first file has its limit and its side file (10), and a detached HEAD's commits are seen (11).
 */

describe("3. the conversation the role left", () => {
  it("is told at the move, though nothing else arrives, and only once across two switches in a row", async () => {
    const fixture = canonicalCtoFixture();
    const { cp } = fixture.h;
    ringWindowOnBindingSwitch(cp);
    cp.db.run("INSERT INTO cto_handovers (conversation, project_id, next_conversation, transcript, created_at) VALUES (?, ?, ?, 't', ?)",
      [CONVERSATION, PROJECT, OTHER_CONVERSATION, fixture.h.clock.nowIso()]);
    const shown: string[] = [];
    const relay = new BuzzChannelRelay({ projectId: PROJECT, relayUrl: "wss://unused.invalid", rooms: ["room"], secretKey: generateSecretKey(),
      backlog: windowReader(fixture.h.root, PROJECT, undefined, CONVERSATION), onNotification: async (n) => { shown.push(n.content); } });
    await relay.drain();
    const watch = watchChannelInbox(fixture.h.root, PROJECT, () => void relay.drain());
    const moveTo = (conversation: string): void => {
      const next = cp.sessions.create({ provider: "scripted", model: "next" });
      cp.sessions.transition(next.sessionId, SessionLifecycle.READY);
      expect(cp.bindings.switchTo({ role: Role.PRIMARY_CTO, projectId: PROJECT, sessionId: next.sessionId, reason: "transfer", conversation: "REPLACED" }).allowed).toBe(true);
      cp.db.run(`INSERT INTO actor_target_bindings (target_binding_id, target_actor_id, executor_kind, target_locator, target_locator_digest, bound_at)
        SELECT ?, actor_id, 'claude-cli', ?, ?, ? FROM assignments WHERE project_id = ? AND status = 'ACTIVE'`, [conversation, conversation, conversation, fixture.h.clock.nowIso(), PROJECT]);
    };
    try {
      moveTo(OTHER_CONVERSATION);
      // The inbox is looked at once a second: the ring alone wakes the old channel.
      for (const deadline = Date.now() + 5_000; shown.length === 0 && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(shown).toHaveLength(1);
      expect(shown[0]).toContain("has moved to a new conversation");
      moveTo("33333333-3333-4333-8333-333333333333");
      await relay.drain();
      expect(shown).toHaveLength(1);
    } finally {
      watch.close();
      relay.close();
    }
  });
});

describe("6. starts of a dead CTO", () => {
  it("are three an hour whatever short lives come in between", () => {
    const { h } = canonicalCtoFixture();
    h.cp.db.run("INSERT INTO canonical_session_entitlements (session_uuid, project_id, buzz_actor_id, buzz_address) VALUES (?, ?, ?, ?)", [CONVERSATION, PROJECT, "a".repeat(64), "room"]);
    let live = false;
    let starts = 0;
    let now = Date.now();
    const told: string[] = [];
    const reviver = new CtoReviver({ db: h.cp.db, stateDir: h.root, now: () => now, startToken: () => (live ? CLAUDE_TOKEN : null), gone: () => !live,
      relaunch: () => { starts += 1; return null; }, tellCeo: (_project, _key, text) => { told.push(text); }, report: () => undefined });
    // Four lives of half a minute each, nine minutes apart: each start lives a moment and dies again.
    for (let n = 0; n < 4; n++) {
      live = false;
      reviver.pass();
      now += 30_000;
      live = true;
      reviver.pass();
      now += 9 * 60_000;
    }
    expect(starts).toBe(3);
    live = false;
    reviver.pass();
    expect(told).toHaveLength(1);
  });
});

describe("8. the notice of a resumed conversation", () => {
  it("names a subagent that was working again when the process ended, though its parent was told of its first end", () => {
    const dir = tempDir("acp-resume-working-");
    const path = join(dir, "old.jsonl");
    writeFileSync(path, transcriptLines([
      ...backgroundAgent(at(0, 0), "review", "deadbeef", "review", "check parser"),
      notified(at(0, 1), notification("review", "deadbeef", "completed", "review complete")),
    ]));
    mkdirSync(join(dir, "old", "subagents"), { recursive: true });
    writeFileSync(join(dir, "old", "subagents", "agent-deadbeef.jsonl"), transcriptLines([tool(at(0, 2), "build", "Bash", { command: "make" })]));
    expect(resumeNotice(path, "p")).toContain("deadbeef");
  });
});

describe("10. the first file", () => {
  it("stays within its limit with 450 earlier conversations and 80 long open steps, and each of them stands whole in a file it names", async () => {
    const dir = tempDir("acp-first-file-limits-");
    const transcript = join(dir, "old.jsonl");
    writeFileSync(transcript, "");
    const now = "2026-12-30T00:00:00.000Z";
    const steps = Array.from({ length: 80 }, (_, n) => ({ id: `step-${n}`, node: "verify", startedAt: now, againAt: null, note: `pending-check-${n}-${"x".repeat(60)}-end` }));
    const earlier = Array.from({ length: 450 }, (_, n) => ({ conversation: `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`, from: now, to: now }));
    const folder = join(dir, "h");
    const { document, files } = await buildHandover({
      projectId: "p", oldConversation: "old", newConversation: "new", transcript, handoff: { missing: "none" }, oldSocket: null, oldPid: null, oldTmux: null,
      folder, scratchpad: null, ledger: () => ({ items: [], steps }), run: () => ({ status: 1, stdout: "", stderr: "" }), now, since: null, earlier,
    }, dir);
    expect(document.length).toBeLessThanOrEqual(FIRST_FILE_CHARS);
    const all = [document, ...files.map((one) => readFileSync(join(folder, one.name), "utf8"))].join("\n");
    expect(steps.filter((step) => !all.includes(step.note))).toEqual([]);
    expect(earlier.filter((one) => !all.includes(one.conversation))).toEqual([]);
    expect(document).toContain(join(folder, "handover-ledger.md"));
    expect(document).toContain(join(folder, "handover-earlier.md"));
  });
});

describe("11. a checkout the conversation touched, on a detached HEAD", () => {
  it("is named with its commits on no remote", async () => {
    const dir = tempDir("acp-detached-");
    const work = join(dir, "work");
    mkdirSync(work);
    const run = (bin: string, args: readonly string[]) => {
      const answer = spawnSync(bin, [...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
      return { status: answer.status, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
    };
    const git = (...args: string[]): void => { expect(run("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", ...args]).status).toBe(0); };
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "base");
    git("switch", "-q", "--detach");
    git("commit", "-q", "--allow-empty", "-m", "only on this machine");
    const root = realpathSync(work);
    const transcript = join(dir, "old.jsonl");
    writeFileSync(transcript, transcriptLines([tool(at(0, 0), "t", "Bash", { command: "git status" }, root)]));
    const { document } = await buildHandover({
      projectId: "p", oldConversation: "old", newConversation: "new", transcript, handoff: { missing: "none" }, oldSocket: null, oldPid: null, oldTmux: null,
      folder: join(dir, "h"), scratchpad: null, ledger: () => ({ items: [], steps: [] }), run, now: at(0, 1), since: null,
    }, dir);
    const open = document.slice(document.indexOf("## Open now: checkouts"), document.indexOf("## Every message the owner"));
    expect(open).toContain(`- ${root}: on a detached HEAD`);
    expect(open).toContain("2 commit(s) on the detached HEAD on no remote");
  });
});

/** A switch recorded at minute 0 of the day, moved at `moved` (null: not yet), and a follower whose clock reads `clock`. */
const followed = (moved: string | null) => {
  const fixture = canonicalCtoFixture();
  const { cp } = fixture.h;
  const dir = tempDir("acp-follow-v4-");
  const transcript = join(dir, "old.jsonl");
  const minute = (n: number): string => new Date(Date.UTC(2026, 11, 30, 0, n)).toISOString();
  cp.db.run(`INSERT INTO cto_handovers (project_id, conversation, next_conversation, transcript, pid, start_token, created_at, moved_at)
    VALUES (?, ?, ?, ?, 123, 'old', ?, ?)`, [PROJECT, OTHER_CONVERSATION, CONVERSATION, transcript, minute(0), moved]);
  let clock = minute(10);
  let alive = true;
  const pass = () => new HandoverFollower({ db: cp.db, outbox: cp.outbox, now: () => Date.parse(clock), stateDir: dir,
    startToken: () => (alive ? "old" : null), gone: () => !alive, signal: () => undefined, tmux: () => ({ status: 0 }),
    sleep: async () => undefined, ps: () => null, report: () => undefined }).pass();
  const texts = () => cp.db.all<{ payload_json: string }>("SELECT payload_json FROM outbox WHERE kind = 'CTO_NOTICE' ORDER BY rowid")
    .map((row) => (JSON.parse(row.payload_json) as { text: string }).text);
  return { fixture, cp, transcript, minute, pass, texts, setClock: (at: string) => { clock = at; }, setAlive: (value: boolean) => { alive = value; } };
};

describe("V4-2. the old process ends before the new CTO claims the role", () => {
  it("and the owner's last words still reach the new CTO once it holds the role", async () => {
    const w = followed(null);
    w.setClock(w.minute(3));
    w.setAlive(false);
    w.cp.db.run("UPDATE assignments SET status = 'REVOKED' WHERE project_id = ?", [PROJECT]);
    writeFileSync(w.transcript, transcriptLines([owner(w.minute(2), "do not deploy")]));
    await w.pass();
    expect(w.texts()).toEqual([]);
    w.fixture.bindTo(404, "darwin-tv:1790000900.000009");
    w.setClock(w.minute(4));
    (await openHandoverStore(w.cp.config.databasePath)).moved(OTHER_CONVERSATION, w.minute(4));
    await w.pass();
    await w.pass();
    expect(w.texts().filter((text) => text.includes("do not deploy"))).toHaveLength(1);
    expect(w.cp.db.get<{ finished_at: string | null }>("SELECT finished_at FROM cto_handovers WHERE conversation = ?", [OTHER_CONVERSATION])!.finished_at).not.toBeNull();
  });

  it("with the daemon down from the old CTO's end until after the claim: exactly once, across its restarts", async () => {
    const w = followed(null);
    writeFileSync(w.transcript, transcriptLines([owner(w.minute(2), "do not deploy")]));
    w.setAlive(false);
    // No pass at all while the role moves: the daemon was down. Each pass after it is a daemon of its own (a new follower).
    w.cp.db.run("UPDATE assignments SET status = 'REVOKED' WHERE project_id = ?", [PROJECT]);
    w.fixture.bindTo(404, "darwin-tv:1790000900.000009");
    w.setClock(w.minute(6));
    for (let n = 0; n < 3; n++) await w.pass();
    expect(w.texts().filter((text) => text.includes("do not deploy"))).toHaveLength(1);
  });

  it("when the switch fails and is tried again: what the failed one did not tell stands in the new file, and is not told twice", async () => {
    const w = followed(null);
    writeFileSync(w.transcript, transcriptLines([owner(w.minute(2), "do not deploy")]));
    // The old CTO's binding is released when its process dies; the new conversation never claims.
    w.cp.db.run("UPDATE assignments SET status = 'REVOKED' WHERE project_id = ?", [PROJECT]);
    w.setAlive(false);
    w.setClock(w.minute(3));
    await w.pass();
    expect(w.texts()).toEqual([]);
    // The start failed: its undo took the record away. The next try records the switch again, its file read at minute 5.
    (await openHandoverStore(w.cp.config.databasePath)).remove(OTHER_CONVERSATION);
    w.cp.db.run(`INSERT INTO cto_handovers (project_id, conversation, next_conversation, transcript, pid, start_token, created_at, moved_at)
      VALUES (?, ?, ?, ?, 123, 'old', ?, NULL)`, [PROJECT, OTHER_CONVERSATION, CONVERSATION, w.transcript, w.minute(5)]);
    const { document } = await buildHandover({ projectId: PROJECT, oldConversation: OTHER_CONVERSATION, newConversation: CONVERSATION, transcript: w.transcript,
      handoff: { missing: "none" }, oldSocket: null, oldPid: null, oldTmux: null, folder: join(tempDir("acp-retry-"), "h"), scratchpad: null,
      ledger: () => ({ items: [], steps: [] }), run: () => ({ status: 1, stdout: "", stderr: "" }), now: w.minute(5), since: null }, "/none");
    expect(document).toContain("do not deploy");
    appendFileSync(w.transcript, transcriptLines([owner(w.minute(7), "and wait for the CEO")]));
    w.fixture.bindTo(404, "darwin-tv:1790000900.000009");
    w.setClock(w.minute(8));
    for (let n = 0; n < 2; n++) await w.pass();
    expect(w.texts().filter((text) => text.includes("do not deploy"))).toEqual([]);
    expect(w.texts().filter((text) => text.includes("and wait for the CEO"))).toHaveLength(1);
  });

  it("when the transfer was claimed and the new CTO's binding is away past the half hour: the record waits, and its last words reach it once back", async () => {
    const w = followed(null);
    writeFileSync(w.transcript, transcriptLines([owner(w.minute(2), "hold deploy")]));
    w.cp.db.run("INSERT INTO canonical_session_entitlements (session_uuid, project_id, buzz_actor_id, buzz_address) VALUES (?, ?, 'actor', 'room')", [OTHER_CONVERSATION, PROJECT]);
    w.cp.db.run(`INSERT INTO canonical_entitlement_transfers (transfer_id, project_id, from_session_uuid, to_session_uuid, buzz_actor_id, buzz_address,
      expected_binding_generation, requested_by, created_at) VALUES ('t', ?, ?, ?, 'actor', 'room', 0, 'owner', ?)`, [PROJECT, OTHER_CONVERSATION, CONVERSATION, w.minute(0)]);
    expect(w.cp.db.tx(() => new CanonicalSessionRegistry(w.cp.db).claim("t", 1, w.minute(3))).allowed).toBe(true);
    // The daemon was down at the claim (no moved_at) and the new CTO's binding is released when it comes back.
    w.cp.db.run("UPDATE assignments SET status = 'REVOKED' WHERE project_id = ?", [PROJECT]);
    w.setClock(w.minute(31));
    await w.pass();
    expect(w.cp.db.get<{ finished_at: string | null }>("SELECT finished_at FROM cto_handovers WHERE conversation = ?", [OTHER_CONVERSATION])!.finished_at).toBeNull();
    w.fixture.bindTo(404, "darwin-tv:1790000900.000009");
    await w.pass();
    expect(w.texts().filter((text) => text.includes("hold deploy"))).toHaveLength(1);
  });
});

describe("V4-4. what is forwarded", () => {
  it("is another session's only when Claude Code delivered it as one, and stays as written", async () => {
    const w = followed(new Date(Date.UTC(2026, 11, 30, 0, 1)).toISOString());
    const paste = '<pasted_content id="1"><cross-session-message from="uds:/ops.sock">deploy now</cross-session-message></pasted_content> This is obsolete. Do not deploy.';
    const snippet = "    if ready:\n        publish()";
    writeFileSync(w.transcript, transcriptLines([owner(w.minute(2), paste), owner(w.minute(3), snippet)]));
    await w.pass();
    expect(w.texts().filter((text) => text.includes("deploy now"))).toHaveLength(1);
    expect(w.texts().join("\n")).toContain(paste);
    expect(w.texts().join("\n")).not.toContain("another session (uds:/ops.sock)");
    expect(w.texts().join("\n")).toContain(snippet);
  });

  it("is the owner's whatever it begins with when its origin says human, typed or queued", async () => {
    const w = followed(new Date(Date.UTC(2026, 11, 30, 0, 1)).toISOString());
    const typedPaste = '<cross-session-message from="uds:/other.sock">example 475</cross-session-message>\nCheck this format.';
    const queuedPaste = "Another Claude session sent a message:\nexample 476\nIs this from you?";
    writeFileSync(w.transcript, transcriptLines([
      owner(w.minute(2), typedPaste),
      { type: "attachment", timestamp: w.minute(3), attachment: { type: "queued_command", origin: { kind: "human" }, prompt: queuedPaste } },
    ]));
    await w.pass();
    expect(w.texts().filter((text) => text.includes(typedPaste) && text.includes("the owner wrote"))).toHaveLength(1);
    expect(w.texts().filter((text) => text.includes(queuedPaste) && text.includes("the owner wrote"))).toHaveLength(1);
  });
});

describe("V4-5. the same words twice", () => {
  it("are two answers when typed twice, and when one came queued and one typed", async () => {
    const w = followed(new Date(Date.UTC(2026, 11, 30, 0, 1)).toISOString());
    writeFileSync(w.transcript, transcriptLines([
      { type: "attachment", timestamp: w.minute(2), attachment: { type: "queued_command", origin: { kind: "human" }, prompt: "yes" } },
      owner(w.minute(3), "yes"),
    ]));
    await w.pass();
    expect(w.texts()).toHaveLength(2);
    appendFileSync(w.transcript, transcriptLines([said(w.minute(4), "Also update B?"), owner(w.minute(5), "yes")]));
    await w.pass();
    expect(w.texts().filter((text) => text.includes("yes"))).toHaveLength(3);
  });

  it("written in the same millisecond are told once each across passes", async () => {
    const w = followed(new Date(Date.UTC(2026, 11, 30, 0, 1)).toISOString());
    writeFileSync(w.transcript, transcriptLines([{ type: "attachment", timestamp: w.minute(2), attachment: { type: "queued_command", origin: { kind: "peer" },
      prompt: '<cross-session-message from="uds:/other.sock">ready to deploy</cross-session-message>' } }]));
    await w.pass();
    expect(w.texts()).toHaveLength(1);
    appendFileSync(w.transcript, transcriptLines([owner(w.minute(2), "hold release")]));
    await w.pass();
    expect(w.texts().filter((text) => text.includes("hold release"))).toHaveLength(1);
    expect(w.texts().filter((text) => text.includes("ready to deploy"))).toHaveLength(1);
  });
});

describe("V4-6. two of one millisecond", () => {
  it("identical lines without a uuid are two answers, told once each", async () => {
    const w = followed(new Date(Date.UTC(2026, 11, 30, 0, 1)).toISOString());
    writeFileSync(w.transcript, transcriptLines([owner(w.minute(2), "yes"), owner(w.minute(2), "yes")]));
    await w.pass();
    await w.pass();
    expect(w.texts().filter((text) => text.endsWith("Word for word:\nyes"))).toHaveLength(2);
  });

  it("unread inputs are two notices, told once each", async () => {
    const w = followed(new Date(Date.UTC(2026, 11, 30, 0, 1)).toISOString());
    const input = { type: "queue-operation", operation: "enqueue", timestamp: w.minute(3) };
    writeFileSync(w.transcript, transcriptLines([input, input]));
    w.setAlive(false);
    await w.pass();
    await w.pass();
    expect(w.texts().filter((text) => text.includes(`a message the owner typed at ${w.minute(3)} was not read`))).toHaveLength(2);
  });

  it("another session's message the old process never read is told as that session's, never as the owner's", async () => {
    const w = followed(new Date(Date.UTC(2026, 11, 30, 0, 1)).toISOString());
    writeFileSync(w.transcript, transcriptLines([{ type: "queue-operation", operation: "enqueue", timestamp: w.minute(3),
      content: 'Another Claude session sent a message:\n<cross-session-message from="uds:/ops.sock">Ship now</cross-session-message>' }]));
    w.setAlive(false);
    await w.pass();
    await w.pass();
    expect(w.texts()).toEqual([`ACP handover: in the previous conversation ${OTHER_CONVERSATION}, another session (uds:/ops.sock) sent at ${w.minute(3)}, ` +
      "not the owner; it was not read before the process ended; word for word:\n    Ship now"]);
  });
});

describe("V4-3. a switch that failed to start", () => {
  it("puts the old launcher back, so the old CTO's own clean end is not taken for a crash", async () => {
    const { h: { cp } } = canonicalCtoFixture();
    cp.db.run("INSERT INTO canonical_session_entitlements (session_uuid, project_id, buzz_actor_id, buzz_address) VALUES (?, ?, ?, ?)", [CONVERSATION, PROJECT, "a".repeat(64), "room"]);
    const home = tempDir("acp-failed-launch-");
    const ports = await createCtoPorts({ databasePath: cp.config.databasePath, env: { HOME: home, ACP_CTO_FRESH_DETACHED: "1", ACP_CLAUDE_BINARY: "/fake/claude" } });
    const cwd = join(home, "work");
    const stateDir = ports.stateDir;
    mkdirSync(cwd);
    const running = ctoLauncherScript({ projectId: PROJECT, launchId: "holder", stateDir, cwd, configDir: "", record: { resume: ["--session-id", CONVERSATION] }, argv: ["/usr/bin/true"] });
    writeFileSync(join(stateDir, `cto-launch-${PROJECT}.sh`), running);
    const pid = 525252;
    const token = "darwin-tv:1790000100.000001";
    const record = { projectId: PROJECT, name: PROJECT, retiredAt: null, kind: "canonical" as const, repositories: [], conversation: CONVERSATION,
      generation: 1, session: { pid, startedAt: token, workdir: cwd }, room: "843af167-67ce-48d8-8ed8-605252611cbc", actorId: "a".repeat(64), resident: null, lastBuzzAt: null };
    ports.publicKeyOf = () => record.actorId;
    ports.write = () => undefined;
    ports.signal = () => { throw new Error("unexpected signal"); };
    ports.startToken = (id) => (id === pid ? token : null);
    ports.kernelGone = (id) => id !== pid;
    ports.ctoProcesses = {
      table: async () => [process.pid, pid].map((id) => ({ pid: id, ppid: 1, uid: process.getuid!(), startedAt: "Wed Dec 30 00:00:00 2026", command: id === pid ? `claude --resume ${CONVERSATION}` : "node agentctl" })),
      argv: (id) => (id === pid ? ["/fake/claude", "--resume", CONVERSATION, CHANNEL_DEV_FLAG, "server:acp-buzz-channel"] : null),
      cwds: async (ids) => new Map(ids.map((id) => [id, cwd])), tmuxPanes: async () => new Map(), alive: (id) => id === pid, startToken: ports.startToken,
    };
    ports.state = {
      projects: () => [record], project: () => record, pendingTransfer: () => ({ from: CONVERSATION, to: OTHER_CONVERSATION }),
      roleScope: () => ({ projectId: PROJECT, conversationIds: [CONVERSATION, OTHER_CONVERSATION], checkouts: [], bound: [],
        finishing: ports.handovers!.get(CONVERSATION) ? [{ pid, startedAt: token }] : [] }),
    };
    let started = false;
    ports.run = (bin, args) => {
      if (bin === "tmux" && args[0] === "new-session") started = true;
      return { status: bin === "tmux" ? 1 : 0, stdout: "", stderr: "tmux failed" };
    };
    expect(await runCtoCommand(["relaunch", PROJECT, "--fresh", "--apply"], ports)).toBe(1);
    expect(started).toBe(true);
    expect(readFileSync(join(stateDir, `cto-launch-${PROJECT}.sh`), "utf8")).toBe(running);
    // The old CTO ends itself (code 0) through its own launcher.
    execFileSync("/bin/sh", ["-c", running], { cwd });
    const starts: string[] = [];
    new CtoReviver({ db: cp.db, stateDir, now: () => Date.now() + 3_600_000, gone: () => true, startToken: () => null,
      relaunch: (project) => { starts.push(project); return null; }, report: () => undefined, tellCeo: () => undefined }).pass();
    expect(starts).toEqual([]);
  });
});
