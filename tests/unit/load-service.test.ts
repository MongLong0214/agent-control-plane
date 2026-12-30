import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { ManualClock } from "../../src/core/clock.ts";
import type { Decision } from "../../src/core/errors.ts";
import { AuditLog } from "../../src/db/audit.ts";
import { Db } from "../../src/db/database.ts";
import { FlowSource } from "../../src/flow/flow-source.ts";
import { WorkLedger } from "../../src/flow/ledger.ts";
import { GB } from "../../src/load/load-policy.ts";
import { LoadService, type MachineReading } from "../../src/load/load-service.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const NOW = "2026-12-30T03:00:00.000Z";
const MINUTE = 60_000;

const value = <T>(decision: Decision<T>): T => {
  if (!decision.allowed) throw new Error(`${decision.reasonCode}: ${decision.message}`);
  return decision.value;
};

const harness = () => {
  const db = new Db(":memory:");
  const clock = new ManualClock(NOW);
  const checkouts = { p1: tempDir("acp-load-p1-"), p2: tempDir("acp-load-p2-") };
  for (const [project, path] of Object.entries(checkouts)) {
    db.run("INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)", [project, `${project}-name`, NOW]);
    db.run(
      `INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at)
       VALUES (?, ?, ?, ?, 'primary', ?)`,
      [`r-${project}`, `github:acme/${project}`, path, project, NOW],
    );
  }
  const reading: MachineReading = { free: 40 * GB, pressure: "normal", swap: 0, cpu: null };
  let reads = 0;
  const alive = new Set<number>();
  const kills: [number, string][] = [];
  const delivered: number[] = [];
  const ledger = new WorkLedger({ db, clock, audit: new AuditLog(db, clock), flows: new FlowSource({ db, onProblem: () => undefined }) });
  const make = (): LoadService => new LoadService({
    db,
    clock,
    machine: { read: () => ((reads += 1), Promise.resolve({ ...reading })) },
    ledger,
    delivery: { deliverOpenSteps: () => (delivered.push(1), { enqueued: [], withdrawn: [] }) },
    alive: (pid) => alive.has(pid),
    kill: (pid, signal) => void kills.push([pid, signal]),
  });
  return { db, clock, checkouts, reading, alive, kills, delivered, ledger, make, reads: () => reads };
};

type H = ReturnType<typeof harness>;

let nextPid = 5000;
const caller = (h: H, project: "p1" | "p2", over: Record<string, unknown> = {}) => {
  const pid = (nextPid += 1);
  h.alive.add(pid);
  return { job: `j${pid}`, pid, cwd: h.checkouts[project], argv: ["python3", "tools/render.py", "--n", "3"], since: h.clock.now().getTime(), ...over };
};
const ask = (svc: LoadService, who: Record<string, unknown>) =>
  value(svc.handle("load.ask", who)) as { start: boolean; code?: string; reason?: string; position?: number };
const beat = (svc: LoadService, who: Record<string, unknown>, footprint = 1 * GB) =>
  value(svc.handle("load.beat", { ...who, footprint, peak: footprint, startedAt: who["since"] }));
