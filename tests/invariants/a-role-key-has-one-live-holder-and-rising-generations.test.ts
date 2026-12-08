/**
 * Invariant: a role key — and so a project's PRIMARY_CTO — has at most one ACTIVE binding, that binding is the key's
 * newest generation, every new binding's generation is higher than every earlier one of its key, a binding's
 * generation and the session it was bound to never change (a surviving runtime moves the actor's current session, not
 * the binding), and a REVOKED binding never becomes ACTIVE again.
 *
 * Proof: the database refuses every write that would break it, whoever writes — `assignments_active_role_key` and
 * `assignments_active_primary_cto` (src/db/schema.sql:450, :455), `assignments_generation_monotonic` (:460),
 * `assignments_no_replace` (:469), `assignments_generation_immutable` (:485), `assignments_revocation_terminal` (:504),
 * `assignments_active_generation_current` (:514) and `assignments_active_generation_insert_guard` (:528) — and no product
 * path deletes an assignment, which is what `MAX(binding_generation)` in the monotonic guard relies on. The second test
 * drives each guard with raw SQL; the first explores every sequence of bind, revoke and switch through
 * `BindingRegistry` up to the depth below and checks the whole invariant after each.
 */
import { afterAll, describe, expect, it } from "vitest";

import { Role, SessionLifecycle } from "../../src/domain/types.ts";
import { cleanupTempDirs, makeCore } from "../helpers/fixtures.ts";
import { explore } from "./explore.ts";

afterAll(cleanupTempDirs);

const core = makeCore();
afterAll(() => core.db.close());
let worlds = 0;

interface World {
  projectId: string;
  roleKey: string;
  sessions: [string, string];
  /** Each binding as first seen: its generation and holder, and every status it was seen in. */
  seen: Map<string, { generation: number; sessionId: string; statuses: string[] }>;
}

interface Row { assignment_id: string; binding_generation: number; session_id: string; status: string }

const rows = (world: World): Row[] => core.db.all<Row>(
  `SELECT assignment_id, binding_generation, session_id, status FROM assignments WHERE role_key = ? ORDER BY rowid`,
  [world.roleKey],
);

const readySession = (): string => {
  const session = core.sessions.create({ provider: "scripted", model: "test" });
  const ready = core.sessions.transition(session.sessionId, SessionLifecycle.READY, "invariant");
  if (!ready.allowed) throw new Error(ready.message);
  return session.sessionId;
};

const record = (world: World): void => {
  for (const row of rows(world)) {
    const seen = world.seen.get(row.assignment_id) ??
      { generation: row.binding_generation, sessionId: row.session_id, statuses: [] as string[] };
    if (seen.statuses.at(-1) !== row.status) seen.statuses.push(row.status);
    world.seen.set(row.assignment_id, seen);
  }
};

const fresh = (): World => {
  const projectId = `prj_invariant_${++worlds}`;
  core.db.run("INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)", [projectId, projectId, core.clock.nowIso()]);
  const world: World = { projectId, roleKey: `PRIMARY_CTO:${projectId}`, sessions: [readySession(), readySession()], seen: new Map() };
  record(world);
  return world;
};

const apply = (world: World, op: string): void => {
  const sessionId = world.sessions[op.endsWith("2") ? 1 : 0];
  if (op.startsWith("bind")) core.bindings.bind({ role: Role.PRIMARY_CTO, projectId: world.projectId, sessionId });
  else if (op.startsWith("switch")) {
    core.bindings.switchTo({ role: Role.PRIMARY_CTO, projectId: world.projectId, sessionId, reason: "invariant", conversation: "REPLACED" });
  } else if (op === "revoke") core.bindings.revoke(world.roleKey, "invariant");
  else throw new Error(`unknown op ${op}`);
  record(world);
};

const key = (world: World): string =>
  JSON.stringify(rows(world).map((row) => [world.sessions.indexOf(row.session_id), row.status]));

const check = (world: World, trace: readonly string[]): void => {
  const where = trace.join(" → ") || "(initial)";
  const all = rows(world);
  const active = all.filter((row) => row.status === "ACTIVE");
  expect(active.length, where).toBeLessThanOrEqual(1);
  expect(core.db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM assignments WHERE project_id = ? AND role = 'PRIMARY_CTO' AND status = 'ACTIVE'`, [world.projectId],
  )!.n, where).toBeLessThanOrEqual(1);
  all.forEach((row, index) => {
    if (index > 0) expect(row.binding_generation, where).toBeGreaterThan(all[index - 1]!.binding_generation);
  });
  if (active[0]) expect(active[0].binding_generation, where).toBe(Math.max(...all.map((row) => row.binding_generation)));
  for (const row of all) {
    const seen = world.seen.get(row.assignment_id)!;
    expect([row.binding_generation, row.session_id], where).toEqual([seen.generation, seen.sessionId]);
    const revokedAt = seen.statuses.indexOf("REVOKED");
    if (revokedAt >= 0) expect(seen.statuses.slice(revokedAt), where).toEqual(["REVOKED"]);
  }
};

describe("a role key has one live holder and its generations only rise", () => {
  it("holds over every sequence of bind, switch and revoke up to depth 5", async () => {
    const explored = await explore<World>({
      ops: ["bind1", "bind2", "switch1", "switch2", "revoke"], depth: 5, fresh, apply, key, check,
    });
    // Not vacuous: bindings were made, replaced and revoked.
    expect(explored.states).toBeGreaterThan(10);
  });

  it("is refused by the database for a raw writer", () => {
    const world = fresh();
    const raw = (sql: string, params: unknown[]) => () => core.db.run(sql, params);
    /** A copy of binding `from` under a new id, at `generation` and `status`. */
    const insert = (from: Row, generation: number, status: string) => raw(
      `INSERT INTO assignments (assignment_id, role_key, role, project_id, actor_id, session_id, session_incarnation,
                                binding_generation, mode, status, created_at)
       SELECT ?, role_key, role, project_id, actor_id, session_id, session_incarnation, ?, mode, ?, created_at
         FROM assignments WHERE assignment_id = ?`,
      [`asg_raw_${generation}_${status}`, generation, status, from.assignment_id],
    );
    apply(world, "bind1");
    const [first] = rows(world);
    // A second live holder, at a higher generation.
    expect(insert(first!, first!.binding_generation + 1, "ACTIVE")).toThrow(/ASSIGNMENT_NO_REPLACE|BINDING_REVOKED_TERMINAL|UNIQUE/);
    // A generation rewritten in place.
    expect(raw(`UPDATE assignments SET binding_generation = binding_generation + 5 WHERE assignment_id = ?`, [first!.assignment_id]))
      .toThrow(/BINDING_IDENTITY_IMMUTABLE/);
    // A revoked binding made live again.
    apply(world, "revoke");
    expect(raw(`UPDATE assignments SET status = 'ACTIVE' WHERE assignment_id = ?`, [first!.assignment_id]))
      .toThrow(/BINDING_REVOKED_TERMINAL/);
    // A generation that does not rise: the second holder's binding, written again below the first's.
    apply(world, "bind2");
    const second = rows(world).at(-1)!;
    expect(second.binding_generation).toBeGreaterThan(first!.binding_generation);
    expect(insert(second, first!.binding_generation, "REVOKED")).toThrow(/BINDING_GENERATION_NOT_MONOTONIC/);
  });
});
