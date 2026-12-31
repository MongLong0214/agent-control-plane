import { enqueueCeoNotice } from "../ceo/ceo-incident-notices.ts";
import type { Clock } from "../core/clock.ts";
import type { Db } from "../db/database.ts";
import { Role, roleKeyFor } from "../domain/types.ts";
import { MessageKind } from "../outbox/envelope.ts";
import type { Outbox } from "../outbox/outbox.ts";
import { renderStepBrief, type StepBriefInput } from "./brief.ts";
import { maxOf, nodeOf, type Flow } from "./flow-file.ts";
import { ENGINE_VARS_KEY } from "./flow-source.ts";
import type { Flows, WorkLedger, WorkStep } from "./ledger.ts";

/** Who holds a role now: its ACTIVE generation and that generation's current, live session. */
export interface RoleHolder {
  generation: number;
  sessionId: string;
  model: string;
  effort: string | null;
}

/**
 * The current holder of `roleKey`, as the outbox admits a target: the ACTIVE assignment, its actor's current runtime (or the
 * assignment's own session for an actor never moved), READY or DRAINING. Null when nobody holds it.
 */
export const currentHolder = (db: Pick<Db, "get">, roleKey: string): RoleHolder | null => {
  const row = db.get<{ generation: number; session_id: string; model: string; effort: string | null }>(
    `SELECT a.binding_generation AS generation, s.session_id, s.model, s.effort
       FROM assignments a
       LEFT JOIN conversational_actors actor ON actor.actor_id = a.actor_id
       JOIN sessions s ON s.session_id = COALESCE(actor.current_session_id, a.session_id)
      WHERE a.role_key = ? AND a.status = 'ACTIVE' AND s.lifecycle IN ('READY','DRAINING')
      ORDER BY a.binding_generation DESC LIMIT 1`,
    [roleKey],
  );
  return row ? { generation: row.generation, sessionId: row.session_id, model: row.model, effort: row.effort } : null;
};

const PROBLEM = ":problem";

/**
 * The key of one step's row for one holder: `work-step:<step>:<generation>:<session>`. A step that cannot go on (its node is
 * gone, its flow does not read) is told under a key of its own, `...:problem`, so that a holder told of it is still shown the
 * step once the file is repaired, and one who was shown the step is still told when its flow breaks.
 */
export const workStepKey = (step: string, generation: number, sessionId: string, problem = false): string =>
  `work-step:${step}:${generation}:${sessionId}${problem ? PROBLEM : ""}`;

export interface DeliveryPass {
  /** Message ids queued by this pass. */
  enqueued: string[];
  /** Message ids of steps that closed before they were shown, withdrawn by this pass. */
  withdrawn: string[];
}

/**
 * Delivery derived from open steps, not from events (docs/prd/FLOW_ENGINE_PRD.md §9). Each pass compares every open step
 * with its role's current holder and queues one row for a holder it was never addressed to; a pass interrupted anywhere and
 * run again gives the same rows. Run after every committed transition, at daemon start, when a role's holder changes and on
 * the periodic tick.
 *
 * Who owns a holder change: for a CTO, this pass. A `WORK_STEP` row still unsettled when the role moves is superseded, and the
 * new holder gets a row with an id of its own: a channel passes by an id any earlier session was shown or receipted, so the
 * same id could be settled for a holder that never saw it. For the CEO, the outbox: an unsettled CEO notification is
 * re-addressed with its id and posted again, and counts as addressed to the holder it now names.
 */
export class StepDelivery {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #outbox: Outbox;
  readonly #ledger: WorkLedger;
  readonly #flows: Flows;
  readonly #onProblem: (problem: string) => void;
  /** What each step that could not be delivered last failed with, so it is reported once and not on every pass. */
  readonly #failed = new Map<string, string>();

  constructor({ db, clock, outbox, ledger, flows, onProblem = (problem) => process.stderr.write(`work: ${problem}\n`) }: {
    db: Db; clock: Clock; outbox: Outbox; ledger: WorkLedger; flows: Flows; onProblem?: (problem: string) => void;
  }) {
    this.#onProblem = onProblem;
    this.#db = db;
    this.#clock = clock;
    this.#outbox = outbox;
    this.#ledger = ledger;
    this.#flows = flows;
  }

