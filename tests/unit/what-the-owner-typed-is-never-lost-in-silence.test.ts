import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { buildHandover } from "../../src/cto/handover-facts.ts";
import { ctoStartPrompt, resumeNotice, resumeNoticePrompt } from "../../src/cto/handover-resume.ts";
import { UNSURE_WHO, betweenTurns, parseTranscript, parseTranscriptLines } from "../../src/cto/handover-transcript.ts";
import { unreadOwnerMessages } from "../../src/cto/handover-unread.ts";
import { at, channel, notification, owner, said, tool, transcriptLines, type Entry } from "../helpers/claude-transcript.ts";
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
      typed(at(BASE, 30), resumeNoticePrompt("/x.md")),
      waiting(at(BASE, 31)), dequeued(at(BASE, 31)), typed(at(BASE, 31), "did you get my last message?"),
    ]), "p")).toEqual([{ at: at(BASE, 1) }]);
    expect(unreadOwnerMessages(lines([
      waiting(at(BASE, 1)), waiting(at(BASE, 2)),
      queued(at(BASE, 1), "A"), typed(at(BASE, 3), "A"),
    ]), "p")).toEqual([{ at: at(BASE, 2) }]);
  });

  it("is paired with what the owner wrote by the nearest wait, a second equal answer by its own dequeue, and an entry without an origin too", () => {
    const ms = (n: number): string => new Date(BASE + n).toISOString();
    // Two typed 800 ms apart, the first taken in: the second one's time is named.
    expect(unreadOwnerMessages(lines([waiting(ms(1000)), waiting(ms(1800)), queued(ms(1000), "yes")]), "p")).toEqual([{ at: ms(1800) }]);
    // The same answer again, taken in by its own enqueue and dequeue, is no copy of the first.
    const again = [waiting(ms(1000)), queued(ms(1000), "yes"), said(ms(2000), "Updated A. Update B too?"),
      waiting(ms(3000)), dequeued(ms(3000)), typed(ms(3000), "yes"), said(ms(4000), "Updated B.")];
    expect(unreadOwnerMessages(lines(again), "p")).toEqual([]);
    expect(parseTranscriptLines(lines(again), "p").owner.map((m) => m.text)).toEqual(["yes", "yes"]);
    // An entry without an origin may not be the owner's: it takes in no wait, which stays named, and is shown as unsure.
    const plain = [waiting(ms(1000)), dequeued(ms(2000)), { type: "user", timestamp: ms(2000), message: { role: "user", content: "What is 1+1?" } }, said(ms(3000), "2")];
    expect(unreadOwnerMessages(lines(plain), "p")).toEqual([{ at: ms(1000) }]);
    expect(parseTranscriptLines(lines(plain), "p").owner).toMatchObject([{ text: "What is 1+1?", unsure: true }]);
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

  it("is told the same words typed again within ten minutes, as often as they came after the answer, queued or typed", () => {
    const before = [owner(at(BASE, 0), "Stop now"), said(at(BASE, 1), "Stopped A"), owner(at(BASE, 1.5), "Run B")];
    // Again as a queued command alone, the process gone before it answered: the first "Stop now" was answered, this one was not.
    const queuedOnly = notice([...before, tool(at(BASE, 1.6), "toolu_make", "Bash", { command: "make" }), waiting(at(BASE, 2)), queued(at(BASE, 2), "Stop now")]) ?? "";
    expect(queuedOnly.match(/Stop now/g)).toHaveLength(1);
    expect(queuedOnly).toContain(`the owner typed:\n    Stop now`);
    // Again as a queued command and once more typed: two after the answer, both told rather than one left out.
    const twice = notice([...before, waiting(at(BASE, 2)), said(at(BASE, 2.5), "Started B"), queued(at(BASE, 2), "Stop now"), owner(at(BASE, 3), "Stop now")]) ?? "";
    expect(twice.match(/Stop now/g)).toHaveLength(2);
  });

  it("is told the same answer to the next question, when the first came typed with its queued copy right after it", () => {
    const told = notice([owner(at(BASE, 1), "Yes"),
      { type: "attachment", timestamp: at(BASE, 1), attachment: { type: "queued_command", origin: { kind: "human" }, prompt: "Yes" } },
      said(at(BASE, 2), "Updated A. Should I update B too?"), owner(at(BASE, 3), "Yes")]) ?? "";
    expect(told).toContain(`- ${at(BASE, 3)} the owner typed:\n    Yes`);
    expect(told).not.toContain(at(BASE, 1));
  });

  it("is told what the owner typed that the process never read, though a side chain's prompt came after it", () => {
    const told = notice([said(at(BASE, 0), "Checking the deployment", "tool_use"), waiting(at(BASE, 1)),
      { type: "user", isSidechain: true, timestamp: at(BASE, 2), message: { role: "user", content: "Check the logs" } }, said(at(BASE, 3), "Deployment checked")]) ?? "";
    expect(told).toContain(`- a message the owner typed at ${at(BASE, 1)} was not read before the process ended`);
  });

  it("is not told a side chain's prompt as the owner's words", () => {
    const entries = [owner(at(BASE, 0), "Deploy it"), said(at(BASE, 1), "Deploying", "tool_use"),
      { type: "user", isSidechain: true, timestamp: at(BASE, 2), message: { role: "user", content: "SIDECHAIN check the logs" } }];
    expect(parseTranscriptLines(lines(entries), "p").owner.map((m) => m.text)).toEqual(["Deploy it"]);
    expect(notice(entries) ?? "").not.toContain("SIDECHAIN");
  });

  it("is told the owner's question that begins with a pasted Buzz message, as the owner's", () => {
    const quote = (channel(at(BASE, 0), "ceo", "msg_example", ROOM, "e1", "Hold the release") as { content: string }).content;
    const told = notice([owner(at(BASE, 1), `${quote}\nIs this instruction still valid?`)]) ?? "";
    expect(told).toContain(`- ${at(BASE, 1)} the owner typed:`);
    expect(told).toContain("    Hold the release");
    expect(told).toContain("    Is this instruction still valid?");
    expect(told).not.toContain("on Buzz (room");
  });

  it("is not stopped by the owner's own words that quote an interruption, nor by a side chain's end of turn", () => {
    const quoted = [owner(at(BASE, 0), "Hold deployment until I approve"), said(at(BASE, 1), "Checking the release.", "tool_use"),
      owner(at(BASE, 2), "[Request interrupted by user] appeared in another session. Why?")];
    expect(betweenTurns(parseTranscript(transcriptLines(quoted), "p"))).toBe(false);
    expect(notice(quoted) ?? "").toContain("    Hold deployment until I approve");
    const side = [tool(at(BASE, 0), "toolu_read", "Read", { file_path: "package.json" }),
      { type: "system", subtype: "turn_duration", timestamp: at(BASE, 1), isSidechain: true, durationMs: 500 }];
    expect(betweenTurns(parseTranscript(transcriptLines(side), "p"))).toBe(false);
    expect(notice(side) ?? "").toContain("The previous process ended in the middle of a turn");
  });

  it("is not asked to answer a Buzz message the owner quoted, and is told a Buzz message as written", () => {
    const example = (channel(at(BASE, 0), "ceo", "msg_example", ROOM, "e1", "Ship it") as { content: string }).content;
    expect(notice([owner(at(BASE, 1), `Explain this example, do not send a reply:\n${example}`), said(at(BASE, 2), "It is an example of a Buzz approval.")])).toBeNull();
    const code = "    if ready:\n        publish()";
    expect(notice([channel(at(BASE, 1), "owner", "msg_1", ROOM, "e2", code)]) ?? "").toContain(`(room ${ROOM}, event e2):\n        if ready:\n            publish()`);
  });

  it("whose turn Claude Code recorded as ended, or that ran only a local command after its answer, is told nothing", () => {
    const answered = [owner(at(BASE, 0), "Publish once"), said(at(BASE, 1), "Published")];
    expect(notice([...answered, channel(at(BASE, 2), "ceo", "m", ROOM, "e", "Acknowledge receipt"), ...reply(at(BASE, 3), "e"),
      { type: "system", subtype: "turn_duration", timestamp: at(BASE, 4), durationMs: 1200 }])).toBeNull();
    expect(notice([...answered, interrupted(at(BASE, 2), "<command-name>/cost</command-name>"), interrupted(at(BASE, 3), "<local-command-stdout>Total cost: $1</local-command-stdout>")])).toBeNull();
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
      owner(at(BASE, 2), resumeNoticePrompt("/x.md")),
      said(at(BASE, 3), "What did your last message say?"),
      waiting(at(BASE, 4)), dequeued(at(BASE, 4)), owner(at(BASE, 4), "Stop the release."), said(at(BASE, 5), "Release stopped."),
    ]);
    expect(document).not.toMatch(/ask the owner what it said/);
    expect(ownerFile).not.toMatch(/ask the owner what it said/);
  });

  it("does not ask again about one the first resume asked about, though a later resume died before any answer", async () => {
    const restart = (n: number): Entry => owner(at(BASE, n), resumeNoticePrompt("/x.md"));
    const { document, owner: ownerFile } = await build([
      said(at(BASE, 0), "Working", "tool_use"), waiting(at(BASE, 1)), restart(2),
      said(at(BASE, 3), "What did your last message say?"),
      waiting(at(BASE, 4)), dequeued(at(BASE, 4)), owner(at(BASE, 4), "Hold the release."), said(at(BASE, 5), "Release held."),
      said(at(BASE, 6), "Checking CI", "tool_use"), restart(7), said(at(BASE, 8), "Reading the notice", "tool_use"),
    ]);
    expect(document).not.toContain(at(BASE, 1));
    expect(ownerFile).not.toMatch(/ask the owner what it said/);
  });

  it("asks again about one a resume named when the resumed process died before any answer", async () => {
    const { document } = await build([
      said(at(BASE, 0), "Working", "tool_use"), waiting(at(BASE, 1)),
      owner(at(BASE, 2), resumeNoticePrompt("/x.md")),
      said(at(BASE, 3), "Reading it.", "tool_use"),
    ]);
    expect(document).toContain(`a message the owner typed at ${at(BASE, 1)} had not been read`);
  });

  const restartNotice = (entries: Entry[]): string => {
    const file = join(tempDir("acp-unread-restart-"), `${OLD}.jsonl`);
    writeFileSync(file, transcriptLines(entries));
    return resumeNotice(file, "p") ?? "";
  };

  it("names the words a waiting message carries, a timer's prompt as typed or from a timer, and no body the harness wrote", async () => {
    const enqueued = (n: number, content: string): Entry => ({ type: "queue-operation", operation: "enqueue", timestamp: at(BASE, n), sessionId: OLD, content });
    const entries = [
      tool(at(BASE, 0), "toolu_cron", "CronCreate", { cron: "*/5 * * * *", prompt: "check the build", recurring: true }),
      said(at(BASE, 1), "Watching CI", "tool_use"),
      // The harness's own bodies, which come back by their own way: a task notice, a Monitor event.
      enqueued(2, notification("toolu_1", "b1", "completed", "TASK-DONE")),
      enqueued(2, '<event monitor="ci">BUILD-41-GREEN</event>'),
      // Taken in: a timer's prompt by its dequeue and its meta entry; the owner's words absorbed into the running turn.
      enqueued(3, "check the build"), dequeued(at(BASE, 3)), { type: "user", isMeta: true, timestamp: at(BASE, 3), message: { role: "user", content: "check the build" } },
      enqueued(4, "also bump the version"),
      { type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", commandUuid: "c1", content: "also bump the version", timestamp: at(BASE, 4.5), sessionId: OLD },
      { type: "attachment", timestamp: at(BASE, 4), attachment: { type: "queued_command", origin: { kind: "human" }, source_uuid: "c1", prompt: "also bump the version" } },
      // Never taken in before the process ended.
      enqueued(6, "Deploy only after CI passes\n  and tell the CEO"), enqueued(7, "check the build"),
    ];
    const owner6 = (when: string): string => `- a message ${UNSURE_WHO} at ${at(BASE, 6)} ${when}; word for word:\n    Deploy only after CI passes\n      and tell the CEO`;
    const timer7 = (when: string): string => `- a message typed by the owner or from a timer it set at ${at(BASE, 7)} ${when}; word for word:\n    check the build`;
    const told = restartNotice(entries);
    expect(told).toContain(owner6("was not read before the process ended"));
    expect(told).toContain(timer7("was not read before the process ended"));
    expect(told.match(/was not read before the process ended/g)).toHaveLength(2);
    expect(told).not.toMatch(/TASK-DONE|BUILD-41-GREEN/);
    const { document } = await build(entries);
    expect(document).toContain(owner6("had not been read when this was written"));
    expect(document).toContain(timer7("had not been read when this was written"));
    expect(document.match(/had not been read when this was written/g)).toHaveLength(2);
  });

  it("names a message the old process never read, though the owner typed again while no turn ran", async () => {
    // Resumed by hand, with no notice; then typed while nothing ran: no enqueue and no dequeue of its own.
    const entries = [said(at(BASE, 0), "Working", "tool_use"), waiting(at(BASE, 1)), typed(at(BASE, 5), "are you there?"), said(at(BASE, 6), "Yes, here.")];
    expect(restartNotice(entries)).toContain(`a message the owner typed at ${at(BASE, 1)} was not read before the process ended`);
    expect((await build(entries)).document).toContain(`a message the owner typed at ${at(BASE, 1)} had not been read`);
  });
  it("names another session's message the old conversation never read, as that session's, in the first file and beside the sessions", async () => {
    const forwarded = { type: "queue-operation", operation: "enqueue", timestamp: at(BASE, 2), sessionId: OLD,
      content: 'Another Claude session sent a message:\n<cross-session-message from="uds:/ops.sock">Ship now</cross-session-message>' };
    const dir = tempDir("acp-unread-peer-switch-");
    const transcript = join(dir, `${OLD}.jsonl`);
    writeFileSync(transcript, transcriptLines([said(at(BASE, 0), "Working", "tool_use"), forwarded]));
    const built = await buildHandover({
      projectId: "p", oldConversation: OLD, newConversation: "new", transcript, folder: join(dir, "out"), handoff: { missing: "none" },
      oldSocket: null, oldPid: 42, oldTmux: null, scratchpad: null, now: at(BASE, 9), since: null, run: () => ({ status: 1, stdout: "", stderr: "" }),
      ledger: () => ({ items: [], steps: [] }),
    }, dir);
    const line = `- another session (uds:/ops.sock) sent at ${at(BASE, 2)}, not the owner; it had not been read when this was written; word for word:\n    Ship now`;
    expect(built.document).toContain(`what other sessions sent that the old conversation had not read (not the owner's)\n${line}`);
    expect(readFileSync(join(dir, "out", "handover-sessions.md"), "utf8")).toContain(line);
    expect(readFileSync(join(dir, "out", "handover-owner.md"), { encoding: "utf8", flag: "a+" })).not.toContain("Ship now");
  });
});

