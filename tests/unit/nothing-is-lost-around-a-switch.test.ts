import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { buildHandover, pullRequestsNow } from "../../src/cto/handover-facts.ts";
import { HandoverFollower } from "../../src/cto/handover-follow.ts";
import { CtoReviver } from "../../src/cto/handover-revive.ts";
import { parseTranscriptLines } from "../../src/cto/handover-transcript.ts";
import { processStartToken } from "../../src/cto/one-cto-per-project.ts";
import { Role, SessionLifecycle } from "../../src/domain/types.ts";
import { freshSocketOf } from "../../src/runtime/cto-channel-launch.ts";
import { at, owner, result, said, tool, transcriptLines, type Entry } from "../helpers/claude-transcript.ts";
import { CLAUDE, CLAUDE_TOKEN, CONVERSATION, PROJECT, canonicalCtoFixture } from "../helpers/canonical-cto-reattach.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { makeHarness, registerFixtureProject } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

/**
 * The final reviewer's second look at the switch (packet P, cases H1, H2, H7, H8, H10, H14): what is written to the old
 * conversation after the switch reaches the new CTO; a CTO that dies in a switch that never finished is started again; a
 * living process is never started over; timers still ahead stand with what runs; no owner message is left out; an exit
 * record of another launch says nothing; one pull request that does not exist leaves the others read.
 */

const OLD = "33333333-3333-4333-8333-333333333333";
const NEW = "44444444-4444-4444-8444-444444444444";
const BASE = Date.parse("2026-12-30T00:00:00Z");

const peerSays = (when: string, address: string, text: string): Entry => ({
  type: "attachment", timestamp: when,
  attachment: { type: "queued_command", origin: { kind: "peer" }, prompt: `<cross-session-message from="uds:${address}" from-name="peer">\n${text}\n</cross-session-message>` },
});

describe("1. what is written to the old conversation after the switch", () => {
  it("reaches the new CTO word for word, once each, from the owner and other sessions, never from the new CTO itself", async () => {
    const h = makeHarness();
    const { projectId } = await registerFixtureProject(h);
    const session = h.cp.sessions.create({ provider: "scripted", model: "cto", buzzAddress: "room" });
    h.cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "test");
    if (!h.cp.bindings.bind({ role: Role.PRIMARY_CTO, sessionId: session.sessionId, projectId }).allowed) throw new Error("bind failed");
    const dir = tempDir("acp-switch-after-");
    const stateDir = join(dir, "state");
    mkdirSync(stateDir, { recursive: true });
    const transcript = join(dir, `${OLD}.jsonl`);
    const claude = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    children.push(claude);
    const newSocket = freshSocketOf(stateDir, projectId, NEW);
    writeFileSync(transcript, transcriptLines([
      owner(at(BASE, 0), "before the document: already in it"),
      said(at(BASE, 0), "x"),
      // The document was built at minute 1, the role moved at minute 2; all of this came later.
      owner(at(BASE, 4), "아 그리고 배포는 내일로 미뤄"),
      peerSays(at(BASE, 5), "/x/cc-session-repo-factory.sock", "PR 9 is ready for you"),
      peerSays(at(BASE, 5), newSocket, "goal: ship; open: PR 9 (the new CTO's own check)"),
      { type: "user", timestamp: at(BASE, 5), origin: { kind: "channel" }, isMeta: true, message: { role: "user", content: '<channel source="acp-buzz-channel" principal="acp" message_id="handover-moved:x:y">ACP handover: the role has moved</channel>' } },
      said(at(BASE, 6), "The role has moved; I do nothing."),
    ]));
    h.cp.db.run(`INSERT INTO cto_handovers (conversation, project_id, next_conversation, pid, start_token, transcript, open_json, created_at, moved_at)
      VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?)`, [OLD, projectId, NEW, claude.pid, processStartToken(claude.pid!), transcript, at(BASE, 1), at(BASE, 2)]);
    const follower = () => new HandoverFollower({
      db: h.cp.db, outbox: h.cp.outbox, now: () => BASE + 10 * 60_000, stateDir, startToken: processStartToken,
      gone: (pid) => { try { process.kill(pid, 0); return false; } catch { return true; } },
      ps: () => null, signal: () => undefined, tmux: () => ({ status: 0 }), sleep: async () => undefined, report: () => undefined,
    });
    for (let n = 0; n < 3; n++) await follower().pass();
    const texts = h.cp.db.all<{ payload_json: string }>("SELECT payload_json FROM outbox WHERE kind = 'CTO_NOTICE' ORDER BY rowid")
      .map((row) => (JSON.parse(row.payload_json) as { text: string }).text);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain("the owner");
    expect(texts[0]).toContain("아 그리고 배포는 내일로 미뤄");
    expect(texts[1]).toContain("uds:/x/cc-session-repo-factory.sock");
    expect(texts[1]).toContain("PR 9 is ready for you");
    expect(texts.join("\n")).not.toContain("the new CTO's own check");
    expect(texts.join("\n")).not.toContain("already in it");
  }, 30_000);
});

