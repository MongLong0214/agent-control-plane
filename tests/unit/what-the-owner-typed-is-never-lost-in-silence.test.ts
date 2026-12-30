import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { buildHandover } from "../../src/cto/handover-facts.ts";
import { resumeNotice } from "../../src/cto/handover-resume.ts";
import { betweenTurns, parseTranscript } from "../../src/cto/handover-transcript.ts";
import { unreadOwnerMessages } from "../../src/cto/handover-unread.ts";
import { at, channel, notification, owner, said, transcriptLines, type Entry } from "../helpers/claude-transcript.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * Review cases D6 and D7 (switch-death): what the owner types while a turn runs is on disk only as an empty `enqueue` until
 * a turn takes it in (Claude Code 2.1.323, read off real transcripts); a process that ends in between takes the text along,
 * so its time is named, at a switch and at a resume. And a CTO resumed in the same conversation is told, word for word, the
 * messages of the owner and the CEO that have no answer yet.
 */

const OLD = "33333333-3333-4333-8333-333333333333";
const BASE = Date.parse("2026-12-30T00:00:00Z");
const ROOM = "c37e88d0-8576-48aa-a69c-9cbd54d47be2";
/** The owner typed while a turn ran: no text yet. */
const waiting = (when: string): Entry => ({ type: "queue-operation", operation: "enqueue", timestamp: when, sessionId: OLD });
const dequeued = (when: string): Entry => ({ type: "queue-operation", operation: "dequeue", timestamp: when, sessionId: OLD });
/** The turn takes it in as a queued command, which carries the time it was typed, a millisecond before its enqueue. */
const queued = (when: string, text: string): Entry => ({
  type: "attachment", timestamp: new Date(Date.parse(when) - 1).toISOString(), attachment: { type: "queued_command", origin: { kind: "human" }, prompt: [{ type: "text", text }] },
});
const typed = (when: string, text: string): Entry => ({ type: "user", timestamp: when, origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text }] } });
/** What Claude Code writes when the owner stops a turn: no origin. */
const interrupted = (when: string, text: string): Entry => ({ type: "user", timestamp: when, message: { role: "user", content: [{ type: "text", text }] } });
const lines = (entries: Entry[]): string[] => transcriptLines(entries).split("\n");

describe("D6 what the owner typed and the process never took in", () => {
  it("is found by its empty enqueue, whatever came after it, and only the owner's", () => {
    expect(unreadOwnerMessages(lines([said(at(BASE, 0), "working"), waiting(at(BASE, 1))]), "p")).toEqual([{ at: at(BASE, 1) }]);
    // Taken in: typed in a new turn, or queued into the running one.
    expect(unreadOwnerMessages(lines([waiting(at(BASE, 1)), dequeued(at(BASE, 1)), typed(at(BASE, 1), "next")]), "p")).toEqual([]);
    expect(unreadOwnerMessages(lines([waiting(at(BASE, 1)), queued(at(BASE, 1), "and this")]), "p")).toEqual([]);
    // A channel message or a task notice waiting carries its text, and comes back by its own way: not the owner's.
    expect(unreadOwnerMessages(lines([
      channel(at(BASE, 1), "ceo", "msg_1", ROOM, "e1", "the CEO"),
      { type: "queue-operation", operation: "enqueue", timestamp: at(BASE, 2), content: notification("toolu_1", "b1", "completed", "done") },
    ]), "p")).toEqual([]);
  });

  it("keeps its own time though the owner types again after a restart, and a queued message and its typed copy use up one", () => {
    expect(unreadOwnerMessages(lines([
      waiting(at(BASE, 1)),
      // The process ended; the conversation was resumed and the owner typed again.
      typed(at(BASE, 30), "ACP handover: this conversation was resumed in a new process. ..."),
      waiting(at(BASE, 31)), dequeued(at(BASE, 31)), typed(at(BASE, 31), "did you get my last message?"),
    ]), "p")).toEqual([{ at: at(BASE, 1) }]);
    expect(unreadOwnerMessages(lines([
      waiting(at(BASE, 1)), waiting(at(BASE, 2)),
      queued(at(BASE, 1), "A"), typed(at(BASE, 3), "A"),
    ]), "p")).toEqual([{ at: at(BASE, 2) }]);
  });

  it("is named among what is open now in the first file at a switch, and in the owner's side file", async () => {
    const dir = tempDir("acp-unread-switch-");
    const transcript = join(dir, `${OLD}.jsonl`);
    writeFileSync(transcript, transcriptLines([owner(at(BASE, 0), "start"), said(at(BASE, 0), "on it"), waiting(at(BASE, 5))]));
    const built = await buildHandover({
      projectId: "p", oldConversation: OLD, newConversation: "new", transcript, folder: join(dir, "out"), handoff: { missing: "none" },
      oldSocket: null, oldPid: 42, oldTmux: null, scratchpad: null, ledger: () => ({ items: [], steps: [] }), now: at(BASE, 6), since: null,
      run: () => ({ status: 1, stdout: "", stderr: "" }),
    }, dir);
    const line = `- a message the owner typed at ${at(BASE, 5)} had not been read when this was written; its text is on no disk: ask the owner what it said`;
    const open = built.document.split("## Open now: what the owner typed that the old conversation had not read")[1]!.split("\n## ")[0]!;
    expect(open).toContain(line);
    expect(readFileSync(join(dir, "out", "handover-owner.md"), "utf8")).toContain(line);
  });
});

