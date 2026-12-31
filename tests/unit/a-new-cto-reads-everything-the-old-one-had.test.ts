import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { FIRST_FILE_CHARS, type HandoverExec, RECALL_LINE, buildHandover } from "../../src/cto/handover-facts.ts";
import { resumeNotice, resumeNoticePrompt } from "../../src/cto/handover-resume.ts";
import { handoverPrompt } from "../../src/runtime/cto-channel-launch.ts";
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
    result(at(base, 6), "toolu_reply", "posted"),
    channel(at(base, 500), "ceo", "msg_b", ROOM, "f".repeat(64), "@cto ruling: drop the old flag, no migration"),
    channel(at(base, 520), "owner", "msg_c", ROOM, "a".repeat(64), "do not deploy before 9"),
    tool(at(base, 530), "toolu_git", "Bash", { command: `cd ${work} && git checkout -b feature-x && git commit -am wip && gh pr view 12` }, work),
    result(at(base, 531), "toolu_git", "https://github.com/acme/widget/pull/12"),
    tool(at(base, 540), "toolu_cron", "CronCreate", { cron: "0 9 * * *", prompt: "check the nightly build", recurring: true }),
    result(at(base, 540), "toolu_cron", "Scheduled recurring task 620c30a4 (0 9 * * *). Session-only (not written to disk, dies when Claude exits)."),
    ...backgroundBash(at(base, 550), "toolu_watch", "bwatch1", "while true; do gh pr checks 12; sleep 60; done", join(dir, "tasks"), "Watch CI of #12"),
    ...backgroundAgent(at(base, 560), "toolu_agent", "a1b2c3d4", "Review the parser", "Review src/parser.ts for edge cases and write findings"),
    tool(at(base, 570), "toolu_sm", "SendMessage", { to: "uds:/state/cc-session-other.sock", message: "is the relay up?" }),
    // As Claude Code delivers another session's message: its origin says peer.
    { type: "user", timestamp: at(base, 571), isMeta: true, origin: { kind: "peer" }, message: { role: "user", content: "Another Claude session sent a message:\n<cross-session-message from=\"uds:/state/cc-session-other.sock\" from-name=\"other CTO\">yes, up since 08:00</cross-session-message>" } },
    said(at(base, 600), "done for now"),
  );
  const path = join(dir, `${OLD}.jsonl`);
  writeFileSync(path, transcriptLines(entries));
  return { path, owners, big };
};

const side = (folder: string, name: string): string => readFileSync(join(folder, name), "utf8");
const ghGraphql = (calls: string[][]) => (args: readonly string[]) => {
  calls.push([...args]);
  return { status: 0, stdout: JSON.stringify({ data: { repository: { p12: { number: 12, state: "OPEN", title: "Parser", headRefName: "feature-x", url: "https://github.com/acme/widget/pull/12", isDraft: false } } } }), stderr: "" };
};
const input = (dir: string, transcript: string, extra: Partial<Parameters<typeof buildHandover>[0]> = {}): Parameters<typeof buildHandover>[0] => ({
  projectId: PROJECT, oldConversation: OLD, newConversation: NEW, transcript, handoff: { missing: "the old CTO wrote no handoff" },
  oldSocket: null, oldPid: null, oldTmux: null, folder: join(dir, "handover", OLD), scratchpad: null,
  ledger: () => ({ items: [], steps: [] }), run: run(() => ({ status: 1, stdout: "", stderr: "" })), now: "2026-12-30T00:00:00Z", since: null, ...extra,
});

