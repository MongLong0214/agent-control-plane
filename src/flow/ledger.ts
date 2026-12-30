import { createHash } from "node:crypto";

import type { Clock } from "../core/clock.ts";
import { allow, deny, type Decision } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import { Role, roleKeyFor } from "../domain/types.ts";
import { advance, type Advance, type Input, type ItemState, type Verdict } from "./advance.ts";
import { nodeOf } from "./flow-file.ts";
import { ENGINE_VARS_KEY, type FlowLookup } from "./flow-source.ts";

/** What the ledger needs of `FlowSource`. */
export interface Flows {
  /** The flow for an item of `projectId`; `repositoryId` is the item's, whose own flow files come first. */
  flowFor(projectId: string, name: string, repositoryId?: string | null): FlowLookup;
}

/** The model and effort of the session that holds a role now; null when nobody holds it. */
export type Holder = (roleKey: string) => { model: string; effort: string | null } | null;

export type ItemRef = number | string;

export interface WorkStep {
  id: string;
  itemId: number;
  node: string;
  roleKey: string | null;
  harness: string;
  outcome: string | null;
  note: string | null;
  output: Record<string, unknown> | null;
  againAt: string | null;
  startedAt: string;
  endedAt: string | null;
}

export interface WorkItem {
  id: number;
  projectId: string;
  /** The split step that made this item; null for work someone asked for. */
  splitStep: string | null;
  flow: string;
  node: string;
  title: string;
  request: string;
  repositoryId: string | null;
  pr: number | null;
  /** Declared values, `request` among them. */
  vars: Record<string, unknown>;
  origin: string | null;
  dueAt: string | null;
  state: "open" | "done" | "dropped";
  evidence: string | null;
  open: WorkStep | null;
  steps: number;
  /** Items this one waits for that are not done yet. */
  waitsFor: number[];
  createdAt: string;
  updatedAt: string;
}

export interface WorkEffect {
  id: number;
  stepId: string;
  itemId: number;
  kind: string;
  input: Record<string, unknown>;
  state: "pending" | "started" | "done" | "cancelled";
  at: string;
}

export interface AddInput {
  projectId: string;
  title: string;
  request: string;
  /** `code` unless named. */
  flow?: string;
  /** The node to start at: the flow's start unless named, `ci` for a pull request adopted as it is. */
  at?: string;
  /** The project's registered primary repository unless named. */
  repositoryId?: string;
  pr?: number;
  dueAt?: string;
  /** Why the engine made this item; an item with the same origin is answered instead of made again. */
  origin?: string;
}

export interface PrObservation {
  pr: number;
  head: string;
  draft: boolean;
  verdict: Verdict;
  log?: string;
}

interface ItemRow {
  id: number;
  project_id: string;
  split_step: string | null;
  flow: string;
  node: string;
  title: string;
  request: string;
  repository_id: string | null;
  pr_number: number | null;
  vars_json: string;
  origin: string | null;
  due_at: string | null;
  state: "open" | "done" | "dropped";
  evidence: string | null;
  created_at: string;
  updated_at: string;
}

interface StepRow {
  id: string;
  item_id: number;
  node: string;
  role_key: string | null;
  harness: string;
  outcome: string | null;
  note: string | null;
  output_json: string | null;
  again_at: string | null;
  started_at: string;
  ended_at: string | null;
}

/** The engine's own part of an item, kept in `vars_json` under `ENGINE_VARS_KEY`. */
interface EngineVars {
  began: string;
  visits: Record<string, number>;
  edited: boolean;
  owed: boolean;
  head: string | null;
  unseen: boolean;
}

type Denial = Extract<Decision<unknown>, { allowed: false }>;

/** Unwinds a transaction that already wrote, so a refusal anywhere in a transition leaves nothing behind. */
class Refusal extends Error {
  constructor(readonly denial: Denial) {
    super("work transition refused");
  }
}

const refuse = (reasonCode: ReasonCode, message: string, evidence: Record<string, string | number> = {}): never => {
  throw new Refusal(deny(reasonCode, message, evidence) as Denial);
};

const sha256 = (text: string): string => `sha256:${createHash("sha256").update(text).digest("hex")}`;

