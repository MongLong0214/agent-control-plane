import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { type HandoverInput, buildHandover } from "../../src/cto/handover-facts.ts";
import { result, tool, transcriptLines } from "../helpers/claude-transcript.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * Packet V4, points 6 to 9 (review of #1677): what the new CTO reads at a switch names every worktree the old conversation
 * or its subagents changed by a file tool's absolute path, and every untracked file in it; a pull request GitHub failed to
 * read stays unread; a timer that has run, or that ended with an earlier process, is not set again; and what does not fit of
 * the timers is named in the file that holds them.
 */

const OLD = "33333333-3333-4333-8333-333333333333";
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, {
  cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
});
const input = (dir: string, transcript: string, over: Partial<HandoverInput>): HandoverInput => ({
  projectId: "p", oldConversation: OLD, newConversation: "new", transcript, folder: join(dir, "out"), handoff: { missing: "none" },
  oldSocket: null, oldPid: 42, oldTmux: null, scratchpad: null, ledger: () => ({ items: [], steps: [] }), now: new Date().toISOString(), since: null,
  run: () => ({ status: 1, stdout: "", stderr: "" }), ...over,
});
const sync = (bin: string, args: readonly string[]): { status: number | null; stdout: string; stderr: string } => {
  try { return { status: 0, stdout: execFileSync(bin, args, { encoding: "utf8" }), stderr: "" }; } catch (error) {
    const failed = error as { status: number | null; stdout?: string; stderr?: string };
    return { status: failed.status, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
};

describe("6. worktrees changed by a file tool's absolute path", () => {
  it("are looked at, for the conversation and its subagents, a subagent's transcript read whole, and every untracked file named", async () => {
    const dir = realpathSync(tempDir("acp-edited-"));
    const main = join(dir, "main");
    mkdirSync(main);
    git(main, "init", "-q", "-b", "main");
    writeFileSync(join(main, "page"), "first\n");
    git(main, "add", "page");
    git(main, "commit", "-qm", "first");
    const [byEdit, byBash, byConversation, late] = ["edited", "second", "mine", "late"].map((name) => {
      git(main, "worktree", "add", "-q", "-b", name, join(dir, name));
      return join(dir, name);
    }) as [string, string, string, string];
    const at = new Date(Date.now() + 60_000).toISOString();
    const transcript = join(dir, `${OLD}.jsonl`);
    // The conversation stands in main and writes a file of another worktree by its absolute path.
    writeFileSync(join(byConversation, "notes.md"), "draft\n");
    writeFileSync(transcript, transcriptLines([
      tool(at, "a", "Bash", { command: "git status" }, main),
      tool(at, "b", "Write", { file_path: join(byConversation, "notes.md"), content: "draft\n" }, main),
    ]));
    const subagents = join(dir, OLD, "subagents");
    mkdirSync(subagents, { recursive: true });
    writeFileSync(join(byEdit, "page"), "second\n");
    mkdirSync(join(byBash, "src"));
    for (let n = 0; n < 650; n += 1) writeFileSync(join(byBash, "src", `draft${n}.ts`), "export {};\n");
    writeFileSync(join(subagents, "agent-abc.jsonl"), transcriptLines([
      tool(at, "e", "Edit", { file_path: join(byEdit, "page"), old_string: "first", new_string: "second" }, main),
      tool(at, "w", "Bash", { command: "mkdir src && touch src/draft0.ts" }, byBash),
    ]));
    // A long subagent transcript: what it changed comes first, then over 30 MB of output.
    writeFileSync(join(late, "late.txt"), "late\n");
    const filler = transcriptLines(Array.from({ length: 8_000 }, (_one, n) => result(at, `r${n}`, "x".repeat(4_000))));
    writeFileSync(join(subagents, "agent-long.jsonl"), transcriptLines([tool(at, "l", "Write", { file_path: join(late, "late.txt"), content: "late\n" }, main)]) + filler);
    const built = await buildHandover(input(dir, transcript, { now: at, run: (bin, args) => sync(bin, args) }), dir);
    expect(built.unread).toEqual([]);
    const files = readFileSync(join(dir, "out", "handover-git.md"), "utf8");
    expect(files).toContain(`- ${byEdit}: on edited; 1 uncommitted or untracked file(s)`);
    expect(files).toMatch(/^ {4} M page$/m);
    expect(files).toContain(`- ${byConversation}: on mine; remotes none on GitHub; 1 uncommitted or untracked file(s)`);
    expect(files).toContain("?? notes.md");
    expect(files).toContain(`- ${late}: on late; 1 uncommitted or untracked file(s)`);
    expect(files).toContain("?? late.txt");
    // Inside a new folder each file is named, all of very many: the git side file holds them whole.
    expect(files).toContain(`- ${byBash}: on second; 650 uncommitted or untracked file(s)`);
    expect(files).toContain("?? src/draft0.ts");
    expect(files).toContain("?? src/draft99.ts");
    expect(files.match(/\?\? src\/draft\d+\.ts/g)).toHaveLength(650);
    expect(files).not.toContain("not named here");
  });
});

describe("7. a pull request GitHub failed to read", () => {
  it("stays unread beside one read; only NOT_FOUND is no such pull request", async () => {
    const dir = tempDir("acp-pr-errors-");
    const transcript = join(dir, `${OLD}.jsonl`);
    writeFileSync(transcript, transcriptLines([tool(new Date().toISOString(), "a", "Bash", { command: "gh pr view 1 && gh pr view 2 && gh pr view 3" }, dir)]));
    const built = await buildHandover(input(dir, transcript, {
      run: (bin, args) => {
        if (bin === "gh") {
          return { status: 1, stderr: "gh: Something went wrong", stdout: JSON.stringify({
            data: { repository: { p1: { number: 1, state: "OPEN", title: "Parser" }, p2: null, p3: null } },
            errors: [{ type: "INTERNAL", path: ["repository", "p2"], message: "Something went wrong" },
              { type: "NOT_FOUND", path: ["repository", "p3"], message: "Could not resolve to a PullRequest with the number of 3." }],
          }) };
        }
        const stdout = args.includes("rev-parse") ? dir : args.includes("remote") ? "origin https://github.com/acme/widget.git (fetch)" : "";
        return { status: 0, stdout, stderr: "" };
      },
    }), dir);
    expect(built.document).toContain("Parser");
    expect(built.unread.join("\n")).toContain("pull requests #2 of acme/widget: gh could not read them (INTERNAL: Something went wrong)");
    expect(built.unread.join("\n")).not.toContain("#3");
    expect(readFileSync(join(dir, "out", "handover-pull-requests.md"), "utf8")).toContain("- acme/widget#3: no such pull request");
  });
});

describe("8. timers", () => {
  it("that have run, also with * in their day or month, or that an earlier process set, are not set again", async () => {
    const dir = tempDir("acp-live-timers-");
    const transcript = join(dir, `${OLD}.jsonl`);
    const time = (day: number, hour: number): string => new Date(2026, 11, day, hour).toISOString();
    const timer = (when: string, id: string, cron: string, prompt: string, recurring: boolean) => [
      tool(when, id, "CronCreate", { prompt, recurring, cron }, dir),
      result(when, id, `Scheduled ${recurring ? "recurring" : "one-shot"} task ${id} (${cron}).`),
    ];
    writeFileSync(transcript, transcriptLines([
      ...timer(time(30, 5), "bb222222", "0 9 * * *", "obsolete watch", true),
      ...timer(time(30, 8), "aa111111", "0 9 * * *", "send reminder once", false),
      ...timer(time(30, 10), "cc333333", "0 9 * * *", "check tomorrow", false),
      ...timer(time(30, 8), "dd444444", "0 9 30 * *", "the 30th has come", false),
      ...timer(time(30, 10), "ee555555", "0 9 31 * *", "the 31st is ahead", false),
      ...timer(time(30, 10), "ff666666", "*/15 * * * *", "every quarter hour once", false),
    ]));
    const built = await buildHandover(input(dir, transcript, { now: time(30, 12), since: Date.parse(time(30, 7)) }), dir);
    const running = built.document.split("## Still running")[1]!.split("## Open now")[0]!;
    expect(running).toContain("check tomorrow");
    expect(running).toContain("the 31st is ahead");
    for (const over of ["send reminder once", "obsolete watch", "the 30th has come", "every quarter hour once"]) expect(running).not.toContain(over);
    const timers = readFileSync(join(dir, "out", "handover-timers.md"), "utf8");
    expect(timers).toContain('- aa111111 "0 9 * * *" once, set');
    expect(timers).toContain("(has run: over)");
    expect(timers).toContain("(set by an earlier process: ended with it)");
  });
});

describe("9. timers that do not fit the first file", () => {
  it("are named in handover-timers.md, which holds them", async () => {
    const dir = tempDir("acp-timer-overflow-");
    const transcript = join(dir, `${OLD}.jsonl`);
    const at = "2026-12-30T00:00:00Z";
    writeFileSync(transcript, transcriptLines(Array.from({ length: 30 }, (_one, i) => {
      const id = String(10_000_000 + i);
      return [tool(at, id, "CronCreate", { cron: "0 9 * * *", recurring: true, prompt: `${id}${"x".repeat(290)}` }, dir),
        result(at, id, `Scheduled recurring task ${id} (0 9 * * *).`)];
    }).flat()));
    const built = await buildHandover(input(dir, transcript, { now: at }), dir);
    const running = built.document.split("## Still running")[1]!.split("## Open now")[0]!;
    const named = running.match(/handover-[\w-]+\.md/g) ?? [];
    expect(named).toContain("handover-timers.md");
    for (const file of named) expect(existsSync(join(dir, "out", file)), file).toBe(true);
  });
});
