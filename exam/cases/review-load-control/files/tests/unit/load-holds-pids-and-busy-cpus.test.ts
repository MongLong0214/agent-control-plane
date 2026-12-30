import { afterAll, expect, it } from "vitest";
import { ManualClock } from "../../src/core/clock.ts";
import { Db } from "../../src/db/database.ts";
import { LoadService, type MachineReading } from "../../src/load/load-service.ts";
import { GB, kindOf } from "../../src/load/load-policy.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
afterAll(cleanupTempDirs);
const make = (reading: Partial<MachineReading> = {}) => {
  const clock = new ManualClock("2026-12-30T00:00:00.000Z"); const db = new Db(":memory:"); const dead = new Set<number>(); let total = 0; let idle = 0;
  const m = { share: 0.5, read: async () => { total += 1000; idle += 1000 * m.share; return { free: 30 * GB, pressure: "normal" as const, swap: 0, cpu: { idle, total }, ...reading }; } };
  const s = new LoadService({ db, clock, machine: m, alive: (pid) => !dead.has(pid), kill: () => undefined });
  const dir = tempDir("acp-load-"); const id = (pid: number, argv = ["x", "y"], since = clock.now().getTime()) => ({ job: `j${pid}`, pid, cwd: dir, argv, since });
  const warm = async () => { for (let i = 0; i < 6; i++) { await s.sample(); clock.advance(5000); } };
  return { s, clock, dead, m, id, warm, db };
};
const v = (d: any) => d.allowed ? JSON.stringify(d.value).slice(0, 170) : `REFUSED ${d.message}`;

it("a heavy job killed three hours ago does not run on in the pid someone else now holds", async () => {
  const w = make(); await w.warm(); w.s.handle("load.ask", w.id(100)); w.s.handle("load.beat", { ...w.id(100), footprint: 0, peak: 0, startedAt: 0 });
  w.clock.advance(3 * 3600_000); w.s.sweep();
  expect((w.s.status() as any).running).toHaveLength(0);
});
it("while everything is held, a new job that comes with a pid used before does not start", async () => {
  const w = make(); await w.warm(); w.s.handle("load.hold", {}); w.s.handle("load.beat", { ...w.id(100), footprint: 0, peak: 0, startedAt: 0 }); w.clock.advance(3600_000);
  const asked: any = w.s.handle("load.ask", w.id(100, ["swift", "build"]));
  expect(asked.allowed && asked.value.start).toBe(false);
});
it("a render does not wait an hour because work outside heavy keeps the CPU at 3 % idle, with memory to spare", async () => {
  const w = make(); w.m.share = 0.03; await w.warm(); w.s.handle("load.ask", w.id(1)); let a: any;
  for (let i = 0; i < 1800; i++) { w.s.handle("load.beat", { ...w.id(1), footprint: GB, peak: GB, startedAt: 0 }); a = w.s.handle("load.ask", w.id(2, ["blender", "render"], w.clock.now().getTime() - i * 2000)); if (i % 5 === 0) await w.s.sample(); w.clock.advance(2000); }
  w.s.minute();
  expect(a.allowed && a.value.start).toBe(true);
});