const reviverWorld = (options: { alive?: boolean } = {}) => {
  const { h } = canonicalCtoFixture();
  h.cp.db.run("INSERT INTO canonical_session_entitlements (session_uuid, project_id, buzz_actor_id, buzz_address) VALUES (?, ?, ?, ?)",
    [CONVERSATION, PROJECT, "a".repeat(64), "room"]);
  const stateDir = dirname(h.cp.config.databasePath);
  let clock = Date.parse("2026-12-30T06:00:00Z");
  const started: string[] = [];
  const told: string[] = [];
  const alive = options.alive ?? false;
  const reviver = new CtoReviver({
    db: h.cp.db, stateDir, now: () => clock,
    startToken: (pid) => (pid === CLAUDE ? (alive ? CLAUDE_TOKEN : null) : null),
    gone: (pid) => (pid === CLAUDE ? !alive : true),
    relaunch: (project) => { started.push(project); return null; },
    tellCeo: (_project, _key, text) => { told.push(text); },
    report: () => undefined,
  });
  return { h, stateDir, reviver, started, told, advance: (ms: number) => { clock += ms; } };
};

describe("2. a CTO that dies during a switch that never finished", () => {
  it("is started again once the switch is 30 minutes old: an unmoved record or an old pending transfer explains nothing", () => {
    const w = reviverWorld();
    w.h.cp.db.run(`INSERT INTO cto_handovers (conversation, project_id, next_conversation, transcript, created_at) VALUES (?, ?, ?, '/t.jsonl', ?)`,
      [CONVERSATION, PROJECT, "99999999-9999-4999-8999-999999999999", "2026-12-30T05:00:00Z"]);
    w.reviver.pass();
    expect(w.started).toEqual([PROJECT]);
  });

  it("is left alone while the switch is young", () => {
    const w = reviverWorld();
    w.h.cp.db.run(`INSERT INTO cto_handovers (conversation, project_id, next_conversation, transcript, created_at) VALUES (?, ?, ?, '/t.jsonl', ?)`,
      [CONVERSATION, PROJECT, "99999999-9999-4999-8999-999999999999", "2026-12-30T05:50:00Z"]);
    w.reviver.pass();
    expect(w.started).toEqual([]);
  });
});

describe("3. a living CTO process", () => {
  it("is never started over, also when its binding was released", () => {
    const w = reviverWorld({ alive: true });
    w.h.cp.db.run("UPDATE assignments SET status = 'REVOKED' WHERE project_id = ?", [PROJECT]);
    w.reviver.pass();
    expect(w.started).toEqual([]);
  });
});

