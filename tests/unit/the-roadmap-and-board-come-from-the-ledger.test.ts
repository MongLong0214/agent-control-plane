import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it } from "vitest";

import { ManualClock } from "../../src/core/clock.ts";
import type { Decision } from "../../src/core/errors.ts";
import { AuditLog } from "../../src/db/audit.ts";
import { Db } from "../../src/db/database.ts";
import { boardCanvas, boardText, briefText, OFF_BOOK, type Board } from "../../src/flow/board.ts";
import { BoardRunner, BoardSource, type BuzzExec, type TellCto } from "../../src/flow/board-canvas.ts";
import { FlowSource } from "../../src/flow/flow-source.ts";
import type { GhExec } from "../../src/flow/github-state.ts";
import { WorkLedger, type WorkItem } from "../../src/flow/ledger.ts";
import { IssueCloser } from "../../src/flow/roadmap.ts";
import { WorkService } from "../../src/flow/work-service.ts";
import { cleanupTempDirs, seedActor, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * PRD §9.1, §13.18: the roadmap is planned items in the ledger, the engine takes the next one, and the board — the terminal
 * text, the JSON and the Buzz canvas — is drawn from the ledger alone. Real SQLite; fakes only for `buzz` and `gh`.
 */

const NOW = "2026-12-30T00:00:00.000Z";
const ROOM = "11111111-2222-3333-4444-555555555555";

const value = <T>(decision: Decision<T>): T => {
  if (!decision.allowed) throw new Error(`${decision.reasonCode}: ${decision.message}`);
  return decision.value;
};

interface Harness {
  db: Db;
  clock: ManualClock;
  ledger: WorkLedger;
  source: BoardSource;
  runner: BoardRunner;
  service: WorkService;
  activity: Map<string, "running" | "idle" | "unknown">;
  /** What the fake `buzz` was asked, and what the room's canvas holds now. */
  buzz: { args: string[]; stdin: string | undefined }[];
  canvas: { content: string | null };
  /** A relay that is down answers every call with a failure. */
  relayDown(down: boolean): void;
  told: { projectId: string; text: string }[];
  failAt(n: number | null): void;
  writes(): number;
}

let sessions = 0;
/** A PRIMARY_CTO binding for `projectId`, as the engine reads one: an ACTIVE assignment. */
const bindCto = (db: Db, projectId: string): void => {
  sessions += 1;
  const sessionId = `sess-${sessions}`;
  db.run("INSERT INTO sessions (session_id, incarnation, provider, model, lifecycle, created_at, updated_at) VALUES (?, 'inc-1', 'claude', 'claude-cli', 'READY', ?, ?)", [sessionId, NOW, NOW]);
  const actor = seedActor(db, "PRIMARY_CTO", sessionId);
  db.run(
    `INSERT INTO assignments (assignment_id, role_key, role, project_id, actor_id, session_id, session_incarnation, binding_generation, mode, status, created_at)
     VALUES (?, ?, 'PRIMARY_CTO', ?, ?, ?, 'inc-1', 1, 'PREFERRED', 'ACTIVE', ?)`,
    [`asg-${sessions}`, `PRIMARY_CTO:${projectId}`, projectId, actor, sessionId, NOW],
  );
};

const harness = ({ cto = true, tell = true }: { cto?: boolean; tell?: boolean } = {}): Harness => {
  const db = new Db(":memory:");
  const clock = new ManualClock(NOW);
  const checkout = tempDir("acp-board-checkout-");
  for (const [project, repository, identity, path] of [["p1", "r1", "github:acme/one", checkout], ["p2", "r2", "github:acme/two", `${checkout}-two`]] as const) {
    db.run("INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)", [project, `name-${project}`, NOW]);
    db.run(
      "INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES (?, ?, ?, ?, 'primary', ?)",
      [repository, identity, path, project, NOW],
    );
  }
  if (cto) bindCto(db, "p1");
  // The CTO's Buzz identity: its room and its key file under a home of the test's own.
  const home = tempDir("acp-board-home-");
  const secret = generateSecretKey();
  mkdirSync(join(home, ".hermes", "bridge", "keys"), { recursive: true });
  writeFileSync(join(home, ".hermes", "bridge", "keys", "cto-p1.priv"), Buffer.from(secret).toString("hex"));
  db.run("INSERT INTO canonical_session_entitlements (session_uuid, project_id, buzz_actor_id, buzz_address) VALUES ('conv-1', 'p1', ?, ?)", [getPublicKey(secret), ROOM]);

  let fail: number | null = null;
  let count = 0;
  const faulty = new Proxy(db, {
    get(target, property) {
      if (property === "run") {
        return (sql: string, params?: unknown[]) => {
          count += 1;
          if (fail !== null && count === fail) throw new Error(`injected fault at write ${count}`);
          return target.run(sql, params);
        };
      }
      const got: unknown = Reflect.get(target, property, target);
      return typeof got === "function" ? (got as (...args: unknown[]) => unknown).bind(target) : got;
    },
  });
  const flows = new FlowSource({ db, onProblem: () => undefined });
  const ledger = new WorkLedger({ db: faulty, clock, audit: new AuditLog(faulty, clock), flows });
  const activity = new Map<string, "running" | "idle" | "unknown">();
  const source = new BoardSource({ db, clock, flows, activity: (projectId) => activity.get(projectId) ?? "unknown" });
  const calls: Harness["buzz"] = [];
  const canvas = { content: null as string | null };
  let down = false;
  const exec: BuzzExec = async (args, { stdin }) => {
    calls.push({ args: [...args], stdin });
    if (down) return { code: 2, stdout: "", stderr: "relay unreachable", failure: null };
    if (args[0] === "canvas" && args[1] === "get") return { code: 0, stdout: canvas.content ?? "", stderr: "", failure: null };
    if (args[0] === "canvas" && args[1] === "set") canvas.content = stdin ?? "";
    return { code: 0, stdout: "{}", stderr: "", failure: null };
  };
  const told: Harness["told"] = [];
  const tellCto: TellCto = (projectId, text) => {
    told.push({ projectId, text });
    return true;
  };
  const runner = new BoardRunner({
    db, clock, source, takeNext: () => ledger.takeNext(), deliver: () => undefined, buzz: { exec, home }, tell: tell ? tellCto : null, onProblem: () => undefined,
  });
  const service = new WorkService({ db, ledger, delivery: { deliverOpenSteps: () => ({ enqueued: [], withdrawn: [] }) }, board: source });
  return {
    db, clock, ledger, source, runner, service, activity, buzz: calls, canvas, told,
    relayDown: (value) => { down = value; },
    failAt: (n) => { fail = n; count = 0; },
    writes: () => count,
  };
};

const plan = (h: Harness, title: string, more: Partial<Parameters<WorkLedger["plan"]>[0]> = {}): WorkItem =>
  value(h.ledger.plan({ projectId: "p1", title, request: `do ${title}`, ...more }));

const add = (h: Harness, title: string, more: Partial<Parameters<WorkLedger["add"]>[0]> = {}): WorkItem =>
  value(h.ledger.add({ projectId: "p1", title, request: `do ${title}`, ...more }));

const item = (h: Harness, id: number): WorkItem => h.ledger.get(id)!;

/** Ends an item at triage by answering it. */
const answer = (h: Harness, id: number): WorkItem => value(h.ledger.done(item(h, id).open!.id, "answered", { set: { answer: "done" } }));

const started = (h: Harness): number[] => h.db.all<{ item: string }>(
  "SELECT json_extract(evidence_json, '$.item') AS item FROM audit_events WHERE kind = 'WORK_STARTED' ORDER BY event_id",
).map((row) => Number(row.item.slice(1)));

const snapshot = (db: Db): string => JSON.stringify(
  db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map(({ name }) => [name, db.all(`SELECT * FROM "${name}"`)]),
);

describe("the roadmap (PRD §9.1)", () => {
  it("plans, edits, moves, starts and drops a planned item; a dropped one tells nobody", () => {
    const h = harness({ cto: false });
    const a = plan(h, "first", { goal: "launch", goalDue: "2027-01-10T00:00:00Z", issue: 12 });
    const b = plan(h, "second");
    const c = plan(h, "third", { before: `w${b.id}` });
    expect([a, b, c].map((one) => one.state)).toEqual(["planned", "planned", "planned"]);
    expect(a).toMatchObject({ goal: "launch", issue: 12, open: null, steps: 0 });
    const order = (): number[] => h.ledger.list({ state: "planned" }).sort((x, y) => x.rank! - y.rank!).map((one) => one.id);
    expect(order()).toEqual([a.id, c.id, b.id]);
    // Moving one rewrites only its own rank.
    const ranks = new Map(h.ledger.list().map((one) => [one.id, one.rank]));
    value(h.ledger.reorder(`w${b.id}`, `w${a.id}`));
    expect(order()).toEqual([b.id, a.id, c.id]);
    expect(h.ledger.list().filter((one) => one.id !== b.id).map((one) => one.rank)).toEqual([ranks.get(a.id), ranks.get(c.id)]);
    value(h.ledger.reorder(`w${b.id}`));
    expect(order()).toEqual([a.id, c.id, b.id]);

    expect(value(h.ledger.edit(`w${a.id}`, "do it differently"))).toMatchObject({ state: "planned", request: "do it differently", steps: 0 });
    expect(value(h.ledger.start(`w${c.id}`))).toMatchObject({ state: "open", node: "triage", open: { id: `w${c.id}.1`, node: "triage" } });
    expect(value(h.ledger.start(`w${c.id}`)).steps).toBe(1);
    expect(value(h.ledger.drop(`w${a.id}`, "not needed"))).toMatchObject({ state: "dropped", steps: 0 });
    expect(h.db.all("SELECT * FROM work_effects")).toEqual([]);
    expect(h.ledger.start(`w${a.id}`).allowed).toBe(false);
    // Many inserts at one place renumber only when no room is left, and keep the order.
    const placed: number[] = [];
    for (let n = 0; n < 14; n += 1) placed.push(plan(h, `between ${n}`, { before: `w${b.id}` }).id);
    expect(order()).toEqual([...placed, b.id]);
  });

  it("starts the next planned item when the project is free, in the same transaction, and not without a CTO or while suspended", () => {
    const h = harness({ cto: false });
    const a = plan(h, "a");
    expect(value(h.ledger.takeNext())).toEqual([]);
    bindCto(h.db, "p1");
    h.db.run("UPDATE projects SET suspended = 1 WHERE project_id = 'p1'");
    expect(value(h.ledger.takeNext())).toEqual([]);
    h.db.run("UPDATE projects SET suspended = 0 WHERE project_id = 'p1'");
    expect(value(h.ledger.takeNext())).toEqual([a.id]);
    // Busy with a: b waits on the roadmap.
    const b = plan(h, "b");
    expect(item(h, b.id).state).toBe("planned");
    // a moves to the CEO: the CTO holds nothing, so b starts in the move's own transaction.
    const moved = value(h.ledger.move(item(h, a.id).open!.id, "ceo", "a decision"));
    expect(moved.open!.roleKey).toBe("CEO");
    expect(item(h, b.id)).toMatchObject({ state: "open", open: { node: "triage", roleKey: "PRIMARY_CTO:p1" } });
    expect(started(h)).toEqual([a.id, b.id]);
  });

  it("passes over an item whose after is not done, and follows an order changed in between", () => {
    const h = harness();
    const first = add(h, "running");
    const blocked = plan(h, "after the running one", { after: [`w${first.id}`] });
    const x = plan(h, "x");
    const y = plan(h, "y");
    value(h.ledger.reorder(`w${y.id}`, `w${blocked.id}`));
    answer(h, first.id);
    // blocked's after is done now, but y was put first.
    expect(item(h, y.id).state).toBe("open");
    expect([item(h, blocked.id).state, item(h, x.id).state]).toEqual(["planned", "planned"]);
    answer(h, y.id);
    expect(item(h, blocked.id).state).toBe("open");
    // What comes after a dropped item is dropped with it, quietly.
    const lead = add(h, "lead");
    const tail = plan(h, "tail", { after: [`w${lead.id}`] });
    value(h.ledger.drop(`w${lead.id}`));
    expect(item(h, tail.id).state).toBe("dropped");
  });

  it("starts the next item exactly once when the last of two tasks ends, whichever write a stop interrupts", () => {
    const h = harness();
    const one = add(h, "one");
    const two = add(h, "two");
    const next = plan(h, "next");
    const later = plan(h, "later");
    answer(h, one.id);
    expect(item(h, next.id).state).toBe("planned");
    const step = item(h, two.id).open!.id;
    for (let n = 1; ; n += 1) {
      if (n > 300) throw new Error("the transition never ran out of writes");
      const before = snapshot(h.db);
      h.failAt(n);
      try {
        h.ledger.done(step, "answered", { set: { answer: "done" } });
      } catch (error) {
        expect(String(error)).toContain(`injected fault at write ${n}`);
        expect(snapshot(h.db)).toBe(before);
        continue;
      }
      h.failAt(null);
      break;
    }
    expect(item(h, next.id)).toMatchObject({ state: "open", steps: 1 });
    expect(item(h, later.id).state).toBe("planned");
    expect(started(h)).toEqual([next.id]);
    // Asked again, after a restart too, nothing more starts.
    expect(value(h.ledger.takeNext())).toEqual([]);
    expect(value(new WorkLedger({ db: h.db, clock: h.clock, audit: new AuditLog(h.db, h.clock), flows: new FlowSource({ db: h.db }) }).takeNext())).toEqual([]);
  });

  it("closes the issue of an item that ends done once, with a comment naming the pull request; a dropped one leaves it open", async () => {
    const h = harness({ cto: false });
    const done = add(h, "fix", { issue: 31 });
    const dropped = add(h, "other", { issue: 32 });
    value(h.ledger.drop(`w${dropped.id}`));
    value(h.ledger.done(item(h, done.id).open!.id, "one"));
    value(h.ledger.observePr(done.id, { pr: 77, head: "h1", draft: false, verdict: "pending" }));
    value(h.ledger.observePr(done.id, { pr: 77, head: "h1", draft: false, verdict: "pass" }));
    value(h.ledger.observePr(done.id, { pr: 77, head: "h1", draft: false, verdict: "merged" }));
    expect(item(h, done.id).state).toBe("done");
    expect(h.db.all<{ kind: string }>("SELECT kind FROM work_effects WHERE kind = 'close_issue'")).toHaveLength(1);

    const issue = { state: "OPEN", comments: [] as { body: string }[] };
    const calls: string[][] = [];
    let crashAfterComment = true;
    const gh: GhExec = async (args) => {
      calls.push([...args]);
      if (args[1] === "view") return { code: 0, stdout: JSON.stringify(issue), stderr: "", failure: null };
      const comment = args.indexOf("--comment");
      if (comment !== -1) issue.comments.push({ body: args[comment + 1]! });
      // The first close posts its comment and dies before the issue closes, as a stop would leave it.
      if (crashAfterComment) {
        crashAfterComment = false;
        return { code: null, stdout: "", stderr: "", failure: "stopped" };
      }
      issue.state = "CLOSED";
      return { code: 0, stdout: "", stderr: "", failure: null };
    };
    const closer = new IssueCloser({ ledger: h.ledger, gh, onProblem: () => undefined });
    await closer.run();
    expect(h.db.get<{ state: string }>("SELECT state FROM work_effects WHERE kind = 'close_issue'")!.state).toBe("started");
    await new IssueCloser({ ledger: h.ledger, gh, onProblem: () => undefined }).run();
    expect(issue).toEqual({ state: "CLOSED", comments: [{ body: `Done in #77 (w${done.id}).` }] });
    expect(calls.filter((args) => args[1] === "close").map((args) => args.includes("--comment"))).toEqual([true, false]);
    expect(calls.every((args) => !args.includes("32"))).toBe(true);
    await closer.run();
    expect(calls.filter((args) => args[1] === "close")).toHaveLength(2);
    expect(h.db.get<{ state: string }>("SELECT state FROM work_effects WHERE kind = 'close_issue'")!.state).toBe("done");

    // Already closed by someone: done with no close.
    const again = add(h, "already", { issue: 33 });
    value(h.ledger.done(item(h, again.id).open!.id, "answered", { set: { answer: "yes" } }));
    issue.comments = [];
    await closer.run();
    expect(calls.filter((args) => args[1] === "close")).toHaveLength(2);
    expect(h.db.all<{ state: string }>("SELECT state FROM work_effects WHERE kind = 'close_issue' ORDER BY id").map((row) => row.state)).toEqual(["done", "done"]);
  });

  it("answers plan, start, board and brief through the work service", () => {
    const h = harness({ cto: false });
    const planned = value(h.service.handle("work.plan", { title: "roadmap one", project: "name-p1", goal: "g1", issue: 4 })) as WorkItem;
    expect(planned).toMatchObject({ state: "planned", goal: "g1", issue: 4 });
    value(h.service.handle("work.plan", { title: "roadmap two", project: "p1", before: `w${planned.id}` }));
    expect(h.service.handle("work.plan", { item: `w${planned.id}`, goal: "other" }).allowed).toBe(false);
    value(h.service.handle("work.plan", { item: `w${planned.id}` }));
    expect((value(h.service.handle("work.start", { item: `w${planned.id}` })) as WorkItem).state).toBe("open");
    const board = value(h.service.handle("work.board", { project: "name-p1" })) as Board;
    expect(board.columns.map((column) => column.items.map((one) => one.ref))).toEqual([["w2"], [], ["w1"], [], [], []]);
    expect((value(h.service.handle("work.board", {})) as Board[]).map((one) => one.project.id)).toEqual(["p1", "p2"]);
    const brief = value(h.service.handle("work.brief", {})) as { text: string; last: number };
    expect(brief.text).toContain("진행: w1 roadmap one");
    const changes = value(h.service.handle("work.brief", { since: 0, limit: 2 })) as { changes: { id: number }[]; omitted: number; last: number };
    expect(changes.changes.map((one) => one.id)).toEqual([1, 2]);
    expect(changes.last).toBe(2);
    expect(changes.omitted).toBe(brief.last - 2);
    const none = value(h.service.handle("work.brief", { since: brief.last })) as { changes: unknown[]; last: number; omitted: number };
    expect(none).toEqual({ changes: [], omitted: 0, last: brief.last });
  });
});

// ---- the board ----------------------------------------------------------------------------------------------------

/** The items of each column, and of off the book, as a text or a canvas shows them; `more` is each column's "외 N개". */
const read = (text: string): { columns: Record<string, string[]>; more: Record<string, number> } => {
  const columns: Record<string, string[]> = {};
  const more: Record<string, number> = {};
  let current: string | null = null;
  for (const line of text.split("\n")) {
    const heading = /^## (.+) \(\d+\)$/u.exec(line);
    if (heading) {
      current = heading[1]!;
      columns[current] = [];
      continue;
    }
    if (current === null) continue;
    const named = /^- (w\d+) /u.exec(line) ?? /^- PR #(\d+) /u.exec(line);
    if (named) columns[current]!.push(line.startsWith("- PR") ? `#${named[1]}` : named[1]!);
    if (line.startsWith("- CTO 세션")) columns[current]!.push("session");
    const rest = /^- 외 (\d+)개$/u.exec(line);
    if (rest) more[current] = Number(rest[1]);
  }
  return { columns, more };
};

/** The board's own structure in the same terms. */
const columnsOf = (board: Board): Record<string, string[]> => ({
  ...Object.fromEntries(board.columns.map((column) => [column.name, column.items.map((one) => one.ref)])),
  [OFF_BOOK]: [...board.offBook.pulls.map((pull) => `#${pull.number}`), ...(board.offBook.session ? ["session"] : [])],
});

const unlinked = (h: Harness, pulls: { number: number; title: string; draft: boolean }[]): void => {
  h.db.run(
    `INSERT INTO work_unlinked_prs (repository_id, project_id, pulls_json, read_at) VALUES ('r1', 'p1', ?, ?)
     ON CONFLICT (repository_id) DO UPDATE SET pulls_json = excluded.pulls_json, read_at = excluded.read_at`,
    [JSON.stringify(pulls), h.clock.nowIso()],
  );
};

const canvasSets = (h: Harness): string[] => h.buzz.filter((call) => call.args[0] === "canvas" && call.args[1] === "set").map((call) => call.stdin ?? "");

describe("the board (PRD §13.18)", () => {
  it("shows the same items in the same columns in the text, the JSON and the canvas after every kind of change", async () => {
    const h = harness();
    let seed = 1789;
    const random = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(values: T[]): T => values[Math.floor(random() * values.length)]!;
    let prs = 100;
    let offBook: { number: number; title: string; draft: boolean }[] = [];
    const kinds = new Set<string>();
    for (let op = 0; op < 300; op += 1) {
      const items = h.ledger.list();
      const planned = items.filter((one) => one.state === "planned");
      const open = items.filter((one) => one.state === "open" && one.open !== null);
      const roll = random();
      let kind: string;
      if (roll < 0.12 || items.length === 0) {
        kind = "plan";
        const before = planned.length > 0 && random() < 0.4 ? { before: `w${pick(planned).id}` } : {};
        const after = open.length > 0 && random() < 0.2 ? { after: [`w${pick(open).id}`] } : {};
        plan(h, `planned ${op}`, { ...before, ...after, ...(random() < 0.5 ? { goal: pick(["alpha", "beta"]), dueAt: "2026-12-31T00:00:00Z" } : {}) });
      } else if (roll < 0.17) {
        kind = "add";
        add(h, `added ${op}`);
      } else if (roll < 0.22 && planned.length > 0) {
        kind = "start";
        value(h.ledger.start(`w${pick(planned).id}`));
      } else if (roll < 0.26 && planned.length > 1) {
        kind = "reorder";
        const [moving, before] = [pick(planned), pick(planned)];
        if (moving.id !== before.id) value(h.ledger.reorder(`w${moving.id}`, `w${before.id}`));
      } else if (roll < 0.3 && items.some((one) => one.state === "planned" || one.state === "open")) {
        kind = "edit";
        value(h.ledger.edit(`w${pick(items.filter((one) => one.state === "planned" || one.state === "open")).id}`, `changed ${op}`));
      } else if (roll < 0.34 && items.some((one) => one.state === "planned" || one.state === "open")) {
        kind = "drop";
        value(h.ledger.drop(`w${pick(items.filter((one) => one.state === "planned" || one.state === "open")).id}`, "enough"));
      } else if (roll < 0.4) {
        kind = "off the book";
        if (offBook.length > 0 && random() < 0.4) {
          // Written down: the CTO adds it with --set pr=, and it leaves off the book at once.
          const pull = pick(offBook);
          offBook = offBook.filter((one) => one !== pull);
          add(h, pull.title, { set: { pr: pull.number } });
        } else {
          prs += 1;
          offBook = [...offBook, { number: prs, title: `pull ${prs}`, draft: random() < 0.3 }];
        }
        unlinked(h, offBook);
      } else if (roll < 0.44) {
        kind = "session";
        h.activity.set("p1", pick(["running", "idle", "unknown"]));
      } else if (open.length > 0) {
        const one = pick(open);
        const step = one.open!.id;
        const node = one.open!.node;
        if (roll < 0.47) {
          kind = "wait";
          value(h.ledger.wait(step, new Date(h.clock.now().getTime() + 3_600_000).toISOString(), "later"));
        } else if (roll < 0.5) {
          kind = "problem";
          value(h.ledger.problem(step, "a tool fails"));
        } else if (node === "triage") {
          kind = "done";
          value(h.ledger.done(step, pick(["one", "answered"]), { set: { answer: "ok" } }));
        } else if (node === "build") {
          kind = "pr";
          prs += 1;
          value(h.ledger.done(step, "ok", { set: { pr: prs } }));
        } else if (node === "ci") {
          kind = "ci";
          value(h.ledger.observePr(one.id, { pr: one.pr!, head: `h${op}`, draft: false, verdict: pick(["pass", "fail", "conflict"]) }));
        } else if (node === "landing") {
          kind = "merged";
          value(h.ledger.observePr(one.id, { pr: one.pr!, head: `h${op}`, draft: false, verdict: "merged" }));
        } else {
          kind = "move";
          value(h.ledger.move(step, "build", "try again"));
        }
      } else {
        kind = "time";
      }
      kinds.add(kind);
      h.clock.advance(61_000);
      await h.runner.pass();

      const board = h.source.board("p1");
      const json = JSON.parse(JSON.stringify(board)) as Board;
      const want = columnsOf(json);
      expect(read(boardText(board)).columns, `after ${kind} (op ${op})`).toEqual(want);
      const canvas = read(h.canvas.content ?? "");
      for (const [column, refs] of Object.entries(want)) {
        // The canvas holds the first of each column, and says how many more there are.
        const shown = canvas.columns[column] ?? [];
        expect(shown, `canvas ${column} after ${kind} (op ${op})`).toEqual(refs.slice(0, shown.length));
        expect(shown.length + (canvas.more[column] ?? 0)).toBe(refs.length);
      }
      expect(h.canvas.content!.length).toBeLessThanOrEqual(6_000 + 10);
    }
    expect([...kinds].sort()).toEqual(expect.arrayContaining(["add", "ci", "done", "drop", "edit", "merged", "off the book", "plan", "pr", "problem", "reorder", "session", "start", "wait"]));

    // Every change exactly once, read back in pieces of any size.
    const all = h.db.all<{ id: number }>("SELECT id FROM work_changes ORDER BY id").map((row) => row.id);
    expect(all.length).toBeGreaterThan(300);
    const seen: number[] = [];
    let since = 0;
    for (;;) {
      const piece = h.source.changes(since, random() < 0.3 ? {} : { limit: 1 + Math.floor(random() * 9) });
      seen.push(...piece.changes.map((change) => change.id));
      expect(piece.last).toBe(piece.changes.at(-1)?.id ?? since);
      since = piece.last;
      if (piece.changes.length === 0) {
        expect(piece.omitted).toBe(0);
        break;
      }
    }
    expect(seen).toEqual(all);
    // The brief stays within its budget and counts what it leaves out.
    const brief = h.source.brief();
    expect(brief.text.length).toBeLessThanOrEqual(6_000);
    if (brief.omitted > 0) expect(brief.text).toContain(`외 ${brief.omitted}개`);
    expect(briefText(brief.projects).text).toBe(brief.text);
  });

  it("shows an unlinked pull request and a working session without a step off the book until they are written down, and tells the CTO once", async () => {
    const h = harness();
    unlinked(h, [{ number: 41, title: "an old draft", draft: true }, { number: 42, title: "a fix", draft: false }]);
    h.activity.set("p1", "running");
    await h.runner.pass();
    let board = h.source.board("p1");
    expect(board.offBook.pulls.map((pull) => pull.number)).toEqual([41, 42]);
    expect(board.offBook.session).toEqual({ since: NOW });
    expect(h.told.map((one) => one.text)).toEqual([expect.stringContaining("--set pr=41")]);
    expect(h.told[0]!.text).toContain("--set pr=42");
    expect(h.told[0]!.text).not.toContain("열린 step 없이");
    // Past 30 minutes, the stretch is told, but within the hour no second message goes.
    h.clock.advance(31 * 60_000);
    await h.runner.pass();
    expect(h.told).toHaveLength(1);
    h.clock.advance(30 * 60_000);
    await h.runner.pass();
    expect(h.told).toHaveLength(2);
    expect(h.told[1]!.text).toContain("열린 step 없이");
    expect(h.told[1]!.text).not.toContain("pr=41");
    h.clock.advance(2 * 3_600_000);
    await h.runner.pass();
    expect(h.told).toHaveLength(2);

    // Written down: the PR is an item's, at ci where the engine follows it; then the CTO's own work, which it holds a step of.
    add(h, "a fix", { set: { pr: 42 } });
    board = h.source.board("p1");
    expect(board.offBook.pulls.map((pull) => pull.number)).toEqual([41]);
    expect(item(h, 1)).toMatchObject({ node: "ci", pr: 42 });
    expect(board.offBook.session).not.toBeNull();
    add(h, "what I am doing");
    board = h.source.board("p1");
    expect(board.offBook.session).toBeNull();
    add(h, "the draft", { set: { pr: 41 } });
    expect(h.source.board("p1").offBook.pulls).toEqual([]);
    h.clock.advance(61_000);
    await h.runner.pass();
    expect(read(h.canvas.content ?? "").columns[OFF_BOOK]).toEqual([]);
  });

  it("writes nothing to Buzz for an unchanged board over a day, and at most twice for ten changes in a minute", async () => {
    const h = harness();
    add(h, "steady");
    await h.runner.pass();
    expect(canvasSets(h)).toHaveLength(1);
    const statuses = (): string[][] => h.buzz.filter((call) => call.args[1] === "set-status").map((call) => call.args);
    expect(statuses()).toEqual([["users", "set-status", "--text", "w1 steady"]]);
    for (let pass = 0; pass < (24 * 3_600) / 20; pass += 1) {
      h.clock.advance(20_000);
      await h.runner.pass();
    }
    expect(canvasSets(h)).toHaveLength(1);
    expect(statuses()).toHaveLength(1);
    // It was read back once an hour, and found as written.
    expect(h.buzz.filter((call) => call.args[1] === "get").length).toBeGreaterThanOrEqual(23);

    for (let change = 0; change < 10; change += 1) {
      plan(h, `burst ${change}`);
      h.clock.advance(5_000);
      await h.runner.pass();
    }
    h.clock.advance(20_000);
    await h.runner.pass();
    expect(canvasSets(h)).toHaveLength(3);
    expect(h.canvas.content).toBe(`${boardCanvas(h.source.board("p1"))}\n`);

    // Someone writes over it: within the hour it is read back and written again.
    h.canvas.content = "# something else";
    h.clock.advance(3_600_000);
    await h.runner.pass();
    expect(canvasSets(h)).toHaveLength(4);
    expect(h.canvas.content).toBe(`${boardCanvas(h.source.board("p1"))}\n`);

    // A relay that is down delays the canvas and nothing else; it is written once the relay is back.
    h.relayDown(true);
    plan(h, "while down");
    h.clock.advance(61_000);
    await h.runner.pass();
    expect(item(h, 1).state).toBe("open");
    h.relayDown(false);
    h.clock.advance(20_000);
    await h.runner.pass();
    expect(h.canvas.content).toContain("while down");
    // The status follows what the CTO works on, and is cleared when nothing.
    answer(h, 1);
    h.clock.advance(61_000);
    await h.runner.pass();
    expect(statuses().at(-1)).toEqual(["users", "set-status", "--text", `w2 burst 0`]);
  });
});
