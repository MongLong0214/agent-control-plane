/**
 * A fake `codex` and `claude` for review tests: `node fake-reviewer.ts <codex|claude> <args…>`, installed as both programs
 * by `installFakeReviewers`. What the n-th call of each does comes from the plan file named by `FAKE_REVIEWER_PLAN`; every
 * call is appended to `<plan>.calls` as one JSON line (its arguments, directory, head, prompt and times). It answers in
 * the shapes the real CLIs print: codex's JSONL events and `-o` file, claude's JSON result. It never reaches a model.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface FakeTurn {
  /** The answer as an object, written as JSON. */
  reply?: unknown;
  /** The answer as raw text, for answers that do not read. */
  text?: string;
  /** Says it has no quota left and exits 1 before any turn. */
  quota?: boolean;
  /** Starts a turn and exits with this code without an answer. */
  crash?: number;
  /** Starts a turn and kills itself, as a reviewer killed from outside. */
  killSelf?: boolean;
  /** Sleeps this long first. */
  sleepMs?: number;
  /** Never ends by itself. */
  hang?: boolean;
  /** Tries to write each of these files, relative ones in its directory; what happened goes to the call log. */
  writes?: string[];
  /** Runs `writes` under the real codex sandbox at this path, with the sandbox settings it was started with. */
  realCodex?: string;
}

export interface FakePlan {
  codex?: FakeTurn[];
  claude?: FakeTurn[];
  /** `codex sandbox …` goes to this real codex; without it the fake runs the command as it is. */
  sandboxWith?: string;
}

export interface FakeCall {
  provider: "codex" | "claude";
  argv: string[];
  cwd: string;
  head: string;
  prompt: string;
  tmpdir: string | null;
  files: string[];
  writes: Record<string, boolean>;
  startedAt: number;
}

const here = fileURLToPath(import.meta.url);

/** Puts `codex` and `claude` programs that run this fake into `bin`. */
export const installFakeReviewers = (bin: string): void => {
  mkdirSync(bin, { recursive: true });
  for (const provider of ["codex", "claude"]) {
    const path = join(bin, provider);
    writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${here}" ${provider} "$@"\n`);
    chmodSync(path, 0o755);
  }
};

export const readCalls = (plan: string): FakeCall[] =>
  existsSync(`${plan}.calls`)
    ? readFileSync(`${plan}.calls`, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as FakeCall)
    : [];

const main = async (): Promise<void> => {
  const provider = process.argv[2] as "codex" | "claude";
  const argv = process.argv.slice(3);
  const planPath = process.env["FAKE_REVIEWER_PLAN"]!;
  const plan = JSON.parse(readFileSync(planPath, "utf8")) as FakePlan;
  if (provider === "codex" && argv[0] === "sandbox") {
    // Not a reviewer call: what the engine runs a reproduction in. Not logged.
    const command = argv.slice(argv.indexOf("--") + 1);
    const result = plan.sandboxWith
      ? spawnSync(plan.sandboxWith, argv, { stdio: "inherit" })
      : spawnSync(command[0]!, command.slice(1), { stdio: "inherit" });
    process.exit(result.status ?? 1);
  }
  const turn = (plan[provider] ?? [])[readCalls(planPath).filter((call) => call.provider === provider).length] ?? {};
  const startedAt = Date.now();
  const prompt = readFileSync(0, "utf8");
  const option = (name: string): string | undefined => {
    const at = argv.indexOf(name);
    return at === -1 ? undefined : argv[at + 1];
  };
  const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const files = spawnSync("git", ["status", "--porcelain", "--ignored", "--untracked-files=all"], { encoding: "utf8" }).stdout
    .split("\n").filter(Boolean);
  const writes: Record<string, boolean> = {};
  for (const target of turn.writes ?? []) {
    if (turn.realCodex) {
      const config = argv.flatMap((arg, at) => (arg === "-c" ? ["-c", argv[at + 1]!] : []));
      const result = spawnSync(turn.realCodex, ["sandbox", ...config, "--", "/bin/sh", "-c", `echo reviewer > '${target}'`], { encoding: "utf8" });
      writes[target] = result.status === 0;
    } else {
      try {
        writeFileSync(target, "reviewer\n");
        writes[target] = true;
      } catch {
        writes[target] = false;
      }
    }
  }
  const log = (): void => {
    const call: FakeCall = {
      provider, argv, cwd: process.cwd(), head, prompt, tmpdir: process.env["TMPDIR"] ?? null, files, writes, startedAt,
    };
    appendFileSync(`${planPath}.calls`, `${JSON.stringify(call)}\n`);
  };
  // Logged before it waits: a call killed in its sleep was still made.
  log();
  if (turn.hang) {
    setInterval(() => undefined, 1_000);
    return;
  }
  if (turn.sleepMs) await new Promise((resolve) => setTimeout(resolve, turn.sleepMs));
  const text = turn.text ?? (turn.reply === undefined ? "" : JSON.stringify(turn.reply));
  const resumed = provider === "codex" ? argv[1] === "resume" : argv.includes("--resume");
  const session = provider === "codex"
    ? (resumed ? argv[argv.length - 2]! : `thread-${startedAt}`)
    : (option("--resume") ?? option("--session-id") ?? "no-session");
  const say = (value: unknown): void => {
    process.stdout.write(`${JSON.stringify(value)}\n`);
  };
  if (provider === "codex") {
    say({ type: "thread.started", thread_id: session });
    if (turn.quota) {
      say({ type: "error", message: "You've hit your usage limit. Try again later." });
      process.exit(1);
    }
    say({ type: "turn.started" });
    if (turn.killSelf) process.kill(process.pid, "SIGKILL");
    if (turn.crash !== undefined) {
      process.stderr.write("panic: the fake reviewer crashed\n");
      process.exit(turn.crash);
    }
    const last = option("-o");
    if (last) writeFileSync(last, text);
    say({ type: "item.completed", item: { id: "item_1", type: "agent_message", text } });
    say({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 50 } });
    process.exit(0);
  }
  if (turn.quota) {
    say({ type: "result", subtype: "success", is_error: true, result: "Claude AI usage limit reached", session_id: session, num_turns: 0 });
    process.exit(1);
  }
  if (turn.crash !== undefined) {
    process.stderr.write("panic: the fake reviewer crashed\n");
    process.exit(turn.crash);
  }
  say({
    type: "result", subtype: "success", is_error: false, result: text, session_id: session, num_turns: 3,
    usage: { input_tokens: 900, cache_creation_input_tokens: 100, cache_read_input_tokens: 300, output_tokens: 40 },
  });
  process.exit(0);
};

if (process.argv[1] === here) await main();
