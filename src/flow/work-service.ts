import { createHash } from "node:crypto";

import { z } from "zod";

import { allow, deny, type Decision } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import type { BoardSource } from "./board-canvas.ts";
import { OWNER_ROLE_KEY, type WorkItem, type WorkLedger } from "./ledger.ts";
import type { PrReader } from "./pr-reader.ts";
import { otherRepository, type StepDelivery } from "./step-delivery.ts";
import type { WorkRuns } from "./work-runs.ts";

/**
 * `agentctl work` on the daemon's side (docs/prd/FLOW_ENGINE_PRD.md §12): one request, one answer, through the ledger.
 * No token and no role check. After every write that moved something, the open steps are delivered again, and the steps it
 * opened are told to the pull request reader, which reads GitHub at once for an item that now waits on it.
 */

/** A value longer than this is shown cut by `show` without `full`. */
const SHOW_CUT = 400;

const text = z.string().trim().min(1);
const stepId = z.string().regex(/^w\d+\.\d+$/u, "a step is named like w12.3");
const itemRef = z.string().regex(/^w\d+$/u, "an item is named like w12");
const repo = z.string().trim().regex(/^[^/\s]+\/[^/\s]+$/u, "a repository is named owner/name");
const issue = z.number().int().positive();

const requests = {
  "work.add": z.object({
    title: text, project: text.optional(), flow: text.optional(), due: text.optional(), request: text.optional(), repo: repo.optional(),
    goal: text.optional(), goalDue: text.optional(), issue: issue.optional(), set: z.record(z.string(), z.unknown()).optional(),
  }).strict(),
  "work.plan": z.object({
    item: itemRef.optional(), title: text.optional(), project: text.optional(), flow: text.optional(), due: text.optional(), request: text.optional(),
    repo: repo.optional(), goal: text.optional(), goalDue: text.optional(), issue: issue.optional(), before: itemRef.optional(), after: z.array(itemRef).optional(),
  }).strict(),
  "work.start": z.object({ item: itemRef }).strict(),
  "work.board": z.object({ project: text.optional() }).strict(),
  "work.brief": z.object({ since: z.number().int().nonnegative().optional(), limit: z.number().int().positive().optional() }).strict(),
  "work.list": z.object({ project: text.optional(), waiting: z.enum(["owner", "ceo", "cto"]).optional(), all: z.boolean().optional() }).strict(),
  "work.show": z.object({ item: itemRef, full: z.boolean().optional() }).strict(),
  "work.edit": z.object({ item: itemRef, request: text }).strict(),
  "work.drop": z.object({ item: itemRef, why: text.optional() }).strict(),
  "work.done": z.object({ step: stepId, outcome: text, set: z.record(z.string(), z.unknown()).optional(), note: text.optional(), written: text.optional() }).strict(),
  "work.answer": z.object({ outcome: z.enum(["good", "change"]), written: text, note: text.optional() }).strict(),
  "work.wait": z.object({ step: stepId, until: text, note: text.optional() }).strict(),
  "work.move": z.object({ step: stepId, node: text, why: text.optional() }).strict(),
  "work.problem": z.object({ step: stepId, text }).strict(),
  /** Whether a `work run` may start on the step: it must be open. The command itself is started by the caller. */
  "work.run": z.object({ step: stepId }).strict(),
  /** A run's supervisor wrote its end: the runs folder is read now. */
  "work.ran": z.object({}).passthrough(),
} as const;

export type WorkMethod = keyof typeof requests;
export const WORK_METHODS = Object.keys(requests) as WorkMethod[];

/** Who must act on an item now: the role of its open step, the engine for a step with none, or another item it waits for. */
const waitingOf = (item: WorkItem): "cto" | "ceo" | "owner" | "engine" | "after" | "planned" | null => {
  if (item.state === "planned") return "planned";
  if (item.state !== "open") return null;
  if (item.open === null) return "after";
  if (item.open.roleKey === "CEO") return "ceo";
  if (item.open.roleKey === OWNER_ROLE_KEY) return "owner";
  if (item.open.roleKey?.startsWith("PRIMARY_CTO:")) return "cto";
  return "engine";
};

const cutValue = (value: unknown, full: boolean): unknown => {
  if (full) return value;
  const shown = typeof value === "string" ? value : JSON.stringify(value);
  return shown.length <= SHOW_CUT ? value : `${shown.slice(0, SHOW_CUT)}… (${shown.length} characters; --full shows all)`;
};

