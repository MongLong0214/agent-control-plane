import { ENGINE_EFFECT_KINDS, type EffectSettlement, type EngineEffect, type WorkLedger } from "../ledger.ts";

/**
 * Carries out the effects of the steps the engine runs itself: `ask_owner`, `run`, `merge`, `review` (docs/prd/FLOW_ENGINE_PRD.md
 * §6.6, §8). An effect is written with its step and marked `started` before it is done; one found `started` after a restart is
 * settled by its handler looking at what really happened, never by assuming. Each effect runs on its own, so one slow or broken
 * effect holds back no other. A failure is tried again after a pause that doubles up to 15 minutes; why it fails is kept on
 * the effect while it does (`failing`), where the quiet rule finds it and names it (`stall.ts`), and said once per reason in
 * the daemon's log. Only what the engine cannot settle itself is written on the step as a problem, which goes to the CEO at once.
 * The owner's notices (`tell_*`) are not run here.
 */

/** What a handler found: the effect ended, it is still going on (look again soon), or it failed (try again later). */
export type EffectOutcome =
  | { settle: EffectSettlement }
  /**
   * Still going on. `problem` is what the engine cannot settle itself, written on the step once; `failing` keeps a reason on
   * the effect while it goes on without getting anywhere.
   */
  | { wait: { problem?: string; failing?: string } }
  | { fail: string };

export interface EffectHandler {
  run(effect: EngineEffect, signal: AbortSignal): Promise<EffectOutcome>;
}

const FIRST_RETRY_MS = 5_000;
const LAST_RETRY_MS = 15 * 60_000;
const LOOK_AGAIN_MS = 2_000;
const PASS_MS = 1_000;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

type RunnerLedger = Pick<WorkLedger, "engineEffects" | "startEffect" | "settleEffect" | "cancelEngineEffect" | "recordProblem" | "noteEffectFailing">;

export class EffectRunner {
  readonly #ledger: RunnerLedger;
  readonly #handlers: Partial<Record<string, EffectHandler>>;
  readonly #afterSettle: (openedSteps: string[]) => void;
  readonly #onProblem: (problem: string) => void;
  readonly #firstRetryMs: number;
  readonly #passMs: number;
  readonly #running = new Map<number, Promise<void>>();
  /** When each effect may be looked at again, and the pause after its last failure. */
  readonly #notBefore = new Map<number, { at: number; pause: number }>();
  readonly #said = new Map<number, string>();
  #abort = new AbortController();
  #timer: NodeJS.Timeout | null = null;
  /** Set by `stop`: what ends after it writes only a settlement, so a stop leaves no pause or report behind. */
  #stopped = false;

  constructor({ ledger, handlers, afterSettle = () => {}, onProblem = (problem) => process.stderr.write(`work: ${problem}\n`), firstRetryMs = FIRST_RETRY_MS, passMs = PASS_MS }: {
    ledger: RunnerLedger;
    handlers: Partial<Record<string, EffectHandler>>;
    /** After a settlement that moved an item: the steps it opened, to deliver and to read GitHub for. */
    afterSettle?: (openedSteps: string[]) => void;
    onProblem?: (problem: string) => void;
    firstRetryMs?: number;
    passMs?: number;
  }) {
    this.#ledger = ledger;
    this.#handlers = handlers;
    this.#afterSettle = afterSettle;
    this.#onProblem = onProblem;
    this.#firstRetryMs = firstRetryMs;
    this.#passMs = passMs;
  }

