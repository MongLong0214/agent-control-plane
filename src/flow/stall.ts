import { enqueueCeoNotice } from "../ceo/ceo-incident-notices.ts";
import type { Clock } from "../core/clock.ts";
import type { Db } from "../db/database.ts";
import { Role, roleKeyFor } from "../domain/types.ts";
import { buzzMessageEventId } from "../ingress/buzz-message.ts";
import { MessageKind } from "../outbox/envelope.ts";
import { leftOpenSql, type Outbox } from "../outbox/outbox.ts";
import { fold, shortTime } from "./board.ts";
import { MAX_BRIEF_CHARACTERS, renderStepBrief, renderStepEssentials, type StepBriefInput } from "./brief.ts";
import { OWNER_ROLE_KEY, type WorkLedger, type WorkStep } from "./ledger.ts";
import { queueCtoNotice } from "./cto-notice.ts";
import { currentHolder, type RoleHolder, type StepDelivery } from "./step-delivery.ts";
import type { SessionActivity } from "./session-activity.ts";

/**
 * Quiet steps (docs/prd/FLOW_ENGINE_PRD.md §9, §13.9), derived on every tick like delivery.
 *
 * A step's news is the latest of its start, a new head of its open pull request, the end of a `work run` on it, the end
 * of a `work wait` and a `work problem` written on it. A step with no news for `quietMinutes`, no `work wait` covering now
 * and no `work run` running is quiet, except a split. Its holder is asked once for that news (a wait's is the project's
 * CTO, or the CEO for a project that never had one); a holder in the middle of a turn only once the news is older than the
 * step's cap. A `work run` is news while its log grows, and hides its step only while it grew within the step's cap. Each
 * step is asked in a row of its own, so a row asks only about a step that still needs an answer: the outbox withdraws one
 * whose step closed or waits. A new holder is asked anew before anyone hears that it did not answer. Still no news
 * `quietMinutes` after the current holder was shown the question, the questions for this news not shown `capMinutes` after
 * the first of them was queued, whoever they went to, or at once when the holder's process is proven gone: the CEO is told.
 * A role nobody holds: the CEO is told after `quietMinutes`. Still no news for the step's cap after the CEO was told: the
 * owner hears it, once for each news (`tell_stuck`). The owner instead of the CEO when the CEO was the one asked, the item
 * is at `ceo`, or no CEO is bound.
 *
 * A problem is an answer: its words go to the CEO at once, one message each (to the owner for a step the CEO holds, or
 * with no CEO bound), and it is news for the question.
 *
 * What was asked and told is read back from the outbox (`work-ask:`, `work-ask-ceo:`, the step ids in `$.steps`;
 * `work-problem:<audit event>`) and the effects, so a restart asks nothing again; a row withdrawn before it was shown
 * counts as never sent.
 */

export interface StallSettings {
  quietMinutes: number;
  capMinutes: number;
}

export interface StallPass {
  /** Message ids of the questions queued. */
  asked: string[];
  /** Message ids of the notifications queued for the CEO. */
  ceo: string[];
  /** Steps told to the owner. */
  owner: string[];
}

const MINUTE = 60_000;
/** A cap is learned from this many finished steps of a node in a project. */
const CAP_SAMPLE = 10;
/** Request lengths tried, longest first, when the whole texts of several steps do not fit in one question. */
const REQUEST_CUTS = [3_000, 1_500, 800, 400, 200, 100];
/** Rows that never reached anyone: withdrawn, superseded or expired. */
const UNSENT = "('REJECTED','EXPIRED')";
const UNSENT_STATES: ReadonlySet<string> = new Set(["REJECTED", "EXPIRED"]);
const ASK = "work-ask:";
const ASK_CEO = "work-ask-ceo:";
const PROBLEM = "work-problem:";
/** A role that lost its holder less than this ago is changing hands, not abandoned. */
const SWITCH_MS = 10 * MINUTE;

const latest = (...times: (string | null | undefined)[]): number =>
  Math.max(...times.map((time) => (time ? Date.parse(time) : Number.NEGATIVE_INFINITY)).filter((ms) => Number.isFinite(ms)));

export const spent = (ms: number): string => {
  const minutes = Math.max(0, Math.floor(ms / MINUTE));
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
};

/** The upper end of a key prefix: every key that starts with `prefix` sorts below it. */
const after = (prefix: string): string => `${prefix.slice(0, -1)};`;

interface Quiet {
  step: WorkStep & { projectId: string };
  brief: StepBriefInput;
  roleKey: string;
  news: number;
  quietMs: number;
}

interface Asked {
  status: string;
  created_at: string;
  shown_at: string | null;
  generation: number;
  session: string;
}

/** Why the CEO or the owner is told of a quiet step. */
type Why = "quiet" | "unseen" | "dead" | "unheld" | "ceo";

