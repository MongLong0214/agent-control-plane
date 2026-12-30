import type { ControlPlane } from "../app/control-plane.ts";
import { CEO_NOTIFICATION_WITHDRAWN, enqueueCeoNotice, NotificationKind } from "../ceo/ceo-incident-notices.ts";
import type { Clock } from "../core/clock.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { newMessageId } from "../core/ids.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import { OUTBOX_LIFECYCLE, transition } from "../domain/lifecycles.ts";
import { Role, type RoleBinding, roleKeyFor } from "../domain/types.ts";
import { MessageKind, payloadDigestOf } from "../outbox/envelope.ts";
import type { Outbox, OutboxMessage } from "../outbox/outbox.ts";
import { CLOSES_TAG, MAX_REPLY_CHARACTERS, REPLY_KIND_TAG, replyParentOf, threadRootOf } from "./buzz-channel.ts";
import { renderEnvelope } from "./buzz-envelope.ts";

/**
 * A CTO's question or ruling request to the CEO that stays unanswered comes back to the CEO by itself: an hour after it was
 * asked, then every three hours while it is open, every open one of a project in one notice, split into as many as it
 * takes for each to fit in one Buzz post.
 *
 * Each question is a `cto_questions` row, written when the daemon sees the CTO's own post and closed for good when a later
 * post in its room answers it: a question asked with the reply tool's kind closes on a reply to it by Buzz's thread markers
 * (its `reply` marker names the question, or its thread's root is the question); a mention of it, or a lone `root` marker,
 * is no reply. One only guessed from its text closes on any later post of the CEO in that room, since the CEO often answers
 * in a new message. The CTO closes its own question with a report whose `acp-closes` tag names it (the channel tool's
 * `closes`). A pass reads only the open rows, through their partial index, and a reminder's row update commits with its
 * notice, so a restart neither forgets a question nor repeats a reminder. A reminder's questions are asked again right
 * before each send of it (`reaskCtoQuestionsBeforeSend`), so one answered while it waited is not sent.
 */
export const FIRST_REMINDER_MS = 60 * 60 * 1000;
export const NEXT_REMINDER_MS = 3 * 60 * 60 * 1000;
/** The relay replays 30 days of posts to a daemon that sees them for the first time: an older question is history, not a request. */
const HISTORY_MS = 24 * 60 * 60 * 1000;
const EXCERPT_CHARACTERS = 300;

interface SignedPost {
  readonly id: string;
  readonly pubkey: string;
  readonly created_at: number;
  readonly content: string;
  readonly tags: readonly (readonly string[])[];
}

const tagValue = (post: SignedPost, name: string): string | null => post.tags.find((tag) => tag[0] === name)?.[1] ?? null;
const roomOf = (post: SignedPost): string | null => {
  const rooms = post.tags.filter((tag) => tag[0] === "h");
  return rooms.length === 1 ? rooms[0]![1] ?? null : null;
};

/**
 * Whether a CTO's own post asks the CEO, and how sure that is: the reply tool's `question` or `ruling_request` is asked for
 * certain; a post outside it that names the CEO and has a question mark outside any link is a guess. A `report` asks nothing.
 */
export const asksTheCeo = (post: SignedPost, ceoIdentity: string | null): { kind: string; guessed: boolean } | null => {
  const kind = tagValue(post, REPLY_KIND_TAG);
  if (kind === "question" || kind === "ruling_request") return { kind, guessed: false };
  if (kind !== null || ceoIdentity === null || !post.tags.some((tag) => tag[0] === "p" && tag[1] === ceoIdentity)) return null;
  return post.content.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/giu, "").includes("?") ? { kind: "question", guessed: true } : null;
};

interface QuestionRow {
  event_id: string;
  role_key: string;
  room: string;
  kind: string;
  guessed: number;
  asked_at: number;
  text: string;
  asker: string;
  reminded_at: string | null;
  reminders: number;
}