export class WorkService {
  readonly #db: Db;
  readonly #ledger: WorkLedger;
  readonly #delivery: Pick<StepDelivery, "deliverOpenSteps">;
  readonly #reader: Pick<PrReader, "stepsOpened"> | null;
  readonly #runs: Pick<WorkRuns, "scan"> | null;
  readonly #board: Pick<BoardSource, "board" | "boards" | "brief" | "changes"> | null;

  constructor({ db, ledger, delivery, reader = null, runs = null, board = null }: {
    db: Db;
    /** Unused since problems are the ledger's to record; kept so callers need not change. */
    audit?: AuditLog;
    ledger: WorkLedger;
    delivery: Pick<StepDelivery, "deliverOpenSteps">;
    reader?: Pick<PrReader, "stepsOpened"> | null;
    /** The daemon's view of `work run`s, read again when a supervisor pokes. */
    runs?: Pick<WorkRuns, "scan"> | null;
    board?: Pick<BoardSource, "board" | "boards" | "brief" | "changes"> | null;
  }) {
    this.#db = db;
    this.#ledger = ledger;
    this.#delivery = delivery;
    this.#reader = reader;
    this.#runs = runs;
    this.#board = board;
  }

  handle(method: unknown, params: unknown): Decision<unknown> {
    if (typeof method !== "string" || !Object.hasOwn(requests, method)) {
      return deny(ReasonCode.INVALID_ARGUMENT, `unknown work method ${String(method)}; one of ${WORK_METHODS.join(", ")}`);
    }
    const parsed = requests[method as WorkMethod].safeParse(params ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      return deny(ReasonCode.INVALID_ARGUMENT, `${issue.path.join(".") || "request"}: ${issue.message}`);
    }
    const writes = !["work.list", "work.show", "work.run", "work.ran", "work.board", "work.brief"].includes(method);
    const before = writes ? this.#openStepIds() : null;
    const answer = this.#dispatch(method as WorkMethod, parsed.data as Record<string, unknown>);
    if (answer.allowed && before !== null) {
      this.#deliver();
      this.#opened(before);
    }
    return answer;
  }