  deliverOpenSteps(): DeliveryPass {
    const withdrawn = this.#outbox.withdrawClosedWorkSteps();
    const enqueued: string[] = [];
    // A suspended project's steps wait: nothing new is queued for them until it is resumed.
    const suspended = new Set(this.#db.all<{ project_id: string }>("SELECT project_id FROM projects WHERE suspended = 1").map((row) => row.project_id));
    for (const step of this.#ledger.openSteps()) {
      if (suspended.has(step.projectId)) continue;
      // One step that cannot be read or queued must not hold back the steps of every other project.
      try {
        const queued = this.#deliver(step);
        if (queued !== null) enqueued.push(queued);
        this.#failed.delete(step.id);
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        if (this.#failed.get(step.id) !== why) this.#onProblem(`step ${step.id} could not be delivered and is tried again on every pass: ${why}`);
        this.#failed.set(step.id, why);
      }
    }
    return { enqueued, withdrawn };
  }

  /**
   * What a holder is shown of `step` and the role that holder is asked through: the step's role, or, for a step that cannot
   * go on as it is (`problem`), the project's CTO or the CEO. Null for a step whose item is gone.
   */
  briefOf(step: WorkStep & { projectId: string }): {
    roleKey: string | null; problem: boolean; kind: string | null; nodes: string[]; input: StepBriefInput;
    /** The line a step says when it is the first shown while its repository's own flows are unread (`FlowLookup.unread`). */
    unread(): string | null;
  } | null {
    const item = this.#ledger.get(step.itemId);
    if (!item) return null;
    const lookup = this.#flows.flowFor(step.projectId, item.flow, item.repositoryId);
    const flow = lookup.ok ? lookup.flow : null;
    const node = flow === null ? undefined : nodeOf(flow, step.node);
    // An item whose node is gone, or whose flow does not read, would wait in silence: whoever can move it is shown it.
    const problem = !lookup.ok ? lookup.problem
      : node === undefined ? `node ${step.node} is no longer in flow ${item.flow}` : null;
    const ctoKey = roleKeyFor(Role.PRIMARY_CTO, { projectId: step.projectId });
    const roleKey = problem === null ? step.roleKey
      : this.#db.get("SELECT 1 FROM assignments WHERE role_key = ? LIMIT 1", [ctoKey]) ? ctoKey : roleKeyFor(Role.CEO);
    const task = node?.kind === "task" ? node : null;
    const engine = this.#engineVars(item.id);
    const other = otherRepository(this.#db, item);
    const choices = this.#ledger.repositoryChoices(item);
    // How the item came here when the engine sent it back on what GitHub said of its pull request.
    const last = this.#db.get<{ id: string; node: string; outcome: string | null; note: string | null }>(
      "SELECT id, node, outcome, note FROM work_steps WHERE item_id = ? AND ended_at IS NOT NULL ORDER BY rowid DESC LIMIT 1",
      [item.id],
    );
    const where = [
      ...(other === null ? [] : [`repository ${other.name} · checkout ${other.checkout}`]),
      ...(choices.length > 0
        ? [`repository not named yet: ${choices.join(", ")}; name it with the outcome: agentctl work done ${step.id} <outcome> --set repo=<owner/name>, or give the PR as --set pr=<owner/name>#<number>`]
        : []),
      // Said while it holds: the step it went back to is open, and after a close no pull request was found since.
      ...(last?.note && (last.outcome === "missing" || (last.outcome === "closed" && item.pr === null)) ? [`${last.note} (${last.id} ${last.node})`] : []),
    ];
    return {
      unread: () => (lookup.ok ? lookup.unread?.(step.id) ?? null : null),
      roleKey,
      problem: problem !== null,
      kind: node?.kind ?? null,
      nodes: flow === null ? [] : [...Object.keys(flow.nodes), "ceo"],
      input: {
        step: { id: step.id, node: step.node },
        item: { id: item.id, title: item.title, projectId: item.projectId, flow: item.flow, vars: item.vars, pr: item.pr, createdAt: item.createdAt },
        projectName: this.#db.get<{ name: string }>("SELECT name FROM projects WHERE project_id = ?", [item.projectId])?.name ?? item.projectId,
        where,
        declared: { in: task?.in ?? [], maybe: task?.maybe ?? [] },
        outcomes: task === null ? [] : Object.keys(task.next),
        brief: lookup.ok && problem === null ? lookup.brief(step.node)?.text ?? null : null,
        tried: this.#tried(item.id, flow, step.node, engine.visits),
        leadsToCi: task === null || flow === null ? null : leadsToCi(flow, task.next),
        edited: engine.edited === true,
        unseen: engine.unseen === true,
        problem: problem === null ? null : { text: problem, nodes: flow === null ? [] : [...Object.keys(flow.nodes), "ceo"] },
        now: this.#clock.nowIso(),
      },
    };
  }

  /** Queues `step` for its role's holder if no row of it names that holder; the message id, or null when nothing was queued. */
  #deliver(step: WorkStep & { projectId: string }): string | null {
    const brief = this.briefOf(step);
    if (brief === null || brief.roleKey === null) return null;
    const { roleKey, problem } = brief;
    const holder = currentHolder(this.#db, roleKey);
    // No holder: the next one gets it.
    if (holder === null || this.#addressed(step.id, holder, problem)) return null;

    const item = brief.input.item;
    const unread = brief.unread();
    const text = renderStepBrief(unread === null ? brief.input : { ...brief.input, where: [...(brief.input.where ?? []), unread] });
    const payload = { workStep: step.id, item: `w${item.id}`, project: item.projectId, node: step.node, text };
    const key = workStepKey(step.id, holder.generation, holder.sessionId, problem);
    return this.#db.tx(() => {
      // Read again in the queueing transaction: another pass may have addressed it since.
      if (this.#addressed(step.id, holder, problem)) return null;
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
      return queued.allowed ? queued.value.messageId : null;
    });
  }

  /**
   * Whether a row of `step`, or of its problem, was queued for this holder, or is a CEO notification re-addressed to it.
   */
  #addressed(step: string, holder: RoleHolder, problem: boolean): boolean {
    return this.#db.get(
      `SELECT 1 FROM outbox WHERE idempotency_key >= ? AND idempotency_key < ? AND (idempotency_key LIKE '%${PROBLEM}') = ?
          AND (idempotency_key = ? OR (binding_generation = ? AND target_session_id = ?)) LIMIT 1`,
      [`work-step:${step}:`, `work-step:${step};`, problem ? 1 : 0, workStepKey(step, holder.generation, holder.sessionId, problem), holder.generation, holder.sessionId],
    ) !== undefined;
  }

