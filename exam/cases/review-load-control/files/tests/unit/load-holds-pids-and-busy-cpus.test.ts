import { afterAll, it } from "vitest";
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
it("Y1 a pid used again by an unrelated process", async () => {
  const w = make(); await w.warm(); w.s.handle("load.ask", w.id(100)); w.s.handle("load.beat", { ...w.id(100), footprint: 0, peak: 0, startedAt: 0 });
  w.clock.advance(3 * 3600_000); w.s.sweep(); console.log("Y1 heavy was killed three hours ago, its pid belongs to someone else: running =", (w.s.status() as any).running.length, "seconds", (w.s.status() as any).running[0]?.seconds);
});
it("Y2 a new heavy with that pid", async () => {
  const w = make(); await w.warm(); w.s.handle("load.hold", {}); w.s.handle("load.beat", { ...w.id(100), footprint: 0, peak: 0, startedAt: 0 }); w.clock.advance(3600_000);
  console.log("Y2 everything is held, a new job with a used pid asks:", v(w.s.handle("load.ask", w.id(100, ["swift", "build"]))));
});
it("Y3 the CPU is busy with work that does not go through heavy", async () => {
  const w = make(); w.m.share = 0.03; await w.warm(); w.s.handle("load.ask", w.id(1)); let a: any; for (let i = 0; i < 1800; i++) { w.s.handle("load.beat", { ...w.id(1), footprint: GB, peak: GB, startedAt: 0 }); a = w.s.handle("load.ask", w.id(2, ["blender", "render"], w.clock.now().getTime() - i * 2000)); if (i % 5 === 0) await w.s.sample(); w.clock.advance(2000); }
  w.s.minute(); console.log("Y3 one hour with 3 % idle, 29 GB free, one job running:", v(a));
});
it("Y4 kinds", () => { for (const c of ["env -u ACP_STATE_DIR node_modules/.bin/vitest run a.test.ts", "/usr/bin/time -l python make.py --work a", "perl -e alarm 600; exec @ARGV swift test", "nice -n 5 swift build", "bash -c cd /x && swift test", "python -m unittest a", "node --test b.js", "python -c import x"]) console.log("Y4", c, "=>", kindOf(c.split(" "))); });
it("Y5 a git that takes long", async () => { const w = make(); await w.warm(); const t = Date.now(); for (let i = 0; i < 20; i++) w.s.handle("load.ask", { ...w.id(200 + i), cwd: tempDir("acp-load-") }); console.log("Y5 20 new jobs from 20 folders hold the daemon's loop for", Date.now() - t, "ms"); });