interface Escalation extends Quiet {
  why: Why;
  asked: Asked | null;
}

/**
 * What the stall rule makes of one quiet step now: whether its current holder is to be asked, whether the CEO or the owner is
 * to be told, and whether someone has been, or is now to be, told that it is stuck (`stuck`, the reason): the board reads that.
 * Asking a new holder and telling that the earlier questions went unshown can both be due at once.
 */
interface Judgement {
  quiet: Quiet;
  ask: RoleHolder | null;
  tell: Escalation | null;
  stuck: Why | null;
}

/** Reads made once per pass, however many of one holder's steps are quiet. */
interface Look {
  activityOf(roleKey: string): SessionActivity;
  goneOf(roleKey: string): boolean;
}

/** What the stall rule reads of `work run`s (`WorkRuns`). */
interface Runs {
  running(step: string): boolean;
  lastEnd(step: string): string | null;
  /** When the log of a run of the step that still runs last grew. */
  lastOutput?(step: string): string | null;
}

/** The key prefix of the notice to a CTO whose item lost its pull request to another (`WORK_PR_TAKEN`). */
const TAKEN = "work-pr-taken:";
/** The key prefix of the notice to a CTO that was shown an owner's or CEO's message and left it open, with the message's id. */
const LEFT_OPEN = "buzz-left-open:";
/** How long a shown message may stay open before its CTO, its turn ended, is asked about it. */
const LEFT_OPEN_MS = 10 * MINUTE;
/** How much of the message the notice quotes. */
const QUOTE_CHARACTERS = 200;

