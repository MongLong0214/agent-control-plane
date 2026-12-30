import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { type HandoverExec, buildHandover } from "../../src/cto/handover-facts.ts";
import { resumeNotice } from "../../src/cto/handover-resume.ts";
import { FIRST_PROMPT_INLINE_BYTES, handoverPrompt } from "../../src/runtime/cto-channel-launch.ts";
import {
  at, backgroundAgent, backgroundBash, channel, compaction, notification, notified, owner, result, said, tool, transcriptLines, type Entry,
} from "../helpers/claude-transcript.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * PRD §13.17: every owner message, open CEO message, open step and unpushed branch of the old conversation is in what the
 * new CTO reads, however long it is. The transcript here is 25 MB with two compactions, 60 owner messages (one of 40 KB),
 * CEO messages some of which were never answered, and git commands on a checkout with an unpushed branch and uncommitted
 * files. git is real; gh is a stand-in that knows one pull request.
 */

const PROJECT = "proj";
const OLD = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";
const ROOM = "c37e88d0-8576-48aa-a69c-9cbd54d47be2";

const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-C", cwd, ...args], {
  encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
}).trim();

/** A checkout of a remote: dev pushed, `feature-x` committed and never pushed, a file changed and one untracked. */
const checkout = (): string => {
  const root = tempDir("acp-handover-git-");
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "dev", remote]);
  execFileSync("git", ["clone", "-q", remote, work]);
  writeFileSync(join(work, "README.md"), "one\n");
  git(work, "checkout", "-q", "-b", "dev");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "one");
  git(work, "push", "-q", "-u", "origin", "dev");
  git(work, "checkout", "-q", "-b", "feature-x");
  writeFileSync(join(work, "feature.ts"), "export const x = 1;\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "feature");
  writeFileSync(join(work, "README.md"), "one\ntwo\n");
  writeFileSync(join(work, "notes.txt"), "draft\n");
  return work;
};

