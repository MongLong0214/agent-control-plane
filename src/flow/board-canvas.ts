import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Clock } from "../core/clock.ts";
import { allow, deny, type Decision } from "../core/errors.ts";
import { parseGitHubIdentity } from "../core/ids.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { Db } from "../db/database.ts";
import { Role, roleKeyFor } from "../domain/types.ts";
import { daemonBuzzSigner } from "../outbox/ceo-buzz-signer.ts";
import type { Outbox } from "../outbox/outbox.ts";
import {
  boardCanvas, briefOf, briefText, buildBoard, fold, shellWord, shortTime, TEXT_BUDGET,
  type Board, type BoardRowItem, type BoardRows, type Brief, type BriefChange, type StuckWhy,
} from "./board.ts";
import { queueCtoNotice } from "./cto-notice.ts";
import { nodeOf } from "./flow-file.ts";
import type { Flows } from "./ledger.ts";

/**
 * The board read from the database (`BoardSource`), and where it shows besides `agentctl board`: each project's Buzz room
 * canvas and its CTO's Buzz status, written as that CTO through the `buzz` CLI, and the CTO told once of work that is not in
 * the ledger (`BoardRunner`, docs/prd/FLOW_ENGINE_PRD.md §9.1).
 */

/** Whether a project's CTO session is in the middle of a turn (`ctoActivity`). */
export type SessionActivity = (projectId: string) => "running" | "idle" | "unknown";

/** The open steps the stall rule finds stuck now (`StallWatch.stuck`). */
export type StuckSteps = () => { item: number; why: StuckWhy; since: string }[];

/** The idempotency key prefix of the CTO's notices of work off the book. */
export const OFF_BOOK_NOTICE = "work-tell:";