describe("4. timers", () => {
  it("still ahead stand in the first file with what runs, to be set again; a one-shot whose time passed is left out", async () => {
    const dir = tempDir("acp-timers-");
    const transcript = join(dir, `${OLD}.jsonl`);
    writeFileSync(transcript, transcriptLines([
      owner(at(BASE, 0), "내일 아침 확인해"),
      tool(at(BASE, 1), "t1", "CronCreate", { cron: "38 7 31 12 *", recurring: false, prompt: "check the daily run and tell the owner when it is wrong" }),
      result(at(BASE, 1), "t1", "Scheduled one-shot task ddfa29dc (38 7 31 12 *). Next run: Dec 31 7:38am."),
      tool(at(BASE, 1), "t2", "CronCreate", { cron: "30 10 30 12 *", recurring: false, prompt: "a reminder already past" }),
      result(at(BASE, 1), "t2", "Scheduled one-shot task aa11bb22 (30 10 30 12 *)."),
      tool(at(BASE, 1), "t3", "CronCreate", { cron: "0 9 * * *", recurring: true, prompt: "the morning check" }),
      result(at(BASE, 1), "t3", "Scheduled recurring task cc33dd44 (0 9 * * *)."),
      said(at(BASE, 2), "ok"),
    ]));
    const built = await buildHandover({
      projectId: "p", oldConversation: OLD, newConversation: NEW, transcript, handoff: { missing: "none" }, oldSocket: null, oldPid: 1, oldTmux: null,
      folder: join(dir, "h"), scratchpad: null, ledger: () => ({ items: [], steps: [] }), run: () => ({ status: 1, stdout: "", stderr: "" }),
      now: new Date(2026, 11, 30, 12, 0).toISOString(), since: null,
    }, "/h");
    const running = built.document.slice(built.document.indexOf("## Still running"), built.document.indexOf("## Open now"));
    expect(running).toContain('timer ddfa29dc "38 7 31 12 *" once: check the daily run and tell the owner when it is wrong');
    expect(running).toContain('timer cc33dd44 "0 9 * * *" recurring: the morning check');
    expect(running).toContain("they end with the old process: set them again");
    expect(running).not.toContain("a reminder already past");
  });
});

describe("5. owner messages", () => {
  it("that begin with a bracket or a paste are kept, and the same word typed twice is two messages, queued or typed", () => {
    const read = parseTranscriptLines([
      owner(at(BASE, 0), "[중요] 배포 멈춰"),
      owner(at(BASE, 1), "<pasted_content id=\"1\">Error: x</pasted_content id=\"1\"> 이거 고쳐"),
      owner(at(BASE, 2), "고쳐"),
      said(at(BASE, 3), "A를 고쳤습니다. B도 고칠까요?"),
      owner(at(BASE, 4), "고쳐"),
      { type: "attachment", timestamp: at(BASE, 5), attachment: { type: "queued_command", origin: { kind: "human" }, prompt: "그리고 테스트도" } },
      owner(at(BASE, 6), "그리고 테스트도"),
      // Claude Code's own entries, without an origin.
      { type: "user", timestamp: at(BASE, 7), message: { role: "user", content: "<command-name>/clear</command-name>" } },
      { type: "user", timestamp: at(BASE, 8), message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } },
    ].map((entry) => JSON.stringify(entry)), "p");
    expect(read.owner.map((m) => m.text)).toEqual(["[중요] 배포 멈춰", "<pasted_content id=\"1\">Error: x</pasted_content id=\"1\"> 이거 고쳐", "고쳐", "고쳐", "그리고 테스트도", "그리고 테스트도"]);
  });
});

describe("6. an exit record of another launch", () => {
  it("says nothing about the present one: /exit in the old window does not keep the new CTO down", () => {
    const w = reviverWorld();
    writeFileSync(join(w.stateDir, `cto-launch-${PROJECT}.sh`), "#!/bin/sh\n# launch-id: the-new-launch\n");
    writeFileSync(join(w.stateDir, `cto-exit-${PROJECT}.json`), JSON.stringify({ launch: "the-old-launch", exitCode: 0, at: Math.floor(Date.now() / 1000) + 3600 }));
    w.reviver.pass();
    expect(w.started).toEqual([PROJECT]);
    const same = reviverWorld();
    writeFileSync(join(same.stateDir, `cto-launch-${PROJECT}.sh`), "#!/bin/sh\n# launch-id: the-new-launch\n");
    writeFileSync(join(same.stateDir, `cto-exit-${PROJECT}.json`), JSON.stringify({ launch: "the-new-launch", exitCode: 0, at: Math.floor(Date.now() / 1000) + 3600 }));
    same.reviver.pass();
    expect(same.started).toEqual([]);
  });
});

