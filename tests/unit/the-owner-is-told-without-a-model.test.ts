import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { OwnerNotices, hermesSend } from "../../src/flow/owner-notices.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { GREEN, HOUR, flowWorld, value, type FlowWorld } from "../helpers/flow-world.ts";

afterAll(cleanupTempDirs);

/**
 * Notices to the owner (PRD §9, §13.10; packet A5 §2): one `hermes send` each, started before and finished after, sent again
 * when found started, retried with a growing pause, `tell_late` once, and no model or Buzz message on the way.
 */

const EMOJI = /\p{Extended_Pictographic}/u;

const notices = (w: FlowWorld, send: (text: string) => string | null = () => null) => {
  const sent: string[] = [];
  const problems: string[] = [];
  const runner = new OwnerNotices({
    db: w.db, clock: w.clock, ledger: w.ledger, program: () => "/fake/hermes",
    send: async (_program, text) => {
      sent.push(text);
      return send(text);
    },
    onProblem: (problem) => problems.push(problem),
  });
  return { runner, sent, problems };
};

/** An item of p1 merged through ci and landing: done, with one tell_done waiting. */
const merged = async (w: FlowWorld, title = "로그인 버그") => {
  const item = value(w.ledger.add({ projectId: "p1", title, request: "고쳐 주세요" }));
  value(w.ledger.done(item.open!.id, "one"));
  w.pull(7, { headRefName: `feat/w${item.id}`, checks: GREEN });
  await w.pass();
  w.pull(7, { state: "MERGED" });
  await w.pass();
  return w.item(item.id);
};

describe("the notices", () => {
  it("say the item, its title and what happened first, what helps next, and the step last, in at most 900 characters", async () => {
    const w = await flowWorld();
    const done = await merged(w);
    expect(done.state).toBe("done");
    const { runner, sent } = notices(w);
    expect(await runner.run()).toBe(1);
    expect(sent[0]).toBe([`w${done.id} 로그인 버그 — 끝났습니다.`, "PR: https://github.com/acme/widget/pull/7", `w${done.id}.4`].join("\n"));

    const dropped = value(w.ledger.add({ projectId: "p1", title: "중복", request: "x" }));
    value(w.ledger.drop(dropped.id, "중복 요청"));
    const answered = value(w.ledger.add({ projectId: "p1", title: "질문", request: "?" }));
    value(w.ledger.done(answered.open!.id, "answered", { set: { answer: "네, 됩니다" } }));
    const late = value(w.ledger.add({ projectId: "p1", title: "긴 일", request: "y".repeat(5_000), dueAt: "2026-12-30T09:00:00+09:00" }));
    w.clock.advance(HOUR);
    expect(w.ledger.recordLate()).toEqual([late.id]);
    await runner.run();
    expect(sent.slice(1)).toEqual([
      `w${dropped.id} 중복 — 버렸습니다. 이유: 중복 요청\nw${dropped.id}.1`,
      `w${answered.id} 질문 — 끝났습니다.\n답: 네, 됩니다\nw${answered.id}.1`,
      expect.stringMatching(new RegExp(`^w${late.id} 긴 일 — 약속한 시각\\(\\d\\d-\\d\\d \\d\\d:\\d\\d\\)을 넘겼습니다\\. 지금 CTO의 결과를 기다립니다\\.\\nw${late.id}\\.1$`)),
    ]);
    for (const text of sent) {
      expect(text.length).toBeLessThanOrEqual(900);
      expect(text).not.toMatch(EMOJI);
    }
    // No model and no Buzz message: nothing in the outbox came from a notice.
    expect(w.db.all("SELECT 1 FROM outbox WHERE kind = 'CEO_NOTIFICATION'")).toEqual([]);
    expect(w.ledger.pendingEffects()).toEqual([]);
  });

  it("cuts a long one in the middle and keeps its first and last lines", async () => {
    const w = await flowWorld();
    const item = value(w.ledger.add({ projectId: "p1", title: "t", request: "r" }));
    value(w.ledger.drop(item.id, "이유 ".repeat(400)));
    const { runner, sent } = notices(w);
    await runner.run();
    expect(sent[0]!.length).toBeLessThanOrEqual(900);
    expect(sent[0]!.startsWith(`w${item.id} t — 버렸습니다.`)).toBe(true);
    expect(sent[0]!.endsWith(`\nw${item.id}.1`)).toBe(true);
  });
});

