import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { type CtoPorts, runCtoCommand } from "../../src/cli/cto-command.ts";
import { bashJobsUnder } from "../../src/cli/cto-rotation-facts.ts";
import { processStartToken } from "../../src/cto/one-cto-per-project.ts";
import { backgroundBash, notification, notified, transcriptLines } from "../helpers/claude-transcript.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);
const children: ChildProcess[] = [];
const strays: number[] = [];
afterEach(() => {
  for (const pid of strays.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

/**
 * `agentctl cto finish <p> --job <id>` ends one background command of the old conversation, and nothing else: the owner
 * has lost CTOs three times to processes picked by a name or a pattern. The job's own shell is the one holding its output
 * file, or the one with exactly its command started when it was; anything less certain ends nothing and says what runs.
 */

const fakePorts = (input: { transcript: string; ps: string; signals: number[]; out: unknown[] }): CtoPorts => ({
  state: { project: () => ({ projectId: "p" }) },
  handovers: { unfinished: () => [{ conversation: "old", pid: 100, startToken: "old", transcript: "t", movedAt: new Date().toISOString(), tmux: null }] },
  files: { read: () => input.transcript }, startToken: () => "old", now: () => Date.now(),
  // lsof cannot be run here: the shell is chosen from the process table alone.
  run: (bin: string) => (bin.endsWith("lsof") ? { status: 1, stdout: "", stderr: "lsof: not found" } : { status: 0, stdout: input.ps, stderr: "" }),
  signal: (pid: number) => { input.signals.push(pid); }, write: (value: unknown) => { input.out.push(value); },
} as unknown as CtoPorts);
const shellLine = (pid: number, etime: string, command: string): string => `${pid} 100 ${etime} /bin/zsh -c source /h/.claude/shell-snapshots/snapshot-zsh-1.sh && eval '${command}' < /dev/null && pwd -P >| /tmp/cwd`;

describe("finish --job, from the process table alone", () => {
  it("leaves a different job whose command begins alike", async () => {
    const minuteAgo = new Date(Date.now() - 60_000).toISOString();
    const signals: number[] = [];
    const transcript = transcriptLines([...backgroundBash(minuteAgo, "use0", "job0", "watch build", "/t"), ...backgroundBash(minuteAgo, "use1", "job1", "watch build-preview", "/t")]);
    const ps = [shellLine(101, "01:00", "watch build"), shellLine(102, "01:00", "watch build-preview")].join("\n");
    expect(await runCtoCommand(["finish", "p", "--job", "use0", "--apply"], fakePorts({ transcript, ps, signals, out: [] }))).toBe(0);
    expect(signals).toEqual([101]);
  });

  it("ends nothing when two shells run its very command since the same moment, and names them", async () => {
    const minuteAgo = new Date(Date.now() - 60_000).toISOString();
    const signals: number[] = [];
    const out: unknown[] = [];
    const transcript = transcriptLines([...backgroundBash(minuteAgo, "use0", "job0", "pnpm test", "/t"), ...backgroundBash(minuteAgo, "use1", "job1", "pnpm test", "/t")]);
    const ps = [shellLine(101, "01:00", "pnpm test"), shellLine(102, "01:00", "pnpm test")].join("\n");
    expect(await runCtoCommand(["finish", "p", "--job", "use0", "--apply"], fakePorts({ transcript, ps, signals, out }))).not.toBe(0);
    expect(signals).toEqual([]);
    expect(JSON.stringify(out)).toContain("pid 101");
    expect(JSON.stringify(out)).toContain("pid 102");
  });

  it("ends nothing for a job that has ended, though a later run of the same command is running", async () => {
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
    const signals: number[] = [];
    const transcript = transcriptLines([...backgroundBash(hourAgo, "use0", "job0", "pnpm test", "/t"),
      notified(new Date(Date.now() - 3_000_000).toISOString(), notification("use0", "job0", "completed", "Background command \"pnpm test\" completed (exit code 0)")),
      ...backgroundBash(new Date(Date.now() - 60_000).toISOString(), "use1", "job1", "pnpm test", "/t")]);
    const ps = shellLine(102, "01:00", "pnpm test");
    expect(await runCtoCommand(["finish", "p", "--job", "use0", "--apply"], fakePorts({ transcript, ps, signals, out: [] }))).toBe(0);
    expect(signals).toEqual([]);
  });
});

const lsof = existsSync("/usr/sbin/lsof") || existsSync("/usr/bin/lsof");
describe.runIf(lsof)("finish --job, with real processes", () => {
  it("ends the shell holding the job's output file and what runs under it, and not its twin started the same moment", async () => {
    const dir = tempDir("acp-finish-job-");
    // A stand-in claude: two Bash-tool shells of the very same command, each writing to its own output file.
    const program = `
      const { openSync } = require("node:fs"); const { spawn } = require("node:child_process");
      for (const out of JSON.parse(process.argv[1])) {
        spawn("/bin/sh", ["-c", "true /tmp/x/.claude/shell-snapshots/snapshot-sh-1.sh && eval 'sleep 300' < /dev/null && pwd -P >| /dev/null"], { stdio: ["ignore", openSync(out, "w"), "ignore"] });
      }
      setInterval(() => {}, 1000);`;
    const outputs = [join(dir, "b0.output"), join(dir, "b1.output")];
    const claude = spawn(process.execPath, ["-e", program, JSON.stringify(outputs)], { stdio: "ignore" });
    children.push(claude);
    const ps = (): string => spawnSync("ps", ["-A", "-o", "pid=,ppid=,etime=,command="], { encoding: "utf8" }).stdout;
    for (const deadline = Date.now() + 10_000; (bashJobsUnder(ps(), claude.pid!) ?? []).flatMap((job) => job.pids).length < 4;) {
      if (Date.now() > deadline) throw new Error("the stand-in's shells did not start");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const before = bashJobsUnder(ps(), claude.pid!)!;
    strays.push(...before.flatMap((job) => job.pids.map((one) => one.pid)));
    const now = new Date().toISOString();
    const transcript = join(dir, "old.jsonl");
    writeFileSync(transcript, transcriptLines([...backgroundBash(now, "use0", "b0", "sleep 300", dir), ...backgroundBash(now, "use1", "b1", "sleep 300", dir)]));
    const signalled: number[] = [];
    const ports = {
      state: { project: () => ({ projectId: "p" }) },
      handovers: { unfinished: () => [{ conversation: "old", pid: claude.pid, startToken: processStartToken(claude.pid!), transcript, movedAt: now, tmux: null }] },
      files: { read: (path: string) => readFileSync(path, "utf8") }, startToken: processStartToken, now: () => Date.now(),
      run: (bin: string, args: readonly string[]) => { const answer = spawnSync(bin, [...args], { encoding: "utf8" }); return { status: answer.status, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" }; },
      signal: (pid: number, signal: NodeJS.Signals) => { signalled.push(pid); process.kill(pid, signal); }, write: () => undefined,
    } as unknown as CtoPorts;
    const holders = spawnSync("lsof", ["-t", "--", outputs[1]!], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map(Number);
    const own = before.find((job) => job.pids.some((one) => holders.includes(one.pid)))!;
    const twin = before.find((job) => job !== own)!;
    expect(await runCtoCommand(["finish", "p", "--job", "use1", "--apply"], ports)).toBe(0);
    expect([...signalled].sort()).toEqual(own.pids.map((one) => one.pid).sort());
    expect(twin.pids.every((one) => processStartToken(one.pid) !== null)).toBe(true);
  }, 30_000);
});