const CANVAS_EVERY_MS = 60_000;
const READ_BACK_EVERY_MS = 60 * 60_000;
const TELL_EVERY_MS = 60 * 60_000;
const OFF_BOOK_STRETCH_MS = 30 * 60_000;
const BUZZ_TIMEOUT_MS = 30_000;

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class BoardSource {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #flows: Flows;
  readonly #activity: SessionActivity;
  readonly #stuck: StuckSteps;

  constructor({ db, clock, flows, activity = () => "unknown", stuck = () => [] }: {
    db: Db; clock: Clock; flows: Flows; activity?: SessionActivity; stuck?: StuckSteps;
  }) {
    this.#db = db;
    this.#clock = clock;
    this.#flows = flows;
    this.#activity = activity;
    this.#stuck = stuck;
  }

  /** Projects not retired, by name. */
  projects(): { id: string; name: string }[] {
    return this.#db.all<{ project_id: string; name: string }>("SELECT project_id, name FROM projects WHERE retired_at IS NULL ORDER BY name, project_id")
      .map((row) => ({ id: row.project_id, name: row.name }));
  }

  /** A project by id, or by name when exactly one has it. */
  resolve(ref: string): Decision<string> {
    if (this.#db.get("SELECT 1 FROM projects WHERE project_id = ?", [ref])) return allow(ReasonCode.OK, ref);
    const named = this.#db.all<{ project_id: string }>("SELECT project_id FROM projects WHERE name = ? AND retired_at IS NULL", [ref]);
    if (named.length === 1) return allow(ReasonCode.OK, named[0]!.project_id);
    return named.length === 0
      ? deny(ReasonCode.NOT_FOUND, `there is no project ${ref}`)
      : deny(ReasonCode.INVALID_ARGUMENT, `${named.length} projects are named ${ref}; give its id: ${named.map((row) => row.project_id).join(", ")}`);
  }

  board(projectId: string, stuck = this.#stuckByItem()): Board {
    return buildBoard(this.rows(projectId, stuck));
  }

  boards(): Board[] {
    const stuck = this.#stuckByItem();
    return this.projects().map((project) => this.board(project.id, stuck));
  }

  /** What the stall rule finds stuck, by item; nothing when it cannot be read. */
  #stuckByItem(): Map<number, { why: StuckWhy; since: string }> {
    try {
      return new Map(this.#stuck().map((one) => [one.item, { why: one.why, since: one.since }]));
    } catch {
      return new Map();
    }
  }

  /** Whether the project's CTO session works now while holding no open step. */
  workingWithoutStep(projectId: string): boolean {
    return this.#activity(projectId) === "running" &&
      !this.#db.get("SELECT 1 FROM work_steps WHERE role_key = ? AND ended_at IS NULL LIMIT 1", [roleKeyFor(Role.PRIMARY_CTO, { projectId })]);
  }

  rows(projectId: string, stuck = this.#stuckByItem()): BoardRows {
    const project = this.#db.get<{ name: string }>("SELECT name FROM projects WHERE project_id = ?", [projectId]);
    type Row = { id: number; title: string; state: BoardRowItem["state"]; node: string; flow: string; repository_id: string | null; pr_number: number | null;
      due_at: string | null; created_at: string; updated_at: string; split_step: string | null; goal_id: number | null; rank: number | null; issue_number: number | null };
    const rows = [
      ...this.#db.all<Row>("SELECT * FROM work_items WHERE project_id = ? AND state IN ('planned','open') ORDER BY id", [projectId]),
      ...this.#db.all<Row>("SELECT * FROM work_items WHERE project_id = ? AND state IN ('done','dropped') ORDER BY updated_at DESC, id DESC LIMIT 10", [projectId]),
    ];
    const github = new Map<string, string | null>();
    const githubOf = (repositoryId: string | null): string | null => {
      if (repositoryId === null) return null;
      if (!github.has(repositoryId)) {
        const identity = this.#db.get<{ identity: string }>("SELECT identity FROM repositories WHERE repository_id = ?", [repositoryId])?.identity;
        const remote = identity === undefined ? null : parseGitHubIdentity(identity);
        github.set(repositoryId, remote ? `${remote.owner}/${remote.repo}` : null);
      }
      return github.get(repositoryId)!;
    };
    const items = rows.map((row): BoardRowItem => {
      const step = this.#db.get<{ id: string; role_key: string | null; started_at: string; again_at: string | null; note: string | null }>(
        "SELECT id, role_key, started_at, again_at, note FROM work_steps WHERE item_id = ? AND ended_at IS NULL",
        [row.id],
      );
      const lookup = this.#flows.flowFor(projectId, row.flow, row.repository_id);
      return {
        id: row.id,
        title: row.title,
        state: row.state,
        node: row.node,
        nodeKind: lookup.ok ? nodeOf(lookup.flow, row.node)?.kind ?? null : row.node === "ceo" ? "task" : null,
        step: step ? { id: step.id, roleKey: step.role_key, startedAt: step.started_at, againAt: step.again_at, note: step.note } : null,
        pr: row.pr_number,
        github: githubOf(row.repository_id),
        dueAt: row.due_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        waitsFor: this.#db.all<{ needs_id: number }>(
          "SELECT a.needs_id FROM work_after a JOIN work_items n ON n.id = a.needs_id WHERE a.item_id = ? AND n.state <> 'done' ORDER BY a.needs_id",
          [row.id],
        ).map((one) => one.needs_id),
        parent: row.split_step === null ? null : this.#db.get<{ item_id: number }>("SELECT item_id FROM work_steps WHERE id = ?", [row.split_step])?.item_id ?? null,
        goal: row.goal_id === null ? null : this.#db.get<{ name: string }>("SELECT name FROM work_goals WHERE id = ?", [row.goal_id])?.name ?? null,
        rank: row.rank,
        issue: row.issue_number,
        problems: step === undefined ? [] : this.#db.all<{ problem: string }>(
          `SELECT json_extract(evidence_json, '$.problem') AS problem FROM audit_events
            WHERE kind = 'WORK_PROBLEM' AND json_extract(evidence_json, '$.step') = ? ORDER BY event_id`,
          [step.id],
        ).map((one) => String(one.problem)),
        stuck: step === undefined ? null : stuck.get(row.id) ?? null,
      };
    });
    const goals = this.#db.all<{ name: string; due_at: string | null; done: number; total: number }>(
      `SELECT g.name, g.due_at, COALESCE(SUM(i.state = 'done'), 0) AS done, COALESCE(SUM(i.state IS NOT NULL AND i.state <> 'dropped'), 0) AS total
         FROM work_goals g LEFT JOIN work_items i ON i.goal_id = g.id WHERE g.project_id = ? GROUP BY g.id ORDER BY g.id`,
      [projectId],
    ).map((goal) => ({ name: goal.name, dueAt: goal.due_at, done: goal.done, total: goal.total }));
    // A pull request leaves "off the book" the moment an item names it, before the next read of its repository.
    const unlinked = this.#db.all<{ repository_id: string; pulls_json: string }>(
      "SELECT repository_id, pulls_json FROM work_unlinked_prs WHERE project_id = ? ORDER BY repository_id",
      [projectId],
    ).flatMap((row) => {
      const at = githubOf(row.repository_id);
      if (at === null) return [];
      return (JSON.parse(row.pulls_json) as { number: number; title: string; draft: boolean; why?: string; high?: boolean }[])
        .filter((pull) => !this.#db.get("SELECT 1 FROM work_items WHERE repository_id = ? AND pr_number = ?", [row.repository_id, pull.number]))
        .map((pull) => ({
          repository: row.repository_id, github: at, number: pull.number, title: pull.title, draft: pull.draft,
          ...(pull.why === undefined ? {} : { why: pull.why }), ...(pull.high === true ? { high: true } : {}),
        }));
    });
    const working = this.workingWithoutStep(projectId);
    return {
      now: this.#clock.nowIso(),
      project: { id: projectId, name: project?.name ?? projectId },
      items,
      goals,
      unlinked,
      workingOffBook: working ? this.#db.get<{ at: string }>("SELECT at FROM work_board_sent WHERE project_id = ? AND what = 'busy'", [projectId])?.at ?? this.#clock.nowIso() : null,
    };
  }

  /** `work brief`: every project in a few lines, most urgent first, within the budget. */
  brief(budget = TEXT_BUDGET): Brief & { text: string } {
    const projects = briefOf(this.boards());
    const { text, omitted } = briefText(projects, budget);
    return { projects, omitted, last: this.lastChange(), text };
  }

  /** `work brief --since <n>`: the changes after `since`, oldest first, as many as fit; what is left is counted, never skipped. */
  changes(since: number, { limit, budget = TEXT_BUDGET }: { limit?: number; budget?: number } = {}): { changes: BriefChange[]; omitted: number; last: number } {
    const rows = this.#db.all<{ id: number; item_id: number; project_id: string; at: string; line: string }>(
      "SELECT id, item_id, project_id, at, line FROM work_changes WHERE id > ? ORDER BY id",
      [since],
    );
    const changes: BriefChange[] = [];
    let used = 0;
    for (const row of rows) {
      if (limit !== undefined && changes.length >= limit) break;
      used += row.line.length + 24;
      // At least one, so that a caller always moves on.
      if (changes.length > 0 && used > budget) break;
      changes.push({ id: row.id, at: row.at, item: `w${row.item_id}`, project: row.project_id, line: row.line });
    }
    return { changes, omitted: rows.length - changes.length, last: changes.at(-1)?.id ?? since };
  }

  lastChange(): number {
    return this.#db.get<{ id: number | null }>("SELECT MAX(id) AS id FROM work_changes")?.id ?? 0;
  }
}