/** A JSON object read from a column, or an empty one. */
const readJson = (text: string | null): Record<string, unknown> => {
  try {
    const value = text === null ? null : (JSON.parse(text) as unknown);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

export class StallWatch {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #outbox: Outbox;
  readonly #ledger: WorkLedger;
  readonly #delivery: Pick<StepDelivery, "briefOf">;
  readonly #settings: () => StallSettings;
  readonly #activity: (roleKey: string) => SessionActivity;
  readonly #runs: Runs | null;
  readonly #gone: (roleKey: string) => boolean;
  readonly #onProblem: (problem: string) => void;
  readonly #failed = new Map<string, string>();

  constructor({ db, clock, outbox, ledger, delivery, settings, activity, runs = null, gone = () => false, onProblem = (problem) => process.stderr.write(`work: ${problem}\n`) }: {
    db: Db;
    clock: Clock;
    outbox: Outbox;
    ledger: WorkLedger;
    delivery: Pick<StepDelivery, "briefOf">;
    settings: () => StallSettings;
    /** Whether the session holding a role is in the middle of a turn; `unknown` counts as idle. */
    activity: (roleKey: string) => SessionActivity;
    runs?: Runs | null;
    /** Whether the process of the session holding a role is proven gone (`roleProcessGone`). */
    gone?: (roleKey: string) => boolean;
    onProblem?: (problem: string) => void;
  }) {
    this.#gone = gone;
    this.#db = db;
    this.#clock = clock;
    this.#outbox = outbox;
    this.#ledger = ledger;
    this.#delivery = delivery;
    this.#settings = settings;
    this.#activity = activity;
    this.#runs = runs;
    this.#onProblem = onProblem;
  }

  /**
   * The cap of a node in a project, in minutes: `capMinutes` until the project has 10 finished steps of the node, then the
   * longest time 9 of 10 of them took, never less than `quietMinutes`.
   */
  capMinutes(projectId: string, node: string, settings = this.#settings()): number {
    const took = this.#db.all<{ minutes: number }>(
      `SELECT (julianday(s.ended_at) - julianday(s.started_at)) * 1440 AS minutes
         FROM work_steps s JOIN work_items i ON i.id = s.item_id
        WHERE i.project_id = ? AND s.node = ? AND s.ended_at IS NOT NULL AND COALESCE(s.outcome, '') NOT IN ('dropped','edited','moved')
        ORDER BY minutes`,
      [projectId, node],
    ).map((row) => row.minutes);
    if (took.length < CAP_SAMPLE) return settings.capMinutes;
    return Math.max(settings.quietMinutes, took[Math.ceil(took.length * 0.9) - 1]!);
  }

  pass(): StallPass {
    const settings = this.#settings();
    const now = this.#clock.now().getTime();
    const problems = this.tellProblems();
    const result: StallPass = { asked: [], ceo: [...problems.ceo], owner: [...problems.owner] };
    const ceoKey = roleKeyFor(Role.CEO);
    const ceo = currentHolder(this.#db, ceoKey);
    const toAsk = new Map<string, { holder: RoleHolder; roleKey: string; steps: Quiet[] }>();
    const toTell: Escalation[] = [];
    // One read of a holder's transcript, and one check of its process, per pass, however many of its steps are quiet.
    const activity = new Map<string, SessionActivity>();
    const activityOf = (roleKey: string): SessionActivity => {
      if (!activity.has(roleKey)) activity.set(roleKey, this.#activity(roleKey));
      return activity.get(roleKey)!;
    };
    const gone = new Map<string, boolean>();
    const goneOf = (roleKey: string): boolean => {
      if (!gone.has(roleKey)) gone.set(roleKey, this.#gone(roleKey));
      return gone.get(roleKey)!;
    };

    for (const step of this.#ledger.openSteps()) {
      try {
        const judged = this.#judge(step, now, settings, { activityOf, goneOf });
        if (judged?.ask) {
          const key = `${judged.quiet.roleKey}|${judged.ask.generation}|${judged.ask.sessionId}`;
          const batch = toAsk.get(key) ?? { holder: judged.ask, roleKey: judged.quiet.roleKey, steps: [] };
          batch.steps.push(judged.quiet);
          toAsk.set(key, batch);
        }
        if (judged?.tell) toTell.push(judged.tell);
        this.#failed.delete(step.id);
      } catch (error) {
        this.#once(step.id, `step ${step.id} could not be checked for news, which is tried again on every tick: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    for (const batch of toAsk.values()) result.asked.push(...this.#ask(batch.roleKey, batch.holder, batch.steps, now));

    const forCeo: Escalation[] = [];
    const ceoAway = ceo === null && this.#changingHands(ceoKey, now);
    for (const quiet of toTell) {
      // The owner when the CEO was the one asked or told, the item waits for the CEO, or there is no CEO to tell: once per
      // step, `tellStuck` records nothing the second time.
      if (ceoAway && quiet.why !== "ceo") continue;
      if (quiet.why === "ceo" || quiet.roleKey === ceoKey || quiet.step.node === "ceo" || ceo === null) {
        const told = this.#ledger.tellStuck(quiet.step.id, {
          item: `w${quiet.step.itemId}`,
          step: quiet.step.id,
          title: quiet.brief.item.title,
          holder: quiet.roleKey,
          minutes: Math.floor(quiet.quietMs / MINUTE),
          news: new Date(quiet.news).toISOString(),
          why: quiet.why,
          ...(quiet.why === "ceo" ? { toldAt: quiet.asked!.created_at } : {}),
          ...(ceo === null && quiet.why !== "ceo" ? { noCeo: true } : {}),
        });
        if (told) result.owner.push(quiet.step.id);
      } else {
        forCeo.push(quiet);
      }
    }
    if (forCeo.length > 0 && ceo !== null) {
      const id = this.#tellCeo(ceo, forCeo, now);
      if (id !== null) result.ceo.push(id);
    }
    this.#askLeftOpen(now, activityOf);
    return result;
  }

  /**
   * An owner's or CEO's Buzz message a CTO left open (`leftOpenSql`), shown to it at least 10 minutes ago, while that CTO's turn
   * has ended (`idle`): the CTO is told once, by a `CTO_NOTICE` naming the message (`$.message`), which message it is and how to
   * close it. Nothing is closed here and the message is not sent again. The notice is shown only while it is still true
   * (`noticeStillNeeded`), and one not shown yet whose holder began a turn meanwhile is withdrawn and queued again once the
   * turn ends; one withdrawn before it was shown counts as never sent.
   */
  #askLeftOpen(now: number, activityOf: (roleKey: string) => SessionActivity): void {
    try {
      const inTurn = this.#db.all<{ message_id: string; role_key: string }>(
        "SELECT message_id, role_key FROM outbox WHERE idempotency_key >= ? AND idempotency_key < ? AND status = 'PENDING'",
        [LEFT_OPEN, after(LEFT_OPEN)],
      ).filter((row) => activityOf(row.role_key) === "running").map((row) => row.message_id);
      if (inTurn.length > 0) this.#outbox.withdrawNoticesInTurn(inTurn);
      this.#failed.delete("left-open");
    } catch (error) {
      this.#once("left-open", `notices about open messages could not be withdrawn from a turn, which is tried again on the next tick: ${error instanceof Error ? error.message : String(error)}`);
    }
    const rows = this.#db.all<{ message_id: string; kind: string; role_key: string; project: string; nonce: string; received_at: string; admitted: string | null }>(
      `SELECT o.message_id, o.kind, o.role_key, a.project_id AS project, i.nonce, i.received_at, i.payload_json AS admitted
         FROM assignments a
         JOIN outbox o ON o.role_key = a.role_key AND o.binding_generation = a.binding_generation AND o.status = 'SENT'
         JOIN inbound_messages i ON i.channel = json_extract(o.payload_json, '$.sourceChannel') AND i.nonce = json_extract(o.payload_json, '$.sourceNonce')
        WHERE a.role = 'PRIMARY_CTO' AND a.status = 'ACTIVE' AND a.project_id IS NOT NULL AND COALESCE(o.sent_at, o.created_at) <= ?
          AND ${leftOpenSql("o.message_id", "o.role_key", "o.binding_generation", "o.target_session_id")}
          AND NOT EXISTS (SELECT 1 FROM outbox n WHERE n.idempotency_key >= ? || o.message_id || ':' AND n.idempotency_key < ? || o.message_id || ';'
                            AND n.status NOT IN ${UNSENT})
        ORDER BY o.created_at, o.rowid`,
      [new Date(now - LEFT_OPEN_MS).toISOString(), LEFT_OPEN, LEFT_OPEN],
    );
    for (const row of rows) {
      try {
        if (activityOf(row.role_key) !== "idle") continue;
        const eventId = buzzMessageEventId(row.nonce);
        const admitted = readJson(row.admitted);
        const said = typeof admitted["text"] === "string" ? admitted["text"]
          : readJson(this.#db.get<{ payload_json: string }>("SELECT payload_json FROM buzz_events WHERE event_id = ?", [eventId])?.payload_json ?? null)["content"];
        const words = fold(typeof said === "string" ? said : "");
        const quote = words.length > QUOTE_CHARACTERS ? `${words.slice(0, QUOTE_CHARACTERS)}…` : words;
        const from = row.kind === MessageKind.OWNER_MESSAGE ? "소유자" : "CEO";
        const room = typeof admitted["conversation"] === "string" ? admitted["conversation"] : "?";
        const text = [
          `[buzz 열린 메시지] ${from}의 메시지를 보고 ${spent(now - Date.parse(row.received_at))}이 지났지만 reply도 acknowledge도 없어 아직 열려 있습니다.`,
          `- ${from}, ${shortTime(row.received_at)}, 방 ${room}, event_id ${eventId}`,
          `- 처음 ${QUOTE_CHARACTERS}자: ${quote === "" ? "(읽을 수 없음)" : quote}`,
          "요청한 일을 아직 하지 않았다면 하고 reply로 답하세요. 답이 필요 없는 메시지면 acknowledge로 닫으세요. 이 알림은 한 번만 갑니다.",
        ].join("\n");
        const count = this.#db.get<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE idempotency_key >= ? AND idempotency_key < ?",
          [`${LEFT_OPEN}${row.message_id}:`, `${LEFT_OPEN}${row.message_id};`])!.n;
        queueCtoNotice(this.#db, this.#outbox, row.project, () => `${LEFT_OPEN}${row.message_id}:${count}`, { text, message: row.message_id, event: eventId });
        this.#failed.delete(`left-open:${row.message_id}`);
      } catch (error) {
        this.#once(`left-open:${row.message_id}`, `the CTO could not be told of the open message ${row.message_id}, which is tried again on the next tick: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /**
   * The open steps the stall rule finds stuck now (`#judge`), with the news they have been quiet since: the CEO was told, or the
   * holder was asked and there has been no news a quiet interval after the question was shown (`quiet`), the questions were not
   * shown `capMinutes` after the first was queued (`unseen`), or nobody's live session holds the step's role (`gone`). Only reads.
   */
  stuck(): { step: string; item: number; projectId: string; why: "quiet" | "unseen" | "gone"; since: string }[] {
    const settings = this.#settings();
    const now = this.#clock.now().getTime();
    const activity = new Map<string, SessionActivity>();
    const gone = new Map<string, boolean>();
    const look: Look = {
      activityOf: (roleKey) => activity.get(roleKey) ?? activity.set(roleKey, this.#activity(roleKey)).get(roleKey)!,
      goneOf: (roleKey) => gone.get(roleKey) ?? gone.set(roleKey, this.#gone(roleKey)).get(roleKey)!,
    };
    const stuck: ReturnType<StallWatch["stuck"]> = [];
    for (const step of this.#ledger.openSteps()) {
      try {
        const judged = this.#judge(step, now, settings, look);
        if (!judged?.stuck) continue;
        const why = judged.stuck;
        stuck.push({
          step: step.id, item: step.itemId, projectId: step.projectId,
          why: why === "unheld" || why === "dead" ? "gone" : why === "unseen" ? "unseen" : "quiet",
          since: new Date(judged.quiet.news).toISOString(),
        });
      } catch {
        // What cannot be read is the pass's to report; the board shows it as not stuck.
      }
    }
    return stuck;
  }

  /** The stall rule for one open step, read by the pass that acts on it and by `stuck`, so the two never disagree. Only reads. */
  #judge(step: WorkStep & { projectId: string }, now: number, settings: StallSettings, look: Look): Judgement | null {
    const quietMs = settings.quietMinutes * MINUTE;
    const quiet = this.#quiet(step, now, quietMs, settings);
    if (quiet === null) return null;
    const escalation = (why: Why, asked: Asked | null): Escalation => ({ ...quiet, why, asked });
    const judged = (ask: RoleHolder | null, tell: Escalation | null, stuck: Why | null = tell?.why ?? null): Judgement => ({ quiet, ask, tell, stuck });
    // The CEO was told for this news: still none for the step's cap after that, and the owner hears it.
    const ceoTold = this.#asked(ASK_CEO, step.id, quiet.news);
    if (ceoTold !== null) {
      const due = now - Date.parse(ceoTold.created_at) >= this.capMinutes(step.projectId, step.node, settings) * MINUTE;
      return judged(null, due ? escalation("ceo", ceoTold) : null, "ceo");
    }
    const holder = currentHolder(this.#db, quiet.roleKey);
    // Nobody holds the role: nobody can answer a question, so the CEO is told of the step now it is quiet.
    if (holder === null) return this.#changingHands(quiet.roleKey, now) ? judged(null, null) : judged(null, escalation("unheld", null));
    // Every question for this news, withdrawn ones too, whoever it went to; the current holder's own counts for its answer.
    const asks = this.#asks(step.id, quiet.news);
    const mine = asks.filter((one) => !UNSENT_STATES.has(one.status) && one.generation === holder.generation && one.session === holder.sessionId).at(-1);
    // Not asked yet, or only an earlier holder was: the current one is asked before anyone hears it did not answer.
    const cap = this.capMinutes(step.projectId, step.node, settings) * MINUTE;
    const ask = mine === undefined && (quiet.quietMs >= cap || look.activityOf(quiet.roleKey) !== "running") ? holder : null;
    if (mine !== undefined && mine.shown_at !== null) return judged(null, now - Date.parse(mine.shown_at) >= quietMs ? escalation("quiet", mine) : null);
    // The questions since the last one shown went unshown: counted from the first of them, whoever held the role.
    const lastShown = asks.map((one) => one.shown_at !== null).lastIndexOf(true);
    const unseen = asks[lastShown + 1];
    // A process proven gone will never show the question: no reason to wait for the cap.
    if (mine !== undefined && look.goneOf(quiet.roleKey)) return judged(ask, escalation("dead", mine));
    if (unseen !== undefined && now - Date.parse(unseen.created_at) >= settings.capMinutes * MINUTE) return judged(ask, escalation("unseen", unseen));
    return judged(ask, null);
  }

  /**
   * Every problem written on an open step and not told yet goes out now, one message each: to the CEO, or to the owner
   * (`tell_problem`) for a step the CEO holds, an item at `ceo`, or with no CEO bound. Run on every pass and after every
   * write. Answers the CEO's message ids and the owner's steps.
   */
  tellProblems(): { ceo: string[]; owner: string[] } {
    this.#tellTakeovers();
    const told = { ceo: [] as string[], owner: [] as string[] };
    const rows = this.#db.all<{ event: number; step: string; text: string }>(
      `SELECT e.event_id AS event, json_extract(e.evidence_json, '$.step') AS step, json_extract(e.evidence_json, '$.problem') AS text
         FROM audit_events e
        WHERE e.kind = 'WORK_PROBLEM'
          AND EXISTS (SELECT 1 FROM work_steps s WHERE s.id = json_extract(e.evidence_json, '$.step') AND s.ended_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.idempotency_key = ? || e.event_id)
          AND NOT EXISTS (SELECT 1 FROM work_effects f, json_each(f.input_json, '$.events') j
                           WHERE f.kind = 'tell_problem' AND f.step_id = json_extract(e.evidence_json, '$.step') AND j.value = e.event_id)
        ORDER BY e.event_id`,
      [PROBLEM],
    );
    if (rows.length === 0) return told;
    const steps = new Map(this.#ledger.openSteps().map((step) => [step.id, step]));
    const ceoKey = roleKeyFor(Role.CEO);
    const ceo = currentHolder(this.#db, ceoKey);
    if (ceo === null && this.#changingHands(ceoKey, this.#clock.now().getTime())) return told;
    for (const row of rows) {
      try {
        const step = steps.get(row.step);
        const brief = step === undefined ? null : this.#delivery.briefOf(step);
        if (step === undefined || brief === null) continue;
        const roleKey = this.#roleOf(step, brief) ?? ceoKey;
        if (roleKey === ceoKey || step.node === "ceo" || ceo === null) {
          if (this.#ledger.tellProblem(step.id, { event: row.event, text: row.text }, {
            item: `w${step.itemId}`, step: step.id, title: brief.input.item.title, holder: roleKey, ...(ceo === null ? { noCeo: true } : {}),
          })) told.owner.push(step.id);
          continue;
        }
        const text = [
          `[work problem] ${step.id} "${brief.input.item.title}" (project ${brief.input.projectName}, node ${step.node}), held by ${roleKey}, says what does not work:`,
          row.text,
          `Ways to move it: agentctl work move ${step.id} <node> [--why "<one line>"]${brief.nodes.length > 0 ? ` (nodes: ${brief.nodes.join(", ")})` : ""}; ` +
            `agentctl work edit w${step.itemId} --request -; agentctl work drop w${step.itemId} --why "<one line>"; or answer its holder.`,
        ].join("\n");
        const queued = enqueueCeoNotice(this.#outbox, { roleKey: ceoKey, bindingGeneration: ceo.generation, sessionId: ceo.sessionId }, {
          idempotencyKey: `${PROBLEM}${row.event}`,
          runId: null,
          payload: { workStep: step.id, steps: [step.id], problem: row.event, item: `w${step.itemId}`, project: step.projectId, node: step.node, text },
        });
        if (queued.allowed) told.ceo.push(queued.value.messageId);
        else this.#once(`problem:${row.event}`, `the CEO could not be told of the problem on ${step.id}, which is tried again on the next tick: ${queued.message}`);
      } catch (error) {
        this.#once(`problem:${row.event}`, `the problem on ${row.step} could not be told, which is tried again on the next tick: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return told;
  }

  /**
   * An item whose pull request another item took over, kept because somebody had worked on it (`WORK_PR_TAKEN`): its project's
   * CTO is told once, while the item is open. Told means shown or on its way: a row withdrawn first is followed by another.
   */
  #tellTakeovers(): void {
    const taken = this.#db.all<{ event: number; item: string; by: string; pr: number; project: string | null }>(
      `SELECT e.event_id AS event, json_extract(e.evidence_json, '$.item') AS item, json_extract(e.evidence_json, '$.by') AS by,
              json_extract(e.evidence_json, '$.pr') AS pr, e.project_id AS project
         FROM audit_events e
        WHERE e.kind = 'WORK_PR_TAKEN'
          AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.idempotency_key >= ? || e.event_id || ':' AND o.idempotency_key < ? || e.event_id || ';'
                            AND o.status NOT IN ${UNSENT})
        ORDER BY e.event_id`,
      [TAKEN, TAKEN],
    );
    for (const row of taken) {
      const item = this.#ledger.get(row.item);
      if (item === null || item.state !== "open" || row.project === null) continue;
      const text = [
        `[work] ${row.item} "${item.title}" lost its PR #${row.pr}: ${row.by} took it over as its own result.`,
        `${row.item} was worked on, so it stays open${item.open ? ` at ${item.open.id} (${item.node})` : ""} with its request, its parts and what waits for it, and has no PR now.`,
        `Give it one with agentctl work done <step> <outcome> --set pr=<n>, move it with agentctl work move <step> <node>, or drop it with agentctl work drop ${row.item} --why "<one line>".`,
      ].join("\n");
      try {
        const count = this.#db.get<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE idempotency_key >= ? AND idempotency_key < ?", [`${TAKEN}${row.event}:`, `${TAKEN}${row.event};`])!.n;
        queueCtoNotice(this.#db, this.#outbox, item.projectId, (holder) => `${TAKEN}${row.event}:${holder.generation}:${holder.sessionId}:${count}`, { text, item: row.item });
      } catch (error) {
        this.#once(`taken:${row.event}`, `the CTO could not be told that ${row.item} lost its PR, which is tried again on the next tick: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** The step's news and how long it has been quiet, or null when it is not quiet now. */
  #quiet(step: WorkStep & { projectId: string }, now: number, quietMs: number, settings: StallSettings): Quiet | null {
    if (step.againAt !== null && Date.parse(step.againAt) > now) return null;
    // A run that keeps writing is at work: it hides its step while its log grew within the step's cap, and that is news.
    const output = this.#runs?.lastOutput?.(step.id) ?? null;
    if (this.#runs?.running(step.id) === true &&
      (output === null || now - Date.parse(output) < this.capMinutes(step.projectId, step.node, settings) * MINUTE)) return null;
    const news = latest(step.startedAt, this.#ledger.headSeenAt(step.itemId), this.#runs?.lastEnd(step.id), step.againAt, this.#problemAt(step.id), output);
    if (now - news < quietMs) return null;
    // The engine's own steps are quiet only while their effect keeps failing, and the question says why; an ask sent waits for
    // the owner, who answers when he can, so only its due time speaks up.
    const failing = this.#db.get<{ why: string | null }>(
      `SELECT json_extract(input_json, '$.failing') AS why FROM work_effects
        WHERE step_id = ? AND kind IN ('review','run','merge','ask_owner') AND state IN ('pending','started')`,
      [step.id],
    )?.why;
    if (failing === null || (failing === undefined && step.roleKey === OWNER_ROLE_KEY)) return null;
    const brief = this.#delivery.briefOf(step);
    if (brief === null || brief.kind === "split") return null;
    const roleKey = this.#roleOf(step, brief);
    if (roleKey === null) return null;
    const input = failing === undefined ? brief.input : { ...brief.input, problem: { text: `its ${step.node} keeps failing: ${failing}`, nodes: [] } };
    return { step, brief: input, roleKey, news, quietMs: now - news };
  }

  /** Who answers for a step: a task's holder; a wait, or any other node no session holds, its project's CTO, else the CEO. */
  #roleOf(step: WorkStep & { projectId: string }, brief: { roleKey: string | null; problem: boolean; kind: string | null }): string | null {
    if (brief.problem || brief.kind === "task") return brief.roleKey;
    const ctoKey = roleKeyFor(Role.PRIMARY_CTO, { projectId: step.projectId });
    return this.#db.get("SELECT 1 FROM assignments WHERE role_key = ? LIMIT 1", [ctoKey]) ? ctoKey : roleKeyFor(Role.CEO);
  }

  /** Whether a role without a holder lost it only just now, as in every switch, restart and deployment: the next one comes. */
  #changingHands(roleKey: string, now: number): boolean {
    const at = this.#db.get<{ at: string | null }>("SELECT MAX(revoked_at) AS at FROM assignments WHERE role_key = ?", [roleKey])?.at;
    return typeof at === "string" && now - Date.parse(at) < SWITCH_MS;
  }

  /** When the last problem was written on the step: an answer, so news. */
  #problemAt(step: string): string | null {
    return this.#db.get<{ at: string | null }>(
      "SELECT MAX(at) AS at FROM audit_events WHERE kind = 'WORK_PROBLEM' AND json_extract(evidence_json, '$.step') = ?",
      [step],
    )?.at ?? null;
  }

  /** Every question for a step queued at or after its news, withdrawn ones too, oldest first. */
  #asks(step: string, news: number): Asked[] {
    return this.#db.all<Asked>(
      `SELECT o.status, o.created_at, o.binding_generation AS generation, o.target_session_id AS session,
              CASE WHEN o.status IN ('SENT','ACKED') THEN COALESCE(o.acked_at, o.sent_at, o.created_at) END AS shown_at
         FROM outbox o
        WHERE o.idempotency_key >= ? AND o.idempotency_key < ? AND o.created_at >= ?
          AND json_valid(o.payload_json) AND EXISTS (SELECT 1 FROM json_each(o.payload_json, '$.steps') j WHERE j.value = ?)
        ORDER BY o.created_at, o.rowid`,
      [ASK, after(ASK), new Date(news).toISOString(), step],
    );
  }

  /** The latest row of `prefix` that names the step and was queued at or after its news, unless it never reached anyone. */
  #asked(prefix: string, step: string, news: number): Asked | null {
    return this.#db.get<Asked>(
      `SELECT o.status, o.created_at, o.binding_generation AS generation, o.target_session_id AS session,
              CASE WHEN o.status IN ('SENT','ACKED') THEN COALESCE(o.acked_at, o.sent_at, o.created_at) END AS shown_at
         FROM outbox o
        WHERE o.idempotency_key >= ? AND o.idempotency_key < ? AND o.created_at >= ? AND o.status NOT IN ${UNSENT}
          AND json_valid(o.payload_json) AND EXISTS (SELECT 1 FROM json_each(o.payload_json, '$.steps') j WHERE j.value = ?)
        ORDER BY o.created_at DESC, o.rowid DESC LIMIT 1`,
      [prefix, after(prefix), new Date(news).toISOString(), step],
    ) ?? null;
  }

  /**
   * The questions for one holder's quiet steps, a row for each, with the step's text again: the first may never have been
   * shown. A row of its own lets the outbox withdraw it when its step closes or waits, and holds the step's whole text within
   * 6,000 characters. The message ids queued.
   */
  #ask(roleKey: string, holder: RoleHolder, steps: Quiet[], now: number): string[] {
    const queued: string[] = [];
    for (const quiet of steps) {
      const step = quiet.step;
      const head = [
        `[work ask] No news on ${step.id} for ${spent(quiet.quietMs)}. Answer with one of:`,
        "- its result: agentctl work done <step> <outcome> (the lines below)",
        "- when to look again: agentctl work wait <step> --until <time> [--note \"<what it waits for>\"]",
        "- what does not work: agentctl work problem <step> \"<what does not work>\"",
        "The step's text follows again, in case it never reached you.",
      ].join("\n");
      let text = `${head}\n\n${renderStepBrief(quiet.brief)}`;
      for (const limit of REQUEST_CUTS) {
        if (text.length <= MAX_BRIEF_CHARACTERS) break;
        text = `${head}\n\n${renderStepEssentials(quiet.brief, limit)}`;
      }
      if (text.length > MAX_BRIEF_CHARACTERS) text = `${text.slice(0, MAX_BRIEF_CHARACTERS - 40)}\n… (cut; agentctl work show w${step.itemId} --full)`;
      const payload = { workStep: step.id, steps: [step.id], item: `w${step.itemId}`, project: step.projectId, node: step.node, text };
      const key = `${ASK}${holder.generation}:${holder.sessionId}:${new Date(now).toISOString()}:${step.id}`;
      try {
        const enqueued = roleKey === roleKeyFor(Role.CEO)
          ? enqueueCeoNotice(this.#outbox, { roleKey, bindingGeneration: holder.generation, sessionId: holder.sessionId }, { idempotencyKey: key, runId: null, payload })
          : this.#outbox.enqueue({
            idempotencyKey: key,
            roleKey,
            bindingGeneration: holder.generation,
            targetSessionId: holder.sessionId,
            runId: null,
            kind: MessageKind.WORK_STEP,
            payload,
          });
        if (enqueued.allowed) {
          this.#failed.delete(`ask:${roleKey}`);
          queued.push(enqueued.value.messageId);
        } else {
          this.#once(`ask:${roleKey}`, `a question about a quiet step could not be queued for ${roleKey}, which is tried again on the next tick: ${enqueued.message}`);
        }
      } catch (error) {
        this.#once(`ask:${roleKey}`, `a question about a quiet step could not be queued for ${roleKey}, which is tried again on the next tick: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return queued;
  }

  /** One notification to the CEO for the steps whose holders did not answer, cannot be shown the question, or are none. */
  #tellCeo(ceo: RoleHolder, steps: Escalation[], now: number): string | null {
    const ceoKey = roleKeyFor(Role.CEO);
    const lines = steps.map((quiet) => {
      const where = `${quiet.step.id} "${quiet.brief.item.title}" (project ${quiet.brief.projectName}, node ${quiet.step.node})`;
      const asked = quiet.asked;
      switch (quiet.why) {
        case "quiet":
          return `- ${where}, held by ${quiet.roleKey}: no news for ${spent(quiet.quietMs)}; asked ${spent(now - Date.parse(asked!.created_at))} ago and shown ${spent(now - Date.parse(asked!.shown_at!))} ago, no answer since.`;
        case "dead":
          return `- ${where}, held by ${quiet.roleKey}: no news for ${spent(quiet.quietMs)}; the process of the session that holds it is gone, so its question will not be shown.`;
        case "unheld":
          return `- ${where}: no news for ${spent(quiet.quietMs)}; nobody holds ${quiet.roleKey}, so nobody works on it.`;
        default:
          return `- ${where}, held by ${quiet.roleKey}: no news for ${spent(quiet.quietMs)}; the question about it was not shown ${spent(now - Date.parse(asked!.created_at))} after it was queued, so the session or its channel is probably dead.`;
      }
    });
    const text = [
      `[work stalled] ${steps.length === 1 ? "A step has" : `${steps.length} steps have`} had no news, and nobody answers for ${steps.length === 1 ? "it" : "them"}:`,
      ...lines,
      "See one with agentctl work show w<id>; move it with agentctl work move <step> <node> [--why \"<one line>\"]; bind a session to a role nobody holds.",
    ].join("\n");
    const ids = steps.map((quiet) => quiet.step.id);
    const first = steps[0]!.step;
    try {
      const queued = enqueueCeoNotice(this.#outbox, { roleKey: ceoKey, bindingGeneration: ceo.generation, sessionId: ceo.sessionId }, {
        idempotencyKey: `${ASK_CEO}${new Date(now).toISOString()}:${first.id}`,
        runId: null,
        payload: { workStep: first.id, steps: ids, item: `w${first.itemId}`, project: first.projectId, node: first.node, text },
      });
      if (queued.allowed) {
        this.#failed.delete("ceo");
        return queued.value.messageId;
      }
      this.#once("ceo", `the CEO could not be told of quiet steps, which is tried again on the next tick: ${queued.message}`);
    } catch (error) {
      this.#once("ceo", `the CEO could not be told of quiet steps, which is tried again on the next tick: ${error instanceof Error ? error.message : String(error)}`);
    }
    return null;
  }

  /** Reports a problem once for as long as it stays the same. */
  #once(key: string, problem: string): void {
    if (this.#failed.get(key) === problem) return;
    this.#failed.set(key, problem);
    try {
      this.#onProblem(problem);
    } catch {
      /* a report that cannot be written changes nothing */
    }
  }
}
