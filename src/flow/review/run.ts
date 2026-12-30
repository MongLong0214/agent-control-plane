import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { posix } from "node:path";

import { parseSettings } from "../project-settings.ts";
import {
  changedPaths, cleanEnv, diff, dropNamed, dropWorktrees, ensureHead, fileAt, finishWork, freshWorktree, git, GitError, hasCommit, mergeBase, patchId,
  resolveBase, sweep, worktreeOf,
} from "./git.ts";
import type { Finding, ReviewOutcome, ReviewRecord, ReviewRequest } from "./index.ts";
import { clearJob, jobState, startJob, tailOf, trimFile, waitJob, writeAtomically, type JobEnd, type JobSpec } from "./jobs.ts";
import { AGAIN_PROMPT, parseReply, reviewBrief, reviewPrompt, type EarlierReview, type Reply } from "./prompt.ts";
import {
  againArgs, firstArgs, readRun, REPLY_SCHEMA, REPRO_SANDBOX, reviewerMinutes, reviewerSettings, reviewersFor, type Provider, type Usage,
} from "./reviewer.ts";

/**
 * What a review does, inside its own detached job (`main.ts`), never on the daemon's event loop: the earlier
 * reproductions, the reviewer CLI, the new reproductions. Each step runs as a detached job of its own with its state in
 * the review's directory, so a review job that is started again resumes where the last one stopped.
 */

/** Reviewer runs per item; after that only the earlier reproductions decide. */
const REVIEWER_RUNS = 2;
const REPRO_MINUTES = 10;
const TAIL_CHARACTERS = 4_000;
const KEPT_OUTPUT_BYTES = 1_000_000;
/** A run lost this often (the Mac stopped under it each time) gives up for now. */
const LOSSES = 3;

/** Neither pass nor fail. `close` ends the reviewer attempt, so that the next call starts the reviewer again. */
class NoVerdict extends Error {
  readonly close: boolean;

  constructor(message: string, close = false) {
    super(message);
    this.close = close;
  }
}

const readJson = <T>(path: string): T | null => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
};

/**
 * The whole review of one head, in the job `main.ts` runs: the record when there is a verdict, else why not. `work` is
 * `<dir>/<head>`; what is there already is used again.
 */
export const runReview = async (request: ReviewRequest, work: string): Promise<ReviewOutcome> => {
  mkdirSync(work, { recursive: true });
  const finished = readJson<ReviewRecord>(join(work, "record.json"));
  if (finished) return { done: true, record: finished };
  try {
    sweep(request.repository.checkout);
  } catch {
    // a checkout git cannot read fails below with its reason
  }
  try {
    const record = await new Review(request, work).run();
    writeAtomically(join(work, "record.json"), `${JSON.stringify(record, null, 2)}\n`);
    dropNamed(request.repository.checkout, work);
    return { done: true, record };
  } catch (error) {
    if (error instanceof NoVerdict || error instanceof GitError) return { done: false, why: error.message };
    return { done: false, why: `the review stopped: ${error instanceof Error ? error.message : String(error)}` };
  }
};

interface Prepared {
  head: string;
  base: string;
  mergeBase: string;
  patchId: string;
}

interface RunResult {
  outcome: "failed" | "passed" | "nothing";
  code: number | null;
  why: string | null;
  tail: string;
}

interface Reproduced extends RunResult {
  onBase: RunResult | null;
}

interface Answer {
  provider: Provider;
  who: string;
  findings: Reply["findings"];
  usage: Usage;
  startedAt: number;
  endedAt: number;
}

const short = (sha: string): string => sha.slice(0, 12);

/** The files of a reproduction directory, by their path in the repository, in a stable order. */
const filesOf = (dir: string): { path: string; content: string }[] => {
  const found: { path: string; content: string }[] = [];
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) found.push({ path: relative(dir, path).split(sep).join("/"), content: readFileSync(path, "utf8") });
    }
  };
  if (existsSync(dir)) walk(dir);
  return found;
};

const reproKey = (repro: { dir: string; command: string }): string => {
  const digest = createHash("sha256");
  for (const file of filesOf(repro.dir)) digest.update(`${file.path}\0${file.content}\0`);
  return `${repro.command}\0${digest.digest("hex")}`;
};

