import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it } from "vitest";

import { asksTheCeo, closeAnsweredCtoQuestions, recordCtoQuestion, remindUnansweredCtoQuestions } from "../../src/buzz/cto-question-reminders.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { bindCeo, makeHarness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * A CTO's question or ruling request to the CEO that stays unanswered comes back to the CEO by itself: once an hour after
 * it was asked, then every three hours while it is open, every open one of a project in one notice, and never after an
 * answer or an acknowledgement in its thread. A question only guessed from a post's text closes on any later post of the CEO
 * in its room.
 */

const ROOM = "11111111-1111-4111-8111-111111111111";
const OTHER_ROOM = "22222222-2222-4222-8222-222222222222";
const ROLE = "PRIMARY_CTO:demo";
const cto = generateSecretKey();
const ctoPub = getPublicKey(cto);
const ceo = generateSecretKey();
const ceoPub = getPublicKey(ceo);
const HOUR = 60 * 60 * 1000;

const setup = () => {
  const h = makeHarness();
  bindCeo(h);
  const now = (): number => Math.floor(Date.parse(h.clock.nowIso()) / 1000);
  const ask = (text: string, tags: string[][] = [["acp-kind", "question"]]) => {
    const post = finalizeEvent({ kind: 9, created_at: now(), tags: [["h", ROOM], ["p", ceoPub], ...tags], content: text }, cto);
    recordCtoQuestion(h.cp, ROLE, post, ceoPub);
    return post;
  };
  /** A post of the CEO's that the daemon's subscriber hears in a room. */
  const ceoPost = (tags: string[][], text = "yes", room = ROOM) => {
    const post = finalizeEvent({ kind: 9, created_at: now(), tags: [["h", room], ...tags], content: text }, ceo);
    closeAnsweredCtoQuestions(h.cp, post, ceoPub);
    return post;
  };
  const answer = (questionId: string, text = "yes") => ceoPost([["e", questionId, "", "reply"], ["p", ctoPub]], text);
  const reminders = () => h.cp.db.all<{ payload_json: string }>(
    `SELECT payload_json FROM outbox WHERE kind = 'CEO_NOTIFICATION' AND json_extract(payload_json, '$.source') = 'UNANSWERED_CTO_QUESTIONS' ORDER BY rowid`,
  ).map((row) => JSON.parse(row.payload_json) as { questions: { eventId: string; text: string }[] });
  return { h, ask, ceoPost, answer, reminders };
};

