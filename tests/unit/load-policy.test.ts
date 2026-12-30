import { describe, expect, it } from "vitest";

import {
  GB,
  UNSEEN_PEAK,
  classOf,
  decide,
  expectedPeak,
  kindOf,
  type LoadInput,
  type LoadSettings,
  type Machine,
  type RunningJob,
  type WaitCode,
  type WaitingJob,
} from "../../src/load/load-policy.ts";

const machine = (over: Partial<Machine> = {}): Machine => ({ free: 40 * GB, pressure: "normal", swapGrowth: 0, idle: 0.5, ...over });
const settings = (over: Partial<LoadSettings> = {}): LoadSettings => ({ atOnce: 8, holdAll: false, projects: {}, order: [], ...over });
const waiting = (job: string, over: Partial<WaitingJob> = {}): WaitingJob => ({ job, project: "p1", cls: "normal", since: 100, expectedPeak: 1 * GB, ...over });
const running = (job: string, over: Partial<RunningJob> = {}): RunningJob => ({ job, project: "p1", expectedPeak: 1 * GB, footprint: 1 * GB, ...over });
const input = (over: Partial<LoadInput>): LoadInput => ({ waiting: [], running: [], machine: machine(), settings: settings(), settling: false, ...over });

/** One case per rule; each fails when its rule is taken out of `decide`. */
const cases: { rule: string; input: LoadInput; start: string[]; wait?: Record<string, WaitCode> }[] = [
  {
    rule: "an order the CEO wrote for single jobs comes first",
    input: input({ running: [running("r")], settings: settings({ atOnce: 2, order: ["b"] }), waiting: [waiting("a", { since: 1 }), waiting("b", { since: 2 })] }),
    start: ["b"], wait: { a: "at_once" },
  },
  {
    rule: "project priority comes before arrival",
    input: input({
      running: [running("r")],
      settings: settings({ atOnce: 2, projects: { p1: { priority: 1, cap: null, held: false } } }),
      waiting: [waiting("a", { project: "p2", since: 1 }), waiting("b", { project: "p1", since: 2 })],
    }),
    start: ["b"], wait: { a: "at_once" },
  },
  {
    rule: "class comes before arrival: short, then normal, then test",
    input: input({ running: [running("r")], settings: settings({ atOnce: 3 }), waiting: [waiting("t", { cls: "test", since: 1 }), waiting("n", { cls: "normal", since: 2 }), waiting("s", { cls: "short", since: 3 })] }),
    start: ["s", "n"], wait: { t: "at_once" },
  },
  {
    rule: "arrival decides between equals",
    input: input({ running: [running("r")], settings: settings({ atOnce: 2 }), waiting: [waiting("a-late", { since: 9 }), waiting("b-early", { since: 1 })] }),
    start: ["b-early"], wait: { "a-late": "at_once" },
  },
  {
    rule: "holding all holds every new job, even with nothing running",
    input: input({ settings: settings({ holdAll: true }), waiting: [waiting("a")] }),
    start: [], wait: { a: "held" },
  },
  {
    rule: "a held project's job waits and does not stop the ones behind it",
    input: input({ running: [running("r")], settings: settings({ projects: { p1: { priority: 1, cap: null, held: true } } }), waiting: [waiting("a", { project: "p1" }), waiting("b", { project: "p2" })] }),
    start: ["b"], wait: { a: "held" },
  },
  {
    rule: "no more than the number that may run at once",
    input: input({ running: [running("r1"), running("r2")], settings: settings({ atOnce: 2 }), waiting: [waiting("a")] }),
    start: [], wait: { a: "at_once" },
  },
  {
    rule: "the jobs started in one pass count toward the number at once",
    input: input({ running: [running("r")], settings: settings({ atOnce: 2 }), waiting: [waiting("a", { since: 1 }), waiting("b", { since: 2 })] }),
    start: ["a"], wait: { b: "at_once" },
  },
  {
    rule: "a project at its cap waits, and the job behind it of another project starts",
    input: input({ running: [running("r", { project: "p1" })], settings: settings({ projects: { p1: { priority: 1, cap: 1, held: false } } }), waiting: [waiting("a", { project: "p1" }), waiting("b", { project: "p2" })] }),
    start: ["b"], wait: { a: "project_cap" },
  },
  {
    rule: "the expected peak must fit in free memory",
    input: input({ running: [running("r")], machine: machine({ free: 6 * GB }), waiting: [waiting("a", { expectedPeak: 6 * GB })] }),
    start: [], wait: { a: "memory" },
  },
  {
    rule: "what running jobs may still grow to is not free",
    input: input({ running: [running("r", { expectedPeak: 6 * GB, footprint: 1 * GB })], machine: machine({ free: 8 * GB }), waiting: [waiting("a", { expectedPeak: 3 * GB })] }),
    start: [], wait: { a: "memory" },
  },
  {
    rule: "1 GB is kept free",
    input: input({ running: [running("r")], machine: machine({ free: 5 * GB }), waiting: [waiting("a", { expectedPeak: 4.5 * GB })] }),
    start: [], wait: { a: "memory" },
  },
  {
    rule: "jobs started in one pass take their peak out of free memory",
    input: input({ running: [running("r")], machine: machine({ free: 8 * GB }), waiting: [waiting("a", { since: 1, expectedPeak: 4 * GB }), waiting("b", { since: 2, expectedPeak: 4 * GB })] }),
    start: ["a"], wait: { b: "memory" },
  },
  {
    rule: "critical memory pressure starts nothing, even with nothing running",
    input: input({ machine: machine({ pressure: "critical" }), waiting: [waiting("a")] }),
    start: [], wait: { a: "memory_critical" },
  },
  {
    rule: "critical swap growth starts nothing, even with nothing running",
    input: input({ machine: machine({ swapGrowth: 2 * GB }), waiting: [waiting("a")] }),
    start: [], wait: { a: "memory_critical" },
  },
  {
    rule: "the CPU needs idle time over the last 30 seconds",
    input: input({ running: [running("r")], machine: machine({ idle: 0.05 }), waiting: [waiting("a")] }),
    start: [], wait: { a: "cpu" },
  },
  {
    rule: "the first job that does not fit stops the ones behind it",
    input: input({ running: [running("r")], machine: machine({ free: 10 * GB }), waiting: [waiting("big", { since: 1, expectedPeak: 20 * GB }), waiting("small", { since: 2 })] }),
    start: [], wait: { big: "memory", small: "behind" },
  },
  {
    rule: "with nothing running the first job starts, whatever its peak and the CPU",
    input: input({ machine: machine({ free: 2 * GB, idle: 0.01 }), waiting: [waiting("big", { expectedPeak: 20 * GB })] }),
    start: ["big"],
  },
  {
    rule: "for ten seconds after a daemon start nothing new is admitted",
    input: input({ settling: true, waiting: [waiting("a")] }),
    start: [], wait: { a: "settling" },
  },
  {
    rule: "unless the machine is plainly empty",
    input: input({ settling: true, machine: machine({ idle: 0.95 }), waiting: [waiting("a")] }),
    start: ["a"],
  },
];