/** Whether `post` is the asker's own report that closes the question by name. */
const closesOwn = (question: Pick<QuestionRow, "event_id" | "asker">, post: SignedPost): boolean =>
  post.pubkey === question.asker && tagValue(post, REPLY_KIND_TAG) === "report" &&
  post.tags.some((tag) => tag[0] === CLOSES_TAG && tag[1] === question.event_id);

/** Whether `post`, in the question's room, closes it: someone else's reply to it, or the asker's own report that names it. */
const closes = (question: Pick<QuestionRow, "event_id" | "guessed" | "asked_at" | "asker">, post: SignedPost, ceoIdentity: string | null): boolean =>
  closesOwn(question, post) || (post.pubkey !== question.asker && post.id !== question.event_id &&
  (replyParentOf(post) === question.event_id || threadRootOf(post) === question.event_id ||
    (question.guessed === 1 && ceoIdentity !== null && post.pubkey === ceoIdentity && post.created_at >= question.asked_at)));

const close = (cp: ControlPlane, eventId: string, by: string): void => {
  cp.db.run(`UPDATE cto_questions SET closed_at = ?, closed_by = ? WHERE event_id = ? AND closed_at IS NULL`, [cp.clock.nowIso(), by, eventId]);
};

/**
 * Records a CTO's post that asks the CEO, once per event. An answer the daemon already holds closes it at once: after a
 * restart the relay may replay the answer before the question.
 */
export const recordCtoQuestion = (cp: ControlPlane, roleKey: string, post: SignedPost, ceoIdentity: string | null): void => {
  // The CTO's own posts reach the daemon here only: a report that closes questions closes them here too.
  if (post.tags.some((tag) => tag[0] === CLOSES_TAG)) closeAnsweredCtoQuestions(cp, post, ceoIdentity);
  const asked = asksTheCeo(post, ceoIdentity);
  const room = roomOf(post);
  if (asked === null || room === null || !roleKey.startsWith("PRIMARY_CTO:")) return;
  if (post.created_at * 1000 < Date.parse(cp.clock.nowIso()) - HISTORY_MS) return;
  cp.db.tx(() => {
    const created = cp.db.run(
      `INSERT INTO cto_questions (event_id, role_key, room, kind, guessed, asked_at, text, asker) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (event_id) DO NOTHING`,
      [post.id, roleKey, room, asked.kind, asked.guessed ? 1 : 0, post.created_at, post.content.slice(0, EXCERPT_CHARACTERS), post.pubkey],
    ).changes;
    if (created === 0) return;
    // Once per question: the admitted posts that name it, and for a guess the CEO's, are looked for among the kept events.
    const named = cp.db.all<{ payload_json: string }>(
      `SELECT payload_json FROM buzz_events WHERE instr(payload_json, ?) > 0${asked.guessed && ceoIdentity !== null ? " OR instr(payload_json, ?) > 0" : ""}`,
      [post.id, ...(asked.guessed && ceoIdentity !== null ? [`"pubkey":"${ceoIdentity}"`] : [])],
    );
    const question = { event_id: post.id, guessed: asked.guessed ? 1 : 0, asked_at: post.created_at, asker: post.pubkey };
    for (const row of named) {
      const earlier = JSON.parse(row.payload_json) as SignedPost;
      if (roomOf(earlier) === room && closes(question, earlier, ceoIdentity)) return close(cp, post.id, earlier.id);
    }
  });
};

/** Closes every open question in the post's room that the post answers. Reads only the room's open questions. */
export const closeAnsweredCtoQuestions = (cp: ControlPlane, post: SignedPost, ceoIdentity: string | null): void => {
  const room = roomOf(post);
  if (room === null) return;
  const open = cp.db.all<QuestionRow>(`SELECT * FROM cto_questions WHERE closed_at IS NULL AND room = ?`, [room]);
  for (const question of open) if (closes(question, post, ceoIdentity)) close(cp, question.event_id, post.id);
};

