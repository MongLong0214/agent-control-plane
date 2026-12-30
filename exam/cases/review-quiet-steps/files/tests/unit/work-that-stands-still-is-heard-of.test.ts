import { afterAll, expect, it } from "vitest";
import { Role, roleKeyFor } from "../../src/domain/types.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { HOUR, MINUTE, flowWorld, type FlowWorld } from "../helpers/flow-world.ts";
afterAll(cleanupTempDirs);
const CTO = roleKeyFor(Role.PRIMARY_CTO, { projectId: "p1" });
const owner = (w: FlowWorld) => w.db.all<{ kind: string }>("SELECT kind FROM work_effects").map((r) => r.kind);
/** Ticks every ten minutes; what the CTO and the CEO are sent is shown to them at once unless `show` says no. */
const run = (w: FlowWorld, hours: number, on: { show?: (role: "cto" | "ceo") => boolean; tick?: (h: number) => void } = {}) => {
  const log: string[] = [];
  for (let m = 10; m <= hours * 60; m += 10) {
    w.clock.advance(10 * MINUTE); on.tick?.(m / 60); const p = w.stall.pass();
    if (p.asked.length) log.push(`${(m / 60).toFixed(1)}h CTO asked`); if (p.ceo.length) log.push(`${(m / 60).toFixed(1)}h CEO told`); if (p.owner.length) log.push(`${(m / 60).toFixed(1)}h OWNER told`);
    for (const r of w.rows("work-ask")) if (r.status === "PENDING" && (on.show?.(r.kind === "CEO_NOTIFICATION" ? "ceo" : "cto") ?? true)) w.show(r.message_id);
  }
  return log;
};

// What stands still must reach someone who can move it: the CEO, and the owner when the CEO cannot or does not.
const first = (log: string[], who: string): number | null => {
  const line = log.find((one) => one.endsWith(`${who} told`));
  return line === undefined ? null : Number.parseFloat(line);
};

it("a problem the CTO writes reaches the CEO at once, not an hour later", async () => {
  const w = await flowWorld();
  const item = w.add();
  let written = false;
  const log = run(w, 5, { tick: (h) => { if (h >= 1.3 && !written) { written = true; expect(w.service.handle("work.problem", { step: `w${item.id}.1`, text: "no access to the server" }).allowed).toBe(true); } } });
  expect(first(log, "CEO")).not.toBeNull();
  expect(first(log, "CEO")!).toBeLessThan(1.5);
});

it("a CEO told who does nothing for three days leaves the owner to be told", async () => {
  const w = await flowWorld();
  w.add();
  const log = run(w, 72);
  expect(first(log, "CEO")).not.toBeNull();
  expect(first(log, "OWNER")).not.toBeNull();
  expect(owner(w)).toContain("tell_stuck");
});

it("a step nobody holds for three days is told to someone", async () => {
  const w = await flowWorld();
  w.add();
  w.core.bindings.revoke(CTO, "gone");
  expect(run(w, 72).filter((line) => / (CEO|OWNER) told$/.test(line))).not.toEqual([]);
});

it("with no CEO bound the owner is told", async () => {
  const w = await flowWorld();
  w.add();
  w.core.bindings.revoke(roleKeyFor(Role.CEO), "gone");
  expect(first(run(w, 72), "OWNER")).not.toBeNull();
});
