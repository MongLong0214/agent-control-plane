import { createHash } from "node:crypto";

import type { Clock } from "../core/clock.ts";
import { allow, deny, type Decision } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import { Role, roleKeyFor } from "../domain/types.ts";
import { registerProjectWithoutRepository } from "../project/project-id.ts";
import { CanonicalSessionRegistry } from "../registry/canonical-session-registry.ts";
import { advance, approvalIn, type Advance, type Input, type ItemState, type Verdict } from "./advance.ts";
import { nodeOf } from "./flow-file.ts";
import { ENGINE_VARS_KEY, type FlowLookup } from "./flow-source.ts";
import { fold, holderKorean, nodeKorean } from "./board.ts";
import { projectsOfRepository, type WorkSettings } from "./project-settings.ts";
import { closeIssueInput, rankBetween, RANK_GAP } from "./roadmap.ts";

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
  /** `planned`: on the roadmap, not started, no step (PRD §9.1). */
  state: "planned" | "open" | "done" | "dropped";
  evidence: string | null;
  /** The roadmap goal it is under, its place among the planned items of its project, and the GitHub issue it comes from. */
  goal: string | null;
  rank: number | null;
  issue: number | null;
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
  /** For the `project` flow, a project of this name is registered without a repository when there is none. */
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
  /** The roadmap goal, made when the project has none by that name; `goalDue` sets its due time. */
  goal?: string;
  goalDue?: string;
  /** The GitHub issue of the item's repository it comes from, closed when the item ends done. */
  issue?: number;
  /** Declared values to start with. */
  set?: Record<string, unknown>;
}

/** A planned item (`work plan`): on the roadmap of its project, before `before` or at the end, started by `start` or the engine. */
export interface PlanInput {
  projectId: string;
  title: string;
  request: string;
  flow?: string;
  repositoryId?: string;
  dueAt?: string;
  goal?: string;
  goalDue?: string;
  issue?: number;
  before?: ItemRef;
  /** Items it comes after: it is not taken before they are done, and is dropped with them. */
  after?: ItemRef[];
}

/** The role key of a step the owner finishes: the answer to an `ask`. No session holds it, so nothing is delivered for it. */
export const OWNER_ROLE_KEY = "OWNER";

/** The effects the engine carries out itself (`effects/runner.ts`), each the work of its step; the owner's notices are carried out elsewhere. */
export const ENGINE_EFFECT_KINDS = ["ask_owner", "run", "merge", "review"] as const;
const ENGINE_EFFECT_SQL = ENGINE_EFFECT_KINDS.map((kind) => `'${kind}'`).join(", ");
/** What the engine also tells of a step after it closed: the opinions of a passed review (`tell_cto`). */
export const ENGINE_NOTICE_KINDS = ["tell_cto"] as const;

/** An engine effect still to finish, with what its runner needs to know of its step and item. */
export interface EngineEffect extends WorkEffect {
  node: string;
  stepOpen: boolean;
  projectId: string;
  repositoryId: string | null;
  itemState: WorkItem["state"];
}

/**
 * How an engine effect ended: a result for its step, an observation of the item's pull request (a merge is read from it), or
 * only what it did, kept on the effect (an ask that was sent). `output` is kept on the step the result closes.
 */
export type EffectSettlement =
  | { result: { outcome: string; set?: Record<string, unknown>; note?: string; head?: string; output?: Record<string, unknown> }; kept?: Record<string, unknown> }
  | { observation: PrObservation; kept?: Record<string, unknown> }
  /** A head ci never saw: the item goes back to the ci wait, saying why. */
  | { back: string; kept?: Record<string, unknown> }
  | { kept: Record<string, unknown> };

export interface PrObservation {
  pr: number;
  head: string;
  draft: boolean;
  verdict: Verdict;
  log?: string;
  failed?: readonly string[];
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
  state: "planned" | "open" | "done" | "dropped";
  evidence: string | null;
  created_at: string;
  updated_at: string;
  goal_id: number | null;
  rank: number | null;
  issue_number: number | null;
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
  passedCi?: string | null;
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

/** The head of an item's pull request `pull` (`<repository>#<number>`) the reader last saw open, and when it first saw it (§9). */
interface SeenHead {
  pull: string;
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
    passedCi: item.passedCi ?? null,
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
  readonly #settings: ((repositoryId: string) => WorkSettings) | null;