const dueAt = (question: QuestionRow): number =>
  question.reminded_at === null ? question.asked_at * 1000 + FIRST_REMINDER_MS : Date.parse(question.reminded_at) + NEXT_REMINDER_MS;

/**
 * One pass: for each project with an open question that is due, one CEO notice naming every open question of that project
 * asked at least an hour ago. Needs a bound CEO; without one, the next pass asks again. Returns the notices queued.
 */
export const remindUnansweredCtoQuestions = (cp: ControlPlane): string[] => {
  const nowIso = cp.clock.nowIso();
  const now = Date.parse(nowIso);
  const byProject = new Map<string, QuestionRow[]>();
  for (const question of cp.db.all<QuestionRow>(`SELECT * FROM cto_questions WHERE closed_at IS NULL ORDER BY asked_at, event_id`)) {
    byProject.set(question.role_key, [...(byProject.get(question.role_key) ?? []), question]);
  }
  const ceo = cp.bindings.active(roleKeyFor(Role.CEO));
  const queued: string[] = [];
  for (const [roleKey, questions] of byProject) {
    const listed = questions.filter((question) => question.asked_at * 1000 + FIRST_REMINDER_MS <= now);
    if (!ceo || listed.length === 0 || !questions.some((question) => dueAt(question) <= now)) continue;
    const projectId = roleKey.slice("PRIMARY_CTO:".length);
    const name = cp.db.get<{ name: string | null }>(`SELECT name FROM projects WHERE project_id = ?`, [projectId])?.name ?? projectId;
    const messageIds = cp.db.tx((): string[] | null => {
      const enqueued = queueReminders(cp.outbox, ceo, `cto-questions:${projectId}:${nowIso}`, projectId, name, listed, nowIso);
      if (enqueued === null) return null;
      for (const question of listed) {
        cp.db.run(`UPDATE cto_questions SET reminded_at = ?, reminders = reminders + 1 WHERE event_id = ?`, [nowIso, question.event_id]);
      }
      return enqueued;
    });
    if (messageIds !== null) queued.push(...messageIds);
  }
  return queued;
};

const REMINDER_SOURCE = "UNANSWERED_CTO_QUESTIONS";

/**
 * One reminder notice. It names no number but its own questions': a total across the notices of a split reminder would be
 * out of date once one of them is answered, and only a notice's own questions are asked again before its send.
 */
const reminderPayload = (projectId: string, name: string, questions: readonly QuestionRow[], split: boolean) => ({
  notification: NotificationKind.TRUE_ESCALATION,
  source: REMINDER_SOURCE,
  projectId,
  project: name,
  questions: questions.map((question) => ({
    eventId: question.event_id, room: question.room, kind: question.kind,
    askedAt: new Date(question.asked_at * 1000).toISOString(), remindedBefore: question.reminders, text: question.text,
  })),
  whyItMatters: `${questions.length} question(s) of the ${name} CTO to the CEO are unanswered${split ? ", and more in another notice" : ""}. ` +
    "Answer each in its own thread in its room; a reply there (an acknowledgement too) closes it, and until then this " +
    "comes back every three hours.",
});

/**
 * Queues the reminder of `questions`, in as many notices as it takes for each post to fit in Buzz's limit: the whole post
 * measured as the adapter renders it (a notice with no run carries no line before its envelope). Inside the caller's
 * transaction. The message ids, or null when the outbox refused one.
 */