  #engineVars(itemId: number): { edited?: unknown; unseen?: unknown; visits?: Record<string, number> } {
    const row = this.#db.get<{ vars_json: string }>("SELECT vars_json FROM work_items WHERE id = ?", [itemId]);
    try {
      const engine = row ? (JSON.parse(row.vars_json) as Record<string, unknown>)[ENGINE_VARS_KEY] : undefined;
      return typeof engine === "object" && engine !== null ? engine : {};
    } catch {
      return {};
    }
  }

  /**
   * `tried`: each earlier round of the item (a step of a node that hands its PR to ci) with how it ended, from the steps that
   * followed it, the same failed checks twice in a row said; what became of the parts of its earlier splits; and which round
   * the step being shown is. Nothing for a first round: it is as short as before.
   */
  #tried(itemId: number, flow: Flow | null, node: string, visits: Record<string, number> = {}): string[] {
    const steps = this.#db.all<{ id: string; node: string; outcome: string | null; note: string | null }>(
      "SELECT id, node, outcome, note FROM work_steps WHERE item_id = ? AND ended_at IS NOT NULL ORDER BY rowid",
      [itemId],
    );
    const rounds: { line: string; failed: string | null }[] = [];
    for (const step of steps) {
      const def = flow === null ? undefined : nodeOf(flow, step.node);
      const round = def === undefined ? step.node === "build" || step.node === "sync" : def.kind === "task" && leadsToCi(flow!, def.next) !== null;
      if (round) {
        rounds.push({ line: `${step.id} ${step.node}: ${step.outcome ?? "closed"}${step.note ? ` (${step.note})` : ""}`, failed: null });
        continue;
      }
      const last = rounds.at(-1);
      if (last === undefined) continue;
      const ended = endedBy(flow, step);
      last.line += ` → ${ended.text}`;
      if (ended.failed !== null) last.failed = ended.failed;
    }
    const [before, latest] = rounds.slice(-2);
    if (before !== undefined && latest !== undefined && latest.failed !== null && latest.failed === before.failed) {
      latest.line += "; the same checks failed as in the round before";
    }
    const lines = [...rounds.map((round) => round.line), ...this.#parts(itemId)];
    if (lines.length === 0) return lines;
    const def = flow === null ? undefined : nodeOf(flow, node);
    const counted = def === undefined ? null : maxOf(def);
    const at = visits[node] ?? 0;
    return [...lines, counted === null ? `round ${at}` : `round ${at} of ${counted.max}; after it the item goes to ${counted.over}`];
  }

  /** What became of the parts of an item's splits, and of theirs. */
  #parts(itemId: number, depth = 0): string[] {
    return this.#db.all<{ id: number; title: string; state: string; node: string; evidence: string | null }>(
      `SELECT id, title, state, node, evidence FROM work_items
        WHERE split_step IN (SELECT id FROM work_steps WHERE item_id = ?) ORDER BY id`,
      [itemId],
    ).flatMap((part) => {
      const name = `${"  ".repeat(depth)}part "${part.title}" (w${part.id})`;
      const below = this.#parts(part.id, depth + 1);
      if (part.state === "done") {
        const pr = /^pr:(\d+)$/.exec(part.evidence ?? "")?.[1];
        return [`${name}: ${pr === undefined ? `done (${part.evidence ?? ""})` : `merged PR ${pr}`}`, ...below];
      }
      if (part.state === "dropped") {
        const why = this.#db.get<{ reason: string | null }>(
          `SELECT json_extract(evidence_json, '$.reason') AS reason FROM audit_events
            WHERE kind = 'WORK_DROPPED' AND json_extract(evidence_json, '$.item') = ? ORDER BY event_id DESC LIMIT 1`,
          [`w${part.id}`],
        )?.reason;
        return [`${name}: dropped (${why ?? "no reason given"})`, ...below];
      }
      return [`${name}: open at ${part.node}`, ...below];
    });
  }
}

