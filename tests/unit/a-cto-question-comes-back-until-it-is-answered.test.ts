import { afterAll, describe, expect, it } from "vitest";

import { MAX_REPLY_CHARACTERS } from "../../src/buzz/buzz-channel.ts";
import { closeAnsweredCtoQuestions, recordCtoQuestion, remindUnansweredCtoQuestions } from "../../src/buzz/cto-question-reminders.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { bindCeo, makeHarness, type Harness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * A CTO's question comes back to the CEO until it is answered, and not after: it is asked again before each send of its
 * reminder, only a reply in its thread (or the asker's own closing report) answers it, and a reminder of many questions is
 * split so that each part fits in one Buzz post.
 */

const ROOM = "room";
const CEO = "c".repeat(64);
const CTO = "d".repeat(64);
const idOf = (n: number): string => n.toString(16).padStart(64, "0");

const setup = (): Harness => {
  const h = makeHarness();
  h.cp.db.run(`UPDATE sessions SET buzz_address = 'ceo-room', buzz_actor_id = ? WHERE session_id = ?`, [CEO, bindCeo(h)]);
  return h;
};

const nowSeconds = (h: Harness): number => Math.floor(Date.parse(h.clock.nowIso()) / 1000);

const ask = (h: Harness, n: number, content = "Ship?"): string => {
  recordCtoQuestion(h.cp, "PRIMARY_CTO:demo", {
    id: idOf(n), pubkey: CTO, created_at: nowSeconds(h), tags: [["h", ROOM], ["p", CEO], ["acp-kind", "question"]], content,
  }, CEO);
  return idOf(n);
};

/** A post of the CEO in the question's room with these `e` tags. */
const ceoPost = (h: Harness, n: number, eTags: string[][]) => ({
  id: idOf(1000 + n), pubkey: CEO, created_at: nowSeconds(h), tags: [["h", ROOM], ...eTags], content: "about that",
});

const open = (h: Harness): string[] =>
  h.cp.db.all<{ event_id: string }>(`SELECT event_id FROM cto_questions WHERE closed_at IS NULL ORDER BY event_id`).map((row) => row.event_id);

describe("a question answered while its reminder waits", () => {
  it("is not sent: the reminder is asked again before its send and withdrawn", async () => {
    const h = setup();
    try {
      const question = ask(h, 1);
      h.clock.advance(60 * 60_000);
      const [reminder] = remindUnansweredCtoQuestions(h.cp);
      closeAnsweredCtoQuestions(h.cp, ceoPost(h, 1, [["e", question, "", "reply"]]), CEO);
      await h.buzzAdapter.deliverPending();
      expect(h.buzz.sent).toEqual([]);
      expect(h.cp.db.get<{ status: string }>(`SELECT status FROM outbox WHERE message_id = ?`, [reminder!])?.status).toBe("REJECTED");
    } finally { h.cp.close(); }
  });

  it("inside a bundle: the CEO is sent only the questions still open", async () => {
    const h = setup();
    try {
      const answered = ask(h, 1);
      const still = ask(h, 2);
      h.clock.advance(60 * 60_000);
      expect(remindUnansweredCtoQuestions(h.cp)).toHaveLength(1);
      closeAnsweredCtoQuestions(h.cp, ceoPost(h, 1, [["e", answered, "", "reply"]]), CEO);
      for (let pass = 0; pass < 3; pass += 1) await h.buzzAdapter.deliverPending();
      expect(h.buzz.sent).toHaveLength(1);
      expect(h.buzz.sent[0]!.content).toContain(still);
      expect(h.buzz.sent[0]!.content).not.toContain(answered);
    } finally { h.cp.close(); }
  });
});

describe("what answers a question", () => {
  it("a mention of it, or a lone root marker, does not; a reply to it, or in its thread, does", () => {
    const h = setup();
    try {
      const question = ask(h, 1);
      h.clock.advance(60 * 60_000);
      closeAnsweredCtoQuestions(h.cp, ceoPost(h, 1, [["e", question, "", "mention"]]), CEO);
      closeAnsweredCtoQuestions(h.cp, ceoPost(h, 2, [["e", question, "", "root"]]), CEO);
      closeAnsweredCtoQuestions(h.cp, ceoPost(h, 3, [["e", question]]), CEO);
      expect(open(h)).toEqual([question]);
      expect(remindUnansweredCtoQuestions(h.cp)).toHaveLength(1);

      closeAnsweredCtoQuestions(h.cp, ceoPost(h, 4, [["e", question, "", "reply"]]), CEO);
      expect(open(h)).toEqual([]);

      const deeper = ask(h, 2);
      closeAnsweredCtoQuestions(h.cp, ceoPost(h, 5, [["e", deeper, "", "root"], ["e", idOf(77), "", "reply"]]), CEO);
      expect(open(h)).toEqual([]);
    } finally { h.cp.close(); }
  });
});

describe("a reminder of many questions", () => {
  it("is split so that every post fits in what Buzz takes, and names every question", async () => {
    const h = setup();
    try {
      const asked = Array.from({ length: 30 }, (_, n) => ask(h, n + 1, `${"x".repeat(299)}?`));
      h.clock.advance(60 * 60_000);
      const queued = remindUnansweredCtoQuestions(h.cp);
      expect(queued.length).toBeGreaterThan(1);
      await h.buzzAdapter.deliverPending();
      expect(h.buzz.sent).toHaveLength(queued.length);
      for (const post of h.buzz.sent) expect(post.content.length).toBeLessThanOrEqual(MAX_REPLY_CHARACTERS);
      for (const id of asked) expect(h.buzz.sent.filter((post) => post.content.includes(id))).toHaveLength(1);
    } finally { h.cp.close(); }
  });
});

describe("a split reminder after one of its questions was answered", () => {
  it("says no count that is out of date, and how often each question was really sent before", async () => {
    const h = setup();
    try {
      const asked = Array.from({ length: 30 }, (_, n) => ask(h, n + 1, `${"x".repeat(299)}?`));
      h.clock.advance(60 * 60_000);
      expect(remindUnansweredCtoQuestions(h.cp).length).toBeGreaterThan(1);
      closeAnsweredCtoQuestions(h.cp, ceoPost(h, 1, [["e", asked[0]!, "", "reply"]]), CEO);
      for (let pass = 0; pass < 3; pass += 1) await h.buzzAdapter.deliverPending();
      const posts = h.buzz.sent.map((post) => post.content);
      for (const id of asked.slice(1)) expect(posts.filter((post) => post.includes(id))).toHaveLength(1);
      expect(posts.some((post) => post.includes(asked[0]!))).toBe(false);
      // Every number of questions a post names is the number it lists.
      for (const post of posts) {
        const listed = [...post.matchAll(/"eventId": "([0-9a-f]{64})"/g)].length;
        for (const named of post.matchAll(/(\d+) (?:of \d+ )?question\(s\)/g)) expect(Number(named[1])).toBe(listed);
        expect(post).not.toMatch(/of \d+ question\(s\)/);
      }
      const before = posts.flatMap((post) => [...post.matchAll(/"remindedBefore": (\d+)/g)].map((m) => Number(m[1])));
      expect(before).toHaveLength(29);
      expect(new Set(before)).toEqual(new Set([0]));
    } finally { h.cp.close(); }
  });
});
