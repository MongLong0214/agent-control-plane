import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { runRecallCommand } from "../../src/cli/recall-command.ts";
import { ctoStartPrompt } from "../../src/cto/handover-resume.ts";
import { ANSWER_MAX } from "../../src/cto/recall.ts";
import { Db } from "../../src/db/database.ts";
import { at, channel, compaction, notification, notified, owner, result, said, tool, transcriptLines, type Entry } from "../helpers/claude-transcript.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * PRD §9.2 point 3: `agentctl cto recall` finds what the record says, in the present conversation, its predecessors and
 * all their subagents, says who said it, stays within 12,000 characters and never shows a password the owner typed. Real
 * files and a real database; no daemon and no token.
 */

const PROJECT = "proj";
const PRESENT = "11111111-1111-4111-8111-111111111111";
const OLDER = "22222222-2222-4222-8222-222222222222";
const PREDECESSOR = "33333333-3333-4333-8333-333333333333";
const AGENT = "a9f3c2b1d4e5f6a7b";
const ROOM = "c37e88d0-8576-48aa-a69c-9cbd54d47be2";
const BASE = Date.parse("2026-12-29T00:00:00Z");
const CWD = "/work/proj";

interface World { home: string; claude: string; folder: string; database: string }

const world = (): World => {
  const home = tempDir("acp-recall-");
  const claude = join(home, ".claude");
  const folder = join(claude, "projects", CWD.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(folder, { recursive: true });
  return { home, claude, folder, database: join(home, "state.sqlite") };
};

/** A transcript last written at `modified` minutes after BASE. */
const write = (path: string, entries: readonly Entry[], modified = 10_000): string => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, transcriptLines(entries));
  const when = new Date(BASE + modified * 60_000);
  utimesSync(path, when, when);
  return path;
};

const recall = async (w: World, args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string }> => {
  let out = "";
  const code = await runRecallCommand(args, {
    env: { HOME: w.home, CLAUDE_CONFIG_DIR: w.claude, CLAUDE_CODE_SESSION_ID: PRESENT, ACP_PROJECT_ID: PROJECT, TZ: "UTC", ...env },
    cwd: CWD,
    databasePath: w.database,
    write: (text) => { out += text; },
  });
  return { code, out };
};

/** The rows of an answer: id and who, in the order shown. */
const rows = (out: string): Array<{ id: string; who: string; text: string }> => [...out.matchAll(/^(\S+:\d+(?:\.\d+)?) \S+ \S+ (\w+): (.*)$/gm)]
  .map((m) => ({ id: m[1]!, who: m[2]!, text: m[3]! }));

const meta = (when: string, kind: string, text: string): Entry => ({ type: "user", timestamp: when, isMeta: true, origin: { kind }, message: { role: "user", content: text } });
const channelTag = (principal: string, messageId: string, eventId: string, text: string): string =>
  `<channel source="acp-buzz-channel" principal="${principal}" message_id="${messageId}" project="p" room="${ROOM}" event_id="${eventId}" reply_to_event_id="">\n${text}\n</channel>`;

