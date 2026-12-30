import { readFileSync } from "node:fs";
import { it } from "vitest";
import { decide, expectedPeak, kindOf, GB, type RunningJob, type WaitingJob } from "../../src/load/load-policy.ts";
interface J { start: number; wait: number; cmd: string; secs: number; peak: number; idle: number | null }
const jobs = (JSON.parse(readFileSync(new URL("./fixtures/a-day-of-heavy-jobs.json", import.meta.url), "utf8")) as J[]).map((j, id) => ({ ...j, id, arrive: j.start - j.wait, bytes: j.peak * GB, kind: kindOf(j.cmd.split(" ")) })).sort((a, b) => a.arrive - b.arrive);
const q = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] ?? 0;
it("prediction", () => {
  const seen = new Map<string, number[]>(); let under = 0; let bad = 0; let unseen = 0; const over: number[] = []; const worst: string[] = [];
  for (const j of jobs) { const last = seen.get(j.kind) ?? []; const e = expectedPeak(last); if (!last.length) unseen++; if (j.bytes > e) { under++; if (j.bytes > e + GB) { bad++; worst.push(`${j.kind}: expected ${(e / GB).toFixed(1)} was ${j.peak}`); } } over.push((e - j.bytes) / GB); seen.set(j.kind, [j.bytes, ...last].slice(0, 10)); }
  console.log(`PRED jobs ${jobs.length} kinds ${seen.size} unseen ${unseen} under ${under} under by >1GB ${bad}; reserved too much GB median ${q(over, 0.5).toFixed(1)} p90 ${q(over, 0.9).toFixed(1)}`);
  console.log("PRED worst", worst.sort((a, b) => Number(b.split("was ")[1]) - Number(a.split("was ")[1])).slice(0, 8).join(" | "));
  const by = new Map<string, number>(); for (const j of jobs) by.set(j.kind, (by.get(j.kind) ?? 0) + 1); console.log("PRED kinds", [...by].sort((a, b) => b[1] - a[1]).slice(0, 16).map(([k, n]) => `${k}=${n}`).join(", "));
});
it("replay", () => {
  for (const base of [34, 26, 18]) {
    const seen = new Map<string, number[]>(); let t = jobs[0]!.arrive; let next = 0;
    const waiting: (WaitingJob & { j: typeof jobs[number] })[] = []; const running: (RunningJob & { j: typeof jobs[number]; end: number; begun: number })[] = [];
    const waits: number[] = []; let overcommit = 0; let steps = 0; let most = 0; const blocked = new Map<string, number>(); let worstFront = { s: 0, what: "" };
    while (next < jobs.length || waiting.length || running.length) {
      while (next < jobs.length && jobs[next]!.arrive <= t) { const j = jobs[next++]!; waiting.push({ job: `j${j.id}`, project: "p", cls: "normal", since: j.arrive, expectedPeak: expectedPeak(seen.get(j.kind) ?? []), j }); }
      for (let i = running.length - 1; i >= 0; i--) if (running[i]!.end <= t) { const r = running.splice(i, 1)[0]!; seen.set(r.j.kind, [r.j.bytes, ...(seen.get(r.j.kind) ?? [])].slice(0, 10)); }
      for (const r of running) r.footprint = r.j.bytes * Math.min(1, (t - r.begun) / 20);
      const used = running.reduce((s, r) => s + r.footprint, 0); const free = Math.max(0, base * GB - used); if (used > base * GB) overcommit++; steps++;
      const d = decide({ waiting, running, machine: { free, pressure: "normal", swapGrowth: 0, idle: 0.5 }, settings: { atOnce: 8, holdAll: false, projects: {}, order: [] }, settling: false });
      for (const id of d.start) { const i = waiting.findIndex((w) => w.job === id); const w = waiting.splice(i, 1)[0]!; waits.push(t - w.since); running.push({ job: id, project: "p", expectedPeak: w.expectedPeak, footprint: 0, j: w.j, end: t + w.j.secs, begun: t }); }
      for (const w of waiting) { const c = d.wait[w.job]!.code; blocked.set(c, (blocked.get(c) ?? 0) + 2); if (c === "memory" && t - w.since > worstFront.s) worstFront = { s: t - w.since, what: `${w.j.kind} needs ${(w.expectedPeak / GB).toFixed(1)} with ${running.length} running` }; }
      most = Math.max(most, running.length); t += waiting.length || running.length ? 2 : Math.max(2, (jobs[next]?.arrive ?? t) - t);
    }
    console.log(`SIM base ${base} GB: waited ${(waits.reduce((a, b) => a + b, 0) / 3600).toFixed(1)} h (was ${(jobs.reduce((a, j) => a + j.wait, 0) / 3600).toFixed(1)}), over 1 min ${waits.filter((w) => w > 60).length} (was ${jobs.filter((j) => j.wait > 60).length}), p99 ${q(waits, 0.99)} s, longest ${Math.max(...waits)} s (was ${Math.max(...jobs.map((j) => j.wait))}), at once ${most}, over memory ${(overcommit * 2 / 60).toFixed(1)} min; waiting seconds by cause ${JSON.stringify(Object.fromEntries(blocked))}; longest front blocked by memory ${worstFront.s} s ${worstFront.what}`);
  }
});