describe("load policy", () => {
  it.each(cases)("$rule", ({ input: given, start, wait }) => {
    const decision = decide(given);
    expect(decision.start).toEqual(start);
    expect(Object.fromEntries(Object.entries(decision.wait).map(([job, why]) => [job, why.code]))).toEqual(wait ?? {});
    for (const why of Object.values(decision.wait)) expect(why.reason).toMatch(/\w/u);
  });

  it("expects the largest of the last ten runs, and 4 GB for a kind never seen", () => {
    expect(expectedPeak([])).toBe(UNSEEN_PEAK);
    expect(UNSEEN_PEAK).toBe(4 * GB);
    const newestFirst = [1, 2, 3, 2, 1, 2, 3, 2, 1, 5, 30].map((n) => n * GB);
    expect(expectedPeak(newestFirst)).toBe(5 * GB);
  });

  it("names the kind of a command by its program and subcommand, without paths, numbers and values", () => {
    expect(kindOf(["/usr/bin/python3", "-u", "tools/render_04.py", "--frames", "10"])).toBe("python render_.py");
    expect(kindOf(["python3", "-u", "tools/render_05.py", "--frames", "20"])).toBe(kindOf(["/opt/python3", "render_06.py"]));
    expect(kindOf(["swift", "build", "-c", "release"])).toBe("swift build");
    expect(kindOf(["node_modules/.bin/vitest", "run", "tests/unit/a.test.ts"])).toBe("vitest run");
    expect(kindOf(["make", "-j8", "N=3", "42", "all"])).toBe("make all");
    expect(kindOf(["sleep", "5"])).toBe("sleep");
  });

  it("reads the class from HEAVY_PRIORITY, and short also from an estimate under 300 seconds", () => {
    expect(classOf("short", undefined)).toBe("short");
    expect(classOf("test", undefined)).toBe("test");
    expect(classOf(undefined, undefined)).toBe("normal");
    expect(classOf("anything", undefined)).toBe("normal");
    expect(classOf("test", 120)).toBe("short");
    expect(classOf(undefined, 299)).toBe("short");
    expect(classOf(undefined, 300)).toBe("normal");
  });
});
