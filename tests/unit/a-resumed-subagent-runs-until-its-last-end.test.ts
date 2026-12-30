import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { resumeNotice, resumeNoticePrompt, subagentInTurn } from "../../src/cto/handover-resume.ts";
import { endOf, jobsOf, openJobs, parseTranscript } from "../../src/cto/handover-transcript.ts";
import { at, backgroundAgent, notification, notified, result, said, tool, transcriptLines, type Entry } from "../helpers/claude-transcript.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * Work the follower must never take as ended (review of #1650, from live transcripts): a subagent that ended and was sent
 * on again with SendMessage runs until an end later than that message; a subagent whose own transcript stands inside a
 * turn runs whatever its parent was notified; a foreground command that ran past its timeout runs on in the background.
 */

const BASE = Date.parse("2026-12-30T00:00:00Z");
const AGENT = "a49dd917c7da7a854";

const resume = (minutes: number, id: string, agent: string): Entry[] => [
  tool(at(BASE, minutes), id, "SendMessage", { to: agent, message: "go on" }),
  result(at(BASE, minutes), id, JSON.stringify({ success: true, message: `Resuming agent ${agent.slice(0, 7)}`, resumedAgentId: agent, pin: { id: agent, name: agent } })),
];
const ended = (minutes: number): Entry => notified(at(BASE, minutes), notification("toolu_agent", AGENT, "completed", 'Agent "Review" finished', "<result>done</result>\n"));

const world = (entries: Entry[], subagentLast?: Entry) => {
  const dir = tempDir("acp-resumed-");
  const path = join(dir, "c.jsonl");
  writeFileSync(path, transcriptLines(entries));
  if (subagentLast) {
    mkdirSync(join(dir, "c", "subagents"), { recursive: true });
    writeFileSync(join(dir, "c", "subagents", `agent-${AGENT}.jsonl`), transcriptLines([subagentLast]));
  }
  const read = parseTranscript(transcriptLines(entries), "p");
  return { path, read, job: () => jobsOf(read, path).find((job) => job.taskId === AGENT)! };
};