  #dispatch(method: WorkMethod, p: Record<string, unknown>): Decision<unknown> {
    const handlers: Record<WorkMethod, () => Decision<unknown>> = {
      "work.add": () => {
        // A project item's title is the new project's name; the ledger registers a project that is not there yet.
        const ref = (p["project"] as string | undefined) ?? (p["flow"] === "project" ? p["title"] as string : undefined);
        if (ref === undefined) return deny(ReasonCode.INVALID_ARGUMENT, "project: work add needs a project");
        const project = this.#project(ref, p["flow"] === "project");
        if (!project.allowed && !(p["flow"] === "project" && project.reasonCode === ReasonCode.NOT_FOUND)) return project;
        // A new project is not made in one that is there: only one an earlier try registered, with no repository or CTO yet.
        if (p["flow"] === "project" && project.allowed && (this.#db.get("SELECT 1 FROM repositories WHERE project_id = ? AND retired_at IS NULL", [project.value])
          || this.#db.get("SELECT 1 FROM canonical_session_entitlements WHERE project_id = ?", [project.value])
          || this.#db.get("SELECT 1 FROM assignments WHERE role_key = ? AND status = 'ACTIVE'", [`PRIMARY_CTO:${project.value}`]))) {
          return deny(ReasonCode.CONFLICT, `project ${ref} (${project.value}) is there already, with a repository or a CTO: give the new project another title, or add work to this one with work add --project ${project.value}`);
        }
        let repositoryId: string | undefined;
        if (p["repo"] !== undefined) {
          const repo = this.#repository(p["repo"] as string);
          if (!repo.allowed) return repo;
          repositoryId = repo.value;
        }
        const given = this.#placed(p["set"] as Record<string, unknown> | undefined);
        if (!given.allowed) return given;
        if (repositoryId !== undefined && given.value.repositoryId !== undefined && repositoryId !== given.value.repositoryId) {
          return deny(ReasonCode.INVALID_ARGUMENT, `--repo ${String(p["repo"])} and --set pr name different repositories`);
        }
        repositoryId ??= given.value.repositoryId;
        const added = this.#ledger.add({
          projectId: project.allowed ? project.value : ref,
          title: p["title"] as string,
          request: (p["request"] as string | undefined) ?? (p["title"] as string),
          ...(p["flow"] === undefined ? {} : { flow: p["flow"] as string }),
          ...(p["due"] === undefined ? {} : { dueAt: p["due"] as string }),
          ...(repositoryId === undefined ? {} : { repositoryId }),
          ...this.#roadmapOptions(p),
          ...(given.value.set === undefined ? {} : { set: given.value.set }),
        });
        if (!added.allowed) return added;
        // The repository it took, named; with none taken among several, the ones its first step asks the CTO to choose from.
        const choices = this.#ledger.repositoryChoices(added.value);
        const repository = added.value.repositoryId === null ? null
          : this.#db.get<{ identity: string }>("SELECT identity FROM repositories WHERE repository_id = ?", [added.value.repositoryId])?.identity.replace(/^github:/u, "") ?? null;
        return allow(ReasonCode.OK, { ...added.value, repository, ...(choices.length > 0 ? { repositories: choices } : {}) });
      },
      "work.plan": () => this.#plan(p),
      "work.start": () => this.#ledger.start(p["item"] as string),
      "work.board": () => this.#boardOf(p["project"] as string | undefined),
      "work.brief": () => {
        if (this.#board === null) return deny(ReasonCode.NOT_FOUND, "this control plane draws no board");
        return p["since"] === undefined
          ? allow(ReasonCode.OK, this.#board.brief())
          : allow(ReasonCode.OK, this.#board.changes(p["since"] as number, p["limit"] === undefined ? {} : { limit: p["limit"] as number }));
      },
      "work.list": () => this.#list(p),
      "work.show": () => this.#show(p["item"] as string, p["full"] === true),
      "work.edit": () => this.#ledger.edit(p["item"] as string, p["request"] as string),
      "work.drop": () => this.#ledger.drop(p["item"] as string, p["why"] as string | undefined),
      "work.done": () => this.#done(p["step"] as string, p["outcome"] as string, p["set"] as Record<string, unknown> | undefined, p["note"] as string | undefined, p["written"] as string | undefined),
      "work.answer": () => this.#answer(p["outcome"] as "good" | "change", p["written"] as string, p["note"] as string | undefined),
      "work.wait": () => this.#ledger.wait(p["step"] as string, p["until"] as string, p["note"] as string | undefined),
      "work.move": () => this.#ledger.move(p["step"] as string, p["node"] as string, p["why"] as string | undefined),
      "work.problem": () => this.#ledger.problem(p["step"] as string, p["text"] as string),
      "work.run": () => this.#runnable(p["step"] as string),
      "work.ran": () => {
        this.#runs?.scan();
        return allow(ReasonCode.OK, { read: this.#runs !== null });
      },
    };
    return handlers[method]();
  }

  #roadmapOptions(p: Record<string, unknown>): { goal?: string; goalDue?: string; issue?: number } {
    return {
      ...(p["goal"] === undefined ? {} : { goal: p["goal"] as string }),
      ...(p["goalDue"] === undefined ? {} : { goalDue: p["goalDue"] as string }),
      ...(p["issue"] === undefined ? {} : { issue: p["issue"] as number }),
    };
  }

  /** `work plan "<title>"` puts a new item on the roadmap; `work plan w12 [--before w9]` moves one already there. */
  #plan(p: Record<string, unknown>): Decision<unknown> {
    if (p["item"] !== undefined) {
      const extra = Object.keys(p).filter((key) => key !== "item" && key !== "before");
      if (extra.length > 0) return deny(ReasonCode.INVALID_ARGUMENT, `work plan w12 only moves a planned item; it takes --before, not ${extra.join(", ")}`);
      return this.#ledger.reorder(p["item"] as string, p["before"] as string | undefined);
    }
    if (p["title"] === undefined || p["project"] === undefined) return deny(ReasonCode.INVALID_ARGUMENT, "work plan takes a title and --project, or an item to move");
    const project = this.#project(p["project"] as string);
    if (!project.allowed) return project;
    let repositoryId: string | undefined;
    if (p["repo"] !== undefined) {
      const repo = this.#repository(p["repo"] as string);
      if (!repo.allowed) return repo;
      repositoryId = repo.value;
    }
    return this.#ledger.plan({
      projectId: project.value,
      title: p["title"] as string,
      request: (p["request"] as string | undefined) ?? (p["title"] as string),
      ...(p["flow"] === undefined ? {} : { flow: p["flow"] as string }),
      ...(p["due"] === undefined ? {} : { dueAt: p["due"] as string }),
      ...(repositoryId === undefined ? {} : { repositoryId }),
      ...(p["before"] === undefined ? {} : { before: p["before"] as string }),
      ...(p["after"] === undefined ? {} : { after: p["after"] as string[] }),
      ...this.#roadmapOptions(p),
    });
  }

  /** One project's board, or one board per project when none is named. */
  #boardOf(ref: string | undefined): Decision<unknown> {
    if (this.#board === null) return deny(ReasonCode.NOT_FOUND, "this control plane draws no board");
    if (ref === undefined) return allow(ReasonCode.OK, this.#board.boards());
    const project = this.#project(ref);
    return project.allowed ? allow(ReasonCode.OK, this.#board.board(project.value)) : project;
  }

  #list(p: Record<string, unknown>): Decision<unknown> {
    let projectId: string | undefined;
    if (p["project"] !== undefined) {
      const project = this.#project(p["project"] as string);
      if (!project.allowed) return project;
      projectId = project.value;
    }
    const items = this.#ledger.list({ ...(projectId === undefined ? {} : { projectId }), ...(p["all"] === true ? {} : { states: ["open", "planned"] as WorkItem["state"][] }) })
      .filter((item) => p["waiting"] === undefined || waitingOf(item) === p["waiting"]);
    return allow(ReasonCode.OK, items.map((item) => ({
      item: `w${item.id}`,
      project: item.projectId,
      title: item.title,
      state: item.state,
      node: item.node,
      step: item.open?.id ?? null,
      waiting: waitingOf(item),
      pr: item.pr,
      due: item.dueAt,
      updatedAt: item.updatedAt,
      ...this.#where(item),
    })));
  }

  #show(ref: string, full: boolean): Decision<unknown> {
    const item = this.#ledger.get(ref);
    if (!item) return deny(ReasonCode.NOT_FOUND, `there is no item ${ref}`);
    const steps = this.#db.all<{ id: string; node: string; role_key: string | null; outcome: string | null; note: string | null; again_at: string | null; started_at: string; ended_at: string | null }>(
      "SELECT id, node, role_key, outcome, note, again_at, started_at, ended_at FROM work_steps WHERE item_id = ? ORDER BY rowid",
      [item.id],
    );
    return allow(ReasonCode.OK, {
      item: `w${item.id}`,
      project: item.projectId,
      ...this.#where(item),
      title: item.title,
      flow: item.flow,
      node: item.node,
      state: item.state,
      waiting: waitingOf(item),
      pr: item.pr,
      due: item.dueAt,
      evidence: item.evidence,
      waitsFor: item.waitsFor.map((id) => `w${id}`),
      vars: Object.fromEntries(Object.entries(item.vars).map(([name, value]) => [name, cutValue(value, full)])),
      steps: steps.map((step) => ({
        step: step.id, node: step.node, role: step.role_key, outcome: step.outcome, note: step.note,
        againAt: step.again_at, startedAt: step.started_at, endedAt: step.ended_at,
      })),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    });
  }

  /**
   * A caller that lost the answer asks again: the same outcome for a step already closed with it answers what happened,
   * whoever closed it. Any other result for a closed step is the ledger's late result, refused and recorded.
   */
  #done(step: string, outcome: string, set: Record<string, unknown> | undefined, note: string | undefined, written?: string): Decision<unknown> {
    const closed = this.#db.get<{ item_id: number; outcome: string | null; ended_at: string | null }>(
      "SELECT item_id, outcome, ended_at FROM work_steps WHERE id = ?",
      [step],
    );
    if (closed?.ended_at && closed.outcome === outcome) {
      return allow(ReasonCode.OK, { ...this.#ledger.get(closed.item_id)!, already: { step, outcome, endedAt: closed.ended_at } }, { idempotent: true });
    }
    // An answer written before its question was sent is about something else (§13.3).
    if (written !== undefined && !closed?.ended_at) {
      const asked = this.#ledger.askOf(step);
      if (asked !== null) {
        const early = this.#writtenBefore(written, asked.sentAt ?? null);
        if (early !== null) return deny(ReasonCode.CONFLICT, `${step}: ${early}; nothing changed`, { step });
      }
    }
    const given = this.#placed(set);
    if (!given.allowed) return given;
    return this.#ledger.done(step, outcome, {
      ...(given.value.set === undefined ? {} : { set: given.value.set }),
      ...(note === undefined ? {} : { note }),
      ...(given.value.repositoryId === undefined ? {} : { repositoryId: given.value.repositoryId }),
    });
  }

  /**
   * The repository `--set` names, taken out of it: `repo=<owner/name>`, or a pull request given as `<owner/name>#<number>` or
   * its URL, which leaves the number. A bare number names none: the item's own.
   */
  #placed(set: Record<string, unknown> | undefined): Decision<{ set?: Record<string, unknown>; repositoryId?: string }> {
    if (set === undefined) return allow(ReasonCode.OK, {});
    const { repo: named, ...rest } = set;
    let name = named;
    if (typeof rest["pr"] === "string") {
      const pr = /^([^/\s#]+\/[^/\s#]+)#(\d+)$/u.exec(rest["pr"]) ?? /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:[/?#]\S*)?$/u.exec(rest["pr"]);
      if (!pr) return deny(ReasonCode.INVALID_ARGUMENT, `pr ${rest["pr"]} is a number, <owner/name>#<number> or the pull request's URL`);
      if (name !== undefined && String(name).toLowerCase() !== pr[1]!.toLowerCase()) return deny(ReasonCode.INVALID_ARGUMENT, `repo ${String(name)} and pr ${rest["pr"]} name different repositories`);
      name = pr[1];
      rest["pr"] = Number(pr[2]);
    }
    if (name === undefined) return allow(ReasonCode.OK, { set });
    if (typeof name !== "string") return deny(ReasonCode.INVALID_ARGUMENT, "repo is a repository named owner/name");
    const repository = this.#repository(name);
    if (!repository.allowed) return repository;
    return allow(ReasonCode.OK, { ...(Object.keys(rest).length === 0 ? {} : { set: rest }), repositoryId: repository.value });
  }

  /**
   * The owner's answer when Hermes named no question: applied only when exactly one question is open and it was sent before the
   * answer was written. Otherwise nothing changes and the open questions are listed. The same call again is answered with what
   * it did the first time.
   */
  #answer(outcome: "good" | "change", written: string, note: string | undefined): Decision<unknown> {
    const at = Date.parse(written);
    if (Number.isNaN(at)) return deny(ReasonCode.INVALID_ARGUMENT, `written ${written} is not a time; give an ISO 8601 time`);
    const key = { at: new Date(at).toISOString(), outcome, digest: createHash("sha256").update(note ?? "").digest("hex") };
    const before = this.#db.get<{ step: string }>(
      `SELECT json_extract(evidence_json, '$.step') AS step FROM audit_events WHERE kind = 'WORK_ANSWERED'
          AND json_extract(evidence_json, '$.at') = ? AND json_extract(evidence_json, '$.outcome') = ? AND json_extract(evidence_json, '$.digest') = ?
        ORDER BY event_id DESC LIMIT 1`,
      [key.at, key.outcome, key.digest],
    );
    if (before) {
      const item = this.#db.get<{ item_id: number; ended_at: string | null }>("SELECT item_id, ended_at FROM work_steps WHERE id = ?", [before.step])!;
      return allow(ReasonCode.OK, { ...this.#ledger.get(item.item_id)!, already: { step: before.step, outcome, endedAt: item.ended_at } }, { idempotent: true });
    }
    const open = this.#ledger.openQuestions();
    const list = (why: string): Decision<unknown> => deny(
      ReasonCode.CONFLICT,
      `${why}; nothing changed. Open questions: ${open.length === 0 ? "none" : open.map((q) => `${q.step} "${q.title}" ${q.sentAt === null ? "not sent yet" : `sent ${q.sentAt}`}`).join("; ")}. ` +
        "Answer one by its number: agentctl work done <step> good|change --note \"<words>\"",
    );
    if (open.length !== 1) return list(open.length === 0 ? "no question to the owner is open" : `${open.length} questions to the owner are open`);
    const only = open[0]!;
    const early = this.#writtenBefore(written, only.sentAt);
    if (early !== null) return list(`${only.step}: ${early}`);
    try {
      return this.#db.tx(() => {
        const done = this.#ledger.done(only.step, outcome, note === undefined ? {} : { note });
        if (done.allowed) this.#ledger.answered(only.step, key);
        return done;
      });
    } catch (error) {
      // The ledger refuses from inside this transaction by throwing its denial.
      const denial = (error as { denial?: Decision<unknown> }).denial;
      if (denial !== undefined) return denial;
      throw error;
    }
  }

  /** Why an answer written at `written` is not an answer to a question sent at `sentAt`; null when it is. */
  #writtenBefore(written: string, sentAt: string | null): string | null {
    const at = Date.parse(written);
    if (Number.isNaN(at)) return `written ${written} is not a time`;
    if (sentAt === null) return "the question was not sent yet";
    // Messages carry whole seconds.
    return at < Math.floor(Date.parse(sentAt) / 1000) * 1000 ? `the answer was written at ${new Date(at).toISOString()}, before the question was sent at ${sentAt}` : null;
  }

  /** A step that is no longer open is refused at the start of a `work run`; one that closes later does not stop it. */
  #runnable(step: string): Decision<unknown> {
    const row = this.#db.get<{ item_id: number; ended_at: string | null }>("SELECT item_id, ended_at FROM work_steps WHERE id = ?", [step]);
    if (!row) return deny(ReasonCode.NOT_FOUND, `there is no step ${step}`);
    if (row.ended_at !== null) {
      const open = this.#db.get<{ id: string }>("SELECT id FROM work_steps WHERE item_id = ? AND ended_at IS NULL", [row.item_id]);
      return deny(ReasonCode.CONFLICT, open ? `${step} is not open; the open step is ${open.id}` : `${step} is not open; w${row.item_id} has no open step`);
    }
    return allow(ReasonCode.OK, { step, item: `w${row.item_id}` });
  }

  /** The answer is already committed; a delivery that fails is the next pass's to do, and never the caller's error. */
  #deliver(): void {
    try {
      this.#delivery.deliverOpenSteps();
    } catch (error) {
      process.stderr.write(`work: the delivery pass after a write failed and is retried on the next pass: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  #openStepIds(): Set<string> {
    return new Set(this.#db.all<{ id: string }>("SELECT id FROM work_steps WHERE ended_at IS NULL").map((row) => row.id));
  }

  /** The steps this write opened, cascades included, told to the reader; a failure is the periodic read's to make good. */
  #opened(before: Set<string>): void {
    if (this.#reader === null) return;
    try {
      this.#reader.stepsOpened([...this.#openStepIds()].filter((id) => !before.has(id)));
    } catch (error) {
      process.stderr.write(`work: the read after a write could not be asked for and the periodic read makes it: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  /** `repository` and `checkout` for an item of a repository that is not its project's own; nothing otherwise. */
  #where(item: WorkItem): { repository?: string; checkout?: string } {
    const other = otherRepository(this.#db, item);
    return other === null ? {} : { repository: other.name, checkout: other.checkout };
  }

  /** A registered GitHub repository by `owner/name`, whichever project it belongs to. */
  #repository(name: string): Decision<string> {
    const row = this.#db.get<{ repository_id: string }>(
      "SELECT repository_id FROM repositories WHERE lower(identity) = lower(?) AND retired_at IS NULL ORDER BY created_at, repository_id LIMIT 1",
      [`github:${name}`],
    );
    return row ? allow(ReasonCode.OK, row.repository_id) : deny(ReasonCode.NOT_FOUND, `there is no registered repository ${name}`);
  }

  /** A project by id, or by name when exactly one has it. */
  /** `active`: a retired project's id does not answer, as for a new project item named like it. */
  #project(ref: string, active = false): Decision<string> {
    if (this.#db.get(`SELECT 1 FROM projects WHERE project_id = ?${active ? " AND retired_at IS NULL" : ""}`, [ref])) return allow(ReasonCode.OK, ref);
    const named = this.#db.all<{ project_id: string }>("SELECT project_id FROM projects WHERE name = ? AND retired_at IS NULL", [ref]);
    if (named.length === 1) return allow(ReasonCode.OK, named[0]!.project_id);
    return named.length === 0
      ? deny(ReasonCode.NOT_FOUND, `there is no project ${ref}`)
      : deny(ReasonCode.INVALID_ARGUMENT, `${named.length} projects are named ${ref}; give its id: ${named.map((row) => row.project_id).join(", ")}`);
  }
}
