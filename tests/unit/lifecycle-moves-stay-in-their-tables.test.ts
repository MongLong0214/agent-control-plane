import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import { isAcpError } from "../../src/core/errors.ts";
import {
  type Lifecycle,
  OUTBOX_LIFECYCLE,
  RESOURCE_CLAIM_LIFECYCLE,
  TASK_EXECUTION_LIFECYCLE,
  TASK_LIFECYCLE,
  canMove,
  transition,
} from "../../src/domain/lifecycles.ts";

/**
 * Every write of tasks.state, task_executions.status, resource_claims.status and outbox.status goes through `transition`.
 * Property: whatever sequence of moves callers ask for, a row only ever takes an edge its lifecycle table
 * lists, a move naming an illegal edge changes nothing, and every state in the table is reachable.
 */

const LIFECYCLES: ReadonlyArray<Lifecycle<string>> = [TASK_LIFECYCLE, TASK_EXECUTION_LIFECYCLE, RESOURCE_CLAIM_LIFECYCLE, OUTBOX_LIFECYCLE];

/** Deterministic, so a failure names the seed that reproduces it. */
const random = (seed: number) => {
  let state = seed >>> 0 || 1;
  return (n: number): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % n;
  };
};

const statesOf = (lifecycle: Lifecycle<string>): string[] => Object.keys(lifecycle.moves);

describe.each(LIFECYCLES.map((lifecycle) => [`${lifecycle.table}.${lifecycle.column}`, lifecycle] as const))("%s", (_name, lifecycle) => {
  const states = statesOf(lifecycle);

  it("reaches every state it lists from its initial state, and lists every state it moves to", () => {
    const reached = new Set([lifecycle.initial]);
    for (let grew = true; grew;) {
      grew = false;
      for (const from of [...reached]) {
        for (const to of lifecycle.moves[from] ?? []) {
          expect(states).toContain(to);
          if (!reached.has(to)) {
            reached.add(to);
            grew = true;
          }
        }
      }
    }
    expect([...reached].sort()).toEqual([...states].sort());
  });

  it("never moves a row along an edge its table does not list, over random move sequences", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const pick = random(seed);
      const db = new Database(":memory:");
      db.exec(`CREATE TABLE ${lifecycle.table} (id INTEGER PRIMARY KEY, ${lifecycle.column} TEXT NOT NULL, touched INTEGER NOT NULL DEFAULT 0)`);
      for (let id = 1; id <= 12; id++) db.prepare(`INSERT INTO ${lifecycle.table} (id, ${lifecycle.column}) VALUES (?, ?)`).run(id, lifecycle.initial);
      const read = () => new Map(db.prepare(`SELECT id, ${lifecycle.column} AS s FROM ${lifecycle.table}`).all().map((row) => {
        const { id, s } = row as { id: number; s: string };
        return [id, s] as const;
      }));
      const runner = { run: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...params) };

      for (let step = 0; step < 40; step++) {
        const to = states[pick(states.length)]!;
        // Half the moves name only legal sources, so rows travel deep into the table rather than stalling.
        const candidates = pick(2) === 0 ? states.filter((state) => canMove(lifecycle, state, to)) : states;
        const from = candidates.filter(() => pick(2) === 0);
        const parity = pick(2);
        const before = read();
        let refused = false;
        try {
          transition(runner, lifecycle, { from, to, set: "touched = touched + 1", where: "id % 2 = ?", params: [parity] });
        } catch (error) {
          expect(isAcpError(error), `seed ${seed} step ${step}`).toBe(true);
          refused = true;
        }
        const after = read();
        const legal = from.length > 0 && from.every((state) => canMove(lifecycle, state, to));
        expect(refused, `seed ${seed} step ${step}: ${from.join(",")} -> ${to}`).toBe(!legal);
        for (const [id, was] of before) {
          const now = after.get(id)!;
          const selected = legal && id % 2 === parity && from.includes(was);
          expect(now, `seed ${seed} step ${step} row ${id}`).toBe(selected ? to : was);
          if (now !== was) expect(canMove(lifecycle, was, now), `${was} -> ${now}`).toBe(true);
        }
      }
      db.close();
    }
  });
});