  constructor({ db, clock, audit, flows, holder = () => null, settings = null }: {
    db: Db; clock: Clock; audit: AuditLog; flows: Flows; holder?: Holder;
    /** A repository's settings, whose `cto:` makes it that project's too (`projectsOfRepository`); none: as registered. */
    settings?: ((repositoryId: string) => WorkSettings) | null;
  }) {
    this.#db = db;
    this.#clock = clock;
    this.#audit = audit;
    this.#flows = flows;
    this.#holder = holder;
    this.#settings = settings;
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
      const flowName = input.flow ?? "code";
      const projectId = this.projectOf(input.projectId, flowName);
      // The same add again, as a caller that lost the answer sends it, is answered with the item that is making the project.
      const making = this.makingProject(projectId, flowName, null);
      if (making !== undefined) {
        if (making.title === input.title && making.request === input.request) return allow(ReasonCode.OK, this.view(making.id), { idempotent: true });
        this.refuseSecondProjectItem(projectId, making.id);
      }
      if (input.dueAt !== undefined && Number.isNaN(Date.parse(input.dueAt))) {
        refuse(ReasonCode.INVALID_ARGUMENT, `due ${input.dueAt} is not a time; give an ISO 8601 time`);
      }
      const { pr: setPr, ...declared } = input.set ?? {};
      if (Object.hasOwn(declared, "request") || Object.hasOwn(declared, ENGINE_VARS_KEY)) {
        refuse(ReasonCode.INVALID_ARGUMENT, `--set does not take request or ${ENGINE_VARS_KEY}; the request is the item's own`);
      }
      const pr = input.pr ?? (setPr as number | undefined);
      if (pr !== undefined && !(Number.isSafeInteger(pr) && pr > 0)) {
        refuse(ReasonCode.INVALID_ARGUMENT, "pr must be a positive integer");
      }
      const repositoryId = input.repositoryId ?? this.primaryRepository(projectId);
      if (input.repositoryId !== undefined && !this.#db.get("SELECT 1 FROM repositories WHERE repository_id = ?", [input.repositoryId])) {
        refuse(ReasonCode.NOT_FOUND, `there is no repository ${input.repositoryId}`);
      }
      this.placePr(projectId, repositoryId, pr, "the item", input.issue);
      const lookup = this.flowFor(projectId, flowName, repositoryId);
      // Only an ask sets what the owner approved: an item is not added with it.
      const approval = approvalIn(lookup.flow, declared);
      if (approval !== null) refuse(ReasonCode.CONFLICT, approval);
      // A pull request already made is written down where the engine follows it: at ci, when the flow has one.
      const at = input.at ?? (pr !== undefined && input.set !== undefined && nodeOf(lookup.flow, "ci") ? "ci" : lookup.flow.start);
      if (!nodeOf(lookup.flow, at)) refuse(ReasonCode.INVALID_ARGUMENT, `${at} is not a node of flow ${flowName}`);
      const id = this.insertItem({
        projectId,
        splitStep: null,
        flow: flowName,
        at,
        title: input.title,
        request: input.request,
        repositoryId,
        pr: pr ?? null,
        declared,
        origin: input.origin ?? null,
        dueAt: input.dueAt === undefined ? null : new Date(input.dueAt).toISOString(),
        ...this.roadmapFields(projectId, input),
      });
      this.apply(id, { type: "open" });
      return allow(ReasonCode.OK, this.view(id));
    });
  }

  /** A planned item: no step until `start`, or until the engine takes it as the project's next one. */
  plan(input: PlanInput): Decision<WorkItem> {
    return this.write(() => {
      if (input.title.trim() === "") refuse(ReasonCode.INVALID_ARGUMENT, "an item needs a title");
      if (input.request.trim() === "") refuse(ReasonCode.INVALID_ARGUMENT, "an item needs a request");
      if (!this.#db.get("SELECT 1 FROM projects WHERE project_id = ?", [input.projectId])) {
        refuse(ReasonCode.NOT_FOUND, `there is no project ${input.projectId}`);
      }
      if (input.dueAt !== undefined && Number.isNaN(Date.parse(input.dueAt))) {
        refuse(ReasonCode.INVALID_ARGUMENT, `due ${input.dueAt} is not a time; give an ISO 8601 time`);
      }
      const repositoryId = input.repositoryId ?? this.primaryRepository(input.projectId);
      if (input.repositoryId !== undefined && !this.#db.get("SELECT 1 FROM repositories WHERE repository_id = ?", [input.repositoryId])) {
        refuse(ReasonCode.NOT_FOUND, `there is no repository ${input.repositoryId}`);
      }
      this.placePr(input.projectId, repositoryId, undefined, "the item", input.issue);
      const flowName = input.flow ?? "code";
      const lookup = this.flowFor(input.projectId, flowName, repositoryId);
      const after = (input.after ?? []).map((ref) => this.sameProject(ref, input.projectId, "--after"));
      // It would wait for ever: what comes after a dropped item is dropped with it.
      for (const needs of after) if (this.row(needs)!.state === "dropped") refuse(ReasonCode.CONFLICT, `--after w${needs}: it was dropped`);
      const before = input.before === undefined ? null : this.plannedOf(input.before, input.projectId);
      const id = this.insertItem({
        projectId: input.projectId,
        splitStep: null,
        flow: flowName,
        at: lookup.flow.start,
        title: input.title,
        request: input.request,
        repositoryId,
        pr: null,
        declared: {},
        origin: null,
        dueAt: input.dueAt === undefined ? null : new Date(input.dueAt).toISOString(),
        ...this.roadmapFields(input.projectId, input),
        planned: true,
      });
      for (const needs of new Set(after)) this.#db.run("INSERT INTO work_after (item_id, needs_id) VALUES (?, ?)", [id, needs]);
      this.place(id, input.projectId, before);
      return allow(ReasonCode.OK, this.view(id));
    });
  }

  /** Moves a planned item before another planned item of its project, or to the end. Nothing else is renumbered unless no room is left. */
  reorder(item: ItemRef, before?: ItemRef): Decision<WorkItem> {
    return this.write(() => {
      const id = this.itemOf(item);
      const row = this.row(id)!;
      if (row.state !== "planned") refuse(ReasonCode.CONFLICT, `w${id} is ${row.state}; only a planned item has a place on the roadmap`);
      const target = before === undefined ? null : this.plannedOf(before, row.project_id);
      if (target === id) refuse(ReasonCode.INVALID_ARGUMENT, `w${id} cannot go before itself`);
      this.place(id, row.project_id, target);
      return allow(ReasonCode.OK, this.view(id));
    });
  }

  /**
   * Opens a planned item's first step now, whatever its place. One that waits for items not done yet is open and waits for
   * them. An item already started is answered as it is.
   */
  start(item: ItemRef): Decision<WorkItem> {
    return this.write(() => {
      const id = this.itemOf(item);
      const row = this.row(id)!;
      if (row.state === "open") return allow(ReasonCode.OK, this.view(id), { idempotent: true });
      if (row.state !== "planned") refuse(ReasonCode.CONFLICT, `w${id} is ${row.state}`);
      this.startPlanned(id);
      return allow(ReasonCode.OK, this.view(id));
    });
  }

  /**
   * The engine takes the next item (PRD §9.1): a project with a CTO bound, not suspended, whose CTO holds no open task, starts
   * its first planned item whose `after` items are done. Runs at the end of every write, in its transaction, and on its own.
   */
  takeNext(): Decision<number[]> {
    return this.write(() => allow(ReasonCode.OK, this.nextTaken()));
  }

  /**
   * The holder's result for an open step. A result for a step that is no longer open changes nothing and is recorded.
   * `repositoryId` ties the item to that repository of its project first: the one its pull request is in. A pull request of
   * another repository is refused, and kept as given to the item in a write of its own, so its risk goes with it (`riskHigh`).
   */
  done(step: string, outcome: string, more: { set?: Record<string, unknown>; note?: string; repositoryId?: string } = {}): Decision<WorkItem> {
    const answer = this.write<WorkItem>(() => {
      const id = this.itemOfStep(step);
      const input: Input = {
        type: "result",
        step,
        outcome,
        ...(more.set === undefined ? {} : { set: more.set }),
        ...(more.note === undefined ? {} : { note: more.note }),
      };
      const row = this.row(id)!;
      const ended = this.#db.get<{ ended_at: string | null; outcome: string | null }>("SELECT ended_at, outcome FROM work_steps WHERE id = ?", [step]);
      if (ended?.ended_at) {
        const open = this.openStepRow(id);
        const reason = `${step} is not open; it ended with ${ended.outcome ?? "nothing"} at ${ended.ended_at}; ` +
          (open ? `the open step is ${open.id}` : `w${id} is ${row.state}`);
        this.#audit.record({
          kind: "WORK_LATE_RESULT",
          projectId: row.project_id,
          evidence: { item: `w${id}`, step, outcome, reason },
        });
        return deny(ReasonCode.CONFLICT, reason, { item: `w${id}`, step });
      }
      // What the owner said good to is the copy that was shown, whatever else the caller sets; nothing answers a question
      // hermes has not said it sent.
      const asked = this.askOf(step);
      if (asked !== null && asked.sentAt === undefined) refuse(ReasonCode.CONFLICT, `${step} was not sent yet: nothing answers a question that is not sent`);
      if (asked !== null && outcome === "good" && input.type === "result") input.set = { ...input.set, [asked.sets]: asked.copy };
      if (more.repositoryId === undefined) this.placePr(row.project_id, row.repository_id, more.set?.["pr"], `w${id}`);
      this.apply(id, input, more.repositoryId);
      return allow(ReasonCode.OK, this.view(id));
    });
    const given = answer.allowed ? undefined : answer.evidence["given"];
    if (typeof given === "string" && !this.#db.inTransaction) this.noteHad(stepItemOf(step)!, given, more.set?.["risk"] === "high");
    return answer;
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
      this.change(id, this.row(id)!.project_id, `${step} 기다림: ${new Date(at).toISOString()}까지${note ? ` (${note})` : ""}`);
      return allow(ReasonCode.OK, this.view(id));
    });
  }

  /** What does not work on an open step (`WORK_PROBLEM`), for the harness to learn from (PRD §7, §10). */
  problem(step: string, text: string): Decision<{ item: string; step: string; recorded: true }> {
    return this.write(() => {
      const id = this.itemOfStep(step);
      const open = this.openStepRow(id);
      if (open?.id !== step) this.refuseClosedStep(id, step);
      const row = this.row(id)!;
      this.#audit.record({ kind: "WORK_PROBLEM", projectId: row.project_id, evidence: { item: `w${id}`, step, node: open!.node, problem: text } });
      this.change(id, row.project_id, `${step} 문제: ${text}`);
      return allow(ReasonCode.OK, { item: `w${id}`, step, recorded: true as const });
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
      // Nobody has read a planned item's request yet: it is only written.
      if (this.row(id)!.state === "planned") {
        this.#db.run("UPDATE work_items SET request = ?, updated_at = ? WHERE id = ?", [request, this.#clock.nowIso(), id]);
        this.change(id, this.row(id)!.project_id, `w${id} 요청 고침`);
      } else {
        this.apply(id, { type: "edit", request });
      }
      return allow(ReasonCode.OK, this.view(id));
    });
  }

  drop(item: ItemRef, why?: string): Decision<WorkItem> {
    return this.write(() => {
      const id = this.itemOf(item);
      if (this.row(id)!.state === "planned") this.dropPlanned(id, why ?? null);
      else this.apply(id, { type: "drop", ...(why === undefined ? {} : { why }) });
      return allow(ReasonCode.OK, this.view(id));
    });
  }

  /** What GitHub shows of the item's pull request now; `into`, the repository of a pull request linked to an item of none. */
  observePr(item: ItemRef, observation: PrObservation, into?: string): Decision<WorkItem> {
    return this.write(() => {
      const id = this.itemOf(item);
      this.apply(id, { type: "pr", ...observation }, into);
      return allow(ReasonCode.OK, this.view(id));
    });
  }

  /**
   * The item's pull request is not in `where`, its repository: back to the step whose result gave the number (none: it was
   * given when the item was added), which is told so. It keeps the number: seen at a later read, it is that step's result.
   */
  prMissing(item: ItemRef, pr: number, where: string): Decision<WorkItem> {
    return this.write(() => {
      const id = this.itemOf(item);
      const back = this.#db.get<{ node: string }>(
        "SELECT node FROM work_steps WHERE item_id = ? AND json_extract(output_json, '$.pr') = ? ORDER BY rowid DESC LIMIT 1",
        [id, pr],
      )?.node ?? null;
      this.apply(id, { type: "missing", pr, back, why: `#${pr} is not in ${where}: give it as --set pr=<owner/name>#${pr} or its URL` });
      return allow(ReasonCode.OK, this.view(id));
    });
  }

  /**
   * Whether a pull request is reviewed before it merges, which its merge asks: an item it names, or one that has it, ever had
   * it or was given it (`<repository>#<number>` in its engine's `had`), open or not, has `risk: high`.
   */
  riskHigh(repositoryId: string, pr: number, named: number | null): boolean {
    return this.#db.get(
      `SELECT 1 FROM work_items WHERE json_extract(vars_json, '$.risk') = 'high' AND (id = ? OR (repository_id = ? AND pr_number = ?)
          OR EXISTS (SELECT 1 FROM json_each(vars_json, '$."$".had') WHERE value = ?)) LIMIT 1`,
      [named, repositoryId, pr, `${repositoryId}#${pr}`],
    ) !== undefined;
  }

  /**
   * Keeps `<repository>#<number>` among the pull requests the item had or was given (its engine's `had`), and a high risk the
   * refused result asked for: a high risk never sinks, and the merge of that pull request asks for it (`riskHigh`).
   */
  private noteHad(id: number, pull: string, high: boolean): void {
    this.#db.tx(() => {
      const row = this.row(id);
      if (!row) return;
      const vars = JSON.parse(row.vars_json) as Record<string, unknown>;
      const engine = (vars[ENGINE_VARS_KEY] ?? {}) as Record<string, unknown>;
      const had = Array.isArray(engine["had"]) ? (engine["had"] as string[]) : [];
      if (had.includes(pull) && (!high || vars["risk"] === "high")) return;
      const next = { ...vars, ...(high ? { risk: "high" } : {}), [ENGINE_VARS_KEY]: { ...engine, had: [...new Set([...had, pull])] } };
      this.#db.run("UPDATE work_items SET vars_json = ? WHERE id = ?", [JSON.stringify(next), id]);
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

  /** Keeps the head the reader sees on an item's open pull request `pull`, with the time it first saw it. No transition. */
  noteHead(item: ItemRef, pull: string, head: string): void {
    const id = itemIdOf(item);
    if (id === null || head === "") return;
    this.#db.tx(() => {
      const row = this.row(id);
      if (!row) return;
      const vars = JSON.parse(row.vars_json) as Record<string, unknown>;
      const engine = (vars[ENGINE_VARS_KEY] ?? {}) as Record<string, unknown>;
      const was = engine["seen"] as Partial<SeenHead> | undefined;
      if (was?.head === head && was.pull === pull) return;
      const seen: SeenHead = { pull, head, at: was?.head === head && was.at !== undefined ? was.at : this.#clock.nowIso() };
      this.#db.run("UPDATE work_items SET vars_json = ? WHERE id = ?", [JSON.stringify({ ...vars, [ENGINE_VARS_KEY]: { ...engine, seen } }), id]);
    });
  }

  /**
   * Where an open step that leads to ci starts from, as the reader judged it from commit times (§6.6): `head`, so only
   * another one ends it, or none, so the next one seen does. No transition; nothing when `step` is not open.
   */
  startHead(step: string, head: string | null): void {
    const id = stepItemOf(step);
    if (id === null) return;
    this.#db.tx(() => {
      const row = this.row(id);
      if (!row || this.openStepRow(id)?.id !== step) return;
      const vars = JSON.parse(row.vars_json) as Record<string, unknown>;
      const engine = (vars[ENGINE_VARS_KEY] ?? {}) as Record<string, unknown>;
      this.#db.run("UPDATE work_items SET vars_json = ? WHERE id = ?", [JSON.stringify({ ...vars, [ENGINE_VARS_KEY]: { ...engine, head, unseen: false } }), id]);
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
   * A stuck step the owner hears of: a `tell_stuck` effect on that open step, once for each news it was quiet since
   * (`input.news`). A step keeps one such effect: newer news opens it again with the new input. Answers whether this call
   * recorded it.
   */
  tellStuck(step: string, input: Record<string, unknown> & { news: string }): boolean {
    return this.#db.tx(() => {
      if (!this.#db.get("SELECT 1 FROM work_steps WHERE id = ? AND ended_at IS NULL", [step])) return false;
      const now = this.#clock.nowIso();
      const row = this.#db.get<{ id: number; input_json: string }>("SELECT id, input_json FROM work_effects WHERE step_id = ? AND kind = 'tell_stuck'", [step]);
      if (!row) {
        this.#db.run("INSERT INTO work_effects (step_id, kind, input_json, at) VALUES (?, 'tell_stuck', ?, ?)", [step, JSON.stringify(input), now]);
        return true;
      }
      if ((JSON.parse(row.input_json) as { news?: unknown }).news === input.news) return false;
      this.#db.run("UPDATE work_effects SET state = 'pending', input_json = ?, at = ? WHERE id = ?", [JSON.stringify(input), now, row.id]);
      return true;
    });
  }

  /**
   * A pull request whose `w<number>` names an open item that has another one: kept on the item, so the pass reads it again
   * once the item has none, merged meanwhile or not.
   */
  noteNamedPr(item: ItemRef, pr: number): void {
    const id = itemIdOf(item);
    if (id === null) return;
    this.#db.tx(() => {
      const row = this.row(id);
      if (!row) return;
      const vars = JSON.parse(row.vars_json) as Record<string, unknown>;
      const engine = (vars[ENGINE_VARS_KEY] ?? {}) as Record<string, unknown>;
      const named = Array.isArray(engine["named"]) ? (engine["named"] as number[]) : [];
      if (named.includes(pr)) return;
      this.#db.run("UPDATE work_items SET vars_json = ? WHERE id = ?", [JSON.stringify({ ...vars, [ENGINE_VARS_KEY]: { ...engine, named: [...named, pr] } }), id]);
    });
  }

  /** The pull requests open items of a repository with no pull request were named by (`noteNamedPr`). */
  namedPrs(repositoryId: string): number[] {
    return this.#db.all<{ pr: number }>(
      `SELECT DISTINCT CAST(j.value AS INTEGER) AS pr FROM work_items i, json_each(i.vars_json, '$."$".named') j
        WHERE i.repository_id = ? AND i.state = 'open' AND i.pr_number IS NULL ORDER BY pr`,
      [repositoryId],
    ).map((row) => row.pr);
  }

  /**
   * A problem written on an open step that nobody but the owner can be told of: a `tell_problem` effect on the step, its
   * `problems` the ones not sent yet. A step has one such effect; a later problem goes into it again, or opens it again
   * once it was sent. Answers whether this problem was recorded now; a problem already in it is not recorded twice.
   */
  tellProblem(step: string, problem: { event: number; text: string }, input: Record<string, unknown>): boolean {
    return this.#db.tx(() => {
      const now = this.#clock.nowIso();
      if (!this.#db.get("SELECT 1 FROM work_steps WHERE id = ? AND ended_at IS NULL", [step])) return false;
      const row = this.#db.get<{ id: number; state: string; input_json: string }>(
        "SELECT id, state, input_json FROM work_effects WHERE step_id = ? AND kind = 'tell_problem'",
        [step],
      );
      if (!row) {
        this.#db.run("INSERT INTO work_effects (step_id, kind, input_json, at) VALUES (?, 'tell_problem', ?, ?)", [
          step, JSON.stringify({ ...input, problems: [problem], events: [problem.event] }), now,
        ]);
        return true;
      }
      // `events` is every problem this effect ever carried, so one sent long ago is not told again.
      const before = JSON.parse(row.input_json) as { problems?: { event: number }[]; events?: number[] };
      if (before.events?.includes(problem.event)) return false;
      // Sent already, it is opened again for this problem alone; not sent yet, this one goes with the others.
      const unsent = row.state === "pending" || row.state === "started" ? before.problems ?? [] : [];
      this.#db.run("UPDATE work_effects SET state = 'pending', input_json = ?, at = ? WHERE id = ?", [
        JSON.stringify({ ...input, problems: [...unsent, problem], events: [...(before.events ?? []), problem.event] }), now, row.id,
      ]);
      return true;
    });
  }

  /**
   * One `tell_late` for each open item whose due time has passed and that has none, on its latest step. An item that still
   * waits for the items it comes after has no step of its own: its notice, `tell_late:w<id>`, is kept on the latest step of
   * the nearest item it waits for, and names it in `item`. The ids told.
   */
  recordLate(): number[] {
    return this.#db.tx(() => {
      const now = this.#clock.nowIso();
      const late = this.#db.all<{ id: number; due_at: string; step: string | null }>(
        `SELECT i.id, i.due_at, (SELECT s.id FROM work_steps s WHERE s.item_id = i.id ORDER BY s.rowid DESC LIMIT 1) AS step
           FROM work_items i
          WHERE i.state = 'open' AND i.due_at IS NOT NULL AND i.due_at <= ?
            AND NOT EXISTS (SELECT 1 FROM work_effects e JOIN work_steps s ON s.id = e.step_id WHERE s.item_id = i.id AND e.kind = 'tell_late')
            AND NOT EXISTS (SELECT 1 FROM work_effects e WHERE e.kind = 'tell_late:w' || i.id)
          ORDER BY i.id`,
        [now],
      );
      return late.filter((row) => {
        const input = JSON.stringify({ item: `w${row.id}`, due: row.due_at });
        if (row.step !== null) {
          return this.#db.run("INSERT OR IGNORE INTO work_effects (step_id, kind, input_json, at) VALUES (?, 'tell_late', ?, ?)", [row.step, input, now]).changes === 1;
        }
        const host = this.#db.get<{ id: string }>(
          `WITH RECURSIVE up(id, depth) AS (
             SELECT needs_id, 1 FROM work_after WHERE item_id = ?
             UNION SELECT a.needs_id, up.depth + 1 FROM work_after a JOIN up ON a.item_id = up.id WHERE up.depth < 64
           )
           SELECT s.id FROM up JOIN work_steps s ON s.item_id = up.id ORDER BY up.depth, s.rowid DESC LIMIT 1`,
          [row.id],
        );
        // Nothing it waits for has a step yet: told once one has.
        return host !== undefined && this.#db.run("INSERT OR IGNORE INTO work_effects (step_id, kind, input_json, at) VALUES (?, ?, ?, ?)", [
          host.id, `tell_late:w${row.id}`, input, now,
        ]).changes === 1;
      }).map((row) => row.id);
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

  // ---- engine effects ---------------------------------------------------------------------------------------------

  /** The engine's own effects not finished yet, oldest first. */
  engineEffects(): EngineEffect[] {
    return this.#db.all<{
      id: number; step_id: string; item_id: number; kind: string; input_json: string; state: WorkEffect["state"]; at: string;
      node: string; ended_at: string | null; project_id: string; repository_id: string | null; item_state: WorkItem["state"];
    }>(
      `SELECT e.id, e.step_id, s.item_id, e.kind, e.input_json, e.state, e.at, s.node, s.ended_at, i.project_id, i.repository_id,
              i.state AS item_state
         FROM work_effects e JOIN work_steps s ON s.id = e.step_id JOIN work_items i ON i.id = s.item_id
        WHERE e.state IN ('pending','started') AND e.kind IN (${ENGINE_EFFECT_SQL}, ${ENGINE_NOTICE_KINDS.map((kind) => `'${kind}'`).join(", ")})
        ORDER BY e.id`,
    ).map((row) => ({
      id: row.id,
      stepId: row.step_id,
      itemId: row.item_id,
      kind: row.kind,
      input: JSON.parse(row.input_json) as Record<string, unknown>,
      state: row.state,
      at: row.at,
      node: row.node,
      stepOpen: row.ended_at === null,
      projectId: row.project_id,
      repositoryId: row.repository_id,
      itemState: row.item_state,
    }));
  }

  /**
   * Ends a started engine effect with what really happened, in one transaction with the transition it makes. A result for a
   * step that closed meanwhile, or an observation the item no longer takes, changes nothing but the effect. A second call
   * for the same effect changes nothing.
   */
  settleEffect(id: number, settlement: EffectSettlement): Decision<{ settled: boolean; item: WorkItem | null }> {
    return this.write(() => {
      const effect = this.#db.get<{ step_id: string; state: string; item_id: number; ended_at: string | null; project_id: string }>(
        `SELECT e.step_id, e.state, s.item_id, s.ended_at, i.project_id FROM work_effects e
           JOIN work_steps s ON s.id = e.step_id JOIN work_items i ON i.id = s.item_id WHERE e.id = ?`,
        [id],
      );
      if (!effect) return deny(ReasonCode.NOT_FOUND, `there is no effect ${id}`, { effect: id });
      if (effect.state !== "started") return allow(ReasonCode.OK, { settled: false, item: this.view(effect.item_id) }, { idempotent: true });
      const back = "back" in settlement ? this.backToCi(effect.item_id, effect.step_id, settlement.back) : null;
      const input: Input | null = "result" in settlement
        ? {
          type: "result",
          step: effect.step_id,
          outcome: settlement.result.outcome,
          engine: true,
          ...(settlement.result.set === undefined ? {} : { set: settlement.result.set }),
          ...(settlement.result.note === undefined ? {} : { note: settlement.result.note }),
          ...(settlement.result.head === undefined ? {} : { head: settlement.result.head }),
        }
        : "observation" in settlement ? { type: "pr", ...settlement.observation }
          : typeof back === "string" ? null : back;
      // A step that cannot go back to ci stays where it is with its effect going, tried again, and the quiet rule says why.
      if ("back" in settlement && effect.ended_at === null) {
        const refused = typeof back === "string" ? back : input === null ? "the flow has no ci wait to go back to" : this.refusalOf(effect.item_id, input);
        if (refused !== null) return deny(ReasonCode.CONFLICT, `${effect.step_id} cannot go back to ci: ${refused}`, { effect: id });
      }
      if (input !== null && this.wouldTake(effect.item_id, input)) {
        this.apply(effect.item_id, input);
        const output = "result" in settlement ? settlement.result.output : undefined;
        if (output !== undefined) this.#db.run("UPDATE work_steps SET output_json = ? WHERE id = ?", [JSON.stringify(output), effect.step_id]);
      } else if (input !== null) {
        this.#audit.record({
          kind: "WORK_LATE_RESULT",
          projectId: effect.project_id,
          evidence: { item: `w${effect.item_id}`, step: effect.step_id, outcome: "result" in settlement ? settlement.result.outcome : input.type, reason: "the step or item had moved on" },
        });
      }
      this.#db.run(
        "UPDATE work_effects SET state = 'done', input_json = json_set(input_json, '$.result', json(?)) WHERE id = ? AND state = 'started'",
        [JSON.stringify(settlement.kept ?? {}), id],
      );
      return allow(ReasonCode.OK, { settled: true, item: this.view(effect.item_id) });
    });
  }

  /**
   * Why an engine effect keeps failing, kept on it while it does (`$.failing`), and cleared with null once it goes on: a quiet
   * step of the engine is one whose effect fails (`stall.ts`).
   */
  noteEffectFailing(id: number, reason: string | null): void {
    this.#db.run(
      reason === null
        ? "UPDATE work_effects SET input_json = json_remove(input_json, '$.failing') WHERE id = ? AND json_extract(input_json, '$.failing') IS NOT NULL"
        : "UPDATE work_effects SET input_json = json_set(input_json, '$.failing', ?) WHERE id = ?",
      reason === null ? [id] : [reason, id],
    );
  }

  /** A pending engine effect whose step closed before it started is not carried out. */
  cancelEngineEffect(id: number): boolean {
    return this.#db.run(`UPDATE work_effects SET state = 'cancelled' WHERE id = ? AND state = 'pending' AND kind IN (${ENGINE_EFFECT_SQL})`, [id]).changes === 1;
  }

  /**
   * A problem of a step the engine carries out, recorded as `WORK_PROBLEM` the way a holder's is; once per distinct text, across
   * restarts too. Answers whether it was recorded now.
   */
  recordProblem(step: string, problem: string): boolean {
    return this.#db.tx(() => {
      const row = this.#db.get<{ item_id: number; node: string; project_id: string }>(
        "SELECT s.item_id, s.node, i.project_id FROM work_steps s JOIN work_items i ON i.id = s.item_id WHERE s.id = ?",
        [step],
      );
      if (!row) return false;
      const last = this.#db.get<{ problem: string | null }>(
        `SELECT json_extract(evidence_json, '$.problem') AS problem FROM audit_events
          WHERE kind = 'WORK_PROBLEM' AND json_extract(evidence_json, '$.step') = ? ORDER BY event_id DESC LIMIT 1`,
        [step],
      );
      if (last?.problem === problem) return false;
      this.#audit.record({ kind: "WORK_PROBLEM", projectId: row.project_id, evidence: { item: `w${row.item_id}`, step, node: row.node, problem } });
      this.change(row.item_id, row.project_id, `${step} 문제: ${problem}`);
      return true;
    });
  }

  /**
   * The opinions of a passed review for the project's CTO, as a `tell_cto` effect on the review step: once per step, whoever
   * calls again. Answers whether this call recorded it.
   */
  tellCto(step: string, projectId: string, text: string): boolean {
    return this.#db.run(
      "INSERT OR IGNORE INTO work_effects (step_id, kind, input_json, at) VALUES (?, 'tell_cto', ?, ?)",
      [step, JSON.stringify({ step, project: projectId, text }), this.#clock.nowIso()],
    ).changes === 1;
  }

  /** The `ask` of a step: the name its approval sets and, once sent, the copy that was shown and when. Null for another step. */
  askOf(step: string): { sets: string; state: WorkEffect["state"]; copy?: unknown; sentAt?: string; again?: boolean } | null {
    const row = this.#db.get<{ input_json: string; state: WorkEffect["state"] }>(
      "SELECT input_json, state FROM work_effects WHERE step_id = ? AND kind = 'ask_owner'",
      [step],
    );
    if (!row) return null;
    const input = JSON.parse(row.input_json) as { sets?: unknown; result?: { copy?: unknown; sentAt?: unknown; again?: unknown } };
    const sent = row.state === "done" && typeof input.result?.sentAt === "string";
    return {
      sets: String(input.sets ?? ""),
      state: row.state,
      ...(sent ? { copy: input.result!.copy, sentAt: input.result!.sentAt as string, again: input.result!.again === true } : {}),
    };
  }

  /** A numberless answer applied to `step`, by when it was written, its outcome and its words' digest: the same call again finds it. */
  answered(step: string, key: { at: string; outcome: string; digest: string }): void {
    const row = this.#db.get<{ item_id: number; project_id: string }>(
      "SELECT s.item_id, i.project_id FROM work_steps s JOIN work_items i ON i.id = s.item_id WHERE s.id = ?",
      [step],
    );
    if (row) this.#audit.record({ kind: "WORK_ANSWERED", projectId: row.project_id, evidence: { item: `w${row.item_id}`, step, ...key } });
  }

  /** Every open question to the owner: its step, item, title and when it was sent (null while it is not). */
  openQuestions(): { step: string; item: number; title: string; sentAt: string | null }[] {
    return this.#db.all<{ id: string; item_id: number; title: string }>(
      `SELECT s.id, s.item_id, i.title FROM work_steps s JOIN work_items i ON i.id = s.item_id
        WHERE s.ended_at IS NULL AND s.role_key = ? ORDER BY s.started_at, s.id`,
      [OWNER_ROLE_KEY],
    ).map((row) => ({ step: row.id, item: row.item_id, title: row.title, sentAt: this.askOf(row.id)?.sentAt ?? null }));
  }

  /**
   * The step back to the ci wait the item last passed, for a step that found a head ci never saw; the flow's ci when it passed
   * none. Null for a flow without one; why, when the item or its flow cannot be read.
   */
  private backToCi(itemId: number, step: string, why: string): Input | string | null {
    const row = this.row(itemId);
    if (!row) return `there is no item w${itemId}`;
    const lookup = this.#flows.flowFor(row.project_id, row.flow, row.repository_id);
    if (!lookup.ok) return lookup.problem;
    const checks = (node: string): boolean => {
      const def = nodeOf(lookup.flow, node);
      return def?.kind === "wait" && def.for === "github.checks";
    };
    const passed = this.#db.all<{ node: string }>(
      "SELECT node FROM work_steps WHERE item_id = ? AND rowid < (SELECT rowid FROM work_steps WHERE id = ?) ORDER BY rowid DESC",
      [itemId, step],
    ).find((one) => checks(one.node))?.node ?? Object.keys(lookup.flow.nodes).find(checks);
    return passed === undefined ? null : { type: "move", step, node: passed, why };
  }

  /** Why the item would refuse `input` now, or null when it would take it; nothing is written. */
  private refusalOf(id: number, input: Input): string | null {
    const row = this.row(id);
    if (!row) return `there is no item w${id}`;
    const lookup = this.#flows.flowFor(row.project_id, row.flow, row.repository_id);
    if (!lookup.ok) return lookup.problem;
    const result = advance(lookup.flow, this.state(row), input);
    return result.ok ? null : result.reason;
  }

  /** Whether `input` would be taken by the item now, with nothing written. */
  private wouldTake(id: number, input: Input): boolean {
    const row = this.row(id);
    if (!row) return false;
    const lookup = this.#flows.flowFor(row.project_id, row.flow, row.repository_id);
    if (!lookup.ok) return false;
    const result = advance(lookup.flow, this.state(row), input);
    return result.ok && result.advance !== null;
  }

  /** A pending effect that no longer says anything true (the step or item it was about ended first) is not carried out. */
  cancelEffect(id: number): Decision<number> {
    return this.write(() => {
      // A started one too: a send that failed is not repeated once what it says is no longer true.
      const written = this.#db.run("UPDATE work_effects SET state = 'cancelled' WHERE id = ? AND state IN ('pending','started')", [id]);
      return written.changes === 1 ? allow(ReasonCode.OK, id) : deny(ReasonCode.CONFLICT, `effect ${id} is not pending or started`, { effect: id });
    });
  }

  // ---- reading ----------------------------------------------------------------------------------------------------

  get(item: ItemRef): WorkItem | null {
    const id = itemIdOf(item);
    return id !== null && this.row(id) ? this.view(id) : null;
  }

  list(filter: { projectId?: string; state?: WorkItem["state"]; states?: WorkItem["state"][] } = {}): WorkItem[] {
    const states = filter.states ?? (filter.state === undefined ? null : [filter.state]);
    return this.#db.all<{ id: number }>(
      `SELECT id FROM work_items WHERE (? IS NULL OR project_id = ?) AND (? IS NULL OR state IN (SELECT value FROM json_each(?))) ORDER BY id`,
      [filter.projectId ?? null, filter.projectId ?? null, states === null ? null : 1, JSON.stringify(states ?? [])],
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

  /** The open item of the repository, with no pull request now, that had this one last (`had`). */
  itemThatHad(repositoryId: string, pr: number): WorkItem | null {
    const row = this.#db.get<{ id: number }>(
      `SELECT id FROM work_items WHERE repository_id = ? AND state = 'open' AND pr_number IS NULL
          AND EXISTS (SELECT 1 FROM json_each(vars_json, '$."$".had') WHERE value = ?) ORDER BY updated_at DESC, id DESC LIMIT 1`,
      [repositoryId, `${repositoryId}#${pr}`],
    );
    return row ? this.view(row.id) : null;
  }

  // ---- the transition ---------------------------------------------------------------------------------------------

  /** One transaction. A refusal anywhere in it, cascades included, rolls all of it back and is answered as a denial. */
  private write<T>(body: () => Decision<T>): Decision<T> {
    const owner = !this.#db.inTransaction;
    try {
      return this.#db.tx(() => {
        const answer = body();
        // What this write freed is taken in the same transaction, so a stop anywhere starts the next item once or not at all.
        const taken = this.nextTaken();
        const value = answer.allowed ? (answer.value as { id?: unknown; projectId?: unknown } | null) : null;
        if (taken.length > 0 && answer.allowed && typeof value?.id === "number" && typeof value.projectId === "string") {
          return { ...answer, value: this.view(value.id) as T };
        }
        return answer;
      });
    } catch (error) {
      if (owner && error instanceof Refusal) return error.denial;
      throw error;
    }
  }

  /** Runs one input through `advance` for one item and writes what it returns, with what that sets off; `into`, its repository. */
  private apply(id: number, input: Input, into?: string): void {
    const row = this.row(id)!;
    if (row.state === "planned") refuse(ReasonCode.CONFLICT, `w${id} is planned and has not started; agentctl work start w${id}`, { item: `w${id}` });
    const placed = into === undefined || into === row.repository_id ? row.repository_id : this.placeIn(row, into, input);
    const lookup = this.flowFor(row.project_id, row.flow, placed);
    const before = this.state(row);
    const result = advance(lookup.flow, before, input);
    if (!result.ok) refuse(ReasonCode.CONFLICT, result.reason, { item: `w${id}` });
    else if (result.advance) this.record({ ...row, repository_id: placed }, before, lookup, input, result.advance);
  }

  /**
   * The repository an item of none is tied to now, with its pull request in the same write. An item's repository is set
   * once: a pull request of another repository is not this item's, and one of another project's repository never is.
   */
  private placeIn(row: ItemRow, repositoryId: string, input: Input): string {
    const name = (id: string | null): string => (id === null ? "" : this.#db.get<{ identity: string }>("SELECT identity FROM repositories WHERE repository_id = ?", [id])?.identity.replace(/^github:/u, "") ?? id);
    const repo = this.#db.get<{ project_id: string | null }>("SELECT project_id FROM repositories WHERE repository_id = ? AND retired_at IS NULL", [repositoryId]);
    if (!repo) return refuse(ReasonCode.NOT_FOUND, `there is no repository ${repositoryId}`);
    if (!this.projectsOf(repositoryId, repo.project_id).includes(row.project_id)) return refuse(ReasonCode.CONFLICT, `${name(repositoryId)} is not a repository of w${row.id}'s project ${row.project_id}`, { item: `w${row.id}` });
    if (row.repository_id !== null) {
      const pr = input.type === "result" ? input.set?.["pr"] : input.type === "pr" ? input.pr : undefined;
      const risk = [(JSON.parse(row.vars_json) as Record<string, unknown>)["risk"], input.type === "result" ? input.set?.["risk"] : null].includes("high") ? " --set risk=high" : "";
      return refuse(ReasonCode.CONFLICT, pr === undefined ? `w${row.id} is of ${name(row.repository_id)}, and an item's repository is set once`
        : `w${row.id} is of ${name(row.repository_id)}: #${String(pr)} is in ${name(repositoryId)}; ` +
          `agentctl work add "<title>" --project ${row.project_id} --repo ${name(repositoryId)} --set pr=${String(pr)}${risk} makes the item for it`,
      { item: `w${row.id}`, ...(pr === undefined ? {} : { given: `${repositoryId}#${String(pr)}` }) });
    }
    this.change(row.id, row.project_id, `w${row.id} 저장소: ${name(repositoryId)}`);
    return repositoryId;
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

    if (input.type === "edit") this.change(id, row.project_id, `w${id} 요청 고침`);
    if (input.type === "move") this.change(id, row.project_id, `w${id} 옮김: ${row.node} → ${input.node}${input.why ? ` (${input.why})` : ""}`);

    if (input.type === "move" || input.type === "edit" || input.type === "drop") {
      // A late item stays late when it moves: its notice is the runner's to drop if the item ended first.
      this.#db.run(
        `UPDATE work_effects SET state = 'cancelled'
          WHERE state = 'pending' AND step_id IN (SELECT id FROM work_steps WHERE item_id = ?) AND kind NOT LIKE 'tell_late%'
            AND NOT (kind IN ('tell_done','tell_dropped','close_issue') AND ? <> 'open')`,
        [id, item.state],
      );
    }

    this.#db.run(
      `UPDATE work_items SET repository_id = ?, node = ?, state = ?, evidence = ?, pr_number = ?, request = ?, vars_json = ?, updated_at = ?
        WHERE id = ?`,
      [row.repository_id, item.node, item.state, item.evidence, item.pr, String(item.vars["request"] ?? row.request), varsJson(item, parseVars(row.vars_json).engine), now, id],
    );
    // The pull requests it ever had, which a merge of one asks of (`riskHigh`).
    if (before.pr !== null && item.pr !== before.pr) this.noteHad(id, `${row.repository_id ?? ""}#${before.pr}`, false);

    if (moved.closed) {
      const output = input.type === "result" && input.set !== undefined ? JSON.stringify(input.set) : null;
      const closed = this.#db.run(
        "UPDATE work_steps SET ended_at = ?, outcome = ?, note = ?, output_json = ? WHERE id = ? AND ended_at IS NULL",
        [now, moved.closed.outcome, moved.closed.note, output, moved.closed.id],
      );
      if (closed.changes !== 1) throw new Error(`step ${moved.closed.id} was not open when w${id} closed it`);
      // What the engine was to do for a step that closed is not done: a started one is left to finish and be read.
      this.#db.run(`UPDATE work_effects SET state = 'cancelled' WHERE step_id = ? AND state = 'pending' AND kind IN (${ENGINE_EFFECT_SQL})`, [moved.closed.id]);
      const note = moved.closed.note ? ` (${moved.closed.note})` : "";
      this.change(id, row.project_id, `${moved.closed.id} 닫힘: ${before.open?.node ?? row.node} ${moved.closed.outcome}${note}`);
    }

    if (moved.opened) {
      const roleKey = moved.opened.to === "cto" ? roleKeyFor(Role.PRIMARY_CTO, { projectId: row.project_id })
        : moved.opened.to === "ceo" ? roleKeyFor(Role.CEO) : moved.opened.to === "owner" ? OWNER_ROLE_KEY : null;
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
      const kind = nodeOf(lookup.flow, moved.opened.node)?.kind ?? (moved.opened.node === "ceo" ? "task" : null);
      this.change(id, row.project_id, `${moved.opened.id} 열림: ${nodeKorean(moved.opened.node, kind)} · ${holderKorean(roleKey, kind) ?? "엔진"}`);
    }

    for (const effect of moved.effects) {
      const stepId = effect.step ?? moved.closed?.id;
      if (stepId === undefined) throw new Error(`w${id} has an effect ${effect.kind} and no step it came from`);
      // What the item's children merged goes with the news of its end, done or dropped.
      const merged = effect.step === undefined ? this.childrenMerged(id) : [];
      const told = effect.kind === "tell_dropped" && row.flow === "project" ? this.projectLeft(row.project_id, item.vars, effect.input) : effect.input;
      const effectInput = merged.length > 0 ? { ...told, merged } : told;
      this.#db.run("INSERT INTO work_effects (step_id, kind, input_json, at) VALUES (?, ?, ?, ?)", [
        stepId,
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

    if (before.state === "open" && item.state === "done") this.change(id, row.project_id, `w${id} 완료 (${item.evidence ?? ""})`);
    if (before.state === "open" && item.state === "dropped") this.change(id, row.project_id, `w${id} 버림${input.type === "drop" && input.why ? ` (${input.why})` : ""}`);
    if (before.state === "open" && item.state === "done" && row.issue_number !== null) this.closeIssueLater(row, moved.closed?.id ?? null, item);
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
      const now = this.row(dependent)!.state;
      // A planned item waits on the roadmap: dropped with what it comes after, taken by the engine once that is done.
      if (now === "planned" && state === "dropped") this.dropPlanned(dependent, `w${row.id}, which it comes after, was dropped`);
      if (now !== "open") continue;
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
    goalId?: number | null;
    issue?: number | null;
    planned?: boolean;
  }): number {
    const now = this.#clock.nowIso();
    if (fields.pr !== null) this.claimPr(fields.pr, fields.repositoryId, fields.projectId, null);
    const written = this.#db.run(
      `INSERT INTO work_items (project_id, split_step, flow, node, title, request, repository_id, pr_number, vars_json, origin,
                               due_at, created_at, updated_at, goal_id, issue_number, state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        fields.goalId ?? null,
        fields.issue ?? null,
        fields.planned === true ? "planned" : "open",
      ],
    );
    const id = Number(written.lastInsertRowid);
    const parent = fields.splitStep === null ? null : this.#db.get<{ item_id: number }>("SELECT item_id FROM work_steps WHERE id = ?", [fields.splitStep])?.item_id;
    const how = fields.planned === true ? "로드맵에 올림" : parent ? `w${parent}의 하위로 추가` : "추가";
    this.change(id, fields.projectId, `w${id} ${how}: ${fields.title}${fields.pr === null ? "" : ` (PR #${fields.pr})`}`);
    return id;
  }

  /** One line of `work brief --since`, written in the transaction of the change it tells. */
  private change(itemId: number, projectId: string, line: string): void {
    const name = this.#db.get<{ name: string }>("SELECT name FROM projects WHERE project_id = ?", [projectId])?.name ?? projectId;
    // One line: a title, note or reason with a line break in it is folded.
    this.#db.run("INSERT INTO work_changes (item_id, project_id, at, line) VALUES (?, ?, ?, ?)", [itemId, projectId, this.#clock.nowIso(), fold(`${name} ${line}`)]);
  }

  // ---- the roadmap ------------------------------------------------------------------------------------------------

  /** The goal and issue an added or planned item names; a goal the project has not got yet is made. */
  private roadmapFields(projectId: string, input: { goal?: string; goalDue?: string; issue?: number }): { goalId: number | null; issue: number | null } {
    if (input.issue !== undefined && !(Number.isSafeInteger(input.issue) && input.issue > 0)) {
      refuse(ReasonCode.INVALID_ARGUMENT, "an issue is a positive integer");
    }
    if (input.goalDue !== undefined && input.goal === undefined) refuse(ReasonCode.INVALID_ARGUMENT, "a goal's due time needs the goal it is for: --goal");
    if (input.goal === undefined) return { goalId: null, issue: input.issue ?? null };
    const name = input.goal.trim();
    if (name === "") refuse(ReasonCode.INVALID_ARGUMENT, "a goal needs a name");
    if (input.goalDue !== undefined && Number.isNaN(Date.parse(input.goalDue))) {
      refuse(ReasonCode.INVALID_ARGUMENT, `goal due ${input.goalDue} is not a time; give an ISO 8601 time`);
    }
    const due = input.goalDue === undefined ? null : new Date(input.goalDue).toISOString();
    this.#db.run("INSERT OR IGNORE INTO work_goals (project_id, name, due_at, created_at) VALUES (?, ?, ?, ?)", [projectId, name, due, this.#clock.nowIso()]);
    if (due !== null) this.#db.run("UPDATE work_goals SET due_at = ? WHERE project_id = ? AND name = ?", [due, projectId, name]);
    const goal = this.#db.get<{ id: number }>("SELECT id FROM work_goals WHERE project_id = ? AND name = ?", [projectId, name])!;
    return { goalId: goal.id, issue: input.issue ?? null };
  }

  /** An item of `projectId`, for an option that names one. */
  private sameProject(ref: ItemRef, projectId: string, option: string): number {
    const id = this.itemOf(ref);
    if (this.row(id)!.project_id !== projectId) refuse(ReasonCode.INVALID_ARGUMENT, `${option} w${id} is an item of another project`);
    return id;
  }

  private plannedOf(ref: ItemRef, projectId: string): number {
    const id = this.sameProject(ref, projectId, "--before");
    const state = this.row(id)!.state;
    if (state !== "planned") refuse(ReasonCode.CONFLICT, `--before w${id}: it is ${state}, and only planned items have a place`);
    return id;
  }

  /** Gives `id` the rank before `before` (null: after the last planned item); the others are renumbered only when no room is left. */
  private place(id: number, projectId: string, before: number | null): void {
    const ranked = (): { id: number; rank: number | null }[] => this.#db.all<{ id: number; rank: number | null }>(
      "SELECT id, rank FROM work_items WHERE project_id = ? AND state = 'planned' AND id <> ? ORDER BY rank IS NULL, rank, id",
      [projectId, id],
    );
    const between = (items: { id: number; rank: number | null }[]): number | null => {
      if (before === null) return rankBetween(items.at(-1)?.rank ?? null, null);
      const at = items.findIndex((item) => item.id === before);
      return rankBetween(at > 0 ? items[at - 1]!.rank : null, items[at]!.rank);
    };
    let items = ranked();
    let rank = items.some((item) => item.rank === null) ? null : between(items);
    if (rank === null) {
      items.forEach((item, at) => this.#db.run("UPDATE work_items SET rank = ? WHERE id = ?", [(at + 1) * RANK_GAP, item.id]));
      items = ranked();
      rank = between(items)!;
    }
    this.#db.run("UPDATE work_items SET rank = ? WHERE id = ?", [rank, id]);
  }

  /** Opens a planned item at its flow's start as it is now; one that waits for items not done yet waits open, with no step. */
  private startPlanned(id: number): void {
    const row = this.row(id)!;
    const making = this.makingProject(row.project_id, row.flow, id);
    if (making !== undefined) this.refuseSecondProjectItem(row.project_id, making.id);
    const lookup = this.flowFor(row.project_id, row.flow, row.repository_id);
    const { declared } = parseVars(row.vars_json);
    const start = lookup.flow.start;
    this.#db.run("UPDATE work_items SET state = 'open', node = ?, vars_json = ?, updated_at = ? WHERE id = ?", [
      start,
      JSON.stringify({ ...declared, [ENGINE_VARS_KEY]: freshEngine(start) }),
      this.#clock.nowIso(),
      id,
    ]);
    this.#audit.record({ kind: "WORK_STARTED", projectId: row.project_id, evidence: { item: `w${id}` } });
    this.change(id, row.project_id, `w${id} 시작: ${row.title}`);
    if (this.waitsFor(id).length === 0) this.apply(id, { type: "open" });
  }

  /** A planned item was never promised as running work: dropped with no notice, and what comes after it with it. */
  private dropPlanned(id: number, why: string | null): void {
    const row = this.row(id)!;
    this.#db.run("UPDATE work_items SET state = 'dropped', updated_at = ? WHERE id = ?", [this.#clock.nowIso(), id]);
    this.#audit.record({ kind: "WORK_DROPPED", projectId: row.project_id, evidence: { item: `w${id}`, step: null, reason: why } });
    this.change(id, row.project_id, `w${id} 버림${why ? ` (${why})` : ""}`);
    this.closedItem(row, "dropped");
  }

  /** Starts each free project's next planned item, as many as leave it free; the ids started. */
  private nextTaken(): number[] {
    const started: number[] = [];
    const projects = this.#db.all<{ project_id: string }>(
      `SELECT DISTINCT i.project_id FROM work_items i JOIN projects p ON p.project_id = i.project_id
        WHERE i.state = 'planned' AND p.retired_at IS NULL AND p.suspended = 0 ORDER BY i.project_id`,
    );
    for (const { project_id: projectId } of projects) {
      const cto = roleKeyFor(Role.PRIMARY_CTO, { projectId });
      if (!this.#db.get("SELECT 1 FROM assignments WHERE role_key = ? AND status = 'ACTIVE'", [cto])) continue;
      for (;;) {
        // Free: its CTO holds no open task. Waits, splits and what the CEO or the owner holds do not count.
        if (this.#db.get("SELECT 1 FROM work_steps WHERE role_key = ? AND ended_at IS NULL LIMIT 1", [cto])) break;
        // One whose flow does not read now, or that would be a second item making the project, is passed over rather than
        // refusing the write it rides on.
        const next = this.#db.all<{ id: number; flow: string; repository_id: string | null }>(
          `SELECT i.id, i.flow, i.repository_id FROM work_items i WHERE i.project_id = ? AND i.state = 'planned'
              AND NOT EXISTS (SELECT 1 FROM work_after a JOIN work_items n ON n.id = a.needs_id WHERE a.item_id = i.id AND n.state <> 'done')
            ORDER BY i.rank IS NULL, i.rank, i.id`,
          [projectId],
        ).find((item) => this.#flows.flowFor(projectId, item.flow, item.repository_id).ok && this.makingProject(projectId, item.flow, item.id) === undefined);
        if (!next) break;
        this.startPlanned(next.id);
        started.push(next.id);
      }
    }
    return started;
  }

  /** An item from an issue that ends done closes the issue later, once, through `gh` (`IssueCloser`). */
  private closeIssueLater(row: ItemRow, closedStep: string | null, item: ItemState): void {
    const repository = row.repository_id === null ? undefined
      : this.#db.get<{ identity: string }>("SELECT identity FROM repositories WHERE repository_id = ?", [row.repository_id]);
    const step = closedStep ?? this.#db.get<{ id: string }>("SELECT id FROM work_steps WHERE item_id = ? ORDER BY rowid DESC LIMIT 1", [row.id])?.id;
    const input = repository === undefined || step === undefined ? null
      : closeIssueInput({ item: row.id, issue: row.issue_number!, identity: repository.identity, evidence: item.evidence, merged: this.childrenMerged(row.id) });
    if (input === null) return;
    this.#db.run("INSERT OR IGNORE INTO work_effects (step_id, kind, input_json, at) VALUES (?, 'close_issue', ?, ?)", [
      step!,
      JSON.stringify(input),
      this.#clock.nowIso(),
    ]);
  }

  /**
   * One pull request belongs to one item. A dropped item gives its own up to the item that goes on with it. An open item the
   * engine made from the pull request by itself (`pr:` origin) gives it up to an item that names it as its result, or to one
   * `work add` makes for it (`by` null): that item is dropped, and the owner is not told of a drop nobody asked for. The item
   * it was taken from keeps it among those it had (`riskHigh`).
   */
  private claimPr(pr: number, repositoryId: string | null, projectId: string, by: number | null): void {
    const other = this.#db.get<{ id: number; state: string; origin: string | null }>(
      `SELECT id, state, origin FROM work_items WHERE pr_number = ? AND id IS NOT ?
          AND (repository_id = ? OR (? IS NULL AND repository_id IS NULL AND project_id = ?))`,
      [pr, by, repositoryId, repositoryId, projectId],
    );
    if (!other) return;
    if (other.state === "open" && other.origin?.startsWith("pr:")) {
      const taker = by === null ? "a new item" : `w${by}`;
      if (this.touched(other.id)) {
        // Somebody worked on it: it keeps its request, parts and followers and goes on without the PR; its CTO is told.
        this.#audit.record({ kind: "WORK_PR_TAKEN", projectId, evidence: { item: `w${other.id}`, by: taker, pr } });
        this.change(other.id, projectId, `w${other.id}의 PR #${pr}을 ${taker}가 가져갔습니다`);
      } else {
        this.apply(other.id, { type: "drop", why: `${taker} took over its PR ${pr}` });
        this.#db.run(
          `UPDATE work_effects SET state = 'cancelled'
            WHERE kind = 'tell_dropped' AND state = 'pending' AND step_id IN (SELECT id FROM work_steps WHERE item_id = ?)`,
          [other.id],
        );
      }
    } else if (other.state !== "dropped") {
      refuse(ReasonCode.CONFLICT, `PR ${pr} is already w${other.id}'s; one PR belongs to one item`, { item: `w${other.id}` });
    }
    this.noteHad(other.id, `${repositoryId ?? ""}#${pr}`, false);
    this.#db.run("UPDATE work_items SET pr_number = NULL WHERE id = ?", [other.id]);
  }

  /**
   * Whether anybody worked on an item: a result or an edit closed one of its steps, somebody moved it (not the engine sending it
   * back to ci), it was split into parts, or another item comes after it.
   */
  private touched(id: number): boolean {
    return this.#db.get(
      `SELECT 1 WHERE EXISTS (SELECT 1 FROM work_steps WHERE item_id = ? AND ended_at IS NOT NULL AND (role_key IS NOT NULL OR outcome = 'edited'))
          OR EXISTS (SELECT 1 FROM audit_events WHERE kind = 'WORK_MOVED' AND json_extract(evidence_json, '$.item') = ?)
          OR EXISTS (SELECT 1 FROM work_after WHERE needs_id = ?)
          OR EXISTS (SELECT 1 FROM work_items c JOIN work_steps s ON s.id = c.split_step WHERE s.item_id = ?)`,
      [id, `w${id}`, id, id],
    ) !== undefined;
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

  /** A dropped project item takes nothing down: the owner is told, with the reason, what stays as it was. */
  private projectLeft(projectId: string, vars: Record<string, unknown>, input: Record<string, unknown>): Record<string, unknown> {
    const repositories = this.#db.all<{ identity: string; checkout_path: string }>(
      "SELECT identity, checkout_path FROM repositories WHERE project_id = ? AND retired_at IS NULL ORDER BY created_at", [projectId]);
    // The CTO as the rest of ACP finds it: its entitlement, or the conversation a handover moved it to.
    let cto: { session_uuid: string; buzz_address: string } | undefined;
    try {
      const entry = new CanonicalSessionRegistry(this.#db).effective().find((one) => one.projectId === projectId);
      cto = entry ? { session_uuid: entry.sessionUuid, buzz_address: entry.buzzAddress ?? "?" } : undefined;
    } catch {
      cto = undefined;
    }
    const left = [
      ...repositories.map((one) => `저장소 ${one.identity.replace(/^github:/u, "")} (${one.checkout_path})`),
      ...(cto ? [`CTO 대화 ${cto.session_uuid}, Buzz 방 ${cto.buzz_address}`] : []),
    ];
    const said = typeof input["why"] === "string" && input["why"].trim() !== "" ? [input["why"]] : [];
    // Before cto create the ledger knows of no repository; one project create made is on GitHub under the file's name.
    const file = typeof vars["project_file"] === "string" ? ` 프로젝트 파일 ${vars["project_file"]}의 저장소가 GitHub에 있다면 그것도 남아 있습니다.` : "";
    const what = left.length > 0 ? `남겨 둔 것: ${left.join(", ")}.` : `등록된 저장소와 CTO는 없습니다.${file}`;
    return { ...input, why: [...said, what].join(" · ") };
  }

  /**
   * The item's project. A `project` item comes before its project has a repository, usually before the project: one named
   * by `ref` that is not there is registered here without a repository, and `cto create` registers the repository later.
   */
  private projectOf(ref: string, flow: string): string {
    // A retired project is not the one a new project item is for, even when its id is the name.
    if (this.#db.get(`SELECT 1 FROM projects WHERE project_id = ? AND (? <> 'project' OR retired_at IS NULL)`, [ref, flow])) return ref;
    if (flow !== "project") return refuse(ReasonCode.NOT_FOUND, `there is no project ${ref}`);
    const named = this.#db.all<{ project_id: string }>("SELECT project_id FROM projects WHERE name = ? AND retired_at IS NULL", [ref]);
    if (named.length > 1) refuse(ReasonCode.INVALID_ARGUMENT, `${named.length} projects are named ${ref}; give its id`);
    if (named.length === 1) return named[0]!.project_id;
    const projectId = registerProjectWithoutRepository(this.#db, ref, this.#clock.nowIso());
    this.#audit.record({ kind: "PROJECT_REGISTERED", projectId, evidence: { name: ref, repository: null } });
    return projectId;
  }

  /**
   * The open item of the project flow making `projectId`, other than `id`. One at a time: a second one would make the project
   * a second repository while the first one's CTO step is still ahead.
   */
  private makingProject(projectId: string, flow: string, id: number | null): { id: number; title: string; request: string } | undefined {
    if (flow !== "project") return undefined;
    return this.#db.get<{ id: number; title: string; request: string }>(
      "SELECT id, title, request FROM work_items WHERE project_id = ? AND flow = 'project' AND state = 'open' AND id IS NOT ? ORDER BY id LIMIT 1",
      [projectId, id],
    );
  }

  private refuseSecondProjectItem(projectId: string, open: number): never {
    return refuse(ReasonCode.CONFLICT, `w${open} is making project ${projectId} now, and a project is made by one item; nothing changed`, { item: `w${open}` });
  }

  /** The project's primary repository; none when it has several, so none is taken silently: the item's first step asks which. */
  private primaryRepository(projectId: string): string | null {
    const all = this.repositoriesOf(projectId);
    return all.length === 1 ? all[0]!.id : null;
  }

  /**
   * The repositories the CTO is asked to choose from for an item of none: its project's, when it has several and the item's
   * flow waits for, reviews or merges a pull request. None for an item that needs no repository.
   */
  repositoryChoices(item: Pick<WorkItem, "projectId" | "flow" | "repositoryId">): string[] {
    if (item.repositoryId !== null) return [];
    const all = this.repositoriesOf(item.projectId);
    if (all.length < 2) return [];
    const lookup = this.#flows.flowFor(item.projectId, item.flow, null);
    const takesPr = lookup.ok && Object.values(lookup.flow.nodes).some((node) => node.kind === "wait" || node.kind === "review" || node.kind === "merge");
    return takesPr ? all.map((one) => one.name) : [];
  }

  /**
   * The project's repositories (`projectsOfRepository`): the registered primary ones registered with it or whose settings name
   * it, `owner/name` for a GitHub one, the first registered first.
   */
  private repositoriesOf(projectId: string): { id: string; name: string }[] {
    return this.#db.all<{ repository_id: string; identity: string; project_id: string | null }>(
      `SELECT repository_id, identity, project_id FROM repositories
        WHERE repository_role = 'primary' AND retired_at IS NULL AND registration = 'REGISTERED'
        ORDER BY created_at, repository_id`,
    ).filter((row) => this.projectsOf(row.repository_id, row.project_id).includes(projectId))
      .map((row) => ({ id: row.repository_id, name: row.identity.replace(/^github:/u, "") }));
  }

  /** The projects a repository is of: registered with, or named by its settings. */
  private projectsOf(repositoryId: string, registered: string | null): string[] {
    return projectsOfRepository(registered, () => this.#settings?.(repositoryId) ?? null);
  }

  /**
   * A pull request or issue number given to an item of no repository, in a project with several: it could be of any of them,
   * so it is not taken. Nothing is refused for a project with one or none.
   */
  private placePr(projectId: string, repositoryId: string | null, pr: unknown, item: string, issue?: number): void {
    if ((pr === undefined && issue === undefined) || repositoryId !== null) return;
    const names = this.repositoriesOf(projectId).map((one) => one.name);
    if (names.length < 2) return;
    const all = names.join(", ");
    if (issue !== undefined) refuse(ReasonCode.INVALID_ARGUMENT, `issue ${issue} could be of any of ${all}: give --repo <owner/name>`);
    refuse(ReasonCode.INVALID_ARGUMENT, `${item} has no repository yet, and PR ${String(pr)} could be in any of ${all}: give it as --set pr=<owner/name>#${String(pr)} or its URL`);
  }

  private state(row: ItemRow): ItemState {
    const { declared, engine } = parseVars(row.vars_json);
    const open = this.openStepRow(row.id);
    return {
      id: row.id,
      flow: row.flow,
      node: row.node,
      // Never asked of a planned item: `apply` refuses one first.
      state: row.state === "planned" ? "open" : row.state,
      began: typeof engine.began === "string" ? engine.began : row.node,
      isChild: row.split_step !== null,
      vars: { ...declared, request: row.request },
      visits: engine.visits ?? {},
      edited: engine.edited === true,
      owed: engine.owed === true,
      pr: row.pr_number,
      head: typeof engine.head === "string" ? engine.head : null,
      unseen: engine.unseen === true,
      passedCi: typeof engine.passedCi === "string" ? engine.passedCi : null,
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
      goal: row.goal_id === null ? null : this.#db.get<{ name: string }>("SELECT name FROM work_goals WHERE id = ?", [row.goal_id])?.name ?? null,
      rank: row.rank,
      issue: row.issue_number,
      open: open ? stepOf(open) : null,
      steps: this.#db.get<{ n: number }>("SELECT COUNT(*) AS n FROM work_steps WHERE item_id = ?", [id])!.n,
      waitsFor: this.waitsFor(id),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