describe("a subagent sent on again", () => {
  it("that ended and was resumed is running and the only thing open at the switch", () => {
    const w = world([...backgroundAgent(at(BASE, 0), "toolu_agent", AGENT, "Review", "review it"), ended(5), ...resume(10, "toolu_sm1", AGENT), said(at(BASE, 11), "sent")]);
    expect(endOf(w.read, w.job())).toBeUndefined();
    expect(openJobs(w.read, w.path).map((job) => job.taskId)).toEqual([AGENT]);
  });

  it("resumed twice ends only with the end after the second message, and each end is its own", () => {
    const entries = [...backgroundAgent(at(BASE, 0), "toolu_agent", AGENT, "Review", "review it"), ended(5), ...resume(10, "toolu_sm1", AGENT), ended(15), ...resume(20, "toolu_sm2", AGENT)];
    expect(endOf(world(entries).read, world(entries).job())).toBeUndefined();
    const done = world([...entries, ended(25)]);
    expect(endOf(done.read, done.job())?.at).toBe(at(BASE, 25));
  });

  it("addressed while it still runs (its message queued for its next round) is not ended by an earlier notice", () => {
    const w = world([...backgroundAgent(at(BASE, 0), "toolu_agent", AGENT, "Review", "review it"), ended(5),
      tool(at(BASE, 6), "toolu_sm", "SendMessage", { to: "reviewer-name", message: "also this" }),
      result(at(BASE, 6), "toolu_sm", JSON.stringify({ success: true, message: `Message queued for delivery to ${AGENT} at its next tool round.` }))]);
    expect(endOf(w.read, w.job())).toBeUndefined();
  });

  it("whose own transcript stands inside a turn runs, whatever its parent was notified", () => {
    const entries = [...backgroundAgent(at(BASE, 0), "toolu_agent", AGENT, "Review", "review it"), ended(5)];
    const inTurn = world(entries, tool(at(BASE, 6), "toolu_x", "Bash", { command: "make" }));
    expect(subagentInTurn(inTurn.job())).toBe(true);
    expect(endOf(inTurn.read, inTurn.job(), subagentInTurn)).toBeUndefined();
    const done = world(entries, said(at(BASE, 5), "finished"));
    expect(endOf(done.read, done.job(), subagentInTurn)?.at).toBe(at(BASE, 5));
  });

  it("stopped, killed or failed has ended though its own transcript ends in a tool call, as has one a stop went through", () => {
    const start = backgroundAgent(at(BASE, 0), "toolu_agent", AGENT, "Review", "review it");
    const inTool = tool(at(BASE, 1), "toolu_x", "Bash", { command: "make" });
    for (const status of ["stopped", "killed", "failed"]) {
      const w = world([...start, notified(at(BASE, 3), notification("toolu_agent", AGENT, status, "Stopped by user"))], inTool);
      expect(endOf(w.read, w.job(), subagentInTurn)?.status).toBe(status);
    }
    const stopped = world([...start, tool(at(BASE, 2), "toolu_stop", "TaskStop", { task_id: AGENT }), result(at(BASE, 2), "toolu_stop", "stopped")], inTool);
    expect(endOf(stopped.read, stopped.job(), subagentInTurn)?.status).toBe("killed");
    // A resumed CTO is not told to redo it.
    const told = world([...start, notified(at(BASE, 3), notification("toolu_agent", AGENT, "stopped", "Stopped by user")), said(at(BASE, 4), "stopped it")], inTool);
    expect(resumeNotice(told.path, "p")).toBeNull();
  });

  it("runs though the owner or another session quotes a notice of its end", () => {
    const quote = notification("toolu_agent", AGENT, "failed", "Example failure");
    const peerQuote: Entry = { type: "attachment", timestamp: at(BASE, 2), attachment: { type: "queued_command", origin: { kind: "peer" }, prompt: `<cross-session-message from="uds:/o.sock">${quote}</cross-session-message>` } };
    const w = world([...backgroundAgent(at(BASE, 0), "toolu_agent", AGENT, "Review", "review it"),
      { type: "user", timestamp: at(BASE, 1), origin: { kind: "human" }, message: { role: "user", content: `Would a failure look like this?\n${quote}` } },
      peerQuote, said(at(BASE, 3), "Yes; the real one still runs.")], tool(at(BASE, 4), "toolu_x", "Read", { file_path: "README.md" }));
    expect(endOf(w.read, w.job(), subagentInTurn)).toBeUndefined();
    expect(resumeNotice(w.path, "p")).toContain("review it");
  });

  it("sent on by a message whose result never came (the process died first) runs when its own transcript goes on after it; a refused one set nothing going", () => {
    const start = [...backgroundAgent(at(BASE, 0), "toolu_agent", AGENT, "Review", "review it"), ended(5),
      { type: "user", timestamp: at(BASE, 7), origin: { kind: "human" }, message: { role: "user", content: resumeNoticePrompt("/x/resume.md") } },
      tool(at(BASE, 10), "toolu_sm", "SendMessage", { to: AGENT, message: "Check the new diff" })];
    const goesOn = world(start, tool(at(BASE, 10.5), "toolu_read", "Read", { file_path: "parser.ts" }));
    expect(endOf(goesOn.read, goesOn.job())).toBeUndefined();
    expect(resumeNotice(goesOn.path, "p")).toContain(`subagent toolu_agent (task ${AGENT}): Review`);
    // Its own transcript stands still since before the message: it never took it.
    const still = world(start, said(at(BASE, 5), "done"));
    expect(endOf(still.read, still.job())?.at).toBe(at(BASE, 5));
    const refused = world([...start, { type: "user", timestamp: at(BASE, 10), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_sm", is_error: true, content: "permission denied" }] } }],
      tool(at(BASE, 10.5), "toolu_read", "Read", { file_path: "parser.ts" }));
    expect(endOf(refused.read, refused.job())?.at).toBe(at(BASE, 5));
  });

  it("is not taken as going on by a time a tool's input names: only an entry's own time counts", () => {
    const dir = tempDir("acp-resumed-future-");
    const path = join(dir, "c.jsonl");
    writeFileSync(path, transcriptLines([...backgroundAgent(at(BASE, 0), "toolu_agent", AGENT, "Review", "review it"), ended(3),
      tool(at(BASE, 4), "toolu_sm", "SendMessage", { to: AGENT, message: "Check again" })]));
    mkdirSync(join(dir, "c", "subagents"), { recursive: true });
    writeFileSync(join(dir, "c", "subagents", `agent-${AGENT}.jsonl`), transcriptLines([
      tool(at(BASE, 1), "toolu_cal", "mcp__calendar__create", { timestamp: at(BASE, 60) }), said(at(BASE, 2), "Review completed")]));
    const read = parseTranscript(transcriptLines([...backgroundAgent(at(BASE, 0), "toolu_agent", AGENT, "Review", "review it"), ended(3),
      tool(at(BASE, 4), "toolu_sm", "SendMessage", { to: AGENT, message: "Check again" })]), "p");
    expect(endOf(read, jobsOf(read, path).find((job) => job.taskId === AGENT)!)?.at).toBe(at(BASE, 3));
    expect(resumeNotice(path, "p") ?? "").not.toContain(AGENT);
  });

  it("sent on with no result, is seen going on though its last entry is longer than any tail read", () => {
    const start = [...backgroundAgent(at(BASE, 0), "toolu_agent", AGENT, "Review", "review it"), ended(2), tool(at(BASE, 4), "toolu_sm", "SendMessage", { to: AGENT, message: "Check the new diff" })];
    // Its own time stands at the end of a 300,000-character line.
    const { timestamp, ...big } = result(at(BASE, 5), "toolu_read", "x".repeat(300_000));
    const dir = tempDir("acp-resumed-big-");
    const path = join(dir, "c.jsonl");
    writeFileSync(path, transcriptLines(start));
    mkdirSync(join(dir, "c", "subagents"), { recursive: true });
    writeFileSync(join(dir, "c", "subagents", `agent-${AGENT}.jsonl`), transcriptLines([said(at(BASE, 2), "Done"), tool(at(BASE, 3), "toolu_old", "Read", { file_path: "a" }), { ...big, timestamp }]));
    const read = parseTranscript(transcriptLines(start), "p");
    expect(endOf(read, jobsOf(read, path).find((job) => job.taskId === AGENT)!)).toBeUndefined();
    expect(resumeNotice(path, "p", Date.parse(at(BASE, 3)))).toContain(`subagent toolu_agent (task ${AGENT}): Review`);
    // Nor by an entry after it that carries an older time (a queued message carries the time it was typed), wherever a read is cut.
    const own = join(dir, "c", "subagents", `agent-${AGENT}.jsonl`);
    const older = transcriptLines([{ type: "attachment", timestamp: at(BASE, 3), attachment: { type: "queued_command", prompt: "check" } }]);
    for (const over of [0, 1]) {
      const size = 256 * 1024 - Buffer.byteLength(older) - over;
      const line = (fill: number): string => transcriptLines([{ ...result(at(BASE, 5), "toolu_read", "x".repeat(fill)) }]);
      writeFileSync(own, transcriptLines([said(at(BASE, 2), "Done")]) + line(size - Buffer.byteLength(line(0))) + older);
      expect(resumeNotice(path, "p", Date.parse(at(BASE, 3)))).toContain(`subagent toolu_agent (task ${AGENT}): Review`);
    }
  });

  it("a resumed subagent the previous process left running is in the resume notice", () => {
    const w = world([...backgroundAgent(at(BASE, 0), "toolu_agent", AGENT, "Review", "review it"), ended(5), ...resume(10, "toolu_sm1", AGENT)]);
    expect(resumeNotice(w.path, "p")).toContain(`subagent toolu_agent (task ${AGENT}): Review`);
  });
});

describe("a command moved to the background", () => {
  const moved = (text: string): Entry[] => [
    tool(at(BASE, 0), "toolu_build", "Bash", { command: "pnpm build", description: "Build" }),
    result(at(BASE, 10), "toolu_build", text),
  ];

  it("past its timeout, or moved aside while it ran, is a job that runs until its notice", () => {
    for (const text of [
      "$ tsc\nCommand did not complete within its 600s timeout and was moved to the background (ID: b71evlrg9). Output is being written to: /tmp/x/tasks/b71evlrg9.output. You will be notified when it completes.",
      "Command was moved to the background (ID: b71evlrg9) after running for 180s. Output is being written to: /tmp/x/tasks/b71evlrg9.output. You will be notified when it completes.",
    ]) {
      const read = parseTranscript(transcriptLines(moved(text)), "p");
      expect(openJobs(read, "/t/c.jsonl").map((job) => [job.kind, job.taskId, job.outputFile])).toEqual([["bash", "b71evlrg9", "/tmp/x/tasks/b71evlrg9.output"]]);
      const done = parseTranscript(transcriptLines([...moved(text), notified(at(BASE, 12), notification("toolu_build", "b71evlrg9", "completed", 'Background command "Build" completed (exit code 0)'))]), "p");
      expect(openJobs(done, "/t/c.jsonl")).toEqual([]);
    }
  });

  it("is not read from a command's output that quotes the sentence", () => {
    const read = parseTranscript(transcriptLines(moved("   3 was moved to the background (ID: b71evlrg9). Output is being written to: /tmp/x/tasks/b71evlrg9.output.")), "p");
    expect(openJobs(read, "/t/c.jsonl")).toEqual([]);
  });
});