  /** Passes from now on, the first at once. */
  start(): void {
    if (this.#timer !== null) return;
    this.#stopped = false;
    if (this.#abort.signal.aborted) this.#abort = new AbortController();
    this.#timer = setInterval(() => this.pass(), this.#passMs);
    this.#timer.unref();
    this.pass();
  }

  /** Ends the passes and waits for what runs; what a stop cuts short is found `started` and settled after the next start. */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    this.#abort.abort();
    await Promise.allSettled([...this.#running.values()]);
  }

  /** Starts every effect that is due and not running; resolves when those it started have settled or failed. */
  pass(): Promise<void> {
    let effects: EngineEffect[];
    try {
      effects = this.#ledger.engineEffects();
    } catch (error) {
      this.#say(-1, `the engine's effects could not be read, and are read again at the next pass: ${messageOf(error)}`);
      return Promise.resolve();
    }
    const now = Date.now();
    const started: Promise<void>[] = [];
    for (const effect of effects) {
      if (this.#running.has(effect.id) || (this.#notBefore.get(effect.id)?.at ?? 0) > now) continue;
      const one = this.#one(effect).finally(() => this.#running.delete(effect.id));
      this.#running.set(effect.id, one);
      started.push(one);
    }
    return Promise.all(started).then(() => undefined);
  }

  async #one(effect: EngineEffect): Promise<void> {
    const handler = this.#handlers[effect.kind];
    if (effect.state === "pending") {
      // A step's own work is not done once the step closed; a notice about it still goes.
      if (!effect.stepOpen && (ENGINE_EFFECT_KINDS as readonly string[]).includes(effect.kind)) {
        this.#ledger.cancelEngineEffect(effect.id);
        return;
      }
      if (handler === undefined) return this.#failed(effect, `nothing carries out a ${effect.kind} in this daemon`);
      // Written as started before anything is done: after a stop, its handler reads what happened.
      if (!this.#ledger.startEffect(effect.id).allowed) return;
      effect = { ...effect, state: "started" };
    }
    if (handler === undefined) return this.#failed(effect, `nothing carries out a ${effect.kind} in this daemon`);
    let outcome: EffectOutcome;
    try {
      outcome = await handler.run(effect, this.#abort.signal);
    } catch (error) {
      outcome = { fail: messageOf(error) };
    }
    if (this.#stopped && !("settle" in outcome)) return;
    if ("fail" in outcome) return this.#failed(effect, outcome.fail);
    if ("wait" in outcome) {
      const failing = outcome.wait.failing;
      if (failing !== undefined) this.#failing(effect, failing);
      else if (effect.input["failing"] !== undefined) this.#ledger.noteEffectFailing(effect.id, null);
      if (outcome.wait.problem !== undefined) this.#problem(effect, outcome.wait.problem);
      this.#notBefore.set(effect.id, { at: Date.now() + LOOK_AGAIN_MS, pause: 0 });
      return;
    }
    try {
      const settled = this.#ledger.settleEffect(effect.id, outcome.settle);
      if (!settled.allowed) return this.#failed(effect, `its result could not be written: ${settled.message}`);
      this.#notBefore.delete(effect.id);
      this.#said.delete(effect.id);
      const open = settled.value.item?.open?.id;
      if (settled.value.settled && open !== undefined && open !== effect.stepId) this.#afterSettle([open]);
    } catch (error) {
      this.#failed(effect, `its result could not be written: ${messageOf(error)}`);
    }
  }

  #failed(effect: EngineEffect, reason: string): void {
    const before = this.#notBefore.get(effect.id)?.pause ?? 0;
    const pause = Math.min(LAST_RETRY_MS, before === 0 ? this.#firstRetryMs : before * 2);
    this.#notBefore.set(effect.id, { at: Date.now() + pause, pause });
    this.#failing(effect, reason);
  }

  /** A reason kept on the effect, and said once in the daemon's log: a failure the engine tries again is no one's to answer yet. */
  #failing(effect: EngineEffect, reason: string): void {
    try {
      if (effect.input["failing"] !== reason) this.#ledger.noteEffectFailing(effect.id, reason);
    } catch {
      /* it is said below either way */
    }
    this.#say(effect.id, `${effect.kind} for ${effect.stepId} failed and is tried again: ${reason}`);
  }

  /** Once per distinct reason: on the step, where `work show` and the harness see it, and in the daemon's log. */
  #problem(effect: EngineEffect, problem: string): void {
    if (this.#said.get(effect.id) === problem) return;
    this.#said.set(effect.id, problem);
    try {
      if (this.#ledger.recordProblem(effect.stepId, problem)) this.#onProblem(problem);
    } catch (error) {
      this.#say(effect.id, `${problem} (and it could not be recorded on the step: ${messageOf(error)})`);
    }
  }

  #say(key: number, problem: string): void {
    if (this.#said.get(key) === problem) return;
    this.#said.set(key, problem);
    try {
      this.#onProblem(problem);
    } catch {
      /* a report that cannot be written is not the effect's failure */
    }
  }
}