/**
 * An item's repository and its checkout unless it is its project's only primary one, so whoever does the work knows where;
 * null otherwise.
 */
export const otherRepository = (db: Pick<Db, "all" | "get">, item: { projectId: string; repositoryId: string | null }): { name: string; checkout: string } | null => {
  if (item.repositoryId === null) return null;
  const own = db.all<{ repository_id: string }>(
    "SELECT repository_id FROM repositories WHERE project_id = ? AND repository_role = 'primary' AND retired_at IS NULL AND registration = 'REGISTERED'",
    [item.projectId],
  );
  if (own.length === 1 && own[0]!.repository_id === item.repositoryId) return null;
  const row = db.get<{ identity: string; checkout_path: string }>("SELECT identity, checkout_path FROM repositories WHERE repository_id = ?", [item.repositoryId]);
  return row ? { name: row.identity.replace(/^github:/u, ""), checkout: row.checkout_path } : null;
};

/**
 * How a step after a round says that round ended: a ci wait with the checks that failed (its close note keeps their names), a
 * review with what it found, and any other step by its outcome. `failed` is the names, to compare one round with the next.
 */
const endedBy = (flow: Flow | null, step: { node: string; outcome: string | null; note: string | null }): { text: string; failed: string | null } => {
  const def = flow === null ? undefined : nodeOf(flow, step.node);
  const outcome = step.outcome ?? "closed";
  if (def?.kind === "wait" && def.for === "github.checks") {
    if (outcome !== "fail") return { text: outcome === "pass" ? "ci passed" : outcome === "conflict" ? "conflict" : `ci ${outcome}`, failed: null };
    const names = step.note?.startsWith("failed: ") ? step.note.slice("failed: ".length) : null;
    return { text: names === null ? "ci failed" : `ci failed: ${names}`, failed: names };
  }
  if (def?.kind === "review") return { text: outcome === "fail" ? `review: ${step.note ?? "failed"}` : `review ${outcome}`, failed: null };
  return { text: `${step.node} ${outcome}${step.note ? ` (${step.note.length > 120 ? `${step.note.slice(0, 120)}…` : step.note})` : ""}`, failed: null };
};

/** The outcome by which a task hands its PR to ci, or null. */
const leadsToCi = (flow: Flow, next: Record<string, string>): string | null =>
  Object.keys(next).find((outcome) => {
    const to = nodeOf(flow, next[outcome]!);
    return to?.kind === "wait" && to.for === "github.checks";
  }) ?? null;
