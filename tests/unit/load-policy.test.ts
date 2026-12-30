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
const NOW = 2_000_000_000_000;
const S = 1000;
const MIN = 60 * S;
const waiting = (job: string, over: Partial<WaitingJob> = {}): WaitingJob => ({ job, project: "p1", cls: "normal", since: 100, expectedPeak: 1 * GB, expectedRun: null, ...over });
const running = (job: string, over: Partial<RunningJob> = {}): RunningJob => ({ job, project: "p1", expectedPeak: 1 * GB, footprint: 1 * GB, expectedRun: null, startedAt: NOW - MIN, ...over });
const input = (over: Partial<LoadInput>): LoadInput => ({ now: NOW, waiting: [], running: [], machine: machine(), settings: settings(), settling: false, ...over });

/** A front job `f` that needs 10 GB beside one running job that gives back 6 GB in 500 s: then 3 GB is left beside it. */
const backfill = (behind: WaitingJob[], over: { running?: Partial<RunningJob>; front?: Partial<WaitingJob> } = {}): LoadInput => input({
  running: [running("r", { expectedPeak: 6 * GB, footprint: 6 * GB, expectedRun: 600 * S, startedAt: NOW - 100 * S, ...over.running })],
  machine: machine({ free: 8 * GB }),
  waiting: [waiting("f", { since: NOW - 2 * MIN, expectedPeak: 10 * GB, expectedRun: 100 * S, ...over.front }), ...behind],
});
const later = (job: string, over: Partial<WaitingJob>): WaitingJob => waiting(job, { since: NOW - MIN, ...over });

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
    rule: "a front job that would not fit even alone leaves nothing beside it for a job never seen",
    input: input({ running: [running("r")], machine: machine({ free: 10 * GB }), waiting: [waiting("big", { since: 1, expectedPeak: 20 * GB }), waiting("small", { since: 2 })] }),
    start: [], wait: { big: "memory", small: "behind" },
  },
  {
    rule: "a front job that waits for anything but memory stops the ones behind it",
    input: input({ running: [running("r")], machine: machine({ idle: 0.05 }), waiting: [waiting("a", { since: 1 }), waiting("b", { since: 2, expectedRun: 1 * S })] }),
    start: [], wait: { a: "cpu", b: "behind" },
  },
  {
    rule: "a job behind a front job waiting for memory starts when it should end before the front job can start",
    input: backfill([later("a", { expectedPeak: 5 * GB, expectedRun: 300 * S })]),
    start: ["a"], wait: { f: "memory" },
  },
  {
    rule: "or when it fits beside the front job then, which leaves less for the next",
    input: backfill([later("b", { expectedPeak: 2 * GB, expectedRun: 900 * S }), later("c", { since: NOW - 30 * S, expectedPeak: 2 * GB, expectedRun: 900 * S })]),
    start: ["b"], wait: { f: "memory", c: "behind" },
  },
  {
    rule: "a job never seen counts only against what is left beside the front job",
    input: backfill([later("d", { expectedPeak: 5 * GB, expectedRun: null })]),
    start: [], wait: { f: "memory", d: "behind" },
  },
  {
    rule: "a running job past its expected run is given a quarter of its time again",
    input: backfill([later("a", { expectedPeak: 5 * GB, expectedRun: 400 * S })], { running: { startedAt: NOW - 2000 * S } }),
    start: ["a"], wait: { f: "memory" },
  },
  {
    rule: "a running job never seen is given as long again as it has run",
    input: backfill([later("a", { expectedPeak: 5 * GB, expectedRun: 200 * S })], { running: { expectedRun: null, startedAt: NOW - 300 * S } }),
    start: ["a"], wait: { f: "memory" },
  },
  {
    rule: "the front job can start once the first running jobs to end free enough",
    input: input({
      running: [
        running("soon", { expectedPeak: 4 * GB, footprint: 4 * GB, expectedRun: 200 * S, startedAt: NOW - 100 * S }),
        running("late", { expectedPeak: 4 * GB, footprint: 4 * GB, expectedRun: 2000 * S, startedAt: NOW - 100 * S }),
      ],
      machine: machine({ free: 9 * GB }),
      waiting: [waiting("f", { since: NOW - 2 * MIN, expectedPeak: 10 * GB }), later("a", { expectedPeak: 3 * GB, expectedRun: 500 * S })],
    }),
    start: [], wait: { f: "memory", a: "behind" },
  },
  {
    rule: "the CPU alone holds the front job back for at most five minutes",
    input: input({ running: [running("r")], machine: machine({ idle: 0.03 }), waiting: [waiting("a", { cpuSince: NOW - 5 * MIN })] }),
    start: ["a"],
  },
  {
    rule: "the jobs of no project take the settings of none",
    input: input({
      running: [running("r")],
      settings: settings({ atOnce: 2, projects: { none: { priority: 1, cap: null, held: false } } }),
      waiting: [waiting("a", { project: "p1", since: 1 }), waiting("b", { project: null, since: 2 })],
    }),
    start: ["b"], wait: { a: "at_once" },
  },
  {
    rule: "with nothing running the first job starts, whatever its peak and the CPU",
    input: input({ machine: machine({ free: 2 * GB, idle: 0.01 }), waiting: [waiting("big", { expectedPeak: 20 * GB })] }),
    start: ["big"],
  },
  {
    rule: "for ten seconds after a daemon start nothing new is admitted, however idle the machine: a job may be waiting for the disk",
    input: input({ settling: true, machine: machine({ idle: 0.95 }), waiting: [waiting("a")] }),
    start: [], wait: { a: "settling" },
  },
  {
    rule: "a job behind the front job does not take the last place under the cap of its project beyond the front job's turn",
    input: { ...backfill([later("b", { expectedPeak: 2 * GB, expectedRun: 900 * S })], { running: { project: "p2" } }), settings: settings({ projects: { p1: { priority: 5, cap: 1, held: false } } }) },
    start: [], wait: { f: "memory", b: "behind" },
  },
];