// ---- Buzz ---------------------------------------------------------------------------------------------------------

export interface BuzzResult {
  code: number | null;
  stdout: string;
  stderr: string;
  failure: string | null;
}

/** Runs the `buzz` CLI with `key` as its identity; the key goes in the child's environment only and is never written out. */
export type BuzzExec = (args: readonly string[], options: { key: string; stdin?: string; signal?: AbortSignal }) => Promise<BuzzResult>;

export const execBuzz = (program: string): BuzzExec => (args, { key, stdin, signal }) =>
  new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, BUZZ_PRIVATE_KEY: key };
    // The key named here is the identity: a wrapper must not pick another one by name.
    delete env["BUZZ_IDENTITY"];
    let stdout = "";
    let stderr = "";
    let failure: string | null = null;
    const child = spawn(program, [...args], { env, stdio: ["pipe", "pipe", "pipe"], ...(signal === undefined ? {} : { signal }) });
    const timer = setTimeout(() => {
      failure = `no answer within ${BUZZ_TIMEOUT_MS / 1000}s`;
      child.kill("SIGKILL");
    }, BUZZ_TIMEOUT_MS);
    timer.unref();
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.stdin.on("error", () => { /* a child that exits before reading answers by its exit */ });
    child.stdin.end(stdin ?? "");
    child.once("error", (error: NodeJS.ErrnoException) => {
      failure ??= error.name === "AbortError" ? "stopped" : error.code === "ENOENT" ? `${program} was not found` : error.message;
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, failure });
    });
  });