describe("what the new CTO reads at a switch", () => {
  it("from a 25 MB transcript with two compactions: a first file within 40,000 characters, and nothing left out of it and the files it names", async () => {
    const dir = tempDir("acp-handover-facts-");
    const work = checkout();
    git(work, "remote", "add", "github", "https://github.com/acme/widget.git");
    const { path, owners, big } = bigTranscript(dir, work);
    expect(readFileSync(path).length).toBeGreaterThan(20 * 1024 * 1024);
    const folder = join(dir, "handover", OLD);
    const scratchpad = join(dir, "tmp", "scratchpad");
    mkdirSync(scratchpad, { recursive: true });
    writeFileSync(join(scratchpad, "plan.md"), "the plan\n");
    const ghCalls: string[][] = [];
    const handover = await buildHandover(input(dir, path, {
      handoff: { text: "Goal: ship the parser.\nNext: review findings.", file: join(dir, "acp-proj.handoff.md") },
      oldSocket: join(dir, "cc-session-proj.sock"), oldPid: 4242, oldTmux: "%7", scratchpad,
      ledger: () => ({
        items: [{ id: 12, title: "Parser", node: "build", flow: "code", pr: 12, due: null }],
        steps: [{ id: "w12.3", node: "build", startedAt: "2026-12-29T10:00:00Z", againAt: null, note: null }],
      }),
      run: run(ghGraphql(ghCalls)),
      earlier: [{ conversation: "00000000-0000-4000-8000-000000000000", from: null, to: "2026-12-28T10:00:00Z" }],
    }), "/home/none");
    const doc = handover.document;
    expect(doc.length).toBeLessThanOrEqual(FIRST_FILE_CHARS);
    expect(doc).toContain("Goal: ship the parser.");
    // Every owner message: the newest stand in the first file, and all of them whole beside it.
    const owner = side(folder, "handover-owner.md");
    for (const text of owners) expect(owner).toContain(text.trim());
    expect(doc).toContain(owners.at(-1)!.trim());
    expect(doc).toContain(`all 60 in ${join(folder, "handover-owner.md")}`);
    expect(owner).toContain(big.trim().slice(-200));
    // Open now: the CEO's unanswered ruling and the owner's Buzz message, whole; the answered one only beside.
    expect(doc).toMatch(/ceo \(room [^,]+, event f{64}, NOT ANSWERED\):\n {4}@cto ruling: drop the old flag/);
    expect(doc).toContain(`event ${"a".repeat(64)}, NOT ANSWERED`);
    expect(doc).not.toContain(`event ${"e".repeat(64)}`);
    expect(side(folder, "handover-ceo.md")).toMatch(/ceo \(room [^,]+, event e{64}, answered\)/);
    expect(doc).toContain("w12 at build (code) PR #12");
    expect(doc).toContain("step w12.3 build");
    expect(doc).toMatch(/on feature-x; 2 uncommitted or untracked file\(s\):\n {4} M README\.md\n {4}\?\? notes\.txt/);
    expect(doc).toContain("branch feature-x: not pushed (no upstream)");
    // One GraphQL query for the repository a checkout has as a remote; the pull request named by URL and by folder is asked once.
    expect(ghCalls).toHaveLength(1);
    expect(ghCalls[0]!.slice(0, 2)).toEqual(["api", "graphql"]);
    expect(ghCalls[0]).toContain("owner=acme");
    expect(doc).toContain("acme/widget#12 OPEN: Parser [feature-x] https://github.com/acme/widget/pull/12");
    // What runs, one line each; prompts and last words beside.
    expect(doc).toContain("bash toolu_watch (task bwatch1): Watch CI of #12; since");
    expect(doc).toContain("subagent toolu_agent (task a1b2c3d4): Review the parser; since");
    expect(side(folder, "handover-jobs.md")).toContain("Review src/parser.ts for edge cases and write findings");
    expect(side(folder, "handover-timers.md")).toContain('620c30a4 "0 9 * * *" recurring');
    expect(side(folder, "handover-sessions.md")).toContain("to uds:/state/cc-session-other.sock");
    expect(side(folder, "handover-sessions.md")).toContain("from uds:/state/cc-session-other.sock");
    expect(side(folder, "handover-scratchpad.md")).toContain(join(folder, "scratchpad", "plan.md"));
    expect(existsSync(join(folder, "scratchpad", "plan.md"))).toBe(true);
    // The last turns word for word, the earlier conversations, every side file named with its size, then recall.
    expect(doc).toContain("cto:\n    done for now");
    expect(doc).toContain("00000000-0000-4000-8000-000000000000: ? to 2026-12-28T10:00:00Z");
    for (const one of handover.files) expect(doc).toContain(`${join(folder, one.name)}: ${one.about} (${one.entries} entr`);
    expect(doc).toContain(RECALL_LINE);
    expect(doc).toContain(`its address for SendMessage: uds:${join(dir, "cc-session-proj.sock")}`);
    expect(doc).toContain(`transcript ${path}`);
    expect(doc).toContain("Nothing: every source above was read.");
    expect(handover.open.map((job) => job.id)).toEqual(["toolu_watch", "toolu_agent"]);

    // The prompt is a command-line argument any process can read: it names the file and holds nothing of what was said.
    const file = join(folder, "handover.md");
    const prompt = handoverPrompt({ projectId: PROJECT, file, oldAddress: "/s/old.sock" });
    expect(prompt).toContain(`Read all of ${file} before anything else`);
    expect(prompt).toContain("SendMessage to uds:/s/old.sock");
  }, 120_000);

  it("a handoff of 60,000 characters: its first 12,000 in the first file and the whole beside it", async () => {
    const dir = tempDir("acp-handover-long-handoff-");
    const text = `HEAD OF THE HANDOFF\n${"x".repeat(59_000)}\nTAIL OF THE HANDOFF`;
    const handover = await buildHandover(input(dir, join(dir, "absent.jsonl"), { handoff: { text, file: "/h.md" } }), "/home/none");
    expect(handover.document.length).toBeLessThanOrEqual(FIRST_FILE_CHARS);
    expect(handover.document).toContain("HEAD OF THE HANDOFF");
    expect(handover.document).not.toContain("TAIL OF THE HANDOFF");
    expect(handover.document).toContain(`it goes on in ${join(dir, "handover", OLD, "handover-handoff.md")}`);
    expect(side(join(dir, "handover", OLD), "handover-handoff.md")).toContain(text);
  });

  it("500 owner messages: the newest in the first file, the count of the others, and all 500 beside it", async () => {
    const dir = tempDir("acp-handover-owners-");
    const base = Date.parse("2026-12-29T00:00:00Z");
    const path = join(dir, `${OLD}.jsonl`);
    writeFileSync(path, transcriptLines(Array.from({ length: 500 }, (_, n) => owner(at(base, n), `owner says ${n}: ${"keep the render going ".repeat(10)}`))));
    const handover = await buildHandover(input(dir, path), "/home/none");
    expect(handover.document.length).toBeLessThanOrEqual(FIRST_FILE_CHARS);
    expect(handover.document).toContain("owner says 499:");
    expect(handover.document).toMatch(/\(\d+ earlier not shown here: all 500 in .*handover-owner\.md\)/);
    const all = side(join(dir, "handover", OLD), "handover-owner.md");
    for (const n of [0, 250, 499]) expect(all).toContain(`owner says ${n}:`);
  });

  it("5,000 local branches: the first file shows only the branches the conversation used; the git file counts the others", async () => {
    const dir = tempDir("acp-handover-branches-");
    const work = checkout();
    const head = git(work, "rev-parse", "HEAD");
    execFileSync("git", ["-C", work, "update-ref", "--stdin"], { input: Array.from({ length: 5_000 }, (_, n) => `create refs/heads/old-${n} ${head}\n`).join("") });
    const path = join(dir, `${OLD}.jsonl`);
    writeFileSync(path, transcriptLines([tool(at(Date.parse("2026-12-29T00:00:00Z"), 0), "toolu_g", "Bash", { command: `cd ${work} && git checkout -b feature-x` }, work)]));
    const handover = await buildHandover(input(dir, path, { run: run(() => ({ status: 1, stdout: "", stderr: "" })) }), "/home/none");
    expect(handover.document.length).toBeLessThanOrEqual(FIRST_FILE_CHARS);
    expect(handover.document).toContain("branch feature-x: not pushed (no upstream)");
    expect(handover.document).not.toContain("old-4999");
    const gitFile = side(join(dir, "handover", OLD), "handover-git.md");
    expect(gitFile).toContain("and 5001 other local branch(es), 5000 of them without an upstream");
    expect(gitFile).toContain("branch feature-x: not pushed (no upstream)");
  });

  it("a worktree only a subagent worked in is named with its uncommitted files and unpushed commits; a clean one is not", async () => {
    const dir = tempDir("acp-handover-beside-");
    const work = checkout();
    const add = (name: string): string => {
      const at = join(dir, name);
      git(work, "worktree", "add", "-q", "-b", name, at, "dev");
      return realpathSync(at);
    };
    const changed = add("changed");
    const committed = add("committed");
    const clean = add("clean");
    writeFileSync(join(changed, "parser.ts"), "half done\n");
    writeFileSync(join(committed, "lexer.ts"), "done\n");
    git(committed, "add", "-A");
    git(committed, "commit", "-q", "-m", "lexer");
    const path = join(dir, `${OLD}.jsonl`);
    writeFileSync(path, transcriptLines([tool(at(Date.parse("2026-12-29T00:00:00Z"), 0), "toolu_g", "Bash", { command: `cd ${work} && git status` }, work)]));
    const { document } = await buildHandover(input(dir, path), "/home/none");
    expect(document).toContain(`- ${changed}: on changed; 1 uncommitted or untracked file(s), 0 commit(s) on no remote`);
    expect(document).toContain(`- ${committed}: on committed; 0 uncommitted or untracked file(s), 1 commit(s) on no remote`);
    expect(document).not.toContain(`- ${clean}:`);
    expect(side(join(dir, "handover", OLD), "handover-git.md")).toContain("    ?? parser.ts");
  });

  it("a missing handoff and a source that cannot be read are said, not dropped", async () => {
    const dir = tempDir("acp-handover-short-");
    const handover = await buildHandover(input(dir, join(dir, "absent.jsonl"), { ledger: () => "no such table: work_items" }), "/home/none");
    expect(handover.document).toContain("There is none: the old CTO wrote no handoff.");
    expect(handover.document).toContain("the old transcript");
    expect(handover.document).toContain("the ledger could not be read (no such table: work_items)");
    expect(handoverPrompt({ projectId: PROJECT, file: join(dir, "h", "handover.md"), oldAddress: null })).not.toContain("SendMessage");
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
    // Once told (the prompt naming the notice is the conversation's next message), a later resume does not list it again: one
    // that died inside the turn on the notice is told only that, and one that answered it is told nothing.
    const told = [...entries, { type: "user", timestamp: at(base, 3), origin: { kind: "human" }, message: { role: "user", content: resumeNoticePrompt("/x.md") } }];
    writeFileSync(path, transcriptLines(told));
    expect(resumeNotice(path, PROJECT)).not.toContain("toolu_a");
    writeFileSync(path, transcriptLines([...told, said(at(base, 4), "on it")]));
    expect(resumeNotice(path, PROJECT)).toBeNull();
  });
});