const itemIdOf = (ref: ItemRef): number | null => {
  const id = typeof ref === "number" ? ref : Number(/^w(\d+)$/.exec(ref)?.[1] ?? NaN);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const stepItemOf = (step: string): number | null => {
  const id = Number(/^w(\d+)\.\d+$/.exec(step)?.[1] ?? NaN);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const parseVars = (json: string): { declared: Record<string, unknown>; engine: Partial<EngineVars> & Record<string, unknown> } => {
  const { [ENGINE_VARS_KEY]: engine, ...declared } = JSON.parse(json) as Record<string, unknown>;
  return { declared, engine: (engine ?? {}) as Partial<EngineVars> & Record<string, unknown> };
};

/** The head of an item's pull request the reader last saw open, and when it first saw it: news of the step (§9). */
interface SeenHead {
  head: string;
  at: string;
}

/** `kept` is the engine part the row had: what a transition does not know of (the head seen and when) stays. */
const varsJson = (item: ItemState, kept: Record<string, unknown> = {}): string => {
  const { request: _request, ...declared } = item.vars;
  const engine: EngineVars & Record<string, unknown> = {
    ...kept,
    began: item.began,
    visits: item.visits,
    edited: item.edited,
    owed: item.owed,
    head: item.head,
    unseen: item.unseen,
  };
  return JSON.stringify({ ...declared, [ENGINE_VARS_KEY]: engine });
};

const freshEngine = (at: string): EngineVars => ({ began: at, visits: {}, edited: false, owed: false, head: null, unseen: false });

const stepOf = (row: StepRow): WorkStep => ({
  id: row.id,
  itemId: row.item_id,
  node: row.node,
  roleKey: row.role_key,
  harness: row.harness,
  outcome: row.outcome,
  note: row.note,
  output: row.output_json === null ? null : (JSON.parse(row.output_json) as Record<string, unknown>),
  againAt: row.again_at,
  startedAt: row.started_at,
  endedAt: row.ended_at,
});

/**
 * The flow engine's ledger (docs/prd/FLOW_ENGINE_PRD.md §6.6, §11). Every writing method is one transaction: it loads
 * the item, asks `advance` for the transition and writes all of what it returns — the item, the step it closed and the
 * one it opened, the effects, the children — and what the transition sets off in other items, or nothing at all.
 * It adds no transition rule of its own.
 */
export class WorkLedger {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #audit: AuditLog;
  readonly #flows: Flows;
  readonly #holder: Holder;

  constructor({ db, clock, audit, flows, holder = () => null }: { db: Db; clock: Clock; audit: AuditLog; flows: Flows; holder?: Holder }) {
    this.#db = db;
    this.#clock = clock;
    this.#audit = audit;
    this.#flows = flows;
    this.#holder = holder;
  }

  // ---- writing ----------------------------------------------------------------------------------------------------

  add(input: AddInput): Decision<WorkItem> {
    return this.write(() => {
      if (input.origin !== undefined) {
        const existing = this.#db.get<{ id: number }>("SELECT id FROM work_items WHERE origin = ?", [input.origin]);
        if (existing) return allow(ReasonCode.OK, this.view(existing.id), { idempotent: true });
      }
      if (input.title.trim() === "") refuse(ReasonCode.INVALID_ARGUMENT, "an item needs a title");
      if (input.request.trim() === "") refuse(ReasonCode.INVALID_ARGUMENT, "an item needs a request");
      if (!this.#db.get("SELECT 1 FROM projects WHERE project_id = ?", [input.projectId])) {
        refuse(ReasonCode.NOT_FOUND, `there is no project ${input.projectId}`);
      }
      if (input.dueAt !== undefined && Number.isNaN(Date.parse(input.dueAt))) {
        refuse(ReasonCode.INVALID_ARGUMENT, `due ${input.dueAt} is not a time; give an ISO 8601 time`);
      }
      if (input.pr !== undefined && !(Number.isSafeInteger(input.pr) && input.pr > 0)) {
        refuse(ReasonCode.INVALID_ARGUMENT, "pr must be a positive integer");
      }
      const repositoryId = input.repositoryId ?? this.primaryRepository(input.projectId);
      if (input.repositoryId !== undefined && !this.#db.get("SELECT 1 FROM repositories WHERE repository_id = ?", [input.repositoryId])) {
        refuse(ReasonCode.NOT_FOUND, `there is no repository ${input.repositoryId}`);
      }
      const flowName = input.flow ?? "code";
      const lookup = this.flowFor(input.projectId, flowName, repositoryId);
      const at = input.at ?? lookup.flow.start;
      if (!nodeOf(lookup.flow, at)) refuse(ReasonCode.INVALID_ARGUMENT, `${at} is not a node of flow ${flowName}`);
      const id = this.insertItem({
        projectId: input.projectId,
        splitStep: null,
        flow: flowName,
        at,
        title: input.title,
        request: input.request,
        repositoryId,
        pr: input.pr ?? null,
        declared: {},
        origin: input.origin ?? null,
        dueAt: input.dueAt === undefined ? null : new Date(input.dueAt).toISOString(),
      });
      this.apply(id, { type: "open" });
      return allow(ReasonCode.OK, this.view(id));
    });
  }

  /** The holder's result for an open step. A result for a step that is no longer open changes nothing and is recorded. */
  done(step: string, outcome: string, more: { set?: Record<string, unknown>; note?: string } = {}): Decision<WorkItem> {
    return this.write(() => {
      const id = this.itemOfStep(step);
      const input: Input = {
        type: "result",
        step,
        outcome,
        ...(more.set === undefined ? {} : { set: more.set }),
        ...(more.note === undefined ? {} : { note: more.note }),
      };
      const row = this.row(id)!;
      const ended = this.#db.get<{ ended_at: string | null }>("SELECT ended_at FROM work_steps WHERE id = ?", [step]);
      if (ended?.ended_at) {
        const open = this.openStepRow(id);
        const reason = open ? `${step} is not open; the open step is ${open.id}` : `${step} is not open; w${id} is ${row.state}`;
        this.#audit.record({
          kind: "WORK_LATE_RESULT",
          projectId: row.project_id,
          evidence: { item: `w${id}`, step, outcome, reason },
        });
        return deny(ReasonCode.CONFLICT, reason, { item: `w${id}`, step });
      }
      this.apply(id, input);
      return allow(ReasonCode.OK, this.view(id));
    });
  }

  /** Nobody is asked about the open step until `until`, a time in the future. */
  wait(step: string, until: string, note?: string): Decision<WorkItem> {
    return this.write(() => {
      const id = this.itemOfStep(step);
      const at = Date.parse(until);
      const now = this.#clock.now().getTime();
      if (Number.isNaN(at)) refuse(ReasonCode.INVALID_ARGUMENT, `until ${until} is not a time; give an ISO 8601 time`);
      if (at <= now) refuse(ReasonCode.INVALID_ARGUMENT, `until ${until} is not in the future`);
      const written = this.#db.run("UPDATE work_steps SET again_at = ?, note = ? WHERE id = ? AND ended_at IS NULL", [
        new Date(at).toISOString(),
        note ?? null,
        step,
      ]);
      if (written.changes !== 1) this.refuseClosedStep(id, step);
      return allow(ReasonCode.OK, this.view(id));
    });
  }

  /** Moves the item from its open step to any node. The move is recorded, with the reason when one is given. */
  move(step: string, node: string, why?: string): Decision<WorkItem> {
    return this.write(() => {
      const id = this.itemOfStep(step);
      this.apply(id, { type: "move", step, node, ...(why === undefined ? {} : { why }) });
      this.#audit.record({
        kind: "WORK_MOVED",
        projectId: this.row(id)!.project_id,
        evidence: { item: `w${id}`, from: step, to: node, reason: why ?? null },
      });
      return allow(ReasonCode.OK, this.view(id));
    });
  }

  edit(item: ItemRef, request: string): Decision<WorkItem> {
    return this.write(() => {
      if (request.trim() === "") refuse(ReasonCode.INVALID_ARGUMENT, "an item needs a request");
      const id = this.itemOf(item);
      this.apply(id, { type: "edit", request });
      return allow(ReasonCode.OK, this.view(id));
    });
  }

  drop(item: ItemRef, why?: string): Decision<WorkItem> {
    return this.write(() => {
      const id = this.itemOf(item);
      this.apply(id, { type: "drop", ...(why === undefined ? {} : { why }) });
      return allow(ReasonCode.OK, this.view(id));
    });
  }

  /** What GitHub shows of the item's pull request now. */
  observePr(item: ItemRef, observation: PrObservation): Decision<WorkItem> {
    return this.write(() => {
      const id = this.itemOf(item);
      this.apply(id, { type: "pr", ...observation });
      return allow(ReasonCode.OK, this.view(id));
    });
  }

  /** Whether `observePr` with this observation would close the item's open step. Writes nothing. */
  wouldMove(item: ItemRef, observation: PrObservation): boolean {
    const id = itemIdOf(item);
    const row = id === null ? undefined : this.row(id);
    if (!row || row.state !== "open") return false;
    const lookup = this.#flows.flowFor(row.project_id, row.flow, row.repository_id);
    if (!lookup.ok) return false;
    const result = advance(lookup.flow, this.state(row), { type: "pr", ...observation });
    return result.ok && result.advance !== null && result.advance.closed !== null;
  }

  /**
   * A dropped item's pull request merged after the drop: one notice to the owner, a `tell_merged` effect on the item's last
   * step. Answers whether this call recorded it; a second call records nothing.
   */
  tellMerged(item: ItemRef, pr: number): Decision<boolean> {
    return this.write(() => {
      const id = this.itemOf(item);
      const row = this.row(id)!;
      if (row.state !== "dropped" || row.pr_number !== pr) {
        return deny(ReasonCode.CONFLICT, `PR ${pr} is not the PR of a dropped item w${id}`, { item: `w${id}` });
      }
      const last = this.#db.get<{ id: string }>("SELECT id FROM work_steps WHERE item_id = ? ORDER BY rowid DESC LIMIT 1", [id]);
      if (!last) return deny(ReasonCode.CONFLICT, `w${id} has no step to tell from`, { item: `w${id}` });
      const written = this.#db.run("INSERT OR IGNORE INTO work_effects (step_id, kind, input_json, at) VALUES (?, 'tell_merged', ?, ?)", [
        last.id,
        JSON.stringify({ item: `w${id}`, pr }),
        this.#clock.nowIso(),
      ]);
      return allow(ReasonCode.OK, written.changes === 1);
    });
  }

  /** Keeps the head the reader sees on an item's open pull request, with the time it first saw it. No transition. */
  noteHead(item: ItemRef, head: string): void {
    const id = itemIdOf(item);
    if (id === null || head === "") return;
    this.#db.tx(() => {
      const row = this.row(id);
      if (!row) return;
      const vars = JSON.parse(row.vars_json) as Record<string, unknown>;
      const engine = (vars[ENGINE_VARS_KEY] ?? {}) as Record<string, unknown>;
      if ((engine["seen"] as Partial<SeenHead> | undefined)?.head === head) return;
      const seen: SeenHead = { head, at: this.#clock.nowIso() };
      this.#db.run("UPDATE work_items SET vars_json = ? WHERE id = ?", [JSON.stringify({ ...vars, [ENGINE_VARS_KEY]: { ...engine, seen } }), id]);
    });
  }

  /** When the reader first saw the head an item's pull request has now; null when it has seen none. */
  headSeenAt(item: ItemRef): string | null {
    const id = itemIdOf(item);
    const row = id === null ? undefined : this.row(id);
    if (!row) return null;
    const at = (parseVars(row.vars_json).engine["seen"] as Partial<SeenHead> | undefined)?.at;
    return typeof at === "string" ? at : null;
  }

  /**
   * A step the CEO holds, or an item at `ceo`, had no news after it was asked: one notice to the owner, a `tell_stuck`
   * effect on that step. Answers whether this call recorded it.
   */
  tellStuck(step: string, input: Record<string, unknown>): boolean {
    return this.#db.run(
      `INSERT OR IGNORE INTO work_effects (step_id, kind, input_json, at)
       SELECT id, 'tell_stuck', ?, ? FROM work_steps WHERE id = ? AND ended_at IS NULL`,
      [JSON.stringify(input), this.#clock.nowIso(), step],
    ).changes === 1;
  }

  /** One `tell_late` for each open item whose due time has passed and that has none, on its latest step. The ids told. */
  recordLate(): number[] {
    return this.#db.tx(() => {
      const now = this.#clock.nowIso();
      const late = this.#db.all<{ id: number; due_at: string; step: string }>(
        `SELECT i.id, i.due_at, (SELECT s.id FROM work_steps s WHERE s.item_id = i.id ORDER BY s.rowid DESC LIMIT 1) AS step
           FROM work_items i
          WHERE i.state = 'open' AND i.due_at IS NOT NULL AND i.due_at <= ?
            AND NOT EXISTS (SELECT 1 FROM work_effects e JOIN work_steps s ON s.id = e.step_id WHERE s.item_id = i.id AND e.kind = 'tell_late')
          ORDER BY i.id`,
        [now],
      );
      return late.filter((row) => row.step !== null && this.#db.run(
        "INSERT OR IGNORE INTO work_effects (step_id, kind, input_json, at) VALUES (?, 'tell_late', ?, ?)",
        [row.step, JSON.stringify({ item: `w${row.id}`, due: row.due_at }), now],
      ).changes === 1).map((row) => row.id);
    });
  }

  // ---- effects ----------------------------------------------------------------------------------------------------

  /** Effects not finished yet, oldest first: `pending` ones, and `started` ones a stop interrupted. */
  pendingEffects(): WorkEffect[] {
    return this.#db.all<{ id: number; step_id: string; item_id: number; kind: string; input_json: string; state: WorkEffect["state"]; at: string }>(
      `SELECT e.id, e.step_id, s.item_id, e.kind, e.input_json, e.state, e.at
         FROM work_effects e JOIN work_steps s ON s.id = e.step_id
        WHERE e.state IN ('pending','started') ORDER BY e.id`,
    ).map((row) => ({
      id: row.id,
      stepId: row.step_id,
      itemId: row.item_id,
      kind: row.kind,
      input: JSON.parse(row.input_json) as Record<string, unknown>,
      state: row.state,
      at: row.at,
    }));
  }

  startEffect(id: number): Decision<number> {
    return this.moveEffect(id, "pending", "started");
  }

  finishEffect(id: number): Decision<number> {
    return this.moveEffect(id, "started", "done");
  }

  /** A pending effect that no longer says anything true (the step or item it was about ended first) is not carried out. */
  cancelEffect(id: number): Decision<number> {
    return this.moveEffect(id, "pending", "cancelled");
  }

  // ---- reading ----------------------------------------------------------------------------------------------------

  get(item: ItemRef): WorkItem | null {
    const id = itemIdOf(item);
    return id !== null && this.row(id) ? this.view(id) : null;
  }

  list(filter: { projectId?: string; state?: WorkItem["state"] } = {}): WorkItem[] {
    return this.#db.all<{ id: number }>(
      `SELECT id FROM work_items WHERE (? IS NULL OR project_id = ?) AND (? IS NULL OR state = ?) ORDER BY id`,
      [filter.projectId ?? null, filter.projectId ?? null, filter.state ?? null, filter.state ?? null],
    ).map((row) => this.view(row.id));
  }

  /** Every open step, with the project it belongs to. */
  openSteps(filter: { projectId?: string; roleKey?: string } = {}): (WorkStep & { projectId: string })[] {
    return this.#db.all<StepRow & { project_id: string }>(
      `SELECT s.*, i.project_id FROM work_steps s JOIN work_items i ON i.id = s.item_id
        WHERE s.ended_at IS NULL AND (? IS NULL OR i.project_id = ?) AND (? IS NULL OR s.role_key = ?)
        ORDER BY s.started_at, s.id`,
      [filter.projectId ?? null, filter.projectId ?? null, filter.roleKey ?? null, filter.roleKey ?? null],
    ).map((row) => ({ ...stepOf(row), projectId: row.project_id }));
  }

  itemForPr(repositoryId: string, pr: number): WorkItem | null {
    const row = this.#db.get<{ id: number }>("SELECT id FROM work_items WHERE repository_id = ? AND pr_number = ?", [repositoryId, pr]);
    return row ? this.view(row.id) : null;
  }

  // ---- the transition ---------------------------------------------------------------------------------------------

  /** One transaction. A refusal anywhere in it, cascades included, rolls all of it back and is answered as a denial. */
  private write<T>(body: () => Decision<T>): Decision<T> {
    const owner = !this.#db.inTransaction;
    try {
      return this.#db.tx(body);
    } catch (error) {
      if (owner && error instanceof Refusal) return error.denial;
      throw error;
    }
  }

  /** Runs one input through `advance` for one item and writes what it returns, with what that sets off. */
  private apply(id: number, input: Input): void {
    const row = this.row(id)!;
    const lookup = this.flowFor(row.project_id, row.flow, row.repository_id);
    const before = this.state(row);
    const result = advance(lookup.flow, before, input);
    if (!result.ok) refuse(ReasonCode.CONFLICT, result.reason, { item: `w${id}` });
    else if (result.advance) this.record(row, before, lookup, input, result.advance);
  }

  private record(row: ItemRow, before: ItemState, lookup: Extract<FlowLookup, { ok: true }>, input: Input, moved: Advance): void {
    const now = this.#clock.nowIso();
    const item = moved.item;
    const id = item.id;

    if (item.pr !== null && item.pr !== before.pr) this.claimPr(item.pr, row.repository_id, row.project_id, id);

    if (input.type === "drop") {
      // Every drop, a cascaded one and one of an item with no open step included, says why where it can be read again.
      this.#audit.record({
        kind: "WORK_DROPPED",
        projectId: row.project_id,
        evidence: { item: `w${id}`, step: moved.closed?.id ?? null, reason: input.why ?? null },
      });
    }

    if (input.type === "move" || input.type === "edit" || input.type === "drop") {
      // A late item stays late when it moves: its notice is the runner's to drop if the item ended first.
      this.#db.run(
        `UPDATE work_effects SET state = 'cancelled'
          WHERE state = 'pending' AND step_id IN (SELECT id FROM work_steps WHERE item_id = ?) AND kind <> 'tell_late'
            AND NOT (kind IN ('tell_done','tell_dropped') AND ? <> 'open')`,
        [id, item.state],
      );
    }

    this.#db.run(
      `UPDATE work_items SET node = ?, state = ?, evidence = ?, pr_number = ?, request = ?, vars_json = ?, updated_at = ?
        WHERE id = ?`,
      [item.node, item.state, item.evidence, item.pr, String(item.vars["request"] ?? row.request), varsJson(item, parseVars(row.vars_json).engine), now, id],
    );

    if (moved.closed) {
      const output = input.type === "result" && input.set !== undefined ? JSON.stringify(input.set) : null;
      const closed = this.#db.run(
        "UPDATE work_steps SET ended_at = ?, outcome = ?, note = ?, output_json = ? WHERE id = ? AND ended_at IS NULL",
        [now, moved.closed.outcome, moved.closed.note, output, moved.closed.id],
      );
      if (closed.changes !== 1) throw new Error(`step ${moved.closed.id} was not open when w${id} closed it`);
    }

    if (moved.opened) {
      const roleKey = moved.opened.to === "cto" ? roleKeyFor(Role.PRIMARY_CTO, { projectId: row.project_id })
        : moved.opened.to === "ceo" ? roleKeyFor(Role.CEO) : null;
      const brief = lookup.brief(moved.opened.node);
      // The session that will do the step is part of its harness (PRD §11): its model and effort, null with no holder.
      const holder = roleKey === null ? null : this.#holder(roleKey);
      this.#db.run("INSERT INTO work_steps (id, item_id, node, role_key, harness, started_at) VALUES (?, ?, ?, ?, ?, ?)", [
        moved.opened.id,
        id,
        moved.opened.node,
        roleKey,
        sha256(JSON.stringify({ flow: lookup.digest, brief: brief?.digest ?? null, model: holder?.model ?? null, effort: holder?.effort ?? null })),
        now,
      ]);
    }

    for (const effect of moved.effects) {
      if (!moved.closed) throw new Error(`w${id} has an effect ${effect.kind} and no step it came from`);
      // What the item's children merged goes with the news of its end, done or dropped.
      const merged = this.childrenMerged(id);
      const effectInput = merged.length > 0 ? { ...effect.input, merged } : effect.input;
      this.#db.run("INSERT INTO work_effects (step_id, kind, input_json, at) VALUES (?, ?, ?, ?)", [
        moved.closed.id,
        effect.kind,
        JSON.stringify(effectInput),
        now,
      ]);
    }

    if (moved.spawn.length > 0) this.spawn(row, item, lookup, moved);

    if (moved.newItem) {
      const origin = `edited:${moved.closed?.id ?? `w${id}`}`;
      if (!this.#db.get("SELECT 1 FROM work_items WHERE origin = ?", [origin])) {
        const newId = this.insertItem({
          projectId: row.project_id,
          splitStep: null,
          flow: row.flow,
          at: lookup.flow.start,
          title: row.title,
          request: moved.newItem.request,
          repositoryId: row.repository_id,
          pr: null,
          declared: {},
          origin,
          dueAt: row.due_at,
        });
        this.apply(newId, { type: "open" });
      }
    }

    if (before.state === "open" && item.state !== "open") this.closedItem(row, item.state);

    if (moved.dropChildren) {
      for (const child of this.openChildren(id)) {
        if (this.row(child)!.state === "open") this.apply(child, { type: "drop", why: `its parent w${id} no longer waits for it` });
      }
    }
  }

  /** The children a split makes, each waiting for the parts it comes after, and opened when it waits for nothing. */
  private spawn(row: ItemRow, parent: ItemState, lookup: Extract<FlowLookup, { ok: true }>, moved: Advance): void {
    const split = moved.opened ? nodeOf(lookup.flow, moved.opened.node) : undefined;
    if (split?.kind !== "split" || !moved.opened) throw new Error(`w${parent.id} made children without opening a split`);
    const childLookup = this.flowFor(row.project_id, split.child.flow, row.repository_id);
    if (!nodeOf(childLookup.flow, split.child.at)) {
      refuse(ReasonCode.CONFLICT, `${split.child.at} is not a node of flow ${split.child.flow}, where ${moved.opened.node} starts its children`);
    }
    const inherited = Object.hasOwn(parent.vars, "risk") ? { risk: parent.vars["risk"] } : {};
    const ids = moved.spawn.map((part) => this.insertItem({
      projectId: row.project_id,
      splitStep: moved.opened!.id,
      flow: split.child.flow,
      at: split.child.at,
      title: part.title,
      request: part.request,
      repositoryId: row.repository_id,
      pr: null,
      declared: { paths: part.paths, ...inherited },
      origin: null,
      dueAt: null,
    }));
    moved.spawn.forEach((part, at) => {
      for (const earlier of part.after) {
        this.#db.run("INSERT INTO work_after (item_id, needs_id) VALUES (?, ?)", [ids[at]!, ids[earlier]!]);
      }
    });
    moved.spawn.forEach((part, at) => {
      if (part.after.length === 0) this.apply(ids[at]!, { type: "open" });
    });
  }

  /** What an item's end sets off: the items that wait for it, and its parent at the split. */
  private closedItem(row: ItemRow, state: "done" | "dropped"): void {
    const dependents = this.#db.all<{ item_id: number }>("SELECT item_id FROM work_after WHERE needs_id = ? ORDER BY item_id", [row.id]);
    for (const { item_id: dependent } of dependents) {
      if (this.row(dependent)!.state !== "open") continue;
      if (state === "dropped") {
        this.apply(dependent, { type: "drop", why: `w${row.id}, which it waits for, was dropped` });
      } else if (!this.openStepRow(dependent) && this.waitsFor(dependent).length === 0) {
        this.apply(dependent, { type: "open" });
      }
    }
    if (row.split_step === null) return;
    const parent = this.#db.get<{ item_id: number }>("SELECT item_id FROM work_steps WHERE id = ?", [row.split_step])!.item_id;
    if (this.openStepRow(parent)?.id !== row.split_step) return;
    const children = this.#db.all<{ id: number; state: string }>("SELECT id, state FROM work_items WHERE split_step = ? ORDER BY id", [row.split_step]);
    if (children.some((child) => child.state === "dropped")) {
      this.apply(parent, { type: "children", outcome: "any_dropped" });
    } else if (children.every((child) => child.state === "done")) {
      this.apply(parent, { type: "children", outcome: "all_done", evidence: children.map((child) => `w${child.id}`).join(",") });
    }
  }

  private insertItem(fields: {
    projectId: string;
    splitStep: string | null;
    flow: string;
    at: string;
    title: string;
    request: string;
    repositoryId: string | null;
    pr: number | null;
    declared: Record<string, unknown>;
    origin: string | null;
    dueAt: string | null;
  }): number {
    const now = this.#clock.nowIso();
    if (fields.pr !== null) this.claimPr(fields.pr, fields.repositoryId, fields.projectId, null);
    const written = this.#db.run(
      `INSERT INTO work_items (project_id, split_step, flow, node, title, request, repository_id, pr_number, vars_json, origin,
                               due_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        fields.projectId,
        fields.splitStep,
        fields.flow,
        fields.at,
        fields.title,
        fields.request,
        fields.repositoryId,
        fields.pr,
        JSON.stringify({ ...fields.declared, [ENGINE_VARS_KEY]: freshEngine(fields.at) }),
        fields.origin,
        fields.dueAt,
        now,
        now,
      ],
    );
    return Number(written.lastInsertRowid);
  }

  /**
   * One pull request belongs to one item. A dropped item gives its own up to the item that goes on with it. An open item the
   * engine made from the pull request by itself (`pr:` origin) gives it up to an item that names it as its result: that item
   * is dropped, and the owner is not told of a drop nobody asked for.
   */
  private claimPr(pr: number, repositoryId: string | null, projectId: string, by: number | null): void {
    const other = this.#db.get<{ id: number; state: string; origin: string | null }>(
      `SELECT id, state, origin FROM work_items WHERE pr_number = ? AND id IS NOT ?
          AND (repository_id = ? OR (? IS NULL AND repository_id IS NULL AND project_id = ?))`,
      [pr, by, repositoryId, repositoryId, projectId],
    );
    if (!other) return;
    if (other.state === "open" && by !== null && other.origin?.startsWith("pr:")) {
      this.apply(other.id, { type: "drop", why: `w${by} took over its PR ${pr}` });
      this.#db.run(
        `UPDATE work_effects SET state = 'cancelled'
          WHERE kind = 'tell_dropped' AND state = 'pending' AND step_id IN (SELECT id FROM work_steps WHERE item_id = ?)`,
        [other.id],
      );
    } else if (other.state !== "dropped") {
      refuse(ReasonCode.CONFLICT, `PR ${pr} is already w${other.id}'s; one PR belongs to one item`, { item: `w${other.id}` });
    }
    this.#db.run("UPDATE work_items SET pr_number = NULL WHERE id = ?", [other.id]);
  }

  private moveEffect(id: number, from: WorkEffect["state"], to: WorkEffect["state"]): Decision<number> {
    return this.write(() => {
      const written = this.#db.run("UPDATE work_effects SET state = ? WHERE id = ? AND state = ?", [to, id, from]);
      if (written.changes === 1) return allow(ReasonCode.OK, id);
      const row = this.#db.get<{ state: string }>("SELECT state FROM work_effects WHERE id = ?", [id]);
      return row
        ? deny(ReasonCode.CONFLICT, `effect ${id} is ${row.state}, not ${from}`, { effect: id })
        : deny(ReasonCode.NOT_FOUND, `there is no effect ${id}`, { effect: id });
    });
  }

  // ---- loading ----------------------------------------------------------------------------------------------------

  private flowFor(projectId: string, name: string, repositoryId: string | null): Extract<FlowLookup, { ok: true }> {
    const lookup = this.#flows.flowFor(projectId, name, repositoryId);
    if (!lookup.ok) return refuse(ReasonCode.NOT_FOUND, lookup.problem, { flow: name });
    return lookup;
  }

  private row(id: number): ItemRow | undefined {
    return this.#db.get<ItemRow>("SELECT * FROM work_items WHERE id = ?", [id]);
  }

  private itemOf(ref: ItemRef): number {
    const id = itemIdOf(ref);
    if (id === null || !this.row(id)) return refuse(ReasonCode.NOT_FOUND, `there is no item ${String(ref)}`);
    return id;
  }

  private itemOfStep(step: string): number {
    const id = stepItemOf(step);
    if (id === null) return refuse(ReasonCode.INVALID_ARGUMENT, `${step} is not a step; a step is named like w12.3`);
    if (!this.#db.get("SELECT 1 FROM work_steps WHERE id = ?", [step])) return refuse(ReasonCode.NOT_FOUND, `there is no step ${step}`);
    return id;
  }

  private refuseClosedStep(id: number, step: string): never {
    const open = this.openStepRow(id);
    return refuse(ReasonCode.CONFLICT, open ? `${step} is not open; the open step is ${open.id}` : `${step} is not open; w${id} has no open step`);
  }

  private openStepRow(id: number): StepRow | undefined {
    return this.#db.get<StepRow>("SELECT * FROM work_steps WHERE item_id = ? AND ended_at IS NULL", [id]);
  }

  private waitsFor(id: number): number[] {
    return this.#db.all<{ needs_id: number }>(
      `SELECT a.needs_id FROM work_after a JOIN work_items n ON n.id = a.needs_id
        WHERE a.item_id = ? AND n.state <> 'done' ORDER BY a.needs_id`,
      [id],
    ).map((row) => row.needs_id);
  }

  private openChildren(id: number): number[] {
    return this.#db.all<{ id: number }>(
      `SELECT id FROM work_items WHERE state = 'open'
          AND split_step IN (SELECT id FROM work_steps WHERE item_id = ?) ORDER BY id`,
      [id],
    ).map((row) => row.id);
  }

  /** The pull requests merged below an item: by its children, and by theirs. */
  private childrenMerged(id: number): number[] {
    return this.#db.all<{ pr_number: number }>(
      `WITH RECURSIVE below(id) AS (
         SELECT i.id FROM work_items i JOIN work_steps s ON s.id = i.split_step WHERE s.item_id = ?
         UNION SELECT i.id FROM work_items i JOIN work_steps s ON s.id = i.split_step JOIN below b ON b.id = s.item_id
       )
       SELECT pr_number FROM work_items WHERE id IN (SELECT id FROM below) AND state = 'done' AND evidence = 'pr:' || pr_number ORDER BY id`,
      [id],
    ).map((row) => row.pr_number);
  }

  private primaryRepository(projectId: string): string | null {
    return this.#db.get<{ repository_id: string }>(
      `SELECT repository_id FROM repositories
        WHERE project_id = ? AND repository_role = 'primary' AND retired_at IS NULL AND registration = 'REGISTERED'
        ORDER BY created_at, repository_id LIMIT 1`,
      [projectId],
    )?.repository_id ?? null;
  }

  private state(row: ItemRow): ItemState {
    const { declared, engine } = parseVars(row.vars_json);
    const open = this.openStepRow(row.id);
    return {
      id: row.id,
      flow: row.flow,
      node: row.node,
      state: row.state,
      began: typeof engine.began === "string" ? engine.began : row.node,
      isChild: row.split_step !== null,
      vars: { ...declared, request: row.request },
      visits: engine.visits ?? {},
      edited: engine.edited === true,
      owed: engine.owed === true,
      pr: row.pr_number,
      head: typeof engine.head === "string" ? engine.head : null,
      unseen: engine.unseen === true,
      steps: this.#db.get<{ n: number }>("SELECT COUNT(*) AS n FROM work_steps WHERE item_id = ?", [row.id])!.n,
      open: open ? { id: open.id, node: open.node } : null,
      evidence: row.evidence,
    };
  }

  private view(id: number): WorkItem {
    const row = this.row(id)!;
    const { declared } = parseVars(row.vars_json);
    const open = this.openStepRow(id);
    return {
      id: row.id,
      projectId: row.project_id,
      splitStep: row.split_step,
      flow: row.flow,
      node: row.node,
      title: row.title,
      request: row.request,
      repositoryId: row.repository_id,
      pr: row.pr_number,
      vars: { ...declared, request: row.request },
      origin: row.origin,
      dueAt: row.due_at,
      state: row.state,
      evidence: row.evidence,
      open: open ? stepOf(open) : null,
      steps: this.#db.get<{ n: number }>("SELECT COUNT(*) AS n FROM work_steps WHERE item_id = ?", [id])!.n,
      waitsFor: this.waitsFor(id),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