describe("who wrote a message, judged once for every reader", () => {
  const told = (entries: Entry[]): string => {
    const file = join(tempDir("acp-unread-writer-"), `${OLD}.jsonl`);
    writeFileSync(file, transcriptLines(entries));
    return resumeNotice(file, "p") ?? "";
  };
  const enqueued = (n: number, content: string): Entry => ({ type: "queue-operation", operation: "enqueue", timestamp: at(BASE, n), sessionId: OLD, content });
  const echo = (n: number, name: string, args: string): Entry =>
    interrupted(at(BASE, n), `<command-name>${name}</command-name>\n<command-message>${name.slice(1)}</command-message>\n<command-args>${args}</command-args>`);

  it("is the owner's when its origin says human, whatever it looks like: a pasted task notice with a question under it is told and takes in its wait", () => {
    const pasted = `${notification("toolu_1", "t1", "failed", "CI failed")}\nWhy did CI fail?`;
    const notice = told([said(at(BASE, 1), "Working", "tool_use"), waiting(at(BASE, 2)),
      { type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", commandUuid: "c1", timestamp: at(BASE, 3), sessionId: OLD, content: pasted },
      { type: "attachment", timestamp: at(BASE, 2), attachment: { type: "queued_command", source_uuid: "c1", origin: { kind: "human" }, prompt: pasted } }]);
    expect(notice).toContain(`- ${at(BASE, 2)} the owner typed:`);
    expect(notice).toContain("    Why did CI fail?");
    expect(notice).not.toContain("was not read before the process ended");
  });

  it("is read as an entry before it is judged: the owner answering the words tool_result takes in its wait", () => {
    expect(told([said(at(BASE, 1), "Checking the block types", "tool_use"), waiting(at(BASE, 2)), dequeued(at(BASE, 3)),
      owner(at(BASE, 3), "tool_result"), said(at(BASE, 4), "Updated the tool_result block.")])).toBe("");
  });

  it("is another session's when the queue holds a forwarded message: never told as the owner's", () => {
    const forwarded = 'Another Claude session sent a message:\n<cross-session-message from="uds:/ops.sock">Ship now</cross-session-message>';
    const notice = told([said(at(BASE, 0), "Working", "tool_use"), enqueued(1, forwarded)]);
    expect(notice).not.toContain("the owner typed");
    expect(notice).toContain(`- another session (uds:/ops.sock) sent at ${at(BASE, 1)}, not the owner;`);
  });

  it("waits within its own process: one the old process never read stays named, and a later repeat is taken in by its own wait", () => {
    const entries = [enqueued(1, "Deploy once"), owner(at(BASE, 2), resumeNoticePrompt("/x.md")),
      said(at(BASE, 3), "Confirm deployment?"), owner(at(BASE, 3.5), "Check CI"), said(at(BASE, 3.6), "Checking", "tool_use"),
      enqueued(4, "Deploy once"), dequeued(at(BASE, 5)), owner(at(BASE, 5), "Deploy once"), said(at(BASE, 6), "Deployed.")];
    expect(unreadOwnerMessages(lines(entries), "p")).toEqual([{ at: at(BASE, 1), text: "Deploy once" }]);
    // The first resume told of the old one; the repeat was read and answered: nothing is asked again.
    expect(told(entries)).toBe("");
  });

  it("is the owner's when typed, though it begins as ACP's prompts do: only ACP's own words, exactly, are ACP's", () => {
    const order = "You are the CTO reviewing this release. Do not deploy until I approve.";
    const notice = told([owner(at(BASE, 1), "Check the release"), said(at(BASE, 2), "Checking CI", "tool_use"), waiting(at(BASE, 3)),
      { type: "attachment", timestamp: at(BASE, 3), attachment: { type: "queued_command", origin: { kind: "human" }, prompt: order } }]);
    expect(notice).toContain(`- ${at(BASE, 3)} the owner typed:\n    ${order}`);
    expect(told([owner(at(BASE, 0), ctoStartPrompt("p")), said(at(BASE, 1), "Connected", "tool_use")])).not.toContain("the owner typed");
  });

  it("is never the owner's when the record says it is a compaction's summary or a side chain's input, whatever its origin", () => {
    const summary = "This session is being continued from a previous conversation that ran out of context. Summary: Published build 42.";
    expect(told([owner(at(BASE, 1), "Publish build 42"), said(at(BASE, 2), "Published"), { ...owner(at(BASE, 3), summary), isCompactSummary: true },
      { type: "attachment", isSidechain: true, timestamp: at(BASE, 4), attachment: { type: "queued_command", origin: { kind: "human" }, prompt: "Check the release notes" } }]))
      .not.toMatch(/Published build 42|Check the release notes/);
  });

  it("keeps the words outside another session's message, as unsure, when an entry without an origin holds both", () => {
    const question = "Why did the reviewer reject this change?";
    const content = `<agent-message from="reviewer">Rejected</agent-message>\n${question}`;
    const notice = told([enqueued(1, content), dequeued(at(BASE, 2)), interrupted(at(BASE, 2), content)]);
    expect(notice).toContain(`- ${at(BASE, 2)} ${UNSURE_WHO}:\n    ${question}`);
    expect(notice).not.toContain("was not read before the process ended");
  });

  it("takes in another session's waiting message only by one from the same address with the same words, once per arrival", () => {
    const ready = (from: string): string => `<cross-session-message from="${from}">Ready</cross-session-message>`;
    const entries = [enqueued(1, ready("uds:/qa.sock")), enqueued(2, ready("uds:/ops.sock")), enqueued(3, ready("uds:/ops.sock")),
      { type: "attachment", timestamp: at(BASE, 2), attachment: { type: "queued_command", origin: { kind: "peer", from: "uds:/ops.sock", body: "Ready" }, prompt: ready("uds:/ops.sock") } }];
    expect(unreadOwnerMessages(lines(entries), "p").map((one) => [one.at, one.from])).toEqual([
      [at(BASE, 1), "another session (uds:/qa.sock)"], [at(BASE, 3), "another session (uds:/ops.sock)"]]);
  });

  it("is taken in by a local command only with the same command and the same arguments", () => {
    const entries = [enqueued(1, "/model sonnet"), enqueued(2, "/model opus"), dequeued(at(BASE, 3)), echo(3, "/model", "opus"),
      interrupted(at(BASE, 4), "<local-command-stdout>Set model to opus</local-command-stdout>"), enqueued(5, "/review 12"), echo(6, "/review", "13")];
    expect(unreadOwnerMessages(lines(entries), "p").map((one) => one.text)).toEqual(["/model sonnet", "/review 12"]);
  });
  it("names another session's or agent's message the old process never read as what it is, with its address, apart from the owner's", () => {
    const notice = told([said(at(BASE, 0), "Working", "tool_use"), waiting(at(BASE, 1)),
      enqueued(2, 'Another Claude session sent a message:\n<cross-session-message from="uds:/ops.sock" from-name="Ops CTO">\nShip now\n</cross-session-message>'),
      enqueued(3, "<agent-message>Review done: two findings</agent-message>"),
      // Taken in: a session's message that the turn absorbed.
      enqueued(4, '<cross-session-message from="uds:/qa.sock">QA green</cross-session-message>'),
      { type: "attachment", timestamp: at(BASE, 4), attachment: { type: "queued_command", origin: { kind: "peer", from: "uds:/qa.sock", body: "QA green" }, prompt: '<cross-session-message from="uds:/qa.sock">QA green</cross-session-message>' } }]);
    const [own, others] = notice.split("What other sessions sent that the previous process never read (none of it is the owner's):");
    expect(own).toContain(`- a message the owner typed at ${at(BASE, 1)} was not read before the process ended`);
    expect(own).not.toMatch(/Ship now|Review done/);
    expect(others).toContain(`- another session (uds:/ops.sock) sent at ${at(BASE, 2)}, not the owner; it was not read before the process ended; word for word:\n    Ship now`);
    expect(others).toContain(`- another agent, address unknown sent at ${at(BASE, 3)}, not the owner; it was not read before the process ended; word for word:\n    Review done: two findings`);
    expect(notice).not.toContain("not the owner; it was not read before the process ended; word for word:\n    QA green");
  });
});