const queueReminders = (
  outbox: Pick<Outbox, "enqueue">,
  ceo: Pick<RoleBinding, "roleKey" | "bindingGeneration" | "sessionId">,
  key: string,
  projectId: string,
  name: string,
  questions: readonly QuestionRow[],
  nowIso: string,
): string[] | null => {
  const fits = (part: readonly QuestionRow[]): boolean => {
    const payload = reminderPayload(projectId, name, part, part.length < questions.length);
    return renderEnvelope({ roleKey: ceo.roleKey, bindingGeneration: ceo.bindingGeneration, targetSessionId: ceo.sessionId, runId: null,
      messageId: newMessageId(), payloadDigest: payloadDigestOf(payload), expiresAt: nowIso, kind: MessageKind.CEO_NOTIFICATION, payload,
    }).length <= MAX_REPLY_CHARACTERS;
  };
  const parts: QuestionRow[][] = [];
  for (const question of questions) {
    const last = parts.at(-1);
    if (last !== undefined && fits([...last, question])) last.push(question);
    else parts.push([question]);
  }
  const ids: string[] = [];
  for (const [index, part] of parts.entries()) {
    const enqueued = enqueueCeoNotice(outbox, ceo, { idempotencyKey: index === 0 ? key : `${key}:${index + 1}`, runId: null,
      payload: reminderPayload(projectId, name, part, parts.length > 1) });
    if (!enqueued.allowed) return null;
    ids.push(enqueued.value.messageId);
  }
  return ids;
};

/**
 * A reminder's questions, asked again right before a send of it. One answered meanwhile is not sent: a reminder whose every
 * question is answered is withdrawn, and one with some answered is withdrawn for a new one naming only those still open.
 * True when the message goes as it is (any other message too).
 */
export const reaskCtoQuestionsBeforeSend = (
  ports: { db: Db; outbox: Pick<Outbox, "enqueue">; audit: Pick<AuditLog, "record">; clock: Clock },
  message: OutboxMessage & { claimToken: string },
): boolean => {
  const payload = message.payload as { source?: unknown; projectId?: unknown; project?: unknown; questions?: unknown } | null;
  if (message.kind !== MessageKind.CEO_NOTIFICATION || payload?.source !== REMINDER_SOURCE || !Array.isArray(payload.questions)) return true;
  const listed = payload.questions.length;
  const open = ports.db.all<QuestionRow>(`SELECT * FROM cto_questions WHERE closed_at IS NULL
    AND event_id IN (SELECT json_extract(value, '$.eventId') FROM json_each(?)) ORDER BY asked_at, event_id`, [JSON.stringify(payload.questions)]);
  if (open.length === listed) return true;
  const nowIso = ports.clock.nowIso();
  ports.db.tx(() => {
    const withdrawn = transition(ports.db, OUTBOX_LIFECYCLE, {
      from: ["IN_FLIGHT"], to: "REJECTED",
      set: "reason_code = ?, claim_token = NULL, claimed_at = NULL, retry_eligible = 0, next_attempt_at = NULL",
      setParams: [ReasonCode.CEO_NOTIFICATION_COVERED], where: "message_id = ? AND claim_token = ?", params: [message.messageId, message.claimToken],
    });
    if (withdrawn !== 1) return;
    ports.audit.record({ kind: CEO_NOTIFICATION_WITHDRAWN, reasonCode: ReasonCode.CEO_NOTIFICATION_COVERED, roleKey: message.roleKey,
      sessionId: message.targetSessionId, evidence: { messageId: message.messageId, why: "its questions were answered before it was sent",
        stillOpen: open.map((question) => question.event_id) } });
    if (open.length === 0) return;
    const projectId = typeof payload.projectId === "string" ? payload.projectId : "";
    const name = typeof payload.project === "string" ? payload.project : projectId;
    const ceo = { roleKey: message.roleKey, bindingGeneration: message.bindingGeneration, sessionId: message.targetSessionId };
    // The new notice stands for this one, which was never sent: each question was sent before as often as this one says.
    const sentBefore = new Map((payload.questions as Array<{ eventId?: unknown; remindedBefore?: unknown }>)
      .map((question) => [question.eventId, question.remindedBefore] as const));
    const still = open.map((question) => {
      const before = sentBefore.get(question.event_id);
      return typeof before === "number" ? { ...question, reminders: before } : question;
    });
    if (queueReminders(ports.outbox, ceo, `${message.idempotencyKey}|open:${nowIso}`, projectId, name, still, nowIso) === null) {
      throw new Error("the reminder of the questions still open could not be queued");
    }
  });
  return false;
};