describe("an unanswered CTO question comes back to the CEO", () => {
  it("once after an hour, then every three hours, all open ones of the project in one notice, never after an answer", () => {
    const { h, ask, answer, reminders } = setup();
    try {
      const first = ask("Merge PR 12 or wait for the review?");
      ask("This is information only.", [["acp-kind", "report"]]);
      h.clock.advance(30 * 60 * 1000);
      const second = ask("Which bucket for the backups?", [["acp-kind", "ruling_request"]]);
      expect(remindUnansweredCtoQuestions(h.cp)).toEqual([]);

      h.clock.advance(31 * 60 * 1000); // the first is an hour old, the second half an hour
      expect(remindUnansweredCtoQuestions(h.cp)).toHaveLength(1);
      expect(reminders()[0]!.questions.map((q) => q.eventId)).toEqual([first.id]);
      expect(reminders()[0]!.questions[0]!.text).toBe("Merge PR 12 or wait for the review?");
      expect(remindUnansweredCtoQuestions(h.cp)).toEqual([]);

      h.clock.advance(31 * 60 * 1000); // the second is an hour old: due on its own
      expect(remindUnansweredCtoQuestions(h.cp)).toHaveLength(1);
      expect(reminders()[1]!.questions.map((q) => q.eventId).sort()).toEqual([first.id, second.id].sort());

      h.clock.advance(2 * HOUR);
      expect(remindUnansweredCtoQuestions(h.cp)).toEqual([]);
      answer(first.id);
      h.clock.advance(HOUR + 60_000); // three hours since the last notice
      expect(remindUnansweredCtoQuestions(h.cp)).toHaveLength(1);
      expect(reminders()[2]!.questions.map((q) => q.eventId)).toEqual([second.id]);

      answer(second.id, "✅");
      h.clock.advance(10 * HOUR);
      expect(remindUnansweredCtoQuestions(h.cp)).toEqual([]);
      expect(reminders()).toHaveLength(3);
      expect(h.cp.db.all(`SELECT event_id FROM cto_questions WHERE closed_at IS NULL`)).toEqual([]);
    } finally { h.cp.close(); }
  });

  it("closes a question for good, so a pass reads only open ones, through their index, and never the audit log", () => {
    const { h, ask, answer } = setup();
    try {
      const asked = ask("Ship it?");
      answer(asked.id);
      expect(h.cp.db.get(`SELECT closed_by FROM cto_questions WHERE event_id = ?`, [asked.id])).toEqual({ closed_by: expect.any(String) });
      const plans = [
        `SELECT * FROM cto_questions WHERE closed_at IS NULL ORDER BY asked_at, event_id`,
        `SELECT * FROM cto_questions WHERE closed_at IS NULL AND room = '${ROOM}'`,
      ].map((sql) => h.cp.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).map((row) => row.detail).join(" | "));
      for (const plan of plans) expect(plan).toMatch(/cto_questions_open/u);
    } finally { h.cp.close(); }
  });

  it("an answer the daemon kept before it saw the question closes the question as it is recorded", () => {
    const { h, reminders } = setup();
    try {
      const post = finalizeEvent({ kind: 9, created_at: 1_000, tags: [["h", ROOM], ["p", ceoPub], ["acp-kind", "question"]], content: "Now?" }, cto);
      const reply = finalizeEvent({ kind: 9, created_at: 1_001, tags: [["h", ROOM], ["e", post.id, "", "reply"], ["p", ctoPub]], content: "yes" }, ceo);
      h.cp.db.run(`INSERT INTO buzz_events (event_id, payload_json) VALUES (?, ?)`, [reply.id, JSON.stringify(reply)]);
      recordCtoQuestion(h.cp, ROLE, post, ceoPub);
      h.clock.advance(10 * HOUR);
      expect(remindUnansweredCtoQuestions(h.cp)).toEqual([]);
      expect(reminders()).toEqual([]);
    } finally { h.cp.close(); }
  });
});

describe("a question guessed from a post outside the reply tool", () => {
  it("is one that names the CEO and asks outside any link; a report, an unnamed CEO or a link's ? is not", () => {
    const post = (content: string, tags: string[][]) =>
      finalizeEvent({ kind: 9, created_at: 1, tags: [["h", ROOM], ...tags], content }, cto);
    expect(asksTheCeo(post("Can I restart the relay?", [["p", ceoPub]]), ceoPub)).toEqual({ kind: "question", guessed: true });
    expect(asksTheCeo(post("Done, see https://example.test/pr?id=3", [["p", ceoPub]]), ceoPub)).toBeNull();
    expect(asksTheCeo(post("Restart now?", []), ceoPub)).toBeNull();
    expect(asksTheCeo(post("Restart now?", [["p", ceoPub], ["acp-kind", "report"]]), ceoPub)).toBeNull();
    expect(asksTheCeo(post("Restarted.", [["p", ceoPub], ["acp-kind", "question"]]), ceoPub)).toEqual({ kind: "question", guessed: false });
  });

  it("closes on any later post of the CEO in its room, while a question sent with its kind waits for one that names it", () => {
    const { h, ask, ceoPost, reminders } = setup();
    try {
      const guessed = ask("Can I restart the relay now?", []);
      const strict = ask("Which bucket for the backups?", [["acp-kind", "ruling_request"]]);
      ceoPost([["p", ctoPub]], "go ahead", OTHER_ROOM); // another room closes nothing
      h.clock.advance(5_000);
      ceoPost([], "Yes, restart it."); // a new top-level message of the CEO's in the room
      h.clock.advance(HOUR + 1_000);
      remindUnansweredCtoQuestions(h.cp);
      expect(reminders().map((r) => r.questions.map((q) => q.eventId))).toEqual([[strict.id]]);
      expect(h.cp.db.get(`SELECT closed_at FROM cto_questions WHERE event_id = ?`, [guessed.id])).toEqual({ closed_at: expect.any(String) });
    } finally { h.cp.close(); }
  });
});