describe("agentctl cto recall", () => {
  it("says who said each row: owner, CEO, ACP, other sessions, task notices, the CTO, tools and system text; its own calls are left out", async () => {
    const w = world();
    const t = (m: number): string => at(BASE, m);
    write(join(w.folder, `${PRESENT}.jsonl`), [
      // ACP's start prompt, word for word: typed in through the command line, and ACP's.
      owner(t(0), ctoStartPrompt("zebra")),
      owner(t(1), "the owner typed zebra one"),
      { type: "user", timestamp: t(2), message: { role: "user", content: [{ type: "text", text: "the owner typed zebra two" }] } },
      { type: "attachment", timestamp: t(3), attachment: { type: "queued_command", prompt: [{ type: "text", text: "queued zebra three" }], origin: { kind: "human" } } },
      owner(t(4), "queued zebra three"),
      channel(t(5), "ceo", "msg_ceo1", ROOM, "e1", "the CEO says zebra"),
      meta(t(5), "channel", channelTag("ceo", "msg_ceo1", "e1", "the CEO says zebra")),
      meta(t(6), "channel", channelTag("owner", "msg_own1", "e2", "the owner on Buzz: zebra")),
      meta(t(7), "channel", channelTag("acp", "msg_acp1", "e3", "ACP work: zebra")),
      meta(t(8), "peer", 'Another Claude session sent a message:\n<cross-session-message from="uds:/tmp/x.sock" from-name="Logic CTO" from-mode="bypass">\nzebra from a peer\n</cross-session-message>'),
      notified(t(9), notification("toolu_bg", "bg1", "completed", "zebra job done")),
      said(t(10), "the CTO answers zebra"),
      tool(t(11), "toolu_1", "Bash", { command: "echo zebra", description: "print it" }),
      result(t(11), "toolu_1", "zebra printed"),
      ...compaction(t(12)).map((entry) => (entry["isCompactSummary"] ? { ...entry, message: { role: "user", content: "This session is being continued. zebra summary" } } : entry)),
      { type: "user", timestamp: t(13), isMeta: true, message: { role: "user", content: "a timer prompt about zebra" } },
      tool(t(14), "toolu_r", "Bash", { command: "agentctl cto recall zebra", description: "search" }),
      result(t(14), "toolu_r", "recall zebra in proj: 12 hits"),
      { type: "api-request-blob", message: { content: [{ type: "text", text: "zebra copy of a request" }] } },
    ]);
    const { code, out } = await recall(w, ["zebra"]);
    expect(code).toBe(0);
    expect(out.length).toBeLessThanOrEqual(ANSWER_MAX);
    const found = rows(out);
    const who = (line: number): string | undefined => found.find((row) => row.id === `11111111:${line}`)?.who;
    expect(who(1)).toBe("system");
    expect(who(2)).toBe("owner");
    // Without an origin nothing tells the owner's words from text something else handed in.
    expect(who(3)).toBe("unsure");
    expect(who(4)).toBe("owner");
    expect(who(5)).toBeUndefined(); // the same message shown again
    expect(who(6)).toBe("ceo");
    expect(who(7)).toBeUndefined(); // the CEO message again, as shown
    expect(who(8)).toBe("owner");
    expect(who(9)).toBe("acp");
    expect(who(10)).toBe("peer");
    expect(who(11)).toBe("task");
    expect(who(12)).toBe("cto");
    expect(who(13)).toBe("tool");
    expect(who(14)).toBe("tool");
    expect(who(16)).toBe("system");
    expect(who(17)).toBe("system");
    expect(found.find((row) => row.id === "11111111:14")?.text).toContain("Bash result: zebra printed");
    expect(found.find((row) => row.id === "11111111:10")?.text).toContain("[from Logic CTO] zebra from a peer");
    expect(found.find((row) => row.id === "11111111:6")?.text).toContain("[msg_ceo1] the CEO says zebra");
    expect(found.map((row) => row.id)).not.toContain("11111111:18");
    expect(found.map((row) => row.id)).not.toContain("11111111:19");
    expect(found.map((row) => row.id)).not.toContain("11111111:20");
    expect(found).toHaveLength(14);
    // Newest first.
    expect(found[0]!.id).toBe("11111111:17");

    const narrowed = rows((await recall(w, ["zebra", "--who", "owner,ceo"])).out);
    expect(narrowed.map((row) => row.who).sort()).toEqual(["ceo", "owner", "owner", "owner"]);
  });

  it("finds a predecessor's subagent through cto_handovers and reads its row; the project's folder adds the conversations before any record", async () => {
    const w = world();
    const elsewhere = join(w.claude, "projects", "-work-old-checkout");
    const predecessor = write(join(elsewhere, `${PREDECESSOR}.jsonl`), [
      owner(at(BASE, 0), "start the migration"),
      tool(at(BASE, 1), "toolu_a", "Agent", { description: "migrate", prompt: "change the schema", run_in_background: true }),
    ], 3);
    write(join(elsewhere, PREDECESSOR, "subagents", `agent-${AGENT}.jsonl`), [
      { type: "user", timestamp: at(BASE, 1), isSidechain: true, message: { role: "user", content: "change the schema in place" } },
      { ...said(at(BASE, 2), "The migration needs v63 changed in place, no v64."), isSidechain: true },
    ], 4);
    write(join(w.folder, `${OLDER}.jsonl`), [said(at(BASE, -100), "an older conversation decided v63 changed in place too")], -99);
    write(join(w.folder, `${PRESENT}.jsonl`), [owner(at(BASE, 200), "what did we decide about the schema?")]);
    const db = new Db(w.database);
    db.run(`INSERT INTO cto_handovers (conversation, project_id, next_conversation, transcript, created_at) VALUES (?, ?, ?, ?, ?)`,
      [PREDECESSOR, PROJECT, PRESENT, predecessor, at(BASE, 150)]);
    db.close();

    const { out } = await recall(w, ['"v63 changed in place"']);
    const found = rows(out);
    expect(found.map((row) => [row.id, row.who])).toEqual([["33333333/a9f3c2b1:2", "subagent"], ["22222222:1", "cto"]]);
    const read = await recall(w, ["--read", "33333333/a9f3c2b1:2"]);
    expect(read.code).toBe(0);
    expect(read.out).toContain("» 33333333/a9f3c2b1:2");
    expect(read.out).toContain("The migration needs v63 changed in place, no v64.");
    expect(read.out).toContain("33333333/a9f3c2b1:1");
    expect(read.out).toMatch(/33333333\/a9f3c2b1:1 \S+ \S+ cto: change the schema in place/);

    // Another project asked for from this session: the present conversation is not searched as its.
    const other = await recall(w, ["schema", "--project", "other"]);
    expect(other.code).toBe(1);
    expect(other.out).toContain("no transcript of other was found");
  });

  it("keeps a row's id while its file grows, a last line still being written included", async () => {
    const w = world();
    const path = write(join(w.folder, `${PRESENT}.jsonl`), [owner(at(BASE, 0), "ship the fix"), said(at(BASE, 1), "the hotfix is merged as #42")]);
    const first = rows((await recall(w, ["hotfix"])).out);
    expect(first.map((row) => row.id)).toEqual(["11111111:2"]);
    appendFileSync(path, transcriptLines([said(at(BASE, 2), "unrelated"), said(at(BASE, 3), "a second hotfix is #43")]));
    appendFileSync(path, JSON.stringify(said(at(BASE, 4), "the third hotfix")).slice(0, 40));
    const second = rows((await recall(w, ["hotfix"])).out);
    expect(second.map((row) => row.id)).toEqual(["11111111:4", "11111111:2"]);
    appendFileSync(path, `${JSON.stringify(said(at(BASE, 4), "the third hotfix")).slice(40)}\n`);
    const third = rows((await recall(w, ["hotfix"])).out);
    expect(third.map((row) => row.id)).toEqual(["11111111:5", "11111111:4", "11111111:2"]);
    expect((await recall(w, ["--read", "11111111:2"])).out).toContain("» 11111111:2");
    expect((await recall(w, ["--read", "11111111:2"])).out).toContain("the hotfix is merged as #42");
  });

  it("stays within 12,000 characters, says how many hits it left out, and pages on to every older one", async () => {
    const w = world();
    const filler = "x".repeat(400);
    write(join(w.folder, `${PRESENT}.jsonl`), Array.from({ length: 600 }, (_one, i) => said(at(BASE, i), `step ${i} 배포 ${filler}`)));
    // Older conversations whose every row is older than any row shown: not read once the answer is full.
    for (let i = 0; i < 4; i += 1) {
      const id = `4444444${i}-4444-4444-8444-444444444444`;
      write(join(w.folder, `${id}.jsonl`), [said(at(BASE, -1000 - i), `old 배포 ${i}`)], -1000 - i);
    }
    const first = await recall(w, ["배포"]);
    expect(first.out.length).toBeLessThanOrEqual(ANSWER_MAX);
    const shown = rows(first.out);
    expect(shown.length).toBeGreaterThan(10);
    expect(shown.every((row) => row.text.length <= 302)).toBe(true);
    expect(first.out).toContain(`${600 - shown.length} more hits not shown`);
    expect(first.out).toMatch(/4 older transcripts \([\d.]+ MB\) not searched/);
    const seen = new Set<string>();
    let page = first.out;
    for (let turn = 0; turn < 100; turn += 1) {
      for (const row of rows(page)) {
        expect(seen.has(row.id)).toBe(false);
        seen.add(row.id);
      }
      const before = /--before (\S+)/.exec(page)?.[1];
      if (!before) break;
      page = (await recall(w, ["배포", "--before", before])).out;
      expect(page.length).toBeLessThanOrEqual(ANSWER_MAX);
    }
    expect(seen.size).toBe(604);
  });

  it("counts every hit of a very common word while keeping only the newest in memory", async () => {
    const w = world();
    write(join(w.folder, `${PRESENT}.jsonl`), Array.from({ length: 4500 }, (_one, i) => said(at(BASE, i), `merge ${i}`)));
    const first = await recall(w, ["merge"]);
    const shown = rows(first.out);
    expect(first.out).toContain(": 4500 hits in 1 of 1 transcripts searched");
    expect(shown[0]!.id).toBe("11111111:4500");
    expect(first.out).toContain(`${4500 - shown.length} more hits not shown`);
    const before = /--before (\S+)/.exec(first.out)![1]!;
    const next = rows((await recall(w, ["merge", "--before", before])).out);
    expect(next[0]!.id).toBe(`11111111:${4500 - shown.length}`);
  });

  it("matches Korean inside words, any case and width, and keeps quoted words together", async () => {
    const w = world();
    write(join(w.folder, `${PRESENT}.jsonl`), [
      said(at(BASE, 0), "어제 배포를 승인했습니다"),
      said(at(BASE, 1), "ＡＣＰ　모니터를 다시 띄웠습니다"),
      said(at(BASE, 2), `파일 ${"보고서".normalize("NFD")}.pdf 를 만들었습니다`),
      said(at(BASE, 3), "agentctl cto Recall is the command"),
      said(at(BASE, 4), "recall cto, the other order"),
    ]);
    const ids = async (...words: string[]): Promise<string[]> => rows((await recall(w, words)).out).map((row) => row.id).sort();
    expect(await ids("배포")).toEqual(["11111111:1"]);
    expect(await ids("배포", "승인")).toEqual(["11111111:1"]);
    expect(await ids('"배포 승인"')).toEqual([]);
    expect(await ids("acp 모니터")).toEqual(["11111111:2"]);
    expect(await ids("acp", "모니터")).toEqual(["11111111:2"]);
    expect(await ids("ＡＣＰ")).toEqual(["11111111:2"]);
    expect(await ids("보고서")).toEqual(["11111111:3"]);
    expect(await ids("RECALL")).toEqual(["11111111:4", "11111111:5"]);
    expect(await ids('"cto recall"')).toEqual(["11111111:4"]);
    expect(await ids("cto recall")).toEqual(["11111111:4"]);
  });

  it("masks a password the owner typed and every credential shape, in an answer and in a row read in full", async () => {
    const w = world();
    const token = `ghp_${"A1b2C3d4".repeat(4)}`;
    write(join(w.folder, `${PRESENT}.jsonl`), [
      owner(at(BASE, 0), "관리자 비밀번호는 4821야 알아서 해"),
      owner(at(BASE, 1), "the router password: hunter2"),
      said(at(BASE, 2), `the token ${token} was in the log`),
      owner(at(BASE, 3), "암호화는 그대로 두고 비밀번호 변경은 하지 마"),
      owner(at(BASE, 4), 'setup password: "sample word" and 비밀번호는 테스트값, 암호 시험용'),
    ]);
    const passwords = await recall(w, ["비밀번호"]);
    expect(passwords.out).not.toContain("4821");
    expect(passwords.out).toContain("비밀번호는 [masked] 알아서");
    // A word after a password word is masked whatever it is; a word that only starts like one is not.
    expect(passwords.out).toContain("암호화는 그대로 두고 비밀번호 [masked] 하지 마");
    // Quoted values and values in Korean, in an answer and in a row read in full.
    const quoted = await recall(w, ["setup"]);
    const quotedRead = await recall(w, ["--read", "11111111:5"]);
    for (const out of [quoted.out, quotedRead.out]) {
      expect(out).toContain('setup password: "[masked]" and 비밀번호는 [masked], 암호 [masked]');
      for (const secret of ["sample word", "테스트값", "시험용"]) expect(out).not.toContain(secret);
    }
    const english = await recall(w, ["password"]);
    expect(english.out).not.toContain("hunter2");
    expect(english.out).toContain("password: [masked]");
    const tokens = await recall(w, ["token"]);
    expect(tokens.out).not.toContain(token);
    expect(tokens.out).toContain("[redacted]");
    const read = await recall(w, ["--read", "11111111:2"]);
    expect(read.out).not.toContain("4821");
    expect(read.out).not.toContain("hunter2");
    expect(read.out).not.toContain(token);
    // What is typed as a search word is not repeated unmasked: not in the first line, the no-hit line or a refusal.
    const searched = await recall(w, [token]);
    expect(searched.out).not.toContain(token);
    expect(searched.out).toContain("[redacted]");
    const missing = await recall(w, ["ghp_abcdefghijklmnopqrstu", "zzz"]);
    expect(missing.out).not.toContain("ghp_abcdefghijklmnopqrstu");
    const refused = await recall(w, ["x", "--before", token]);
    expect(refused.code).toBe(2);
    expect(refused.out).not.toContain(token);
  });

  it("never searches a conversation ACP gives to another project, nor its subagents, though it shares the folder", async () => {
    const w = world();
    const theirs = "55555555-5555-4555-8555-555555555555";
    const mine = write(join(w.folder, `${PRESENT}.jsonl`), [said(at(BASE, 0), "design apricot")]);
    const other = write(join(w.folder, `${theirs}.jsonl`), [said(at(BASE, 1), "design plum")]);
    write(join(w.folder, theirs, "subagents", `agent-${AGENT}.jsonl`), [{ ...said(at(BASE, 2), "design cherry"), isSidechain: true }]);
    write(join(w.folder, `${OLDER}.jsonl`), [said(at(BASE, -5), "design fig, from before any record")]);
    const db = new Db(w.database);
    for (const [project, conversation, path] of [[PROJECT, PRESENT, mine], ["q", theirs, other]] as const) {
      db.run("INSERT INTO cto_handovers (conversation, project_id, next_conversation, transcript, created_at) VALUES (?, ?, ?, ?, ?)",
        [conversation, project, `aaaaaaaa${conversation.slice(8)}`, path, at(BASE, 10)]);
    }
    db.close();
    for (const args of [["design"], ["design", "--project", PROJECT]]) {
      const out = (await recall(w, args)).out;
      expect(rows(out).map((row) => row.text)).toEqual(["design apricot", "design fig, from before any record"]);
    }
    // The conversation no record gives to anyone counts for each project whose folder holds it.
    expect(rows((await recall(w, ["design", "--project", "q"])).out).map((row) => row.text)).toEqual(["design cherry", "design plum", "design fig, from before any record"]);
  });

  it("keeps an owner's order changed only in its middle, and drops only the same message shown again", async () => {
    const w = world();
    const order = (verdict: string): string => `${"context ".repeat(30)}verdict ${verdict}${" more".repeat(50)}`;
    write(join(w.folder, `${PRESENT}.jsonl`), [
      owner(at(BASE, 0), order("hold")),
      owner(at(BASE, 1), order("ship")),
      owner(at(BASE, 2), order("ship")),
    ]);
    const shown = rows((await recall(w, ["verdict", "--who", "owner"])).out);
    expect(shown.map((row) => row.id)).toEqual(["11111111:2", "11111111:1"]);
    expect(shown[0]!.text).toContain("verdict ship");
    expect(shown[1]!.text).toContain("verdict hold");
  });

  it("makes each message of an entry a row of its own, with its own sender, and keeps text beside a tool result", async () => {
    const w = world();
    write(join(w.folder, `${PRESENT}.jsonl`), [
      meta(at(BASE, 0), "channel", `${channelTag("ceo", "m1", "e1", "check the orchard status")}\n${channelTag("owner", "m2", "e2", "ship orchard")}`),
      { type: "user", timestamp: at(BASE, 1), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "done" }, { type: "text", text: "Please pause the deployment" }] } },
    ]);
    const orchard = rows((await recall(w, ["orchard"])).out);
    expect(orchard.map((row) => [row.id, row.who, row.text])).toEqual([["11111111:1.1", "owner", "[m2] ship orchard"], ["11111111:1.0", "ceo", "[m1] check the orchard status"]]);
    expect(rows((await recall(w, ["orchard", "--who", "owner"])).out).map((row) => row.text)).toEqual(["[m2] ship orchard"]);
    const beside = rows((await recall(w, ["deployment"])).out);
    expect(beside.map((row) => [row.id, row.text])).toEqual([["11111111:2.1", "Please pause the deployment"]]);
    expect((await recall(w, ["--read", "11111111:1.1"])).out).toMatch(/» 11111111:1\.1 \S+ \S+ owner:\n\[m2\] ship orchard/);
  });

  it("works with no database at all, from the present folder, and refuses what it cannot read", async () => {
    const w = world();
    write(join(w.folder, `${OLDER}.jsonl`), [said(at(BASE, 0), "the folder alone is searched")]);
    const { code, out } = await recall(w, ["folder alone"], { CLAUDE_CODE_SESSION_ID: "", ACP_PROJECT_ID: "" });
    expect(code).toBe(0);
    expect(rows(out).map((row) => row.id)).toEqual(["22222222:1"]);
    expect((await recall(w, [])).code).toBe(2);
    expect((await recall(w, ["x", "--who", "nobody"])).code).toBe(2);
    expect((await recall(w, ["--read", "nonsense"])).code).toBe(2);
    expect((await recall(w, ["--read", "99999999:1"])).code).toBe(1);
    expect((await recall(w, ["--read", "22222222:50"])).out).toContain("past the end");
  });
});