const run = (gh: (args: readonly string[]) => { status: number; stdout: string; stderr: string }): HandoverExec => (bin, args, options = {}) => {
  if (bin === "gh") return gh(args);
  const answer = spawnSync(bin, [...args], { encoding: "utf8", cwd: options.cwd, timeout: options.timeoutMs ?? 30_000 });
  return { status: answer.status, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
};

const bigTranscript = (dir: string, work: string): { path: string; owners: string[]; big: string } => {
  const base = Date.parse("2026-12-29T00:00:00Z");
  const owners = Array.from({ length: 60 }, (_, n) => `owner message ${n}: ${n === 17 ? "" : "please keep going"}`);
  const big = `the long one ${"가나다라 마바사 ".repeat(4_000)}`.slice(0, 40_000);
  owners[17] = big;
  const filler = "z".repeat(1024 * 1024);
  const entries: Entry[] = [];
  owners.forEach((text, n) => {
    entries.push(owner(at(base, n * 10), text));
    // Tool output between them, as a real conversation has: about 25 MB in all.
    if (n % 3 === 0) entries.push(tool(at(base, n * 10 + 1), `toolu_read${n}`, "Read", { file_path: "/x" }), result(at(base, n * 10 + 2), `toolu_read${n}`, filler));
    if (n === 20 || n === 40) entries.push(...compaction(at(base, n * 10 + 3)));
  });
  entries.push(
    channel(at(base, 5), "ceo", "msg_a", ROOM, "e".repeat(64), "@cto ship the parser by Friday"),
    tool(at(base, 6), "toolu_reply", "mcp__acp-buzz-channel__reply", { room: ROOM, event_id: "e".repeat(64), kind: "report", text: "on it" }),
    channel(at(base, 500), "ceo", "msg_b", ROOM, "f".repeat(64), "@cto ruling: drop the old flag, no migration"),
    channel(at(base, 520), "owner", "msg_c", ROOM, "a".repeat(64), "do not deploy before 9"),
    tool(at(base, 530), "toolu_git", "Bash", { command: `cd ${work} && git checkout -b feature-x && git commit -am wip && gh pr view 12` }, work),
    result(at(base, 531), "toolu_git", "https://github.com/acme/widget/pull/12"),
    tool(at(base, 540), "toolu_cron", "CronCreate", { cron: "0 9 * * *", prompt: "check the nightly build", recurring: true }),
    result(at(base, 540), "toolu_cron", "Scheduled recurring task 620c30a4 (0 9 * * *). Session-only (not written to disk, dies when Claude exits)."),
    ...backgroundBash(at(base, 550), "toolu_watch", "bwatch1", "while true; do gh pr checks 12; sleep 60; done", join(dir, "tasks"), "Watch CI of #12"),
    ...backgroundAgent(at(base, 560), "toolu_agent", "a1b2c3d4", "Review the parser", "Review src/parser.ts for edge cases and write findings"),
    tool(at(base, 570), "toolu_sm", "SendMessage", { to: "uds:/state/cc-session-other.sock", message: "is the relay up?" }),
    { type: "user", timestamp: at(base, 571), message: { role: "user", content: "Another Claude session sent a message:\n<cross-session-message from=\"uds:/state/cc-session-other.sock\" from-name=\"other CTO\">yes, up since 08:00</cross-session-message>" } },
    said(at(base, 600), "done for now"),
  );
  const path = join(dir, `${OLD}.jsonl`);
  writeFileSync(path, transcriptLines(entries));
  return { path, owners, big };
};

describe("what the new CTO reads at a switch", () => {
  it("holds every owner message whole, open CEO messages, open steps, the unpushed branch and dirty files, from a 25 MB transcript with two compactions", () => {
    const dir = tempDir("acp-handover-facts-");
    const work = checkout();
    const { path, owners, big } = bigTranscript(dir, work);
    expect(readFileSync(path).length).toBeGreaterThan(20 * 1024 * 1024);
    const folder = join(dir, "handover", OLD);
    const scratchpad = join(dir, "tmp", "scratchpad");
    mkdirSync(scratchpad, { recursive: true });
    writeFileSync(join(scratchpad, "plan.md"), "the plan\n");
    const ghCalls: string[][] = [];
    const handover = buildHandover({
      projectId: PROJECT, oldConversation: OLD, newConversation: NEW, transcript: path,
      handoff: { text: "Goal: ship the parser.\nNext: review findings.", file: join(dir, "acp-proj.handoff.md") },
      oldSocket: join(dir, "cc-session-proj.sock"), oldPid: 4242, oldTmux: "%7", folder, scratchpad,
      ledger: () => ({
        items: [{ id: 12, title: "Parser", node: "build", flow: "code", pr: 12, due: null }],
        steps: [{ id: "w12.3", node: "build", startedAt: "2026-12-29T10:00:00Z", againAt: null, note: null }],
      }),
      run: run((args) => {
        ghCalls.push([...args]);
        return { status: 0, stdout: JSON.stringify({ number: 12, state: "OPEN", title: "Parser", headRefName: "feature-x", url: "https://github.com/acme/widget/pull/12", isDraft: false }), stderr: "" };
      }),
      now: "2026-12-30T00:00:00Z", since: null,
    }, "/home/none");
    const doc = handover.document;
    for (const text of owners) expect(doc).toContain(text.trim());
    expect(doc).toContain(big.trim().slice(-200));
    expect(doc.match(/^- 2026-12-29T\S+:$/gm)?.length).toBeGreaterThanOrEqual(60);
    // The CEO's answered message and its unanswered ruling, the owner's Buzz message too.
    expect(doc).toMatch(/ceo \(room [^,]+, event e{64}, answered\)/);
    expect(doc).toMatch(/ceo \(room [^,]+, event f{64}, NOT ANSWERED\):\n {4}@cto ruling: drop the old flag/);
    expect(doc).toContain(`Still unanswered: ceo event ${"f".repeat(64)}, owner event ${"a".repeat(64)}`);
    expect(doc).toContain("w12 at build (code) PR #12");
    expect(doc).toContain("step w12.3 build");
    expect(doc).toMatch(/on feature-x; 2 uncommitted or untracked file\(s\):\n {4} M README\.md\n {4}\?\? notes\.txt/);
    expect(doc).toContain("branch feature-x: not pushed (no upstream)");
    expect(doc).toContain("#12 OPEN: Parser [feature-x] https://github.com/acme/widget/pull/12");
    expect(ghCalls[0]).toContain("12");
    expect(doc).toContain('620c30a4 "0 9 * * *" recurring');
    expect(doc).toContain("bash toolu_watch (task bwatch1): Watch CI of #12");
    expect(doc).toContain("subagent toolu_agent (task a1b2c3d4): Review the parser");
    expect(doc).toContain("to uds:/state/cc-session-other.sock");
    expect(doc).toContain("from uds:/state/cc-session-other.sock");
    expect(doc).toContain(`its address for SendMessage: uds:${join(dir, "cc-session-proj.sock")}`);
    expect(doc).toContain(`transcript ${path}`);
    expect(existsSync(join(folder, "scratchpad", "plan.md"))).toBe(true);
    expect(doc).toContain(join(folder, "scratchpad", "plan.md"));
    expect(doc).toContain("Nothing: every source above was read.");
    expect(handover.open.map((job) => job.id)).toEqual(["toolu_watch", "toolu_agent"]);

    // Too long for a command line: the whole goes to a file the prompt names, with the handoff's first lines.
    expect(Buffer.byteLength(doc)).toBeGreaterThan(FIRST_PROMPT_INLINE_BYTES);
    const file = join(folder, "handover.md");
    const prompt = handoverPrompt({ projectId: PROJECT, document: doc, handoff: "Goal: ship the parser.\nNext: review findings.", file, oldAddress: "/s/old.sock" });
    expect(prompt.writeFile).toBe(true);
    expect(prompt.prompt).toContain(`Read all of ${file} before anything else`);
    expect(prompt.prompt).toContain("Goal: ship the parser.");
    expect(prompt.prompt).toContain("SendMessage to uds:/s/old.sock");
    expect(Buffer.byteLength(prompt.prompt)).toBeLessThan(FIRST_PROMPT_INLINE_BYTES);
  }, 120_000);

  it("a short handover goes inline; a missing handoff and a source that cannot be read are said, not dropped", () => {
    const dir = tempDir("acp-handover-short-");
    const handover = buildHandover({
      projectId: PROJECT, oldConversation: OLD, newConversation: NEW, transcript: join(dir, "absent.jsonl"),
      handoff: { missing: "the old CTO wrote no handoff" }, oldSocket: null, oldPid: null, oldTmux: null, folder: join(dir, "h"),
      scratchpad: null, ledger: () => "no such table: work_items", run: run(() => ({ status: 1, stdout: "", stderr: "" })), now: "2026-12-30T00:00:00Z", since: null,
    }, "/home/none");
    expect(handover.document).toContain("There is none: the old CTO wrote no handoff.");
    expect(handover.document).toContain("the old transcript");
    expect(handover.document).toContain("the ledger could not be read (no such table: work_items)");
    const prompt = handoverPrompt({ projectId: PROJECT, document: handover.document, handoff: null, file: join(dir, "h", "handover.md"), oldAddress: null });
    expect(prompt.writeFile).toBe(false);
    expect(prompt.prompt).toContain("--- handover ---");
    expect(prompt.prompt).toContain("There is none");
  });

  it("a resumed conversation is told, once, what its previous process left unfinished, with last words and transcripts", () => {
    const dir = tempDir("acp-handover-resume-");
    const base = Date.parse("2026-12-29T00:00:00Z");
    const subagent = join(dir, OLD, "subagents", "agent-a1b2c3d4.jsonl");
    mkdirSync(join(dir, OLD, "subagents"), { recursive: true });
    writeFileSync(subagent, transcriptLines([said(at(base, 1), "checked scenes 1 and 2", "tool_use")]));
    writeFileSync(join(dir, "bdone.output"), "x");
    const path = join(dir, `${OLD}.jsonl`);
    const entries = [
      ...backgroundAgent(at(base, 0), "toolu_a", "a1b2c3d4", "Review scenes", "review them"),
      ...backgroundBash(at(base, 0), "toolu_b", "bdone", "make", dir),
      notified(at(base, 2), notification("toolu_b", "bdone", "completed", "Background command \"make\" completed (exit code 0)")),
    ];
    writeFileSync(path, transcriptLines(entries));
    const notice = resumeNotice(path, PROJECT)!;
    expect(notice).toContain("subagent toolu_a (task a1b2c3d4): Review scenes");
    expect(notice).toContain("checked scenes 1 and 2");
    expect(notice).toContain(`transcript: ${subagent}`);
    expect(notice).not.toContain("toolu_b");
    // Once told (the notice is the conversation's next message), a later resume does not list it again.
    writeFileSync(path, transcriptLines([...entries, { type: "user", timestamp: at(base, 3), message: { role: "user", content: notice } }]));
    expect(resumeNotice(path, PROJECT)).toBeNull();
  });
});
