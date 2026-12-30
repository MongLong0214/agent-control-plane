import { join } from "node:path";

import { systemClock, type Clock, type ManualClock } from "../../src/core/clock.ts";
import type { Decision } from "../../src/core/errors.ts";
import { AuditLog } from "../../src/db/audit.ts";
import { Db } from "../../src/db/database.ts";
import { FlowSource } from "../../src/flow/flow-source.ts";
import { WorkLedger, type WorkItem } from "../../src/flow/ledger.ts";
import { ProjectSettings } from "../../src/flow/project-settings.ts";
import { EffectRunner, type EffectHandler } from "../../src/flow/effects/runner.ts";
import { tempDir } from "./fixtures.ts";

/**
 * A ledger over a real SQLite file in a temporary state directory, one project `p1` with repository `r1` (`acme/widget`), and
 * effect runners over it. `restart()` is a new ledger and runner over the same file, as after the daemon was killed.
 */

export const value = <T>(decision: Decision<T>): T => {
  if (!decision.allowed) throw new Error(`${decision.reasonCode}: ${decision.message}`);
  return decision.value;
};

export interface EngineWorld {
  stateDir: string;
  checkout: string;
  db: Db;
  clock: Clock;
  ledger: WorkLedger;
  settings: ProjectSettings;
  problems: string[];
  runner(handlers: Partial<Record<string, EffectHandler>>): EffectRunner;
  /** A new database handle, ledger and flow source over the same file. */
  restart(): void;
  item(id: number): WorkItem;
  steps(id: number): { id: string; node: string; outcome: string | null; note: string | null; output_json: string | null }[];
  effects(): { id: number; step_id: string; kind: string; state: string; input_json: string }[];
}

export const engineWorld = ({ clock = systemClock as Clock | ManualClock } = {}): EngineWorld => {
  const stateDir = tempDir("acp-engine-");
  const checkout = tempDir("acp-engine-checkout-");
  const path = join(stateDir, "state.sqlite");
  const problems: string[] = [];
  const open = () => {
    const db = new Db(path);
    const flows = new FlowSource({ db, configDir: null, onProblem: (problem) => problems.push(problem) });
    return { db, ledger: new WorkLedger({ db, clock, audit: new AuditLog(db, clock), flows }), settings: new ProjectSettings({ db, configDir: null }) };
  };
  let current = open();
  const now = clock.nowIso();
  current.db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('p1', 'widget', ?)", [now]);
  current.db.run(
    "INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r1', 'github:acme/widget', ?, 'p1', 'primary', ?)",
    [checkout, now],
  );
  const world: EngineWorld = {
    stateDir,
    checkout,
    get db() {
      return current.db;
    },
    clock,
    get ledger() {
      return current.ledger;
    },
    get settings() {
      return current.settings;
    },
    problems,
    runner: (handlers) => new EffectRunner({ ledger: current.ledger, handlers, onProblem: (problem) => problems.push(problem), firstRetryMs: 20, passMs: 50 }),
    restart: () => {
      current.db.close();
      current = open();
    },
    item: (id) => current.ledger.get(id)!,
    steps: (id) => current.db.all("SELECT id, node, outcome, note, output_json FROM work_steps WHERE item_id = ? ORDER BY rowid", [id]),
    effects: () => current.db.all("SELECT id, step_id, kind, state, input_json FROM work_effects ORDER BY id"),
  } as EngineWorld;
  return world;
};

/** A code item driven to `ci` with PR 7 and then through a pass of `head`: at merge, or at review when `risk` is high. */
export const toMerge = (world: EngineWorld, { head = "h1", risk }: { head?: string; risk?: "low" | "high" } = {}): WorkItem => {
  const item = value(world.ledger.add({ projectId: "p1", title: "Fix the login bug", request: "fix the login bug" }));
  value(world.ledger.done(item.open!.id, "one", risk === undefined ? {} : { set: { risk } }));
  value(world.ledger.done(world.item(item.id).open!.id, "ok", { set: { pr: 7 } }));
  return value(world.ledger.observePr(item.id, { pr: 7, head, draft: false, verdict: "pass" }));
};