describe("agentctl cto recall when no row has every word", () => {
  const story = (w: World): void => {
    write(join(w.folder, `${PRESENT}.jsonl`), [
      said(at(BASE, 0), "배포 승인 받았고 롤백 계획도 적었다"),
      said(at(BASE, 1), "모니터 배포 승인 끝"),
      said(at(BASE, 2), "롤백 모니터 둘 다 확인"),
      said(at(BASE, 3), "배포만 했다"),
      owner(at(BASE, 4), "점심 뭐 먹지"),
    ]);
  };

  it("shows the rows with the most of the words, most first and then the newest, and says so first", async () => {
    const w = world();
    story(w);
    const four = await recall(w, ["배포", "승인", "롤백", "모니터"]);
    expect(four.out.split("\n")[0]).toContain("most words first, then newest");
    expect(four.out.split("\n")[0]).toContain("no row has all 4 words; these have 3 down to 2 (3 rows in 1 of 1 transcripts searched)");
    // The row with one common word of the four is no answer.
    expect(rows(four.out).map((row) => [row.id, row.text.slice(0, 5)])).toEqual([["11111111:2", "[3/4]"], ["11111111:1", "[3/4]"], ["11111111:3", "[2/4]"]]);
    const five = await recall(w, ["배포", "승인", "롤백", "모니터", "점심"]);
    expect(five.out.split("\n")[0]).toContain("no row has all 5 words; these have 3 (2 rows");
    expect(rows(five.out).map((row) => row.id)).toEqual(["11111111:2", "11111111:1"]);
  });

  it("needs both of two words, and every quoted phrase", async () => {
    const w = world();
    story(w);
    const two = await recall(w, ["배포", "점심"]);
    expect(rows(two.out)).toEqual([]);
    expect(two.out).toContain("holds all of 배포 점심: try fewer or other words.");
    const phrase = await recall(w, ['"배포 승인"', "롤백", "모니터"]);
    expect(phrase.out.split("\n")[0]).toContain("no row has all 3 words; these have 2");
    // Row 3 holds both words but not the phrase.
    expect(rows(phrase.out).map((row) => row.id)).toEqual(["11111111:2", "11111111:1"]);
    const none = await recall(w, ['"승인 롤백"', "점심", "모니터"]);
    expect(rows(none.out)).toEqual([]);
    expect(none.out).toContain("nor 2 of them");
  });

  it("shows only the rows with every word, newest first, when there are any", async () => {
    const w = world();
    story(w);
    const { out } = await recall(w, ["배포", "승인", "모니터"]);
    expect(out.split("\n")[0]).not.toContain("no row has all");
    expect(rows(out).map((row) => [row.id, row.text])).toEqual([["11111111:2", "모니터 배포 승인 끝"]]);
  });
});