/** A path a reproduction may add: inside the repository and outside `.git`; null for one that is not. */
const safePath = (path: string): string | null => {
  if (isAbsolute(path) || path.includes("\\") || path.includes("\0")) return null;
  const clean = posix.normalize(path).replace(/^(\.\/)+/, "");
  if (clean === "" || clean === "." || clean.startsWith("../") || clean === ".." || clean === ".git" || clean.startsWith(".git/")) return null;
  return clean;
};

/** Adds a reproduction's files to a worktree; the reason when they do not apply, else null. */
const applyFiles = (filesDir: string, worktree: string): string | null => {
  const root = realpathSync(worktree);
  for (const file of filesOf(filesDir)) {
    const target = join(worktree, file.path);
    let parent = dirname(target);
    while (!existsSync(parent)) parent = dirname(parent);
    const real = realpathSync(parent);
    if (real !== root && !real.startsWith(`${root}${sep}`)) return `${file.path} would land outside the repository`;
    try {
      if (existsSync(target) && lstatSync(target).isDirectory()) return `${file.path} is a directory in the repository`;
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.content);
    } catch (error) {
      return `${file.path} cannot be written: ${(error as NodeJS.ErrnoException).code ?? String(error)}`;
    }
  }
  return null;
};

/** ACP's state and the temporary files of what runs in a worktree, inside that worktree: never the live ones. */
const isolated = (worktree: string): Record<string, string> => {
  const state = join(worktree, ".acp-review", "state");
  const temporary = join(worktree, ".acp-review", "tmp");
  mkdirSync(state, { recursive: true });
  mkdirSync(temporary, { recursive: true });
  return { ACP_STATE_DIR: state, TMPDIR: temporary };
};

/**
 * An end the machine caused, not the command: nothing started (the shell and codex are always there, so a start that fails
 * is the machine's), or it was killed from outside, as by the system when memory runs out. Such a run says nothing about
 * the change and is run again.
 */
const byTheMachine = (end: JobEnd): string | null => {
  if (end.error !== null) return end.error;
  if (!end.timedOut && end.signal !== null && ["SIGKILL", "SIGTERM", "SIGHUP", "SIGINT"].includes(end.signal)) return `it was killed from outside (${end.signal})`;
  return null;
};

/** How a command that ran in the project's way ended, as a reason; null when it ended well. */
const trouble = (end: JobEnd, minutes: number): string | null => {
  if (end.error !== null) return end.error;
  if (end.timedOut) return `ran out of time after ${minutes} minutes`;
  if (end.signal !== null) return `was killed (${end.signal})`;
  return end.code === 0 ? null : `ended with exit ${end.code}`;
};

class Review {
  readonly #request: ReviewRequest;
  readonly #work: string;
  readonly #checkout: string;
  #setup: string | null = null;
  #reproMinutes = REPRO_MINUTES;
  readonly #cliMinutes = reviewerMinutes();
  #prepared: Prepared = { head: "", base: "", mergeBase: "", patchId: "" };

  constructor(request: ReviewRequest, work: string) {
    this.#request = request;
    this.#work = work;
    this.#checkout = request.repository.checkout;
  }