const end = (svc: LoadService, who: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  value(svc.handle("load.end", { ...who, peak: 2 * GB, startedAt: who["since"], exit: 0, waited: 0, why: null, ...over }));

/** A caller that has gone: what the service hears first, and nothing after. */
const GONE = { job: "j1", pid: 1, cwd: "/", argv: ["true"], since: 0 };

/** A service past the ten seconds after its first request, with one machine reading. */
const ready = async (h: H): Promise<LoadService> => {
  const svc = h.make();
  ask(svc, GONE);
  svc.sweep();
  h.clock.advance(11_000);
  await svc.sample();
  return svc;
};

describe("load service", () => {
  it("starts exactly one of two callers for one free place", async () => {
    const h = harness();
    const svc = await ready(h);
    value(svc.handle("load.set", { at_once: 2 }));
    const first = caller(h, "p1");
    expect(ask(svc, first).start).toBe(true);
    const a = caller(h, "p1");
    const b = caller(h, "p2");
    const answers = [ask(svc, a), ask(svc, b)];
    expect(answers.filter((answer) => answer.start)).toHaveLength(1);
    const loser = answers[0]!.start ? b : a;
    const lost = ask(svc, loser);
    expect(lost).toMatchObject({ start: false, position: 1 });
    expect(lost.reason).toMatch(/2 run, the most at once/u);
    end(svc, first);
    expect(ask(svc, loser).start).toBe(true);
  });

  it("neither stops a job nor lets too many start after a daemon restart, and learns what runs from the beats", async () => {
    const h = harness();
    const before = await ready(h);
    value(before.handle("load.set", { at_once: 1 }));
    const running = caller(h, "p1");
    expect(ask(before, running).start).toBe(true);
    before.stop();

    const after = h.make();
    await after.sample();
    const waiting = caller(h, "p2");
    expect(ask(after, waiting)).toMatchObject({ start: false });
    expect(ask(after, waiting).reason).toMatch(/just started/u);
    beat(after, running, 3 * GB);
    h.clock.advance(11_000);
    await after.sample();
    const told = ask(after, waiting);
    expect(told.start).toBe(false);
    expect(told.reason).toMatch(/1 run, the most at once/u);
    expect(h.kills).toEqual([]);
    const status = after.status() as { running: { job: string; footprint: number }[] };
    expect(status.running).toEqual([expect.objectContaining({ job: running.job, footprint: 3 * GB })]);
    end(after, running);
    expect(ask(after, waiting).start).toBe(true);
    expect(h.db.all("SELECT job FROM load_jobs")).toEqual([{ job: running.job }]);
  });

  it("counts the ten seconds of a restart from the first request, however long the daemon took to open its socket", async () => {
    const h = harness();
    const svc = h.make();
    h.clock.advance(12_000);
    await svc.sample();
    const [waiting, running] = [caller(h, "p1"), caller(h, "p1")];
    expect(ask(svc, waiting)).toMatchObject({ start: false, code: "settling" });
    h.clock.advance(2_000);
    beat(svc, running, 3 * GB);
    value(svc.handle("load.set", { at_once: 1 }));
    h.clock.advance(9_000);
    await svc.sample();
    expect(ask(svc, waiting)).toMatchObject({ start: false, code: "at_once" });
  });

  it("counts no memory twice when a job has grown since the machine was read", async () => {
    const h = harness();
    h.reading.free = 6 * GB;
    const svc = await ready(h);
    const first = caller(h, "p1");
    expect(ask(svc, first).start).toBe(true);
    h.clock.advance(1_000);
    beat(svc, first, 4 * GB);
    const second = caller(h, "p2");
    expect(ask(svc, second)).toMatchObject({ start: false, code: "memory" });
    h.reading.free = 2 * GB;
    await svc.sample();
    expect(ask(svc, second)).toMatchObject({ start: false, code: "memory" });
    h.reading.free = 6 * GB;
    await svc.sample();
    expect(ask(svc, second).start).toBe(true);
  });

  it("lets every caller wait for the reading a first ask after a quiet spell sets off", async () => {
    const h = harness();
    const svc = await ready(h);
    h.clock.advance(30_000);
    h.reading.pressure = "critical";
    const [first, second] = [caller(h, "p1"), caller(h, "p2")];
    expect(ask(svc, first)).toMatchObject({ start: false, code: "reading" });
    expect(ask(svc, second)).toMatchObject({ start: false, code: "reading" });
    await svc.sample();
    expect(ask(svc, second)).toMatchObject({ start: false, code: "memory_critical" });
  });

  it("starts a job only when it asks itself, by what is true then", async () => {
    const h = harness();
    const svc = await ready(h);
    value(svc.handle("load.set", { at_once: 1 }));
    const [running, next, other] = [caller(h, "p1"), caller(h, "p1"), caller(h, "p2")];
    ask(svc, running);
    ask(svc, next);
    end(svc, running);
    // The place is the next one's, but it has not asked: it neither runs nor loses its turn.
    expect(ask(svc, other)).toMatchObject({ start: false, position: 2 });
    expect((svc.status()["running"] as unknown[])).toEqual([]);
    value(svc.handle("load.hold", { project: "p1" }));
    expect(ask(svc, next)).toMatchObject({ start: false, code: "held" });
    expect(ask(svc, other).start).toBe(true);
  });

  it("judges a waiting job by a run of its kind that ended while it waited", async () => {
    const h = harness();
    h.reading.free = 12 * GB;
    const svc = await ready(h);
    const [running, first, second] = [caller(h, "p2"), caller(h, "p1"), caller(h, "p1")];
    ask(svc, running);
    value(svc.handle("load.set", { at_once: 2 }));
    ask(svc, first);
    expect(ask(svc, second)).toMatchObject({ start: false, code: "at_once" });
    end(svc, first, { peak: 12 * GB });
    beat(svc, running, 1 * GB);
    expect(ask(svc, second)).toMatchObject({ start: false, code: "memory" });
    expect(ask(svc, second).reason).toMatch(/needs 12\.0 GB/u);
  });

  it("ends a job whose process is gone, and forgets a waiting caller that is gone", async () => {
    const h = harness();
    const svc = await ready(h);
    value(svc.handle("load.set", { at_once: 1 }));
    const gone = caller(h, "p1");
    expect(ask(svc, gone).start).toBe(true);
    beat(svc, gone, 5 * GB);
    const waiting = caller(h, "p1");
    expect(ask(svc, waiting).start).toBe(false);
    const quitter = caller(h, "p2");
    expect(ask(svc, quitter).start).toBe(false);
    h.alive.delete(gone.pid);
    h.alive.delete(quitter.pid);
    svc.sweep();
    expect(h.db.all("SELECT job, exit_code, peak_bytes FROM load_jobs")).toEqual([{ job: gone.job, exit_code: null, peak_bytes: 5 * GB }]);
    expect(ask(svc, waiting).start).toBe(true);
    expect((svc.status() as { waiting: unknown[] }).waiting).toEqual([]);
  });

  it("expects the peak of the same kind of command in the same project from the runs it recorded", async () => {
    const h = harness();
    const svc = await ready(h);
    for (const peak of [6, 2]) {
      const run = caller(h, "p1");
      expect(ask(svc, run).start).toBe(true);
      end(svc, run, { peak: peak * GB });
    }
    value(svc.handle("load.hold", {}));
    const again = caller(h, "p1", { argv: ["/usr/bin/python3", "-u", "other/render.py", "--n", "9"] });
    const elsewhere = caller(h, "p2");
    ask(svc, again);
    ask(svc, elsewhere);
    const waiting = (svc.status() as { waiting: { job: string; expectedPeak: number; kind: string }[] }).waiting;
    expect(waiting.find((job) => job.job === again.job)).toMatchObject({ kind: "python render.py", expectedPeak: 6 * GB });
    expect(waiting.find((job) => job.job === elsewhere.job)).toMatchObject({ expectedPeak: 4 * GB });
  });

  it("finds the project of a registered checkout, and of a worktree of it from the git directory the caller sends", () => {
    const h = harness();
    const svc = h.make();
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
    git(h.checkouts.p1, "init", "-q");
    git(h.checkouts.p1, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "first");
    const worktree = join(tempDir("acp-load-wt-"), "wt");
    git(h.checkouts.p1, "worktree", "add", "-q", worktree);
    mkdirSync(join(worktree, "deep", "er"), { recursive: true });
    // The daemon runs no git: without the caller's git directory a worktree elsewhere has no project.
    expect(svc.projectOf(join(worktree, "deep", "er"))).toBeNull();
    expect(svc.projectOf(join(worktree, "deep", "er"), join(h.checkouts.p1, ".git"))).toBe("p1");
    expect(svc.projectOf(h.checkouts.p2)).toBe("p2");
    expect(svc.projectOf(tempDir("acp-load-none-"))).toBeNull();
  });

  it("keeps a priority the CEO changed from the next start on", async () => {
    const h = harness();
    const svc = await ready(h);
    value(svc.handle("load.set", { at_once: 1 }));
    const blocker = caller(h, "p1");
    expect(ask(svc, blocker).start).toBe(true);
    const early = caller(h, "p1");
    ask(svc, early);
    h.clock.advance(1_000);
    const late = caller(h, "p2");
    ask(svc, late);
    value(svc.handle("load.project", { project: "p2-name", priority: 1 }));
    end(svc, blocker);
    expect(ask(svc, early).start).toBe(false);
    expect(ask(svc, late).start).toBe(true);
  });

  it("puts a waiting job first, holds and releases new jobs, and caps a project", async () => {
    const h = harness();
    const svc = await ready(h);
    value(svc.handle("load.hold", { project: "p1" }));
    const held = caller(h, "p1");
    expect(ask(svc, held)).toMatchObject({ start: false, reason: "new jobs of p1 are held" });
    value(svc.handle("load.release", {}));
    expect(ask(svc, held).start).toBe(true);

    value(svc.handle("load.project", { project: "p1", cap: 1 }));
    const capped = caller(h, "p1");
    expect(ask(svc, capped).reason).toBe("p1 runs 1, its cap");
    value(svc.handle("load.set", { at_once: 1 }));
    value(svc.handle("load.project", { project: "p1", cap: null }));
    const second = caller(h, "p2");
    expect(ask(svc, second).start).toBe(false);
    expect(svc.handle("load.move", { job: "j1" })).toMatchObject({ allowed: false, reasonCode: "NOT_FOUND" });
    value(svc.handle("load.move", { job: second.job }));
    value(svc.handle("load.set", { at_once: 2 }));
    expect(ask(svc, capped).start).toBe(false);
    expect(ask(svc, second).start).toBe(true);
    expect(JSON.parse(h.db.get<{ value: string }>("SELECT value FROM load_settings WHERE key = 'order'")!.value)).toEqual([]);
  });

  it("stops only a running job started with HEAVY_REDO=1", async () => {
    const h = harness();
    const svc = await ready(h);
    const plain = caller(h, "p1");
    const redo = caller(h, "p1", { redo: true });
    ask(svc, plain);
    ask(svc, redo);
    expect(svc.handle("load.stop", { job: plain.job })).toMatchObject({ allowed: false, reasonCode: "CONFLICT" });
    value(svc.handle("load.stop", { job: redo.job }));
    expect(h.kills).toEqual([[redo.pid, "SIGTERM"]]);
  });

  it("signals no job it has not heard from for ten seconds: its pid may be another process's", async () => {
    const h = harness();
    const svc = await ready(h);
    const redo = caller(h, "p1", { redo: true });
    ask(svc, redo);
    h.clock.advance(11_000);
    expect(svc.handle("load.stop", { job: redo.job })).toMatchObject({ allowed: false, reasonCode: "CONFLICT", message: expect.stringMatching(/last heard from 11 s ago/u) });
    expect(h.kills).toEqual([]);
    beat(svc, redo);
    value(svc.handle("load.stop", { job: redo.job }));
    expect(h.kills).toEqual([[redo.pid, "SIGTERM"]]);
  });

  it("calls the CEO once after five minutes of pressure, never while that item is open, and at most once an hour", async () => {
    const h = harness();
    const svc = await ready(h);
    const items = () => h.db.all<{ id: number; flow: string; node: string; state: string }>("SELECT id, flow, node, state FROM work_items ORDER BY id");
    h.reading.pressure = "warn";
    await svc.sample();
    h.clock.advance(4 * MINUTE);
    await svc.sample();
    svc.minute();
    expect(items()).toEqual([]);
    h.clock.advance(MINUTE);
    await svc.sample();
    svc.minute();
    expect(items()).toEqual([expect.objectContaining({ flow: "decide", node: "decide", state: "open" })]);
    const item = h.ledger.get(items()[0]!.id)!;
    expect(item.open?.roleKey).toBe("CEO");
    expect(item.request).toMatch(/The last hour:/u);
    expect(h.delivered.length).toBeGreaterThan(0);
    h.clock.advance(70 * MINUTE);
    await svc.sample();
    svc.minute();
    expect(items()).toHaveLength(1);
    value(h.ledger.done(item.open!.id, "done", { set: { answer: "set at_once=6" } }));
    h.clock.advance(MINUTE);
    svc.minute();
    expect(items()).toHaveLength(2);
    value(h.ledger.drop(items()[1]!.id, "nothing to change"));
    h.clock.advance(30 * MINUTE);
    svc.minute();
    expect(items()).toHaveLength(2);
  });

  it("calls the CEO when a job waited five minutes while 40 % of the CPU and its memory were free", async () => {
    const h = harness();
    const svc = await ready(h);
    value(svc.handle("load.project", { project: "p2", cap: 1 }));
    const [blocker, capped, second, waiting] = [caller(h, "p2"), caller(h, "p2"), caller(h, "p1"), caller(h, "p1")];
    let now = 0;
    // A sample every two seconds, as the daemon takes them.
    const wait = async (who: Record<string, unknown>[], minutes: number): Promise<void> => {
      for (let tick = 0; tick < minutes * 30; tick += 1) {
        if (tick % 4 === 0) for (const one of [blocker, second]) beat(svc, one);
        if (tick % 4 === 0) for (const one of who) ask(svc, one);
        now += 1;
        h.reading.cpu = { idle: 50 * now, total: 100 * now };
        await svc.sample();
        if (tick % 30 === 0) svc.minute();
        h.clock.advance(2_000);
      }
    };
    const rows = () => h.db.all<{ project_id: string; title: string }>("SELECT project_id, title FROM work_items");
    // What the CEO holds or caps waits by his choice, with room or without.
    await wait([capped], 30);
    value(svc.handle("load.hold", {}));
    await wait([capped, waiting], 30);
    expect(rows()).toEqual([]);
    value(svc.handle("load.set", { at_once: 2 }));
    value(svc.handle("load.release", {}));
    await wait([waiting], 4);
    expect(rows()).toEqual([]);
    await wait([waiting], 3);
    expect(rows()).toEqual([{ project_id: "p1", title: expect.stringMatching(new RegExp(`waited over 5 minutes .*: ${waiting.job} `, "u")) }]);
  });

  it("counts today's long waits by their reason, whatever the numbers in its text", async () => {
    const h = harness();
    const svc = await ready(h);
    for (const [code, why] of [["memory", "needs 4.0 GB; 1.2 GB is free"], ["memory", "needs 4.0 GB; 0.7 GB is free"], ["at_once", "8 run, the most at once"]]) {
      end(svc, caller(h, "p1"), { waited: 90, code, why });
    }
    expect((svc.status()["today"] as { why: unknown }).why).toEqual([{ why: "memory", n: 2 }, { why: "at_once", n: 1 }]);
  });

  it("puts one line on the open item fifteen minutes after a change, with the fifteen minutes before and after", async () => {
    const h = harness();
    const svc = await ready(h);
    h.reading.pressure = "warn";
    await svc.sample();
    h.clock.advance(5 * MINUTE);
    await svc.sample();
    svc.minute();
    h.reading.pressure = "normal";
    await svc.sample();
    const item = h.db.get<{ id: number }>("SELECT id FROM work_items")!.id;
    h.clock.advance(1_000);
    const slow = caller(h, "p1", { since: h.clock.now().getTime() - 5 * MINUTE });
    ask(svc, slow);
    end(svc, slow, { waited: 300, exit: 1 });
    h.clock.advance(1_000);
    value(svc.handle("load.set", { at_once: 6 }));
    h.clock.advance(14 * MINUTE);
    svc.minute();
    expect(h.ledger.get(item)!.request).not.toMatch(/at_once=6/u);
    h.clock.advance(MINUTE);
    svc.minute();
    const request = h.ledger.get(item)!.request;
    expect(request).toMatch(/at_once=6 at .*15 minutes before \/ after: waits over a minute 1 \/ 0 \(300 s \/ 0 s\), minutes under pressure 1 \/ 0, failures 1 \/ 0/u);
    expect(h.ledger.get(item)!.open?.node).toBe("decide");
    h.clock.advance(MINUTE);
    svc.minute();
    expect(h.ledger.get(item)!.request).toBe(request);
  });

  it("puts the line on the next item when none is open", async () => {
    const h = harness();
    const svc = await ready(h);
    value(svc.handle("load.set", { at_once: 4 }));
    h.clock.advance(15 * MINUTE);
    svc.minute();
    expect(h.db.get<{ line: string | null }>("SELECT line FROM load_changes")!.line).toMatch(/^at_once=4 at /u);
    h.reading.pressure = "critical";
    await svc.sample();
    h.clock.advance(5 * MINUTE);
    await svc.sample();
    svc.minute();
    expect(h.db.get<{ request: string }>("SELECT request FROM work_items")!.request).toMatch(/After earlier changes:\n- at_once=4 at /u);
  });

  it("keeps a machine reading a minute and drops jobs and readings older than 30 days", async () => {
    const h = harness();
    const svc = await ready(h);
    const old = new Date(h.clock.now().getTime() - 31 * 24 * 60 * MINUTE).toISOString();
    h.db.run(
      `INSERT INTO load_jobs (job, project_id, kind, class, waited_s, ran_s, peak_bytes, exit_code, arrived_at, started_at, ended_at)
       VALUES ('old', 'p1', 'k', 'normal', 0, 1, 1, 0, ?, ?, ?)`,
      [old, old, old],
    );
    h.db.run("INSERT INTO load_machine (at, free_bytes, pressure, swap_bytes, swap_growth, cpu_idle, running, waiting) VALUES (?, 1, 'normal', 0, 0, NULL, 0, 0)", [old]);
    svc.minute();
    expect(h.db.all("SELECT job FROM load_jobs")).toEqual([]);
    expect(h.db.all<{ at: string; free_bytes: number }>("SELECT at, free_bytes FROM load_machine")).toEqual([{ at: h.clock.nowIso(), free_bytes: 40 * GB }]);
  });
  it("takes a running job with no beat for two minutes for over, and a later beat brings it back with its real end", async () => {
    const h = harness();
    const svc = await ready(h);
    const job = caller(h, "p1");
    expect(ask(svc, job).start).toBe(true);
    beat(svc, job, 2 * GB);
    // Its heavy was killed and the pid now belongs to another process, which is alive.
    h.clock.advance(2 * MINUTE + 1_000);
    svc.sweep();
    expect((svc.status() as { running: unknown[] }).running).toEqual([]);
    expect(h.db.all("SELECT exit_code FROM load_jobs")).toEqual([{ exit_code: null }]);
    beat(svc, job, 3 * GB);
    expect((svc.status() as { running: unknown[] }).running).toHaveLength(1);
    end(svc, job, { exit: 0, peak: 3 * GB });
    expect(h.db.all("SELECT job, exit_code, peak_bytes FROM load_jobs")).toEqual([{ job: job.job, exit_code: 0, peak_bytes: 3 * GB }]);
  });

  it("does not take a new job whose pid was used before for the old one, which is over", async () => {
    const h = harness();
    const svc = await ready(h);
    const old = caller(h, "p1");
    expect(ask(svc, old).start).toBe(true);
    value(svc.handle("load.hold", {}));
    h.clock.advance(MINUTE);
    await svc.sample();
    const reused = { ...old, argv: ["swift", "build"], since: h.clock.now().getTime() };
    expect(ask(svc, reused)).toMatchObject({ start: false, code: "held" });
    expect(h.db.all("SELECT job, exit_code FROM load_jobs")).toEqual([{ job: old.job, exit_code: null }]);
    expect(beat(svc, old)).toEqual({ known: true });
    expect((svc.status() as { running: { job: string }[]; waiting: { job: string }[] }).waiting).toEqual([]);
  });

  it("starts the front job that a busy CPU alone holds back once five minutes have passed", async () => {
    const h = harness();
    const svc = await ready(h);
    const first = caller(h, "p1");
    expect(ask(svc, first).start).toBe(true);
    let total = 0;
    const busy = async (): Promise<void> => {
      total += 1_000;
      h.reading.cpu = { idle: total * 0.03, total };
      await svc.sample();
      beat(svc, first);
    };
    await busy();
    h.clock.advance(2_000);
    await busy();
    const next = caller(h, "p2");
    const began = h.clock.now().getTime();
    let waited = -1;
    for (let tick = 0; tick < 200 && waited < 0; tick += 1) {
      if (ask(svc, next).start) waited = h.clock.now().getTime() - began;
      else expect(ask(svc, next).code).toBe("cpu");
      h.clock.advance(2_000);
      await busy();
    }
    expect(waited).toBeGreaterThanOrEqual(5 * MINUTE);
    expect(waited).toBeLessThanOrEqual(5 * MINUTE + 2_000);
  });

  it("takes the project the caller names over its directory, and ranks the jobs of no project as none", async () => {
    const h = harness();
    const svc = await ready(h);
    value(svc.handle("load.set", { at_once: 1 }));
    const blocker = caller(h, "p1");
    expect(ask(svc, blocker).start).toBe(true);
    const named = caller(h, "p1", { project: "p2" });
    ask(svc, named);
    const nowhere = caller(h, "p1", { cwd: tempDir("acp-load-nowhere-") });
    ask(svc, nowhere);
    const waiting = (svc.status() as { waiting: { job: string; project: string | null }[] }).waiting;
    expect(waiting.map((job) => [job.job, job.project])).toEqual([[named.job, "p2"], [nowhere.job, null]]);
    value(svc.handle("load.project", { project: "none", priority: 1 }));
    end(svc, blocker);
    expect(ask(svc, named).start).toBe(false);
    expect(ask(svc, nowhere).start).toBe(true);
  });

  it("reads the machine every two seconds only while something runs or waits, and afresh for a first ask", async () => {
    const h = harness();
    const svc = await ready(h);
    vi.useFakeTimers();
    const base = h.reads();
    try {
      svc.start();
      await vi.advanceTimersByTimeAsync(0);
      const ticks = async (n: number): Promise<void> => {
        for (let i = 0; i < n; i += 1) {
          h.clock.advance(2_000);
          await vi.advanceTimersByTimeAsync(2_000);
        }
      };
      await ticks(10);
      expect(h.reads() - base).toBe(1);
      await ticks(20);
      expect(h.reads() - base).toBe(2);
      h.clock.advance(11_000);
      const job = caller(h, "p1");
      expect(ask(svc, job)).toMatchObject({ start: false, code: "reading" });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.reads() - base).toBe(3);
      expect(ask(svc, job).start).toBe(true);
      await ticks(3);
      expect(h.reads() - base).toBe(6);
    } finally {
      svc.stop();
      vi.useRealTimers();
    }
  });

  it("drops from the CEO's order a job that has gone", async () => {
    const h = harness();
    const svc = await ready(h);
    value(svc.handle("load.set", { at_once: 1 }));
    const blocker = caller(h, "p1");
    expect(ask(svc, blocker).start).toBe(true);
    const gone = caller(h, "p1");
    ask(svc, gone);
    value(svc.handle("load.move", { job: gone.job }));
    h.alive.delete(gone.pid);
    ask(svc, caller(h, "p2"));
    expect(JSON.parse(h.db.get<{ value: string }>("SELECT value FROM load_settings WHERE key = 'order'")!.value)).toEqual([]);
  });

  it("keeps the CEO's order across a restart, and gives it to no later job with the same pid", async () => {
    const h = harness();
    const before = await ready(h);
    value(before.handle("load.set", { at_once: 1 }));
    const [blocker, early, first] = [caller(h, "p1"), caller(h, "p1"), caller(h, "p2")];
    for (const one of [blocker, early, first]) ask(before, one);
    value(before.handle("load.move", { job: first.job }));
    before.stop();
    const after = h.make();
    await after.sample();
    beat(after, blocker);
    expect(ask(after, early).position).toBe(1);
    expect(ask(after, first).position).toBe(1);
    for (let tick = 0; tick < 4; tick += 1) {
      h.clock.advance(3_000);
      await after.sample();
      for (const one of [early, first]) ask(after, one);
    }
    expect(ask(after, first).position).toBe(1);
    h.clock.advance(1_000);
    expect(ask(after, { ...first, since: h.clock.now().getTime() }).position).toBe(2);
  });

  it("puts a wait under the change that ended it although the job still runs", async () => {
    const h = harness();
    const svc = await ready(h);
    value(svc.handle("load.set", { at_once: 1 }));
    const [blocker, long] = [caller(h, "p1"), caller(h, "p1")];
    ask(svc, blocker);
    ask(svc, long);
    h.clock.advance(90_000);
    beat(svc, blocker);
    value(svc.handle("load.set", { at_once: 2 }));
    await svc.sample();
    expect(ask(svc, long).start).toBe(true);
    h.clock.advance(15 * MINUTE);
    svc.minute();
    expect(h.db.all<{ line: string }>("SELECT line FROM load_changes ORDER BY id").at(-1)!.line).toMatch(/waits over a minute 0 \/ 1 \(0 s \/ 90 s\)/u);
  });

  it("calls the CEO about pressure although the biggest job names a project that does not exist", async () => {
    const h = harness();
    const svc = await ready(h);
    const stray = caller(h, "p2", { project: "no-such-project" });
    ask(svc, stray);
    beat(svc, stray, 9 * GB);
    h.reading.pressure = "warn";
    await svc.sample();
    h.clock.advance(5 * MINUTE);
    await svc.sample();
    svc.minute();
    expect(h.db.all("SELECT project_id FROM work_items")).toEqual([{ project_id: "p2" }]);
  });

  it("does not call memory free that running jobs may still grow into", async () => {
    const h = harness();
    h.reading.free = 6 * GB;
    const svc = await ready(h);
    const [growing, waiting] = [caller(h, "p1"), caller(h, "p2")];
    ask(svc, growing);
    for (let tick = 0; tick <= 200; tick += 1) {
      beat(svc, growing, 1 * GB);
      h.reading.cpu = { idle: 50 * tick, total: 100 * tick };
      await svc.sample();
      expect(ask(svc, waiting)).toMatchObject({ start: false, code: "memory" });
      if (tick % 30 === 0) svc.minute();
      h.clock.advance(2_000);
    }
    expect(h.db.all("SELECT title FROM work_items")).toEqual([]);
  });

  it("calls the CEO when the front job has waited twenty minutes for anything but a hold", async () => {
    const h = harness();
    const svc = await ready(h);
    value(svc.handle("load.set", { at_once: 1 }));
    value(svc.handle("load.hold", { project: "p2" }));
    const blocker = caller(h, "p1");
    expect(ask(svc, blocker).start).toBe(true);
    const held = caller(h, "p2");
    const items = () => h.db.all<{ title: string }>("SELECT title FROM work_items");
    const wait = async (who: Record<string, unknown>[], minutes: number): Promise<void> => {
      for (let tick = 0; tick < minutes * 12; tick += 1) {
        for (const one of who) ask(svc, one);
        beat(svc, blocker);
        await svc.sample();
        if (tick % 12 === 0) svc.minute();
        h.clock.advance(5_000);
      }
    };
    await wait([held], 25);
    expect(items()).toEqual([]);
    const front = caller(h, "p1");
    await wait([held, front], 19);
    expect(items()).toEqual([]);
    await wait([held, front], 2);
    expect(items()).toEqual([{ title: expect.stringMatching(new RegExp(`^Load: the front job ${front.job} \\(python render\\.py\\) has waited 20 minutes: 1 run, the most at once`, "u")) }]);
  });
});
