import { enqueueCeoNotice } from "../ceo/ceo-incident-notices.ts";
import type { Clock } from "../core/clock.ts";
import type { Db } from "../db/database.ts";
import { Role, roleKeyFor } from "../domain/types.ts";
import { MessageKind } from "../outbox/envelope.ts";
import type { Outbox } from "../outbox/outbox.ts";
import { MAX_BRIEF_CHARACTERS, renderStepBrief, renderStepEssentials, type StepBriefInput } from "./brief.ts";
import type { WorkLedger, WorkStep } from "./ledger.ts";
import { currentHolder, type RoleHolder, type StepDelivery } from "./step-delivery.ts";
import type { SessionActivity } from "./session-activity.ts";

/**
 * Quiet steps (docs/prd/FLOW_ENGINE_PRD.md §9, §13.9), derived on every tick like delivery.
 *
 * A step's news is the latest of its start, a new head of its open pull request, the end of a `work run` on it and the end
 * of a `work wait`. A step with no news for `quietMinutes`, no `work wait` covering now and no `work run` running is quiet,
 * except a split. Its holder is asked once for that news (a wait's is the project's CTO, or the CEO for a project that
 * never had one); a holder in the middle of a turn only once the news is older than the step's cap. Still no news
 * `quietMinutes` after the question was shown, or the question not shown `capMinutes` after it was queued: the CEO is told,
 * or the owner (`tell_stuck`) when the CEO was the one asked or the item is at `ceo`.
 *
 * What was asked and told is read back from the outbox (`work-ask:`, `work-ask-ceo:`, the step ids in `$.steps`) and the
 * effects, so a restart asks nothing again; a row withdrawn before it was shown counts as never sent.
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
const ASK = "work-ask:";
const ASK_CEO = "work-ask-ceo:";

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
}

export class StallWatch {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #outbox: Outbox;
  readonly #ledger: WorkLedger;
  readonly #delivery: Pick<StepDelivery, "briefOf">;
  readonly #settings: () => StallSettings;
  readonly #activity: (roleKey: string) => SessionActivity;
  readonly #runs: { running(step: string): boolean; lastEnd(step: string): string | null } | null;
  readonly #onProblem: (problem: string) => void;
  readonly #failed = new Map<string, string>();

  constructor({ db, clock, outbox, ledger, delivery, settings, activity, runs = null, onProblem = (problem) => process.stderr.write(`work: ${problem}\n`) }: {
    db: Db;
    clock: Clock;
    outbox: Outbox;
    ledger: WorkLedger;
    delivery: Pick<StepDelivery, "briefOf">;
    settings: () => StallSettings;
    /** Whether the session holding a role is in the middle of a turn; `unknown` counts as idle. */
    activity: (roleKey: string) => SessionActivity;
    runs?: { running(step: string): boolean; lastEnd(step: string): string | null } | null;
    onProblem?: (problem: string) => void;
  }) {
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
    const quietMs = settings.quietMinutes * MINUTE;
    const result: StallPass = { asked: [], ceo: [], owner: [] };
    const toAsk = new Map<string, { holder: RoleHolder; roleKey: string; steps: Quiet[] }>();
    const toTell: (Quiet & { asked: Asked; why: "quiet" | "unseen" })[] = [];
    // One read of a holder's transcript per pass, however many of its steps are quiet.
    const activity = new Map<string, SessionActivity>();
    const activityOf = (roleKey: string): SessionActivity => {
      if (!activity.has(roleKey)) activity.set(roleKey, this.#activity(roleKey));
      return activity.get(roleKey)!;
    };

    for (const step of this.#ledger.openSteps()) {
      try {
        const quiet = this.#quiet(step, now, quietMs);
        if (quiet === null) continue;
        const asked = this.#asked(ASK, step.id, quiet.news);
        if (asked === null) {
          const cap = this.capMinutes(step.projectId, step.node, settings) * MINUTE;
          if (quiet.quietMs < cap && activityOf(quiet.roleKey) === "running") continue;
          const holder = currentHolder(this.#db, quiet.roleKey);
          // Nobody holds the role: the next holder is shown the step itself, and asked once it is quiet for it.
          if (holder === null) continue;
          const key = `${quiet.roleKey}|${holder.generation}|${holder.sessionId}`;
          const batch = toAsk.get(key) ?? { holder, roleKey: quiet.roleKey, steps: [] };
          batch.steps.push(quiet);
          toAsk.set(key, batch);
        } else if (!this.#told(step.id, quiet.news)) {
          if (asked.shown_at !== null && now - Date.parse(asked.shown_at) >= quietMs) toTell.push({ ...quiet, asked, why: "quiet" });
          else if (asked.shown_at === null && now - Date.parse(asked.created_at) >= settings.capMinutes * MINUTE) toTell.push({ ...quiet, asked, why: "unseen" });
        }
        this.#failed.delete(step.id);
      } catch (error) {
        this.#once(step.id, `step ${step.id} could not be checked for news, which is tried again on every tick: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    for (const batch of toAsk.values()) {
      const id = this.#ask(batch.roleKey, batch.holder, batch.steps, now);
      if (id !== null) result.asked.push(id);
    }

    const ceoKey = roleKeyFor(Role.CEO);
    const forCeo: typeof toTell = [];
    for (const quiet of toTell) {
      if (quiet.roleKey === ceoKey || quiet.step.node === "ceo") {
        const told = this.#ledger.tellStuck(quiet.step.id, {
          item: `w${quiet.step.itemId}`,
          step: quiet.step.id,
          title: quiet.brief.item.title,
          holder: quiet.roleKey,
          minutes: Math.floor(quiet.quietMs / MINUTE),
          why: quiet.why,
        });
        if (told) result.owner.push(quiet.step.id);
      } else {
        forCeo.push(quiet);
      }
    }
    if (forCeo.length > 0) {
      const id = this.#tellCeo(forCeo, now);
      if (id !== null) result.ceo.push(id);
    }
    return result;
  }

  /**
   * The open steps the stall rule finds stuck now, with the news they have been quiet since: the holder was asked and there
   * has been no news a quiet interval after the question was shown (`quiet`), the question was not shown `capMinutes` after it
   * was queued (`unseen`), or nobody's live session holds the step's role (`gone`). Only reads.
   */
  stuck(): { step: string; item: number; projectId: string; why: "quiet" | "unseen" | "gone"; since: string }[] {
    const settings = this.#settings();
    const now = this.#clock.now().getTime();
    const quietMs = settings.quietMinutes * MINUTE;
    const stuck: ReturnType<StallWatch["stuck"]> = [];
    for (const step of this.#ledger.openSteps()) {
      try {
        const quiet = this.#quiet(step, now, quietMs);
        if (quiet === null) continue;
        const asked = this.#asked(ASK, step.id, quiet.news);
        const why = currentHolder(this.#db, quiet.roleKey) === null ? "gone"
          : asked?.shown_at && now - Date.parse(asked.shown_at) >= quietMs ? "quiet"
            : asked && asked.shown_at === null && now - Date.parse(asked.created_at) >= settings.capMinutes * MINUTE ? "unseen"
              : null;
        if (why !== null) stuck.push({ step: step.id, item: step.itemId, projectId: step.projectId, why, since: new Date(quiet.news).toISOString() });
      } catch {
        // What cannot be read is the pass's to report; the board shows it as not stuck.
      }
    }
    return stuck;
  }

  /** The step's news and how long it has been quiet, or null when it is not quiet now. */
  #quiet(step: WorkStep & { projectId: string }, now: number, quietMs: number): Quiet | null {
    if (step.againAt !== null && Date.parse(step.againAt) > now) return null;
    if (this.#runs?.running(step.id) === true) return null;
    const news = latest(step.startedAt, this.#ledger.headSeenAt(step.itemId), this.#runs?.lastEnd(step.id), step.againAt);
    if (now - news < quietMs) return null;
    const brief = this.#delivery.briefOf(step);
    if (brief === null || brief.kind === "split") return null;
    let roleKey = brief.roleKey;
    // A task's holder is asked; a wait (and any other node no session holds) is its project's CTO's to look at.
    if (!brief.problem && brief.kind !== "task") {
      const ctoKey = roleKeyFor(Role.PRIMARY_CTO, { projectId: step.projectId });
      roleKey = this.#db.get("SELECT 1 FROM assignments WHERE role_key = ? LIMIT 1", [ctoKey]) ? ctoKey : roleKeyFor(Role.CEO);
    }
    if (roleKey === null) return null;
    return { step, brief: brief.input, roleKey, news, quietMs: now - news };
  }

  /** The latest row of `prefix` that names the step and was queued at or after its news, unless it never reached anyone. */
  #asked(prefix: string, step: string, news: number): Asked | null {
    return this.#db.get<Asked>(
      `SELECT o.status, o.created_at, CASE WHEN o.status IN ('SENT','ACKED') THEN COALESCE(o.acked_at, o.sent_at, o.created_at) END AS shown_at
         FROM outbox o
        WHERE o.idempotency_key >= ? AND o.idempotency_key < ? AND o.created_at >= ? AND o.status NOT IN ${UNSENT}
          AND json_valid(o.payload_json) AND EXISTS (SELECT 1 FROM json_each(o.payload_json, '$.steps') j WHERE j.value = ?)
        ORDER BY o.created_at DESC, o.rowid DESC LIMIT 1`,
      [prefix, after(prefix), new Date(news).toISOString(), step],
    ) ?? null;
  }

  /** Whether the CEO or the owner was already told of the step for this news. */
  #told(step: string, news: number): boolean {
    if (this.#asked(ASK_CEO, step, news) !== null) return true;
    return this.#db.get("SELECT 1 FROM work_effects WHERE step_id = ? AND kind = 'tell_stuck'", [step]) !== undefined;
  }

  /** One question for all of one holder's quiet steps, each step's text again: the first may never have been shown. */
  #ask(roleKey: string, holder: RoleHolder, steps: Quiet[], now: number): string | null {
    const ids = steps.map((quiet) => quiet.step.id);
    const head = [
      `[work ask] No news for a while on ${steps.length === 1 ? `step ${ids[0]}` : `${steps.length} steps: ${ids.join(", ")}`}. For each, answer with one of:`,
      "- its result: agentctl work done <step> <outcome> (the lines under each step)",
      "- when to look again: agentctl work wait <step> --until <time> [--note \"<what it waits for>\"]",
      "- what does not work: agentctl work problem <step> \"<what does not work>\"",
      "Each step's text follows again, in case it never reached you.",
    ].join("\n");
    const section = (quiet: Quiet, body: string): string => `--- ${quiet.step.id}: no news for ${spent(quiet.quietMs)} ---\n${body}`;
    const compose = (render: (quiet: Quiet) => string): string => [head, ...steps.map((quiet) => section(quiet, render(quiet)))].join("\n\n");
    let text = compose((quiet) => renderStepBrief(quiet.brief));
    for (const limit of REQUEST_CUTS) {
      if (text.length <= MAX_BRIEF_CHARACTERS) break;
      text = compose((quiet) => renderStepEssentials(quiet.brief, limit));
    }
    if (text.length > MAX_BRIEF_CHARACTERS) text = `${text.slice(0, MAX_BRIEF_CHARACTERS - 40)}\n… (cut; agentctl work show w<id> --full)`;
    const first = steps[0]!.step;
    const payload = { workStep: first.id, steps: ids, item: `w${first.itemId}`, project: first.projectId, node: first.node, text };
    const key = `${ASK}${holder.generation}:${holder.sessionId}:${new Date(now).toISOString()}:${first.id}`;
    try {
      const queued = roleKey === roleKeyFor(Role.CEO)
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
      if (queued.allowed) {
        this.#failed.delete(`ask:${roleKey}`);
        return queued.value.messageId;
      }
      this.#once(`ask:${roleKey}`, `a question about quiet steps could not be queued for ${roleKey}, which is tried again on the next tick: ${queued.message}`);
    } catch (error) {
      this.#once(`ask:${roleKey}`, `a question about quiet steps could not be queued for ${roleKey}, which is tried again on the next tick: ${error instanceof Error ? error.message : String(error)}`);
    }
    return null;
  }

  /** One notification to the CEO for the steps whose holders did not answer, or whose question was never shown. */
  #tellCeo(steps: (Quiet & { asked: Asked; why: "quiet" | "unseen" })[], now: number): string | null {
    const ceoKey = roleKeyFor(Role.CEO);
    const ceo = currentHolder(this.#db, ceoKey);
    if (ceo === null) return null;
    const lines = steps.map((quiet) => {
      const where = `${quiet.step.id} "${quiet.brief.item.title}" (project ${quiet.brief.projectName}, node ${quiet.step.node}), held by ${quiet.roleKey}`;
      return quiet.why === "quiet"
        ? `- ${where}: no news for ${spent(quiet.quietMs)}; asked ${spent(now - Date.parse(quiet.asked.created_at))} ago and shown ${spent(now - Date.parse(quiet.asked.shown_at!))} ago, no answer since.`
        : `- ${where}: no news for ${spent(quiet.quietMs)}; the question about it was not shown ${spent(now - Date.parse(quiet.asked.created_at))} after it was queued, so the session or its channel is probably dead.`;
    });
    const text = [
      `[work stalled] ${steps.length === 1 ? "A step has" : `${steps.length} steps have`} had no news after the holder was asked:`,
      ...lines,
      "See one with agentctl work show w<id>; move it with agentctl work move <step> <node> [--why \"<one line>\"].",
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