describe("agentctl cto recall, as a reviewer read it", () => {
  /** The arguments of the next-page command an answer ends with, or null. */
  const nextPage = (out: string): string[] | null => /agentctl cto recall (?!--read)(.+)$/m.exec(out)?.[1]!.trim().split(/\s+/) ?? null;
  const pageThrough = async (w: World, first: string[]): Promise<string[]> => {
    const ids: string[] = [];
    let args: string[] | null = first;
    for (let turn = 0; args && turn < 20; turn += 1) {
      const out = (await recall(w, args)).out;
      ids.push(...rows(out).map((row) => row.id));
      args = nextPage(out);
    }
    return ids;
  };

  it("pages on through rows of the same time, and keeps `--` before a word that looks like an option", async () => {
    const w = world();
    const details = "details ".repeat(45);
    write(join(w.folder, `${PRESENT}.jsonl`), Array.from({ length: 50 }, (_one, i) => said(at(BASE, 0), `decision item ${i} ${details}`)));
    const same = await pageThrough(w, ["decision"]);
    expect(same).toHaveLength(50);
    expect(new Set(same).size).toBe(50);
    write(join(w.folder, `${PRESENT}.jsonl`), Array.from({ length: 50 }, (_one, i) => said(at(BASE, i), `--apply item ${i} ${details}`)));
    const option = await pageThrough(w, ["--", "--apply"]);
    expect(new Set(option).size).toBe(50);
  });

  it("decides by the rows' own times which files can hold newer rows, not by the file's time", async () => {
    const w = world();
    write(join(w.folder, `${PRESENT}.jsonl`), Array.from({ length: 50 }, (_one, i) => said(at(BASE, 0), `decision ${i} ${"details ".repeat(45)}`)), 3 * 24 * 60);
    // Restored with an old file time, it holds the newest row of all.
    write(join(w.folder, `${OLDER}.jsonl`), [said(at(BASE, 1), "decision final")], -24 * 60);
    expect(rows((await recall(w, ["decision"])).out)[0]).toMatchObject({ id: "22222222:1", text: "decision final" });
  });

  it("finds and reads the subagents of a conversation whose own transcript is gone", async () => {
    const w = world();
    write(join(w.folder, `${PRESENT}.jsonl`), [said(at(BASE, 10), "present")]);
    write(join(w.folder, OLDER, "subagents", `agent-${AGENT}.jsonl`), [{ ...said(at(BASE, 0), "migration finished"), isSidechain: true }]);
    const found = rows((await recall(w, ["migration", "--who", "subagent"])).out);
    expect(found.map((row) => row.id)).toEqual(["22222222/a9f3c2b1:1"]);
    expect((await recall(w, ["--read", "22222222/a9f3c2b1:1"])).out).toContain("migration finished");
  });

  it("reads a row with the other rows of its own line around it", async () => {
    const w = world();
    write(join(w.folder, `${PRESENT}.jsonl`), [{ type: "assistant", timestamp: at(BASE, 0), message: { role: "assistant", content: [
      { type: "text", text: "alpha" }, { type: "text", text: "middle" }, { type: "text", text: "omega" }] } }]);
    expect(rows((await recall(w, ["middle"])).out).map((row) => row.id)).toEqual(["11111111:1.1"]);
    const read = (await recall(w, ["--read", "11111111:1.1"])).out;
    expect(read).toMatch(/^11111111:1\.0 \S+ \S+ cto: alpha$/m);
    expect(read).toMatch(/^» 11111111:1\.1 /m);
    expect(read).toMatch(/^11111111:1\.2 \S+ \S+ cto: omega$/m);
  });

  it("leaves out recall's own calls only, not a command that names it", async () => {
    const w = world();
    write(join(w.folder, `${PRESENT}.jsonl`), [
      tool(at(BASE, 0), "toolu_1", "Bash", { command: "rg 'cto recall' README.md" }),
      result(at(BASE, 0), "toolu_1", "Found the handbook example"),
      tool(at(BASE, 1), "toolu_2", "Bash", { command: "agentctl cto recall handbook" }),
      result(at(BASE, 1), "toolu_2", "recall handbook: the handbook example quoted back"),
      tool(at(BASE, 2), "toolu_3", "Bash", { command: "cd /work && node dist/cli/agentctl.js cto recall handbook --who tool" }),
      result(at(BASE, 2), "toolu_3", "recall handbook: quoted back again"),
    ]);
    expect(rows((await recall(w, ["handbook", "--who", "tool"])).out).map((row) => [row.id, row.text])).toEqual([["11111111:2", "Bash result: Found the handbook example"]]);
  });

  it("finds text a raw line holds escaped, and a tool's name with the words of its result", async () => {
    const w = world();
    const lines = transcriptLines([
      tool(at(BASE, 0), "toolu_1", "Bash", { command: "pwd" }),
      result(at(BASE, 0), "toolu_1", "/work/orchid"),
      tool(at(BASE, 1), "toolu_2", "TaskStop", { task_id: "b5bk3eqb7" }),
      result(at(BASE, 1), "toolu_2", "the task has stopped"),
      said(at(BASE, 2), "배포 approved"),
    ]).replace("배포", "\\uBC30\\uD3EC");
    mkdirSync(w.folder, { recursive: true });
    writeFileSync(join(w.folder, `${PRESENT}.jsonl`), lines);
    expect(rows((await recall(w, ["배포"])).out).map((row) => row.text)).toEqual(["배포 approved"]);
    expect(rows((await recall(w, ["Bash", "orchid", "--who", "tool"])).out).map((row) => row.text)).toEqual(["Bash result: /work/orchid"]);
    expect(rows((await recall(w, ["TaskStop", "stopped"])).out).map((row) => row.text)).toEqual(["TaskStop result: the task has stopped"]);
  });

  it("never answers longer than 12,000 characters, however long the search text", async () => {
    const w = world();
    write(join(w.folder, `${PRESENT}.jsonl`), [said(at(BASE, 0), "a long phrase ".repeat(3))]);
    const phrase = "a long phrase ".repeat(470);
    const missing = await recall(w, [phrase]);
    expect(missing.out.length).toBeLessThanOrEqual(ANSWER_MAX);
    expect(missing.out).toContain(`… (${phrase.trim().length + 2} characters)`);
    const many = await recall(w, Array.from({ length: 900 }, (_one, i) => `word${i}`));
    expect(many.out.length).toBeLessThanOrEqual(ANSWER_MAX);
    const refused = await recall(w, ["x", "--before", "y".repeat(20_000)]);
    expect(refused.out.length).toBeLessThanOrEqual(ANSWER_MAX);
  });

  it("gives two conversations that share their first eight characters ids of their own, which read back the same", async () => {
    const w = world();
    const twin = "11111111-2222-4222-8222-222222222222";
    write(join(w.folder, `${PRESENT}.jsonl`), [said(at(BASE, 0), "decision amber"), said(at(BASE, 1), "after amber")]);
    write(join(w.folder, `${twin}.jsonl`), [said(at(BASE, 2), "decision blue"), said(at(BASE, 3), "after blue")]);
    const found = rows((await recall(w, ["decision"])).out);
    expect(found.map((row) => [row.id, row.text])).toEqual([[`${twin}:1`, "decision blue"], [`${PRESENT}:1`, "decision amber"]]);
    for (const [id, colour] of [[`${twin}:1`, "blue"], [`${PRESENT}:1`, "amber"]] as const) {
      const read = (await recall(w, ["--read", id])).out;
      expect(read).toContain(`» ${id} `);
      expect(read).toContain(`decision ${colour}`);
      expect(read).toContain(`later rows: agentctl cto recall --read ${id.replace(":1", ":2")}`);
    }
  });
});