describe("D7 a CTO resumed in the same conversation", () => {
  const notice = (entries: Entry[]): string | null => {
    const dir = tempDir("acp-unread-resume-");
    const file = join(dir, `${OLD}.jsonl`);
    writeFileSync(file, transcriptLines(entries));
    return resumeNotice(file, "p");
  };
  const reply = (when: string, eventId: string): Entry[] => [
    { type: "assistant", timestamp: when, message: { role: "assistant", content: [{ type: "tool_use", id: `toolu_${eventId}`, name: "mcp__acp-buzz-channel__reply", input: { room: ROOM, event_id: eventId, text: "ok" } }] } },
    { type: "user", timestamp: when, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${eventId}`, content: [{ type: "text", text: "sent" }] }] } },
  ];

  it("is told, word for word, the owner's and the CEO's messages without an answer, and what the owner typed that was never read", () => {
    const told = notice([
      owner(at(BASE, 0), "first"), said(at(BASE, 1), "done"),
      channel(at(BASE, 2), "ceo", "msg_a", ROOM, "ea", "CEO-ANSWERED keep going"), ...reply(at(BASE, 3), "ea"),
      channel(at(BASE, 4), "ceo", "msg_b", ROOM, "eb", "CEO-OPEN 내일 아침에 보고해\n  두 번째 줄"),
      owner(at(BASE, 5), "UNANSWERED 배포 멈춰"),
      waiting(at(BASE, 6)),
    ]) ?? "";
    expect(told.startsWith("ACP handover: this conversation was resumed in a new process.")).toBe(true);
    expect(told).toContain(`- ${at(BASE, 5)} the owner typed:\n    UNANSWERED 배포 멈춰`);
    expect(told).toContain(`- ${at(BASE, 4)} ceo on Buzz (room ${ROOM}, event eb):\n    CEO-OPEN 내일 아침에 보고해\n      두 번째 줄`);
    expect(told).not.toContain("CEO-ANSWERED");
    expect(told).not.toContain("    first");
    expect(told).toContain(`- a message the owner typed at ${at(BASE, 6)} was not read before the process ended; its text is on no disk: ask the owner what it said`);
  });

  it("is told nothing when everything was answered", () => {
    expect(notice([owner(at(BASE, 0), "first"), said(at(BASE, 1), "done")])).toBeNull();
  });

  it("that died inside a turn goes on: a line of progress is no answer, and a command typed before the last answer and read after it is open", () => {
    const told = notice([
      owner(at(BASE, 0), "first"), said(at(BASE, 1), "done"),
      owner(at(BASE, 2), "Which release is live?"), waiting(at(BASE, 3)),
      said(at(BASE, 4), "Let me check.", "tool_use"),
      // Typed at minute 3, before "Let me check.", and read after it.
      queued(at(BASE, 3), "Stop the deployment"),
    ]) ?? "";
    expect(told).toContain("The previous process ended in the middle of a turn");
    expect(told).toContain("    Which release is live?");
    expect(told).toContain("    Stop the deployment");
    expect(told).not.toContain("    first");
    // Typed before the last answer, read after it: still open.
    const late = notice([owner(at(BASE, 0), "first"), waiting(at(BASE, 1)), said(at(BASE, 2), "done"), queued(at(BASE, 1), "LATE one more thing"), said(at(BASE, 3), "on it", "tool_use")]) ?? "";
    expect(late).toContain("    LATE one more thing");
  });

  it("whose turn the owner interrupted is not told to go on with it nor to do what was cancelled; only what came after is open", () => {
    const entries = [owner(at(BASE, 0), "first"), said(at(BASE, 1), "done"), owner(at(BASE, 2), "INTERRUPTED rebuild all"),
      said(at(BASE, 3), "Rebuilding.", "tool_use"), interrupted(at(BASE, 4), "[Request interrupted by user for tool use]")];
    expect(betweenTurns(parseTranscript(transcriptLines(entries), "p"))).toBe(true);
    // The interruption ends what came before it, as an answer does: nothing is open, nothing goes on.
    expect(notice(entries)).toBeNull();
    expect(notice([...entries.slice(0, 2), interrupted(at(BASE, 2), "[Request interrupted by user]")])).toBeNull();
    // What the owner cancelled is not asked for again: only what came after the interruption is open.
    const after = notice([...entries, owner(at(BASE, 5), "AFTER only show the diff")]) ?? "";
    expect(after).toContain("    AFTER only show the diff");
    expect(after).not.toContain("INTERRUPTED rebuild all");
  });

  it("whose turn Claude Code recorded as ended, or that ran only a local command after its answer, is told nothing", () => {
    const answered = [owner(at(BASE, 0), "Publish once"), said(at(BASE, 1), "Published")];
    expect(notice([...answered, channel(at(BASE, 2), "ceo", "m", ROOM, "e", "Acknowledge receipt"), ...reply(at(BASE, 3), "e"),
      { type: "system", subtype: "turn_duration", timestamp: at(BASE, 4), durationMs: 1200 }])).toBeNull();
    expect(notice([...answered, owner(at(BASE, 2), "<command-name>/cost</command-name>"), owner(at(BASE, 3), "<local-command-stdout>Total cost: $1</local-command-stdout>")])).toBeNull();
  });
});

describe("D6 at a switch, the transcript read once", () => {
  const build = async (entries: Entry[], during?: (transcript: string) => void) => {
    const dir = tempDir("acp-unread-once-");
    const transcript = join(dir, `${OLD}.jsonl`);
    writeFileSync(transcript, transcriptLines(entries));
    const built = await buildHandover({
      projectId: "p", oldConversation: OLD, newConversation: "new", transcript, folder: join(dir, "out"), handoff: { missing: "none" },
      oldSocket: null, oldPid: 42, oldTmux: null, scratchpad: null, now: at(BASE, 9), since: null, run: () => ({ status: 1, stdout: "", stderr: "" }),
      ledger: () => { during?.(transcript); return { items: [], steps: [] }; },
    }, dir);
    return { document: built.document, owner: readFileSync(join(dir, "out", "handover-owner.md"), "utf8") };
  };

  it("names a waiting message that a turn takes in while the file is put together: its time stands, as it was read", async () => {
    const { document } = await build([said(at(BASE, 0), "Working", "tool_use"), waiting(at(BASE, 1))],
      (transcript) => appendFileSync(transcript, transcriptLines([queued(at(BASE, 1), "Hold the release")])));
    expect(document).toContain(`a message the owner typed at ${at(BASE, 1)} had not been read`);
  });

  it("does not ask again about one a resume asked the owner about", async () => {
    const { document, owner: ownerFile } = await build([
      said(at(BASE, 0), "ok"), waiting(at(BASE, 1)),
      owner(at(BASE, 2), "ACP handover: this conversation was resumed in a new process. What the previous process left is in /x.md: read all of it before anything else."),
      said(at(BASE, 3), "What did your last message say?"),
      waiting(at(BASE, 4)), dequeued(at(BASE, 4)), owner(at(BASE, 4), "Stop the release."), said(at(BASE, 5), "Release stopped."),
    ]);
    expect(document).not.toMatch(/ask the owner what it said/);
    expect(ownerFile).not.toMatch(/ask the owner what it said/);
  });

  it("asks again about one a resume named when the resumed process died before any answer", async () => {
    const { document } = await build([
      said(at(BASE, 0), "Working", "tool_use"), waiting(at(BASE, 1)),
      owner(at(BASE, 2), "ACP handover: this conversation was resumed in a new process. What the previous process left is in /x.md: read all of it before anything else."),
      said(at(BASE, 3), "Reading it.", "tool_use"),
    ]);
    expect(document).toContain(`a message the owner typed at ${at(BASE, 1)} had not been read`);
  });
});
