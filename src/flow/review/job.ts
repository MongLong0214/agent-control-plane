/**
 * One command of a review, run detached from the daemon so that it outlives a daemon that is killed: `node job.js <dir>`.
 *
 * It reads `<dir>/spec.json`, claims the job by creating `<dir>/pid.json` (a second copy started for the same job exits at
 * once), runs the command in its own process group with its output in `<dir>/out` (and `<dir>/err` when asked), ends the
 * group when the time limit passes, and writes `<dir>/exit.json` by rename when it is over. Node built-ins only: it runs
 * from `src` as TypeScript and from `dist` as JavaScript.
 */
import { spawn } from "node:child_process";
import { openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface Spec {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  limitMs: number;
  stdin: string | null;
  separateErr: boolean;
}

interface End {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  error: string | null;
  endedAt: number;
}

const dir = process.argv[2];
if (!dir) process.exit(2);
const spec = JSON.parse(readFileSync(join(dir, "spec.json"), "utf8")) as Spec;
try {
  writeFileSync(join(dir, "pid.json"), JSON.stringify({ pid: process.pid, startedAt: Date.now(), limitMs: spec.limitMs }), { flag: "wx" });
} catch {
  process.exit(0);
}

let ended = false;
const finish = (end: Omit<End, "endedAt">): void => {
  if (ended) return;
  ended = true;
  const temporary = join(dir, `exit.json.${process.pid}`);
  writeFileSync(temporary, JSON.stringify({ ...end, endedAt: Date.now() }));
  renameSync(temporary, join(dir, "exit.json"));
  process.exit(0);
};

const out = openSync(join(dir, "out"), "a");
const err = spec.separateErr ? openSync(join(dir, "err"), "a") : out;
let input: number | "ignore" = "ignore";
try {
  if (spec.stdin !== null) input = openSync(spec.stdin, "r");
} catch (error) {
  finish({ code: null, signal: null, timedOut: false, error: `its input cannot be read: ${(error as NodeJS.ErrnoException).code ?? String(error)}` });
}

const child = spawn(spec.argv[0]!, spec.argv.slice(1), { cwd: spec.cwd, env: spec.env, stdio: [input, out, err], detached: true });
const endGroup = (signal: NodeJS.Signals): void => {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // the group is gone already
  }
};
let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  endGroup("SIGTERM");
  setTimeout(() => endGroup("SIGKILL"), 5_000).unref();
}, spec.limitMs);
child.on("error", (error: NodeJS.ErrnoException) => {
  clearTimeout(timer);
  finish({ code: null, signal: null, timedOut: false, error: `${spec.argv[0]} could not start: ${error.code ?? error.message}` });
});
child.on("exit", (code, signal) => {
  clearTimeout(timer);
  // What the command left running in its group ends with it.
  endGroup("SIGKILL");
  finish({ code, signal, timedOut, error: null });
});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.on(signal, () => {
    endGroup("SIGKILL");
    finish({ code: null, signal, timedOut: false, error: "the job was stopped" });
  });
}