/**
 * The Buzz room and key file of a project's CTO: the room ACP holds for its canonical conversation (a claimed transfer's, else
 * its entitlement's) or its resident allocation, and the key file here whose public key is the identity ACP holds — the
 * project's own `cto-<project>.priv`, the alias Hermes's channel-cto.map gives the room, or the allocation's file. Paths only.
 */
export const ctoBuzzIdentity = (db: Pick<Db, "get">, home: string, projectId: string): { room: string; keyFile: string } | string => {
  const held = db.get<{ actorId: string; room: string }>(
    `SELECT buzz_actor_id AS actorId, buzz_address AS room FROM canonical_entitlement_transfers
      WHERE project_id = ? AND claimed_at IS NOT NULL AND revoked_at IS NULL
      ORDER BY claimed_binding_generation DESC, claimed_at DESC, transfer_id DESC LIMIT 1`,
    [projectId],
  ) ?? db.get<{ actorId: string; room: string }>(
    "SELECT buzz_actor_id AS actorId, buzz_address AS room FROM canonical_session_entitlements WHERE project_id = ? AND revoked_at IS NULL",
    [projectId],
  );
  const resident = db.get<{ allocation: string }>(
    "SELECT allocation_json AS allocation FROM resident_project_provisioning WHERE project_id = ? AND status IN ('PENDING','COMPLETE') ORDER BY updated_at DESC LIMIT 1",
    [projectId],
  );
  let allocation: { roomId?: unknown; privateKeyFile?: unknown } = {};
  try {
    allocation = resident ? (JSON.parse(resident.allocation) as typeof allocation) : {};
  } catch {
    allocation = {};
  }
  const room = held?.room ?? (typeof allocation.roomId === "string" ? allocation.roomId : null);
  if (room === null) return "ACP holds no Buzz room for this project's CTO";
  const keys = join(home, ".hermes", "bridge", "keys");
  const map = join(home, ".hermes", "bridge", "channel-cto.map");
  let alias: string | undefined;
  try {
    alias = existsSync(map) ? readFileSync(map, "utf8").split("\n").map((line) => line.trim().split(/\s+/)).find(([r]) => r === room)?.[1] : undefined;
  } catch {
    alias = undefined;
  }
  const candidates = [
    join(keys, `cto-${projectId}.priv`),
    ...(alias && /^[A-Za-z0-9._-]+$/.test(alias) ? [join(keys, `${alias}.priv`)] : []),
    ...(typeof allocation.privateKeyFile === "string" ? [allocation.privateKeyFile] : []),
  ];
  const keyFile = candidates.find((file) => {
    try {
      const signer = daemonBuzzSigner(readFileSync(file, "utf8"));
      return signer !== null && (held === undefined || signer === held.actorId);
    } catch {
      return false;
    }
  });
  return keyFile ? { room, keyFile } : `no key file here is the Buzz identity ACP holds for this project's CTO: looked at ${candidates.join(", ")}`;
};

// ---- the runner ---------------------------------------------------------------------------------------------------

/**
 * What putting a pull request on the book sets going, said with the command. One text whatever its draft flag and the
 * repository's flow: either can change before the CTO reads it.
 */
const mergeNote = (pull: { github: string; number: number }): string =>
  `\n  적으면 바로 ci 단계에서 시작합니다. 초안이 아니면 CI가 통과하는 대로 흐름에 따라 병합까지 갑니다. 아직 병합하면 안 되면 먼저 초안으로 돌리세요: gh pr ready ${pull.number} --repo ${pull.github} --undo`;

/** What the CTO is told of work off the book: the text, and the pull requests and the stretch of work it is about. */
export interface OffBookNotice {
  text: string;
  pulls: { repository: string; number: number }[];
  stretch: string | null;
}