  async run(): Promise<ReviewRecord> {
    this.#prepared = this.prepare();
    this.readSettings();
    const { head, mergeBase: base, patchId: patch } = this.#prepared;
    const previous = this.#request.previous;
    const record = { step: this.#request.step, head, base, patchId: patch };

    // The same change passed before: nothing to run.
    if (previous.some((earlier) => earlier.verdict === "pass" && earlier.patchId === patch)) {
      return { ...record, ranReviewer: false, findings: [], verdict: "pass" };
    }

    // The earlier failed reproductions first, at this head, one after the other. `since` is the head they were first found at.
    const earlier = new Map<string, Finding & { repro: { dir: string; command: string }; since: string }>();
    for (const one of previous) {
      for (const finding of one.findings) {
        if (!finding.failed || !finding.repro) continue;
        const key = reproKey(finding.repro);
        earlier.set(key, { ...finding, repro: finding.repro, since: earlier.get(key)?.since ?? one.head });
      }
    }
    const became = new Map<string, Reproduced | null>();
    const stillFailing: Finding[] = [];
    // An earlier failure that proves nothing now is not a fix: the CTO is told so.
    const unproven: Finding[] = [];
    let index = 0;
    for (const [key, finding] of earlier) {
      index += 1;
      const workDir = join(this.#work, `rerun-${index}`);
      const filesDir = this.rerunFiles(finding.repro.dir, join(workDir, "files"), finding.since);
      const earlierNote = `${finding.detail.trim()}\n\n이전 리뷰에서 실패한 재현이다.`;
      if (filesDir === null) {
        became.set(key, null);
        unproven.push({ ...finding, detail: `${earlierNote} 재현 파일이 남아 있지 않아 head ${short(head)}에서 다시 실행하지 못했다.`, failed: false, tail: null });
        continue;
      }
      const result = await this.reproduce(workDir, filesDir, finding.repro.command);
      became.set(key, result);
      if (result.outcome === "failed") stillFailing.push(this.finding(finding, result, filesDir, finding.repro.command));
      if (result.outcome === "nothing") unproven.push(this.finding({ title: finding.title, detail: earlierNote }, result, filesDir, finding.repro.command));
    }
    if (stillFailing.length > 0) return { ...record, ranReviewer: false, findings: [...stillFailing, ...unproven], verdict: "fail" };
    if (previous.filter((one) => one.ranReviewer).length >= REVIEWER_RUNS) {
      return { ...record, ranReviewer: false, findings: unproven, verdict: "pass" };
    }

    const { answer, dir } = await this.reviewer(became);
    const findings: Finding[] = [];
    for (const [at, found] of answer.findings.entries()) {
      if (found.command === null) {
        findings.push({ title: found.title, detail: found.detail, repro: null, failed: false, tail: null });
        continue;
      }
      const workDir = join(dir, `repro-${at + 1}`);
      const written = this.writeFiles(workDir, found.files);
      if (typeof written !== "string") {
        findings.push({
          title: found.title, detail: `${found.detail.trim()}\n\n재현은 아무것도 증명하지 못한다: ${written.why}.`,
          repro: { dir: join(workDir, "files"), command: found.command }, failed: false, tail: null,
        });
        continue;
      }
      findings.push(this.finding(found, await this.reproduce(workDir, written, found.command), written, found.command));
    }
    findings.push(...unproven);
    return {
      ...record, ranReviewer: true, findings, verdict: findings.some((finding) => finding.failed) ? "fail" : "pass", reviewer: answer.who,
    };
  }

  /** `setup` and `review_minutes` as the change itself has them: the checkout may be old or stand on another branch. */
  private readSettings(): void {
    const path = ".agent-control-plane/work.yaml";
    const { head } = this.#prepared;
    let text: string;
    if (git(this.#checkout, ["ls-tree", "--name-only", head, "--", path]).trim() !== "") text = git(this.#checkout, ["show", `${head}:${path}`]);
    else if (existsSync(join(this.#checkout, path))) text = readFileSync(join(this.#checkout, path), "utf8");
    else return;
    const parsed = parseSettings(text);
    if (!parsed.ok) throw new NoVerdict(`${path}: ${parsed.problem}`);
    this.#setup = parsed.settings.setup ?? null;
    this.#reproMinutes = parsed.settings.reviewMinutes ?? REPRO_MINUTES;
  }

  private prepare(): Prepared {
    const path = join(this.#work, "prepared.json");
    const cached = readJson<Prepared>(path);
    if (cached) return cached;
    ensureHead(this.#checkout, this.#request.head, this.#request.pr);
    const head = git(this.#checkout, ["rev-parse", "--verify", `${this.#request.head}^{commit}`]).trim();
    const base = resolveBase(this.#checkout, this.#request.base);
    const found = mergeBase(this.#checkout, base, head);
    const prepared = { head, base, mergeBase: found, patchId: patchId(this.#checkout, found, head) };
    writeAtomically(path, JSON.stringify(prepared));
    return prepared;
  }

  private finding(found: { title: string; detail: string }, result: Reproduced, filesDir: string, command: string): Finding {
    let detail = found.detail.trim();
    if (result.outcome === "failed" && result.onBase?.outcome === "failed" && result.onBase.code === result.code) {
      detail += `\n\nmerge base ${short(this.#prepared.mergeBase)}에서도 같은 코드(${result.code})로 실패한다: 결함이 이 변경보다 오래됐거나, 이 재현이 시험하는 기능이 이 변경에서 새로 생겼다.`;
    } else if (result.outcome === "passed") {
      detail += `\n\n재현이 head ${short(this.#prepared.head)}에서 통과해 아무것도 증명하지 못한다.`;
    } else if (result.outcome === "nothing") {
      detail += `\n\n재현은 아무것도 증명하지 못한다: ${result.why}.`;
    }
    return { title: found.title, detail, repro: { dir: filesDir, command }, failed: result.outcome === "failed", tail: result.tail || null };
  }

  /** The reviewer's files for one finding, written once into `<workDir>/files`; the reason when a path is not allowed. */
  private writeFiles(workDir: string, files: { path: string; content: string }[]): string | { why: string } {
    const dir = join(workDir, "files");
    if (existsSync(dir)) return dir;
    const clean: { path: string; content: string }[] = [];
    for (const file of files) {
      const path = safePath(file.path);
      if (path === null) {
        mkdirSync(dir, { recursive: true });
        return { why: `the path ${file.path} is not inside the repository` };
      }
      clean.push({ path, content: file.content });
    }
    const temporary = `${dir}.${process.pid}.tmp`;
    rmSync(temporary, { recursive: true, force: true });
    mkdirSync(temporary, { recursive: true });
    for (const file of clean) {
      mkdirSync(dirname(join(temporary, file.path)), { recursive: true });
      writeFileSync(join(temporary, file.path), file.content);
    }
    renameSync(temporary, dir);
    return dir;
  }

  /**
   * An earlier reproduction's files in this review's own directory; null when they are gone. A file the pull request
   * changed since the reproduction was found is its own, adapted version, and that one runs.
   */
  private rerunFiles(source: string, dir: string, since: string): string | null {
    if (existsSync(dir)) return dir;
    if (!existsSync(source)) return null;
    const temporary = `${dir}.${process.pid}.tmp`;
    rmSync(temporary, { recursive: true, force: true });
    mkdirSync(dirname(dir), { recursive: true });
    cpSync(source, temporary, { recursive: true });
    for (const file of filesOf(temporary)) {
      const own = fileAt(this.#checkout, this.#prepared.head, file.path);
      if (own !== null && own !== fileAt(this.#checkout, since, file.path)) writeFileSync(join(temporary, file.path), own);
    }
    renameSync(temporary, dir);
    return dir;
  }

  /** A reproduction at the head and, when it fails there, at the merge base too. */
  private async reproduce(workDir: string, filesDir: string, command: string): Promise<Reproduced> {
    const atHead = await this.runAt(join(workDir, "head"), this.#prepared.head, filesDir, command, true);
    const onBase = atHead.outcome === "failed" ? await this.runAt(join(workDir, "base"), this.#prepared.mergeBase, filesDir, command, false) : null;
    return { ...atHead, onBase };
  }

  /** The project's setup, or a reproduction in the reviewer's sandbox when codex has one here; either inside its worktree. */
  private shell(worktree: string, command: string, minutes: number, reproduction = false): JobSpec {
    const sandbox = reproduction ? this.sandbox() : null;
    const argv = sandbox === null ? ["/bin/sh", "-c", command] : [sandbox, "sandbox", ...REPRO_SANDBOX, "--", "/bin/sh", "-c", command];
    return { argv, cwd: worktree, env: cleanEnv(isolated(worktree)), limitMs: minutes * 60_000 };
  }

  /** The codex that sandboxes reproductions, when `codex sandbox` runs a command here; decided once per review. */
  private sandbox(): string | null {
    const path = join(this.#work, "sandbox.json");
    const known = readJson<{ codex: string | null }>(path);
    if (known) return known.codex;
    const codex = reviewerSettings("codex").command;
    const probe = spawnSync(codex, ["sandbox", ...REPRO_SANDBOX, "--", "/bin/sh", "-c", "exit 0"], {
      cwd: this.#work, env: cleanEnv(), stdio: "ignore", timeout: 60_000,
    });
    const usable = probe.error === undefined && probe.status === 0 ? codex : null;
    writeAtomically(path, JSON.stringify({ codex: usable }));
    return usable;
  }

  /**
   * One run of a reproduction in a fresh worktree at `commit`: the setup, the files, the command. A setup that fails is no
   * verdict at the head, and only a reason on the merge base, where it is a note.
   */
  private async runAt(runDir: string, commit: string, filesDir: string, command: string, atHead: boolean): Promise<RunResult> {
    const resultPath = join(runDir, "result.json");
    const cached = readJson<RunResult>(resultPath);
    if (cached) return cached;
    // Read anew each time: each attempt has a worktree of its own.
    const worktree = (): string => worktreeOf(runDir);
    const setupDir = join(runDir, "setup");
    const runJobDir = join(runDir, "run");
    const done = (result: RunResult): RunResult => {
      writeAtomically(resultPath, JSON.stringify(result));
      finishWork(this.#checkout, runDir);
      return result;
    };
    const again = (): void => {
      clearJob(setupDir);
      clearJob(runJobDir);
      dropWorktrees(this.#checkout, runDir);
    };
    // A run the machine ended, or whose worktree went away under it, is run again from a fresh worktree.
    let lastLoss = "its job vanished";
    const lost = (why: string): void => {
      lastLoss = why;
      again();
    };
    for (let losses = 0; ; losses += 1) {
      if (losses === LOSSES) {
        const why = `a reproduction at ${short(commit)} ended for a reason of the machine ${LOSSES} times (last: ${lastLoss})`;
        if (atHead) throw new NoVerdict(why);
        return done({ outcome: "nothing", code: null, why, tail: "" });
      }
      if (this.#setup !== null) {
        if (jobState(setupDir).kind === "new") {
          freshWorktree(this.#checkout, runDir, commit);
          startJob(setupDir, this.shell(worktree(), this.#setup, this.#cliMinutes));
        }
        const end = await waitJob(setupDir);
        if (end === "lost") {
          lost("its setup's job vanished");
          continue;
        }
        const machine = byTheMachine(end) ?? (existsSync(worktree()) ? null : "its worktree went away during the setup");
        if (machine !== null) {
          lost(machine);
          continue;
        }
        const failure = trouble(end, this.#cliMinutes);
        if (failure !== null) {
          const why = `the setup \`${this.#setup}\` ${failure} in a fresh worktree at ${short(commit)}: ${tailOf(join(setupDir, "out"), 1_000).trim()}`;
          if (atHead) {
            again();
            throw new NoVerdict(why);
          }
          return done({ outcome: "nothing", code: null, why, tail: "" });
        }
      }
      if (jobState(runJobDir).kind === "new") {
        if (this.#setup === null) freshWorktree(this.#checkout, runDir, commit);
        else if (!existsSync(worktree())) {
          lost("its worktree went away after the setup");
          continue;
        }
        const refused = applyFiles(filesDir, worktree());
        if (refused !== null) return done({ outcome: "nothing", code: null, why: `its files do not apply: ${refused}`, tail: "" });
        startJob(runJobDir, this.shell(worktree(), command, this.#reproMinutes, true));
      }
      const end = await waitJob(runJobDir);
      if (end === "lost") {
        lost("its job vanished");
        continue;
      }
      const machine = byTheMachine(end) ?? (existsSync(worktree()) ? null : "its worktree went away while it ran");
      if (machine !== null) {
        lost(machine);
        continue;
      }
      trimFile(join(runJobDir, "out"), KEPT_OUTPUT_BYTES);
      const tail = tailOf(join(runJobDir, "out"), TAIL_CHARACTERS);
      if (end.timedOut) return done({ outcome: "nothing", code: null, why: `it ran out of time after ${this.#reproMinutes} minutes`, tail });
      if (end.code === 0) return done({ outcome: "passed", code: 0, why: null, tail });
      if (end.code === 126 || end.code === 127) {
        return done({ outcome: "nothing", code: end.code, why: `its command is missing or cannot run (exit ${end.code})`, tail });
      }
      // A crash by a signal is a failure as a shell reports it.
      const code = end.code ?? 128 + (constants.signals[end.signal as NodeJS.Signals] ?? 0);
      return done({ outcome: "failed", code, why: null, tail });
    }
  }

  /** The current reviewer attempt to its answer: the first one that ended without a verdict is closed, and the next starts. */
  private async reviewer(became: Map<string, Reproduced | null>): Promise<{ answer: Answer; dir: string }> {
    let attempt = 1;
    while (existsSync(join(this.#work, `reviewer-${attempt}`, "why.json"))) attempt += 1;
    const dir = join(this.#work, `reviewer-${attempt}`);
    mkdirSync(dir, { recursive: true });
    const answered = readJson<Answer>(join(dir, "answer.json"));
    if (answered) return { answer: answered, dir };
    try {
      const answer = await this.ask(dir, became);
      writeAtomically(join(dir, "answer.json"), `${JSON.stringify(answer, null, 2)}\n`);
      finishWork(this.#checkout, dir);
      return { answer, dir };
    } catch (error) {
      if (error instanceof NoVerdict && error.close) {
        finishWork(this.#checkout, dir);
        writeAtomically(join(dir, "why.json"), JSON.stringify({ why: error.message }));
      }
      throw error;
    }
  }

  private async ask(dir: string, became: Map<string, Reproduced | null>): Promise<Answer> {
    // Read anew each time: each attempt has a worktree of its own.
    const worktree = (): string => worktreeOf(dir);
    const head = this.#prepared.head;
    if (this.#setup !== null) {
      const setupDir = join(dir, "setup");
      for (let losses = 0; ; losses += 1) {
        if (losses === LOSSES) throw new NoVerdict(`the setup of the reviewer's worktree was lost ${LOSSES} times`, true);
        if (jobState(setupDir).kind === "new") {
          freshWorktree(this.#checkout, dir, head);
          startJob(setupDir, this.shell(worktree(), this.#setup, this.#cliMinutes));
        }
        const end = await waitJob(setupDir);
        // Lost, ended by the machine, or its worktree gone: the setup runs again in a fresh one.
        if (end === "lost" || byTheMachine(end) !== null || !existsSync(worktree())) {
          clearJob(setupDir);
          continue;
        }
        const failure = trouble(end, this.#cliMinutes);
        if (failure !== null) {
          throw new NoVerdict(`the setup \`${this.#setup}\` ${failure} in the reviewer's worktree: ${tailOf(join(setupDir, "out"), 1_000).trim()}`, true);
        }
        break;
      }
    }
    const ensureWorktree = (): void => {
      if (existsSync(worktree())) return;
      if (this.#setup !== null) throw new NoVerdict("the reviewer's worktree disappeared after its setup", true);
      freshWorktree(this.#checkout, dir, head);
    };
    const promptPath = join(dir, "prompt.md");
    if (!existsSync(promptPath)) writeAtomically(promptPath, this.prompt(became));
    const schemaPath = join(dir, "schema.json");
    if (!existsSync(schemaPath)) writeAtomically(schemaPath, JSON.stringify(REPLY_SCHEMA));

    const unstarted: string[] = [];
    for (const provider of reviewersFor(this.#request.writer)) {
      const settings = reviewerSettings(provider);
      const providerDir = join(dir, provider);
      const spec = (jobDir: string, args: (files: { worktree: string; schema: string; last: string }) => string[], stdin: string): JobSpec => ({
        argv: [settings.command, ...args({ worktree: worktree(), schema: schemaPath, last: join(jobDir, "last.txt") })],
        cwd: worktree(),
        env: cleanEnv(isolated(worktree())),
        limitMs: this.#cliMinutes * 60_000,
        stdin,
        separateErr: true,
      });
      const start = (jobDir: string, args: (files: { worktree: string; schema: string; last: string }) => string[], stdin: string): void => {
        if (jobState(jobDir).kind !== "new") return;
        ensureWorktree();
        startJob(jobDir, spec(jobDir, args, stdin));
      };
      const firstDir = join(providerDir, "run-1");
      start(firstDir, (files) => firstArgs(provider, settings, files, randomUUID()), promptPath);
      const first = await waitJob(firstDir);
      if (first === "lost") throw new NoVerdict(`the ${provider} reviewer stopped without an end`, true);
      const reading = readRun(provider, firstDir, first, this.#cliMinutes);
      if (reading.kind === "unstarted") {
        unstarted.push(`${provider} did not start: ${reading.why}`);
        continue;
      }
      if (reading.kind === "none") throw new NoVerdict(`the ${provider} reviewer ${reading.why}`, true);
      let parsed = parseReply(reading.text);
      let usage = reading.usage;
      let endedAt = first.endedAt;
      if (!parsed.ok) {
        const session = reading.session;
        if (session === null) throw new NoVerdict(`the ${provider} reviewer gave no usable answer (${parsed.why}) and no session to ask again in`, true);
        const againDir = join(providerDir, "run-2");
        const againPrompt = join(providerDir, "again.md");
        if (!existsSync(againPrompt)) writeAtomically(againPrompt, AGAIN_PROMPT(parsed.why));
        start(againDir, (files) => againArgs(provider, settings, files, session), againPrompt);
        const second = await waitJob(againDir);
        if (second === "lost") throw new NoVerdict(`the ${provider} reviewer stopped without an end when asked again`, true);
        const secondReading = readRun(provider, againDir, second, this.#cliMinutes);
        if (secondReading.kind !== "answer") throw new NoVerdict(`the ${provider} reviewer, asked again, ${secondReading.why}`, true);
        parsed = parseReply(secondReading.text);
        if (!parsed.ok) throw new NoVerdict(`the ${provider} reviewer gave no usable answer twice: ${parsed.why}`, true);
        usage = {
          input: usage.input + secondReading.usage.input,
          cachedInput: usage.cachedInput + secondReading.usage.cachedInput,
          output: usage.output + secondReading.usage.output,
        };
        endedAt = second.endedAt;
      }
      const startedAt = readJson<{ startedAt: number }>(join(firstDir, "pid.json"))?.startedAt ?? endedAt;
      const who = `${provider} ${settings.model} (${settings.effort})${unstarted.length > 0 ? `, because ${unstarted.join("; ")}` : ""}`;
      return { provider, who, findings: parsed.reply.findings, usage, startedAt, endedAt };
    }
    throw new NoVerdict(`no reviewer could start: ${unstarted.join("; ")}`, true);
  }

  private prompt(became: Map<string, Reproduced | null>): string {
    const { head, mergeBase: base } = this.#prepared;
    const checkout = this.#checkout;
    const lastReviewed = this.#request.previous.filter((one) => one.ranReviewer).at(-1) ?? null;
    let change: Parameters<typeof reviewPrompt>[0]["change"] = {
      text: diff(checkout, base, head), stat: git(checkout, ["diff", "--stat", base, head]), range: `${base} HEAD`, since: null, note: null,
    };
    if (lastReviewed !== null) {
      if (hasCommit(checkout, lastReviewed.head)) {
        const paths = [...new Set([
          ...changedPaths(checkout, base, head),
          ...(hasCommit(checkout, lastReviewed.base) ? changedPaths(checkout, lastReviewed.base, lastReviewed.head) : []),
        ])].sort();
        change = {
          text: paths.length > 0 ? diff(checkout, lastReviewed.head, head, paths) : "",
          stat: paths.length > 0 ? git(checkout, ["diff", "--stat", lastReviewed.head, head, "--", ...paths]) : "",
          range: `${lastReviewed.head} HEAD`, since: lastReviewed.head, note: null,
        };
      } else {
        change = { ...change, note: `지난번에 본 head ${short(lastReviewed.head)}를 더는 찾을 수 없어 PR 전체 변경을 싣는다.` };
      }
    }
    const earlier: EarlierReview[] = this.#request.previous.map((one) => ({
      head: one.head,
      verdict: one.verdict,
      findings: one.findings.map((finding) => {
        let now = "CTO에게 의견으로 전달됐다.";
        if (finding.failed && finding.repro) {
          const result = became.get(reproKey(finding.repro));
          now = result === undefined || result === null
            ? "재현 파일이 남아 있지 않아 다시 실행하지 못했다."
            : result.outcome === "passed"
              ? `head ${short(head)}에서 통과한다: 고쳐졌다.`
              : `head ${short(head)}에서 아무것도 증명하지 못한다: ${result.why}. 고쳐졌는지 알 수 없으니, 결함이 남아 있으면 이 head에서 실패하는 재현을 다시 낸다.`;
        }
        return {
          title: finding.title, detail: finding.detail, command: finding.repro?.command ?? null,
          files: finding.repro ? filesOf(finding.repro.dir) : [], failed: finding.failed, became: now,
        };
      }),
    }));
    return reviewPrompt({
      brief: reviewBrief(fileAt(checkout, head, ".agent-control-plane/flows/briefs/review.md")), repository: this.#request.repository.name, pr: this.#request.pr, head, mergeBase: base,
      request: this.#request.request, minutes: this.#reproMinutes, change, earlier,
    });
  }
}