describe("sending", () => {
  it("sends again an effect found started after a restart, and finishes it", async () => {
    const w = await flowWorld();
    const done = await merged(w);
    const [effect] = w.ledger.pendingEffects();
    value(w.ledger.startEffect(effect!.id));
    // The daemon died here, between start and finish; a new runner over the same database sends it.
    const { runner, sent } = notices(w);
    expect(await runner.run()).toBe(1);
    expect(sent[0]).toContain(`w${done.id} 로그인 버그 — 끝났습니다.`);
    expect(w.db.all("SELECT state FROM work_effects WHERE kind LIKE 'tell_%'")).toEqual([{ state: "done" }]);
  });

  it("tries a failed send again after a pause that grows, and reports each reason once", async () => {
    const w = await flowWorld();
    await merged(w);
    let failing = true;
    const { runner, sent, problems } = notices(w, () => (failing ? "hermes send exited 1: no telegram" : null));
    await runner.run();
    await runner.run();
    expect(sent).toHaveLength(1);
    expect(w.db.all("SELECT state FROM work_effects WHERE kind LIKE 'tell_%'")).toEqual([{ state: "started" }]);
    w.clock.advance(30_000);
    await runner.run();
    expect(sent).toHaveLength(2);
    w.clock.advance(30_000);
    await runner.run();
    expect(sent).toHaveLength(2);
    w.clock.advance(30_000);
    failing = false;
    await runner.run();
    expect(sent).toHaveLength(3);
    expect(problems).toEqual(["a notice to the owner could not be sent and is tried again with a growing pause: hermes send exited 1: no telegram"]);
    expect(w.db.all("SELECT state FROM work_effects WHERE kind LIKE 'tell_%'")).toEqual([{ state: "done" }]);
  });

  it("writes tell_late once per item, and sends none for an item that ended first", async () => {
    const w = await flowWorld();
    const late = value(w.ledger.add({ projectId: "p1", title: "늦음", request: "x", dueAt: "2026-12-30T00:30:00Z" }));
    const ended = value(w.ledger.add({ projectId: "p1", title: "끝남", request: "x", dueAt: "2026-12-30T00:30:00Z" }));
    expect(w.ledger.recordLate()).toEqual([]);
    w.clock.advance(HOUR);
    expect(w.ledger.recordLate()).toEqual([late.id, ended.id]);
    expect(w.ledger.recordLate()).toEqual([]);
    // A move keeps the late notice; the item that ends before it goes out gets none.
    value(w.ledger.move(late.open!.id, "plan", "test"));
    value(w.ledger.done(ended.open!.id, "answered", { set: { answer: "done" } }));
    const { runner, sent } = notices(w);
    await runner.run();
    expect(sent.filter((text) => text.includes("약속한 시각"))).toEqual([expect.stringContaining(`w${late.id} 늦음`)]);
    expect(w.db.all("SELECT e.kind, e.state, s.item_id FROM work_effects e JOIN work_steps s ON s.id = e.step_id WHERE e.kind = 'tell_late' ORDER BY s.item_id"))
      .toEqual([{ kind: "tell_late", state: "done", item_id: late.id }, { kind: "tell_late", state: "cancelled", item_id: ended.id }]);
    w.clock.advance(HOUR);
    expect(w.ledger.recordLate()).toEqual([]);
  });

  it("runs hermes send --to telegram --quiet by execFile with the text on stdin, and says why when it cannot", async () => {
    const dir = tempDir("acp-hermes-");
    const program = join(dir, "hermes");
    const record = join(dir, "got");
    writeFileSync(program, `#!/bin/sh\nprintf '%s\\n' "$*" > ${JSON.stringify(record)}\ncat >> ${JSON.stringify(record)}\n[ "$FAIL" = 1 ] && { echo 'no such chat' >&2; exit 3; }\nexit 0\n`);
    chmodSync(program, 0o755);
    expect(await hermesSend(program, "w1 제목 — 끝났습니다.\nw1.4")).toBeNull();
    expect(readFileSync(record, "utf8")).toBe("send --to telegram --quiet\nw1 제목 — 끝났습니다.\nw1.4");
    process.env["FAIL"] = "1";
    try {
      expect(await hermesSend(program, "x")).toBe("hermes send exited 3: no such chat");
    } finally {
      delete process.env["FAIL"];
    }
    expect(await hermesSend(join(dir, "missing"), "x")).toBe(`${join(dir, "missing")} was not found`);
  });
});