describe("load policy", () => {
  it.each(cases)("$rule", ({ input: given, start, wait }) => {
    const decision = decide(given);
    expect(decision.start).toEqual(start);
    expect(Object.fromEntries(Object.entries(decision.wait).map(([job, why]) => [job, why.code]))).toEqual(wait ?? {});
    for (const why of Object.values(decision.wait)) expect(why.reason).toMatch(/\w/u);
  });

  it("says behind which job a job waits, and when that one should start", () => {
    const decision = decide(backfill([later("c", { expectedPeak: 5 * GB, expectedRun: null })]));
    expect(decision.wait["c"]!.reason).toBe("behind f, which starts in about 8 min");
    expect(decision.wait["f"]!.reason).toMatch(/needs 10\.0 GB; .*enough should be free in about 8 min$/u);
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

  it("takes the kind of the command a wrapper runs", () => {
    const of = (line: string): string => kindOf(line.split(" "));
    expect(of("env -u ACP_STATE_DIR node_modules/.bin/vitest run a.test.ts")).toBe("vitest run");
    expect(of("env A=1 B=2 swift build")).toBe("swift build");
    expect(of("/usr/bin/time -l python make.py --work a")).toBe("python make.py");
    expect(of("perl -e alarm 600; exec @ARGV swift test")).toBe("swift test");
    expect(kindOf(["perl", "-e", "alarm 600; exec @ARGV", "swift", "test"])).toBe("swift test");
    expect(of("nice -n 5 swift build")).toBe("swift build");
    expect(of("caffeinate -i -t 3600 swift build")).toBe("swift build");
    expect(of("taskpolicy -c utility swift build")).toBe("swift build");
    expect(of("bash -c cd /x && swift test")).toBe("swift test");
    expect(kindOf(["zsh", "-lc", "cd /x && A=1 nice swift test --filter y"])).toBe("swift test");
    expect(of("python -m unittest a")).toBe("python unittest");
    expect(of("node --test b.js")).toBe("node b.js");
    expect(of("python -c import x")).toBe("python -c");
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