/** Queues the notice for the project's CTO; true when it was queued. */
export type TellCto = (projectId: string, notice: OffBookNotice) => boolean;

/**
 * The notice as a `CTO_NOTICE` for the CTO's current session. The outbox withdraws it once every pull request it names has an
 * item; one withdrawn or superseded before it was shown counts as never sent, so the next pass tells the holder again.
 */
export const tellCtoByOutbox = (db: Pick<Db, "get">, outbox: Pick<Outbox, "enqueue">, clock: Clock): TellCto => (projectId, notice) => {
  const about = notice.pulls.map((pull) => `${pull.repository}#${pull.number}`).join(",") || "stretch";
  return queueCtoNotice(db, outbox, projectId, (holder) => `${OFF_BOOK_NOTICE}${holder.generation}:${holder.sessionId}:${clock.nowIso()}:${projectId}:${about}`, {
    text: notice.text, pulls: notice.pulls, stretch: notice.stretch,
  }) === true;
};

/**
 * One pass, run by the daemon: the engine takes the next planned items, then for each project the canvas and the CTO's status
 * are written when they differ from what was last written (at most once a minute each), the canvas is read back once an hour
 * and written again when someone else changed it, and the CTO is told of work off the book. A relay that is down delays the
 * canvas and the status of that pass only; nothing else waits on Buzz.
 */
export class BoardRunner {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #source: BoardSource;
  readonly #takeNext: () => Decision<number[]>;
  readonly #deliver: () => unknown;
  readonly #buzz: { exec: BuzzExec; home: string } | null;
  readonly #tell: TellCto | null;
  readonly #onProblem: (problem: string) => void;
  readonly #reported = new Map<string, string>();
  #abort = new AbortController();
  #running: Promise<void> | null = null;

  constructor({ db, clock, source, takeNext, deliver, buzz, tell = null, onProblem = (problem) => process.stderr.write(`board: ${problem}\n`) }: {
    db: Db;
    clock: Clock;
    source: BoardSource;
    takeNext: () => Decision<number[]>;
    /** The open steps delivered again, after the engine took an item. */
    deliver: () => unknown;
    /** Null writes nothing to Buzz: a control plane that is not the daemon's. */
    buzz: { exec: BuzzExec; home: string } | null;
    tell?: TellCto | null;
    onProblem?: (problem: string) => void;
  }) {
    this.#db = db;
    this.#clock = clock;
    this.#source = source;
    this.#takeNext = takeNext;
    this.#deliver = deliver;
    this.#buzz = buzz;
    this.#tell = tell;
    this.#onProblem = onProblem;
  }