describe("7. a pull request number that does not exist", () => {
  it("is said to be none, and the repository's other pull requests stand as read", async () => {
    const touched = { folders: new Set<string>(), branches: new Map<string, string | null>(), prs: [12, 99999].map((number) => ({ number, repo: "acme/widget", cwd: null, fromResult: true })) };
    const checkout = { root: "/w", branch: "dev", dirty: [], branches: [], remotes: ["acme/widget"], folders: ["/w"], detached: 0 };
    const read = await pullRequestsNow(touched, [checkout], () => ({
      status: 1,
      stdout: JSON.stringify({ data: { repository: { p12: { number: 12, state: "OPEN", title: "Parser", headRefName: "x", url: "u", isDraft: false }, p99999: null } },
        errors: [{ type: "NOT_FOUND", path: ["repository", "p99999"], message: "Could not resolve to a PullRequest with the number of 99999." }] }),
      stderr: "gh: Could not resolve to a PullRequest with the number of 99999.",
    }));
    expect(read.unread).toEqual([]);
    expect(read.lines).toEqual(["- acme/widget#12 OPEN: Parser [x] u", "- acme/widget#99999: no such pull request"]);
  });
});

describe("8. the other worktrees of a touched repository", () => {
  it("cost a git call only when a subagent named them or their git folder records work since the conversation began; the rest are counted", async () => {
    const dir = tempDir("acp-worktrees-");
    const old = { GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z" };
    const git = (cwd: string, env: Record<string, string>, ...args: string[]): void => {
      execFileSync("git", ["-C", cwd, "-c", "commit.gpgsign=false", ...args], { stdio: "ignore",
        env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...env } });
    };
    const main = join(dir, "main");
    mkdirSync(main);
    git(main, old, "init", "-q", "-b", "dev");
    writeFileSync(join(main, "README.md"), "one\n");
    git(main, old, "add", "-A");
    git(main, old, "commit", "-q", "-m", "one");
    const add = (name: string): string => {
      git(main, old, "worktree", "add", "-q", "-b", name, join(dir, name), "dev");
      const at = realpathSync(join(dir, name));
      writeFileSync(join(at, "half.ts"), "half done\n");
      // Written long before the conversation began, as other sessions' worktrees are.
      utimesSync(join(main, ".git", "worktrees", name, "HEAD"), new Date("2026-12-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z"));
      return at;
    };
    const others = add("others");
    const subagents = add("subagents");
    const committed = add("committed");
    // Committed in now, after the conversation began; a git status anywhere rewrites the index of all three.
    writeFileSync(join(committed, "lexer.ts"), "done\n");
    git(committed, {}, "add", "lexer.ts");
    git(committed, {}, "commit", "-q", "-m", "lexer");
    utimesSync(join(main, ".git", "worktrees", "committed", "HEAD"), new Date("2026-12-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z"));
    const transcript = join(dir, `${OLD}.jsonl`);
    const begin = Date.now() - 60 * 60_000;
    writeFileSync(transcript, transcriptLines([tool(at(begin, 0), "t1", "Bash", { command: `cd ${main} && git status` }, main), said(at(begin, 1), "ok")]));
    mkdirSync(join(dir, OLD, "subagents"), { recursive: true });
    writeFileSync(join(dir, OLD, "subagents", "agent-a1.jsonl"), transcriptLines([tool(at(begin, 2), "s1", "Bash", { command: `git -C ${subagents} status` }, main)]));
    const status: string[] = [];
    const built = await buildHandover({
      projectId: "p", oldConversation: OLD, newConversation: NEW, transcript, handoff: { missing: "none" }, oldSocket: null, oldPid: 1, oldTmux: null,
      folder: join(dir, "h"), scratchpad: null, ledger: () => ({ items: [], steps: [] }), now: new Date().toISOString(), since: null,
      run: (bin, args, options = {}) => {
        if (bin === "gh") return { status: 1, stdout: "", stderr: "offline" };
        if (args.includes("status")) status.push(args[args.indexOf("-C") + 1]!);
        const answer = spawnSync(bin, [...args], { encoding: "utf8", cwd: options.cwd, timeout: options.timeoutMs ?? 30_000 });
        return { status: answer.status, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
      },
    }, "/home/none");
    expect(status.sort()).toEqual([committed, realpathSync(main), subagents].sort());
    const gitFile = readFileSync(join(dir, "h", "handover-git.md"), "utf8");
    expect(gitFile).toContain(`- ${subagents}: on subagents; 1 uncommitted or untracked file(s), 1 commit(s) on no remote`);
    expect(gitFile).toContain(`- ${committed}: on committed; 1 uncommitted or untracked file(s), 2 commit(s) on no remote`);
    expect(gitFile).not.toContain(`- ${others}:`);
    expect(gitFile).toContain("- and 1 other worktree(s) of these repositories, not looked at");
    expect(built.document).not.toContain(others);
  });
});