  /** One pass; one asked for while another runs waits for it. */
  pass(): Promise<void> {
    if (this.#abort.signal.aborted) this.#abort = new AbortController();
    this.#running ??= this.#pass().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async stop(): Promise<void> {
    this.#abort.abort();
    await this.#running?.catch(() => undefined);
  }

  async #pass(): Promise<void> {
    const taken = this.#takeNext();
    if (taken.allowed && taken.value.length > 0) {
      try {
        this.#deliver();
      } catch (error) {
        this.#report("deliver", `the steps of the items just taken are delivered on the next pass: ${messageOf(error)}`);
      }
    }
    for (const project of this.#source.projects()) {
      if (this.#abort.signal.aborted) return;
      try {
        this.#busy(project.id);
        const board = this.#source.board(project.id);
        this.#offBook(project.id, project.name, board);
        if (this.#buzz !== null) await this.#show(project.id, board);
      } catch (error) {
        this.#report(`project:${project.id}`, `the board of ${project.name} could not be shown and is tried again: ${messageOf(error)}`);
      }
    }
  }

  #mark(projectId: string, what: string): { value: string | null; at: string } | undefined {
    return this.#db.get<{ value: string | null; at: string }>("SELECT value, at FROM work_board_sent WHERE project_id = ? AND what = ?", [projectId, what]);
  }

  #setMark(projectId: string, what: string, value: string | null, at = this.#clock.nowIso()): void {
    this.#db.run(
      "INSERT INTO work_board_sent (project_id, what, value, at) VALUES (?, ?, ?, ?) ON CONFLICT (project_id, what) DO UPDATE SET value = excluded.value, at = excluded.at",
      [projectId, what, value, at],
    );
  }

  /** Since when the CTO has worked with no open step: kept while it lasts, so a restart does not start the stretch again. */
  #busy(projectId: string): void {
    const working = this.#source.workingWithoutStep(projectId);
    const mark = this.#mark(projectId, "busy");
    if (working && !mark) this.#setMark(projectId, "busy", null);
    if (!working && mark) this.#db.run("DELETE FROM work_board_sent WHERE project_id = ? AND what = 'busy'", [projectId]);
  }

  /**
   * What the CTO was told of work off the book, read back from the outbox: a notice withdrawn or superseded before it was
   * shown is as if never sent.
   */
  #told(projectId: string): { pulls: Set<string>; stretches: Set<string>; last: number | null } {
    // The hour between two notices counts from the later of when one was queued and when it was shown.
    const rows = this.#db.all<{ payload_json: string; created_at: string; shown_at: string | null }>(
      `SELECT payload_json, created_at, COALESCE(acked_at, sent_at) AS shown_at FROM outbox
        WHERE idempotency_key >= ? AND idempotency_key < ? AND role_key = ?
          AND (status NOT IN ('REJECTED','EXPIRED') OR sent_at IS NOT NULL)`,
      [OFF_BOOK_NOTICE, `${OFF_BOOK_NOTICE.slice(0, -1)};`, roleKeyFor(Role.PRIMARY_CTO, { projectId })],
    );
    const told = { pulls: new Set<string>(), stretches: new Set<string>(), last: null as number | null };
    for (const row of rows) {
      const payload = JSON.parse(row.payload_json) as { pulls?: { repository: string; number: number }[]; stretch?: string | null };
      for (const pull of payload.pulls ?? []) told.pulls.add(`${pull.repository}#${pull.number}`);
      if (payload.stretch) told.stretches.add(payload.stretch);
      told.last = Math.max(told.last ?? 0, Date.parse(row.created_at), row.shown_at === null ? 0 : Date.parse(row.shown_at));
    }
    return told;
  }

  /**
   * The CTO is told once per pull request off the book, and once per stretch of work longer than 30 minutes with no open step,
   * to write it down; at most once per project and hour, everything there is then, one row each, so a pull request that gets
   * its item before it is shown is withdrawn alone.
   */
  #offBook(projectId: string, projectName: string, board: Board): void {
    if (this.#tell === null) return;
    const now = this.#clock.now().getTime();
    const told = this.#told(projectId);
    const pulls = board.offBook.pulls.filter((pull) => !told.pulls.has(`${pull.repository}#${pull.number}`));
    const since = board.offBook.session?.since ?? null;
    const stretch = since !== null && now - Date.parse(since) > OFF_BOOK_STRETCH_MS && !told.stretches.has(since) ? since : null;
    if (pulls.length === 0 && stretch === null) return;
    if (told.last !== null && now - told.last < TELL_EVERY_MS) return;
    const name = fold(projectName);
    // The project's id in every command: a name can be another project's id.
    const head = `[work off the book] ${name}: 장부에 없는 일이 보입니다. 보드는 장부에서 그려지므로, 장부에 적어 주세요.`;
    const notices: OffBookNotice[] = [
      ...pulls.map((pull) => ({
        text: `${head}\n- PR #${pull.number} ${fold(pull.title)} (${pull.github})${pull.why ? `, ${pull.why}` : ""}: agentctl work add ${shellWord(fold(pull.title))} --project ${shellWord(projectId)} --repo ${pull.github} --set pr=${pull.number}${pull.high ? " --set risk=high" : ""}${mergeNote(pull)}`,
        pulls: [{ repository: pull.repository, number: pull.number }],
        stretch: null,
      })),
      ...(stretch === null ? [] : [{
        text: `${head}\n- 열린 step 없이 ${shortTime(stretch)}부터 일하는 중: agentctl work add '<하는 일>' --project ${shellWord(projectId)}`,
        pulls: [],
        stretch,
      }]),
    ];
    const queued = notices.map((notice) => this.#tell!(projectId, notice)).every(Boolean);
    if (!queued) this.#report(`tell:${projectId}`, `${name}: the CTO could not be told of work off the book, and is told on a later pass`);
    else this.#clear(`tell:${projectId}`);
  }

  /** The canvas and the status, as the project's CTO. */
  async #show(projectId: string, board: Board): Promise<void> {
    const identity = ctoBuzzIdentity(this.#db, this.#buzz!.home, projectId);
    if (typeof identity === "string") {
      this.#report(`identity:${projectId}`, `${board.project.name}: no canvas or status is written: ${identity}`);
      return;
    }
    this.#clear(`identity:${projectId}`);
    let key: string;
    try {
      key = readFileSync(identity.keyFile, "utf8").trim();
    } catch (error) {
      this.#report(`identity:${projectId}`, `${board.project.name}: ${identity.keyFile} could not be read: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
      return;
    }
    await this.#canvas(projectId, board, identity.room, key);
    await this.#status(projectId, board, key);
  }

  async #canvas(projectId: string, board: Board, room: string, key: string): Promise<void> {
    const now = this.#clock.now().getTime();
    const content = boardCanvas(board);
    const digest = sha(content);
    const written = this.#mark(projectId, "canvas");
    const readAt = this.#mark(projectId, "canvas_read");
    let write = written?.value !== digest;
    if (!write && (!readAt || now - Date.parse(readAt.at) >= READ_BACK_EVERY_MS)) {
      // Read back once an hour: someone else may have written over it.
      const read = await this.#buzz!.exec(["canvas", "get", "--channel", room], { key, signal: this.#abort.signal });
      if (this.#abort.signal.aborted) return;
      if (read.failure !== null || read.code !== 0) {
        this.#report(`canvas:${projectId}`, `${board.project.name}: the canvas could not be read back, and is read again later: ${read.failure ?? read.stderr.trim()}`);
        return;
      }
      this.#setMark(projectId, "canvas_read", null);
      write = read.stdout.trimEnd() !== content.trimEnd();
    }
    if (!write) return;
    if (written && now - Date.parse(written.at) < CANVAS_EVERY_MS) return;
    const set = await this.#buzz!.exec(["canvas", "set", "--channel", room, "--content", "-"], { key, stdin: `${content}\n`, signal: this.#abort.signal });
    if (this.#abort.signal.aborted) return;
    if (set.failure !== null || set.code !== 0) {
      this.#report(`canvas:${projectId}`, `${board.project.name}: the canvas could not be written, and is written on a later pass: ${set.failure ?? set.stderr.trim()}`);
      return;
    }
    this.#clear(`canvas:${projectId}`);
    this.#db.tx(() => {
      this.#setMark(projectId, "canvas", digest);
      this.#setMark(projectId, "canvas_read", null);
    });
  }

  /** The CTO's Buzz status: the number and title of what it works on now, the newest of its open tasks; cleared when none. */
  async #status(projectId: string, board: Board, key: string): Promise<void> {
    const working = [...board.columns.find((column) => column.key === "working")!.items].sort((a, b) => b.since.localeCompare(a.since) || b.id - a.id)[0];
    const text = working ? `${working.ref} ${fold(working.title)}`.slice(0, 120) : "";
    const last = this.#mark(projectId, "status");
    if (last && last.value === text) return;
    if (!last && text === "") return;
    if (last && this.#clock.now().getTime() - Date.parse(last.at) < CANVAS_EVERY_MS) return;
    const set = await this.#buzz!.exec(["users", "set-status", ...(text === "" ? ["--clear"] : ["--text", text])], { key, signal: this.#abort.signal });
    if (this.#abort.signal.aborted) return;
    if (set.failure !== null || set.code !== 0) {
      this.#report(`status:${projectId}`, `${board.project.name}: the CTO's status could not be set, and is set on a later pass: ${set.failure ?? set.stderr.trim()}`);
      return;
    }
    this.#clear(`status:${projectId}`);
    this.#setMark(projectId, "status", text);
  }

  #report(key: string, message: string): void {
    if (this.#reported.get(key) === message) return;
    this.#reported.set(key, message);
    try {
      this.#onProblem(message);
    } catch {
      /* a report that cannot be written is not the pass's failure */
    }
  }

  #clear(key: string): void {
    this.#reported.delete(key);
  }
}
