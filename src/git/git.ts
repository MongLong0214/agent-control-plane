import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

import { sha256 } from "../core/digest.ts";
import { type Decision, deny, fail } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { canonical } from "../guard/workspace-probe.ts";

const exec = promisify(execFile);

const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * The most a git command run through this wrapper may write to stdout. Anything read whole through
 * it -- a patch, a blob -- must fit; #1232's per-file import limit is derived from this.
 */
export const GIT_OUTPUT_MAX_BYTES = MAX_BUFFER;

export interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** The guard request a worktree mutation carries, by its shape alone: the guard module goes with the verification engine. */
interface GitWorktreeRequest {
  readonly operation: string;
  readonly worktreeAction?: string | null;
  readonly targetPath?: string | null;
}

/**
 * Complete authorization carried by each ACP-owned Git mutation. Only the verification engine (step 4 deletes it) still
 * makes one; the three worktree functions below go with it.
 */
export interface GuardedGitEffect {
  readonly guard: { authorize(request: GitWorktreeRequest, effect: () => void | Promise<void>): Promise<Decision<void>> };
  readonly request: GitWorktreeRequest;
}

const WorktreeAction = { ADD: "ADD", REMOVE: "REMOVE", PRUNE: "PRUNE" } as const;
const WriteOperation = { GIT_WORKTREE: "GIT_WORKTREE" } as const;

const authorizeGitMutation = async (
  authorization: GuardedGitEffect | undefined,
  expectedTarget: string,
  expectedAction: string,
  cwd: string,
  effect: () => Promise<GitResult>,
): Promise<Decision<void>> => {
  if (!authorization) {
    return deny(ReasonCode.WRITE_REQUIRES_MANAGED_RUN, "Git worktree mutation requires guard authorization", {
      expectedTarget,
    });
  }
  if (authorization.request.operation !== WriteOperation.GIT_WORKTREE) {
    return deny(ReasonCode.INVALID_ARGUMENT, "Git worktree API requires a GIT_WORKTREE authorization", {
      operation: authorization.request.operation,
    });
  }
  if (authorization.request.worktreeAction !== expectedAction) {
    return deny(ReasonCode.WRITE_TARGET_RESOURCE_MISMATCH, "Git mutation action does not match the guard request", {
      expectedAction,
      authorizedAction: authorization.request.worktreeAction ?? null,
    });
  }
  if (!authorization.request.targetPath || canonical(authorization.request.targetPath) !== canonical(expectedTarget)) {
    return deny(ReasonCode.WRITE_TARGET_RESOURCE_MISMATCH, "Git mutation target does not match the guard request", {
      expectedTarget: canonical(expectedTarget),
      authorizedTarget: authorization.request.targetPath ?? null,
    });
  }
  const authorized = await authorization.guard.authorize(authorization.request, async () => {
    await effect();
  });
  return authorized;
};

/**
 * How long any one git invocation may take before it is killed.
 *
 * `maxBuffer` above bounds how much a git command may *say*; nothing bounded how long it may take.
 * `promisify(execFile)` without a `timeout` waits forever, so a git that never returns — an index
 * lock another process holds, a stalled filesystem, a credential helper waiting on a prompt that
 * has no terminal — stops the caller rather than failing it (#859).
 *
 * 120s is chosen from what this wrapper is actually used for, measured rather than guessed: every
 * call site is local. `grep` across `src/` finds rev-parse, status, diff, show, cat-file, ls-tree,
 * merge-base, symbolic-ref, remote, branch, init, add, and worktree add/remove/list/prune — and
 * **no** clone, push, pull or ls-remote. The one fetch is the self-contained verification checkout
 * (`verify/worktree.ts`), which fetches one commit from a local checkout path, not from a network.
 * So no legitimate use waits on a network, and the slowest plausible one is writing a working
 * tree (`worktree add --detach`, or that checkout's fetch and checkout).
 *
 * A caller that needs longer passes `timeoutMs`. That is the affordance a blanket bound has to
 * have: the alternative to a per-call override is picking one number large enough for the worst
 * case, which is the same as having no bound for every other case.
 *
 * The affordance has to *reach* the call this paragraph worries about, and for one release it did
 * not. `addWorktree`, `removeWorktree` and `pruneWorktrees` took no timeout and passed none, so
 * `worktree add --detach` -- the call named above as the slowest plausible one -- was the single
 * call no caller could give more time. An escape hatch nothing can open is not an answer to the
 * bound; it is the argument for the bound with its premise missing (#878).
 */
const DEFAULT_GIT_TIMEOUT_MS = 120_000;

/**
 * One time bound shared by several git invocations that answer one question together (#1082
 * R3-01). `endsAt` is on the monotonic `performance.now()` clock, so a wall-clock step cannot
 * lengthen or shorten it, and it is carried as an absolute instant to every check. The bound is a
 * logical budget: each invocation is given what remains of it at its launch instant, none is
 * started once it is spent, and an answer that settles at or after `endsAt` is a timeout. How
 * promptly the operating system delivers the kill and the answer is not part of what it promises.
 */
interface GitDeadline {
  readonly boundMs: number;
  readonly endsAt: number;
}

/** A positive bound, refused at 0 or below for the reason `git()` gives. */
const positiveBound = (cwd: string, args: readonly string[], timeoutMs: number): number => {
  if (timeoutMs <= 0) {
    fail(ReasonCode.INVALID_ARGUMENT, "a git time bound must be a positive number of milliseconds", {
      cwd,
      args,
      timeoutMs,
    });
  }
  return timeoutMs;
};

const deadlineAfter = (cwd: string, timeoutMs: number | undefined): GitDeadline => {
  const boundMs = positiveBound(cwd, [], timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS);
  return { boundMs, endsAt: performance.now() + boundMs };
};

/**
 * What remains of `deadline` at `at`, in whole milliseconds because that is what Node's `timeout`
 * takes. Under one millisecond is spent: Node reads `timeout: 0` as no bound at all, so the next
 * process is refused rather than started.
 */
const remainingAt = (deadline: GitDeadline, at: number, cwd: string, args: readonly string[]): number => {
  const remaining = Math.floor(deadline.endsAt - at);
  if (remaining < 1) {
    fail(
      ReasonCode.GIT_TIMEOUT,
      `git ${args.join(" ")} was not started: the ${deadline.boundMs}ms bound it shares was already spent`,
      { cwd, args, timeoutMs: deadline.boundMs, started: false },
    );
  }
  return remaining;
};

/**
 * argv-only git invocation. There is no shell in the path, so no interpolation,
 * pipes or redirection can be smuggled through a branch name or path
 * (Integration §12: "기본 `sh -c`, Pipe, Redirect, Command Substitution 금지").
 */
export const git = async (
  cwd: string,
  args: readonly string[],
  options: {
    allowFailure?: boolean;
    timeoutMs?: number;
    isolatedConfig?: boolean;
    deadline?: GitDeadline;
    /**
     * A probe that must leave the checkout as it found it. `--no-optional-locks` stops `git status` from
     * refreshing `.git/index` (it rewrites the index when a tracked file's stat changed, content the
     * same), which is a write to a repository nobody asked to change.
     */
    readOnly?: boolean;
    /**
     * `latin1` maps each output byte to one character, so `Buffer.from(stdout, "latin1")` gives the
     * exact bytes (a blob that is not UTF-8 text); the default `utf8` is lossy for such bytes.
     */
    encoding?: "utf8" | "latin1";
  } = {},
): Promise<GitResult> => {
  // `?? ` would pass a caller's `0` straight through, and Node reads `timeout: 0` as *no*
  // timeout — so the one value that removes the bound would still census as bounded, because
  // `verify-subprocess-calls-are-bounded.mjs` reads the property's presence and never its value.
  // No caller passes 0 today; this refuses the affordance rather than waiting for one to.
  const requested = options.timeoutMs;
  if (requested !== undefined) positiveBound(cwd, args, requested);
  const deadline = options.deadline;
  // A shared deadline already spent starts nothing, before any other work is done for this call.
  if (deadline) remainingAt(deadline, performance.now(), cwd, args);
  // The launch instant, read with nothing awaited between it and the spawn. Under a shared deadline
  // the process's own bound is recomputed from this one sample, not carried from the check above:
  // a scheduling gap between the two would otherwise be budget the deadline never granted (#1082
  // R3-01, round 4 -- measured, a status sampled at 500 of a 1000ms deadline, started at 750 and
  // settled at 1001 read clean, its own elapsed 251 being under the 500 it was given).
  const startedAt = performance.now();
  const timeout = deadline ? remainingAt(deadline, startedAt, cwd, args) : requested ?? DEFAULT_GIT_TIMEOUT_MS;
  // A settlement at or after the bound is not git answering (#1082 R3-01). Node's kill timer fires
  // only once `timeout` has elapsed since the spawn, and it destroys the output pipes before it
  // signals, so a child that outlives the signal -- one that ignores SIGTERM, or whose exit races
  // the timer -- still settles, and Node reports whatever that settlement is. Measured with a git
  // that ignored SIGTERM: one with nothing to write settled with its own exit code, 0 read as
  // success and 1 handed back by `allowFailure` as git saying no; one still writing died of
  // SIGPIPE on the destroyed pipe and read as an outside signal. `startedAt` is read before the
  // spawn, so every settlement the timer could have touched reads as at least `timeout` here. A
  // shared deadline is also compared absolutely, so whatever order the callbacks run in, nothing
  // settling at or after `endsAt` is counted.
  const late = (): boolean => {
    const now = performance.now();
    return now - startedAt >= timeout || (deadline !== undefined && now >= deadline.endsAt);
  };
  let settled: { stdout: string; stderr: string };
  try {
    settled = await exec("git", ["-C", cwd, ...(options.readOnly ? ["--no-optional-locks"] : []), ...args], {
      maxBuffer: MAX_BUFFER,
      encoding: options.encoding ?? "utf8",
      timeout,
      env: { ...sanitizedGitEnv(), ...(options.isolatedConfig ? ISOLATED_CONFIG_ENV : {}) },
    });
  } catch (err) {
    const e = err as {
      stdout?: string;
      stderr?: string;
      code?: number | string | null;
      signal?: string | null;
      killed?: boolean;
      message?: string;
    };
    // A timeout is not git answering. Measured: `promisify(execFile)` reports a killed-by-timeout
    // child as `{ code: null, signal: "SIGTERM", killed: true }` — note `code` is null, not
    // "ETIMEDOUT" as the synchronous family reports. So `e.code ?? 1` would have called it exit 1,
    // which is indistinguishable from git refusing, and `allowFailure` callers would have read
    // "the answer is no" where the truth is "the check could not run" (#859).
    // The deadline first, for every settlement shape (#1082 R3-01, round 5): a settlement at or after
    // the bound -- an exit code, a signal, a spawn failure or a maxBuffer refusal -- is the bound, not
    // git answering. Measured: a real maxBuffer refusal delivered after a shared deadline's `endsAt`
    // read INTERNAL_ERROR while string codes were exempt here. One clock sample decides it.
    const settledLate = late();
    const killedByBound = e.killed === true && e.signal === "SIGTERM" && (e.code ?? null) === null;
    // A child that outlived the signal and then exited is no answer either: its output pipes were
    // destroyed when the bound fired. Inside the bound, a string `code` keeps its own shape below.
    const timedOut = settledLate || killedByBound;
    // Measured on this repository's runtime (Node 22), the three shapes that are *not* git
    // answering:
    //
    //   timeout    { code: null,                                signal: "SIGTERM", killed: true }
    //   maxBuffer  { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", name: "RangeError" }
    //   no binary  { code: "ENOENT" }
    //
    // All three mean the check did not run, and only the first was separated. The other two have
    // a *string* `code`, so `e.code ?? 1` produced the string as an exit code and `allowFailure`
    // handed it to a caller reading `exitCode !== 0` as "git said no" — the collapse #859 exists
    // to remove, one shape narrower than before.
    // A child that produced no exit code did not answer, whatever killed it. `killed` is Node's
    // own flag for "I sent the signal", so it is **false** when launchd, systemd, an OOM kill or a
    // stray `pkill` is what ended the process — measured on Node 22 as
    // `{ code: null, signal: "SIGTERM", killed: false }`. An earlier version of this file tested
    // `killed` and so classified that shape as git answering, then manufactured `exitCode: 1` for
    // it, which is the value `git status --porcelain` uses to say *no*. A merge-gate review
    // reproduced the whole collapse from there.
    const signalled = (e.code ?? null) === null;
    const didNotRun = timedOut || typeof e.code === "string" || signalled;
    const detail = timedOut
      ? killedByBound
        ? `git ${args.join(" ")} exceeded its ${timeout}ms bound and was killed`
        : `git ${args.join(" ")} settled after its ${timeout}ms bound, so its answer is not counted`
      : typeof e.code === "string"
        ? `git ${args.join(" ")} did not run: ${e.code}`
        : signalled
          ? `git ${args.join(" ")} was killed by ${e.signal ?? "an unknown signal"} without answering`
          : `git ${args.join(" ")} failed: ${e.stderr ?? e.message}`;
    if (options.allowFailure && !didNotRun) {
      // Reached only when `e.code` really is a number, so nothing is synthesized here.
      return { stdout: e.stdout ?? "", stderr: e.stderr ?? e.message ?? "", exitCode: e.code as number };
    }
    return fail(timedOut ? ReasonCode.GIT_TIMEOUT : ReasonCode.INTERNAL_ERROR, detail, {
      cwd,
      args,
      // No `exitCode` unless the child produced one. Three shapes, three distinct evidence keys,
      // so a reader can tell "git answered" from "git did not" structurally rather than by the
      // presence of a number this function invented.
      ...(timedOut
        ? { timeoutMs: timeout }
        : typeof e.code === "string"
          ? { failureCode: e.code }
          : signalled
            ? { signal: e.signal ?? null }
            : { exitCode: e.code as number }),
    });
  }
  if (late()) {
    return fail(
      ReasonCode.GIT_TIMEOUT,
      `git ${args.join(" ")} settled after its ${timeout}ms bound, so its answer is not counted`,
      { cwd, args, timeoutMs: timeout },
    );
  }
  return { stdout: settled.stdout, stderr: settled.stderr, exitCode: 0 };
};

/** git needs a predictable environment; the caller's locale/pager must not leak in. */
const sanitizedGitEnv = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: process.env.HOME ?? "",
  LC_ALL: "C",
  GIT_TERMINAL_PROMPT: "0",
  GIT_PAGER: "cat",
  GIT_CONFIG_NOSYSTEM: "1",
});

/**
 * Git reading no configuration but the repository's own: not the operator's ~/.gitconfig or XDG
 * config, and not the global ignore or attributes files that live beside it. This is what the
 * verification sandbox sees (its HOME is an empty scratch directory), and it is what keeps an
 * operator-wide filter, hook path or line-ending rule from running in, or reshaping, a
 * verification checkout ACP materialises. Measured on a real operator machine: the global config
 * carried credential helpers, a required `filter.lfs` process and `core.autocrlf`.
 */
const ISOLATED_CONFIG_ENV: NodeJS.ProcessEnv = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  XDG_CONFIG_HOME: "/dev/null",
};

export const revParse =async (cwd: string, ref: string): Promise<string> =>
  (await git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`])).stdout.trim();

export const tryRevParse = async (
  cwd: string,
  ref: string,
  options: { timeoutMs?: number } = {},
): Promise<string | null> => {
  const out = await git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`], {
    allowFailure: true,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  return out.exitCode === 0 ? out.stdout.trim() : null;
};

/** Exact tree object of a commit — the canonical content identity of a candidate. */
export const treeOf = async (cwd: string, ref: string): Promise<string> =>
  (await git(cwd, ["rev-parse", `${ref}^{tree}`])).stdout.trim();

export const toplevel = async (cwd: string): Promise<string> =>
  (await git(cwd, ["rev-parse", "--show-toplevel"])).stdout.trim();

export const currentBranch = async (cwd: string): Promise<string> =>
  (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();

export const remoteUrl = async (cwd: string, remote = "origin"): Promise<string | null> => {
  const out = await git(cwd, ["remote", "get-url", remote], { allowFailure: true });
  return out.exitCode === 0 ? out.stdout.trim() : null;
};

/** `withoutRepositoryPrograms`, optionally spending a deadline the caller shares. */
const programFreeOptions = async (cwd: string, bound: { deadline?: GitDeadline; readOnly?: boolean }): Promise<string[]> => {
  const listed = await git(cwd, ["config", "--name-only", "--get-regexp", "^filter\\."], {
    allowFailure: true,
    ...bound,
  });
  const drivers = new Set(
    listed.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((key) => key.startsWith("filter.") && key.lastIndexOf(".") > "filter.".length)
      .map((key) => key.slice("filter.".length, key.lastIndexOf("."))),
  );
  return [
    "--no-replace-objects",
    "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null",
    ...[...drivers].flatMap((driver) => [
      "-c", `filter.${driver}.smudge=`,
      "-c", `filter.${driver}.clean=`,
      "-c", `filter.${driver}.process=`,
      "-c", `filter.${driver}.required=false`,
    ]),
  ];
};

/**
 * Options that keep one git invocation from running the programs listed below, and from reading
 * replaced objects (#1082 R1-01). Every git read that prepares or judges a candidate for
 * verification takes them. The claim is exactly this list, each item measured against a real
 * program; it is not a claim that no other git setting can select a program.
 *
 * - `--no-replace-objects`: the objects the candidate commit actually names. A replace ref changes
 *   what a local read returns and nothing else.
 * - Every filter driver the configuration declares (the repository's, and the operator's global
 *   one, which is where git-lfs installs itself), emptied: `smudge`, `clean` and `process`, and
 *   `required=false` so a declared-required driver does not fail the command instead. A candidate's
 *   `.gitattributes` selects a driver by name, and `git status` runs its clean or process program
 *   as the control-plane user, outside any sandbox -- measured, a clean filter that kept the source
 *   looking clean started a writer that rewrote the gate after it had been checked. An emptied
 *   driver is no driver, so git compares and writes raw bytes. The cost: in a repository that
 *   uses LFS, a file whose stat information is stale is compared raw against its pointer and
 *   reads as modified.
 * - `core.fsmonitor=false`: the fsmonitor hook is a program the configuration names.
 * - `core.hooksPath=/dev/null`: `git status` writes the index and so runs `post-index-change`.
 *
 * These reach the repository git is run in and nothing nested in it. Status reads therefore also
 * pass `--ignore-submodules=dirty`: otherwise git runs `git status` inside every populated
 * submodule with that repository's own configuration, and that repository's fsmonitor and hooks
 * run -- measured. Patch reads pass `PATCH_WITHOUT_PROGRAMS` for the same reason.
 */
export const withoutRepositoryPrograms = async (cwd: string): Promise<string[]> => programFreeOptions(cwd, {});

/**
 * Whether the checkout has no tracked change and no untracked, non-ignored file. Read under
 * `withoutRepositoryPrograms`, so neither a candidate-selected filter nor a submodule's own
 * configuration runs anything while it is asked: snapshot freshness asks it of a candidate's source.
 * Dirt inside a populated submodule's own working tree is therefore not counted; a submodule whose
 * checked-out commit differs from the recorded one still is.
 *
 * The answer takes two git processes, configuration discovery and then status, and `timeoutMs`
 * bounds the pair, not each one (#1082 R3-01). The doctor hands this the remainder of its sweep
 * budget; when discovery ran under git's own 120s default instead, a 20ms request with discovery
 * delayed by 350ms answered after about 730ms. One deadline is taken before discovery, each process gets what is left of it,
 * status is not started once it is spent, and a process that settles after it is a timeout. With
 * no `timeoutMs`, the pair shares `git()`'s default bound.
 */
export const isClean = async (
  cwd: string,
  options: { timeoutMs?: number; readOnly?: boolean } = {},
): Promise<boolean> => {
  const deadline = deadlineAfter(cwd, options.timeoutMs);
  const programs = await programFreeOptions(cwd, { deadline, ...(options.readOnly ? { readOnly: true } : {}) });
  const status = await git(cwd, [...programs, "status", "--porcelain", "--ignore-submodules=dirty"], {
    deadline,
    ...(options.readOnly ? { readOnly: true } : {}),
  });
  return status.stdout.trim().length === 0;
};

export const mergeBase = async (cwd: string, a: string, b: string): Promise<string | null> => {
  const out = await git(cwd, ["merge-base", a, b], { allowFailure: true });
  return out.exitCode === 0 ? out.stdout.trim() : null;
};

/**
 * Options every diff of a candidate takes (#1082 R1-01), so the patch is the stored bytes and no
 * program renders it.
 *
 * - `--no-ext-diff`: `diff.external`, or a `diff=<driver>` attribute's `command`, would run.
 * - `--no-textconv`: a `diff=<driver>` attribute the candidate commits selects the textconv program
 *   the repository's configuration names.
 * - `--submodule=short`: a changed gitlink is one `Subproject commit` line. A repository's
 *   `diff.submodule=diff` otherwise makes git diff the populated nested repository's two commits
 *   in a child git that reads the nested repository's own configuration, and neither option above
 *   reaches that child. Measured: the nested repository's textconv and `diff.external` programs
 *   both ran through `diffDigest`, and neither runs with this option. `short` is git's default,
 *   so a repository without that setting digests the same bytes as before.
 */
export const PATCH_WITHOUT_PROGRAMS = ["--no-ext-diff", "--no-textconv", "--submodule=short"] as const;

/**
 * Git's own text/binary decision on content (`buffer_is_binary` in git's xdiff-interface.c): a NUL byte
 * within the first 8000 bytes makes a blob binary. No attribute is consulted; this is what git decides
 * when no `diff` attribute or driver decides for it.
 */
const GIT_BINARY_PROBE_BYTES = 8000;
export const gitReadsAsBinary = (bytes: Buffer): boolean => bytes.subarray(0, GIT_BINARY_PROBE_BYTES).includes(0);

/** One `diff --git` section per file pair; joined, they are the patch byte for byte. */
const patchSections = (patch: string): string[] => patch.split(/(?=^diff --git )/m).filter(Boolean);

const BINARY_BODY = /^GIT binary patch$/m;

/** A section's lines before its content: one file pair's header, the same in its text and binary renderings. */
const sectionHeader = (section: string): string => {
  const body = /^(?:--- |GIT binary patch$)/m.exec(section);
  return body === null ? section : section.slice(0, body.index);
};

/** The two ids an `index <old>..<new>` header line names; a side that does not exist is all zeros. */
const indexIds = (header: string): string[] => /^index ([0-9a-f]+)\.\.([0-9a-f]+)/m.exec(header)?.slice(1) ?? [];

/** The blob ids an `index <old>..<new>` header line names, less the all-zero id of a side that does not exist. */
const headerBlobs = (header: string): string[] => indexIds(header).filter((id) => !/^0+$/.test(id));

/**
 * For a blob git's content check reads as text, the bytes its lines take in a patch that adds it (each
 * line gains its `+`); null for one it reads as binary. A blob larger than `GIT_OUTPUT_MAX_BYTES` is not
 * read: its text could not pass through this wrapper, so it is left as git rendered it.
 */
const textPatchBytes = async (cwd: string, id: string): Promise<number | null> => {
  const size = Number((await git(cwd, ["--no-replace-objects", "cat-file", "-s", id], { allowFailure: true })).stdout.trim());
  if (!Number.isSafeInteger(size) || size > GIT_OUTPUT_MAX_BYTES) return null;
  const bytes = await readBlob(cwd, id);
  if (bytes === null || gitReadsAsBinary(bytes)) return null;
  let lines = 1;
  for (let at = bytes.indexOf(0x0a); at !== -1; at = bytes.indexOf(0x0a, at + 1)) lines += 1;
  return bytes.length + lines;
};

/** The tree with no entries, in the object format of `id`: what a file is diffed from to show it whole. */
const emptyTreeLike = (id: string): string => createHash(id.length === 64 ? "sha256" : "sha1").update("tree 0\0").digest("hex");

/**
 * Review lane-e-fs-r6 P1 (#1232) — the patch with every section git rendered as a binary patch only
 * because of an attribute (`-diff`, `binary`, or a `diff=<driver>` whose configuration says `binary`)
 * rendered again as text: a section is re-rendered when every blob its index line names is text to git's
 * own content check (`gitReadsAsBinary`). The candidate commits its `.gitattributes`, so without this a
 * one-line rule turns a worker's or an imported text file into compressed base85 the reviewer cannot
 * read. A section whose content is binary keeps git's binary patch, and a patch with no text section
 * behind a binary patch is returned unchanged, byte for byte.
 *
 * The text rendering is git's own, with `--text` and the same options, read for exactly those file
 * pairs (`--raw` names their paths): one read with `--no-renames` for the pairs git did not pair, and
 * one per renamed or copied pair over its two paths, so rename detection pairs them as it did in the
 * whole patch. Each replacement has the replaced section's header line for line; a section with no
 * such counterpart refuses the patch rather than leave the text unreadable. The result is still at most
 * `GIT_OUTPUT_MAX_BYTES`, like every patch read through this wrapper.
 *
 * Review lane-e-fs-r7 E5 — a section that pairs a text candidate blob with a binary one (a copy or a
 * rename git detected from binary content, or a binary file the candidate made text) is a binary patch
 * whatever the attributes say, and an every-blob-is-text rule never reaches it. That section is kept as
 * git wrote it, so its binary side stays its binary patch, and the candidate's text follows it whole, as
 * git shows that file added (from the empty tree, `--text`), independent of what git paired it with. A
 * section with no such text refuses the patch, and so does text that would take the patch past
 * `GIT_OUTPUT_MAX_BYTES`. A section whose candidate blob is binary keeps git's binary patch alone: its
 * text side, if any, is base content.
 */
const withTextRenderedAsText = async (cwd: string, base: string, head: string, pathspec: readonly string[], patch: string): Promise<string> => {
  const sections = patchSections(patch);
  const textBlobs = new Set<string>();
  const hidden = new Set<string>();
  /** `<old>..<new>` of each section pairing a binary blob with a text candidate blob, and that text's patch bytes. */
  const besideBinary = new Map<string, number>();
  const checked = new Map<string, number | null>();
  for (const section of sections) {
    if (!BINARY_BODY.test(section)) continue;
    const header = sectionHeader(section);
    const blobs = headerBlobs(header);
    for (const id of blobs) if (!checked.has(id)) checked.set(id, await textPatchBytes(cwd, id));
    if (blobs.length === 0) continue;
    if (blobs.every((id) => checked.get(id) != null)) {
      hidden.add(header);
      for (const id of blobs) textBlobs.add(id);
      continue;
    }
    const [oldId = "", newId = ""] = indexIds(header);
    const text = checked.get(newId);
    if (blobs.length === 2 && text != null) besideBinary.set(`${oldId}..${newId}`, text);
  }
  if (hidden.size === 0 && besideBinary.size === 0) return patch;

  // The file pairs behind those sections, in raw form so each path is exact (NUL-separated, unquoted).
  const raw = (await git(cwd, ["diff", "--raw", "-z", "--no-abbrev", ...PATCH_WITHOUT_PROGRAMS, `${base}..${head}`, ...pathspec])).stdout.split("\0");
  const unpaired: string[] = [];
  const paired: string[][] = [];
  /** For each `besideBinary` pair, the candidate path of each file pair git wrote with it, in git's order. */
  const candidatePaths = new Map<string, string[]>();
  let besideBinaryBytes = 0;
  for (let at = 0; at < raw.length; ) {
    const meta = raw[at] ?? "";
    if (!meta.startsWith(":")) {
      at += 1;
      continue;
    }
    const [, , oldBlob = "", newBlob = "", status = ""] = meta.slice(1).split(" ");
    const count = /^[RC]/.test(status) ? 2 : 1;
    const paths = raw.slice(at + 1, at + 1 + count);
    at += 1 + count;
    const pair = `${oldBlob}..${newBlob}`;
    const text = besideBinary.get(pair);
    const candidatePath = paths.at(-1);
    if (text !== undefined && candidatePath !== undefined) {
      candidatePaths.set(pair, [...(candidatePaths.get(pair) ?? []), candidatePath]);
      besideBinaryBytes += text;
    }
    if (!textBlobs.has(oldBlob) && !textBlobs.has(newBlob)) continue;
    if (count === 2) paired.push(paths);
    else unpaired.push(...paths);
  }
  // Each text shown beside its binary pair adds at least its lines; past the cap it cannot be shown.
  if (Buffer.byteLength(patch) + besideBinaryBytes > GIT_OUTPUT_MAX_BYTES) {
    return fail(ReasonCode.EVIDENCE_MISSING, `the patch with the text git pairs with binary content shown as text exceeds ${GIT_OUTPUT_MAX_BYTES} bytes`, { cwd, base, head });
  }
  const textRead = async (renames: boolean, paths: readonly string[], range: readonly string[] = [`${base}..${head}`]): Promise<string> =>
    (await git(cwd, [
      "diff", "--no-color", ...PATCH_WITHOUT_PROGRAMS, "--full-index", "--binary", "--text", ...(renames ? [] : ["--no-renames"]), ...range,
      "--", ...paths.map((path) => `:(top,literal)${path}`),
    ])).stdout;
  const rendered = new Map<string, string>();
  const outputs: string[] = [];
  if (unpaired.length > 0) outputs.push(await textRead(false, unpaired));
  for (const paths of paired) outputs.push(await textRead(true, paths));
  for (const output of outputs) {
    for (const section of patchSections(output)) if (!BINARY_BODY.test(section)) rendered.set(sectionHeader(section), section);
  }
  /** Each candidate text shown beside its binary pair: the file as git shows it added, one section naming exactly that blob. */
  const wholeText = new Map<string, string[]>();
  for (const [pair, paths] of candidatePaths) {
    const newId = pair.slice(pair.indexOf("..") + 2);
    for (const path of paths) {
      const added = patchSections(await textRead(false, [path], [emptyTreeLike(newId), head]));
      const [section] = added;
      if (added.length !== 1 || section === undefined || BINARY_BODY.test(section) || headerBlobs(sectionHeader(section)).join() !== newId) {
        return fail(ReasonCode.EVIDENCE_MISSING, "a text file git pairs with binary content could not be shown as text, so its content cannot be reviewed", {
          cwd, base, head, path: path.slice(0, 400),
        });
      }
      wholeText.set(pair, [...(wholeText.get(pair) ?? []), section]);
    }
  }

  const shown = sections.map((section) => {
    const header = sectionHeader(section);
    if (!BINARY_BODY.test(section)) return section;
    if (!hidden.has(header)) {
      const pair = indexIds(header).join("..");
      if (!besideBinary.has(pair)) return section;
      const text = wholeText.get(pair)?.shift();
      if (text === undefined) {
        return fail(ReasonCode.EVIDENCE_MISSING, "a text file git pairs with binary content has no text rendering, so its content cannot be reviewed", {
          cwd, base, head, header: header.slice(0, 400),
        });
      }
      return section + text;
    }
    const text = rendered.get(header);
    if (text === undefined) {
      return fail(ReasonCode.EVIDENCE_MISSING, "a text file git renders as a binary patch could not be rendered as text, so its content cannot be reviewed", {
        cwd, base, head, header: header.slice(0, 400),
      });
    }
    return text;
  }).join("");
  if (Buffer.byteLength(shown) > GIT_OUTPUT_MAX_BYTES) {
    return fail(ReasonCode.EVIDENCE_MISSING, `the patch with its text shown as text exceeds ${GIT_OUTPUT_MAX_BYTES} bytes`, { cwd, base, head });
  }
  return shown;
};

/**
 * The exact patch between two commits: the bytes the freeze digests and the blind reviewer reads,
 * so what is reviewed is what was frozen. Text is shown as text whatever the repository's attributes
 * say or whatever binary content git pairs it with (`withTextRenderedAsText`); binary content stays
 * git's binary patch.
 *
 * #1232 — `withheld` names files the candidate snapshot binds by blob and sha256 instead (a task's
 * imported files): each is left out of the patch by an exact, literal, root-relative pathspec, so
 * their bytes are never materialised here. With none, the command and its bytes are as before.
 */
export const diffPatch = async (cwd: string, base: string, head: string, withheld: readonly string[] = []): Promise<string> => {
  const pathspec = withheld.length === 0 ? [] : ["--", ":(top)", ...withheld.map((path) => `:(top,exclude,literal)${path}`)];
  const patch = (await git(cwd, ["diff", "--no-color", ...PATCH_WITHOUT_PROGRAMS, "--full-index", "--binary", `${base}..${head}`, ...pathspec])).stdout;
  return withTextRenderedAsText(cwd, base, head, pathspec, patch);
};

/** Stable digest of the exact patch between two commits, less any `withheld` file (`diffPatch`). */
export const diffDigest = async (cwd: string, base: string, head: string, withheld: readonly string[] = []): Promise<string> =>
  sha256(await diffPatch(cwd, base, head, withheld));

/**
 * #1232 — which of `paths` git itself treats as binary in the patch between two commits: its numstat
 * reports `-` for both counts, read with the same options as `diffPatch`, so the repository's
 * attributes decide exactly as they do there. Every path is a literal, root-relative pathspec.
 */
export const binaryPaths = async (cwd: string, base: string, head: string, paths: readonly string[]): Promise<Set<string>> => {
  if (paths.length === 0) return new Set();
  const listed = await git(cwd, [
    "diff", "--numstat", "-z", "--no-renames", ...PATCH_WITHOUT_PROGRAMS, `${base}..${head}`, "--", ...paths.map((path) => `:(top,literal)${path}`),
  ]);
  const binary = new Set<string>();
  for (const record of listed.stdout.split("\0")) {
    const [added, deleted, path] = record.split("\t");
    if (added === "-" && deleted === "-" && path !== undefined && paths.includes(path)) binary.add(path);
  }
  return binary;
};

/**
 * The exact bytes of one blob, or null. Read as `latin1`, one character per byte, so binary content
 * survives; the object id is re-derived from those bytes, and only when it equals the id git named
 * are they the committed bytes. A blob larger than `GIT_OUTPUT_MAX_BYTES` cannot be read whole here.
 */
export const readBlob = async (cwd: string, id: string): Promise<Buffer | null> => {
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(id)) return null;
  const blob = await git(cwd, ["--no-replace-objects", "cat-file", "blob", id], { allowFailure: true, encoding: "latin1" });
  if (blob.exitCode !== 0) return null;
  const bytes = Buffer.from(blob.stdout, "latin1");
  const format = id.length === 64 ? "sha256" : "sha1";
  return createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex") === id ? bytes : null;
};
/**
 * The paths a candidate changes. `--name-only` renders no patch, so the options that keep a patch
 * read from running programs have nothing to act on here -- measured, a nested repository's
 * `diff.external` and textconv did not run through this read without them. They are passed anyway
 * so the read does not depend on that.
 */
export const changedPaths = async (
  cwd: string,
  base: string,
  head: string,
): Promise<string[]> => {
  const out = await git(cwd, ["diff", "--name-only", ...PATCH_WITHOUT_PROGRAMS, `${base}..${head}`]);
  return out.stdout.split("\n").map((l) => l.trim()).filter(Boolean).sort();
};

export const fileAt = async (cwd: string, ref: string, path: string): Promise<string | null> => {
  const out = await git(cwd, ["show", `${ref}:${path}`], { allowFailure: true });
  return out.exitCode === 0 ? out.stdout : null;
};

export const addWorktree = async (
  cwd: string,
  path: string,
  ref: string,
  authorization?: GuardedGitEffect,
  /** `gitOptions` go before the subcommand: `--no-replace-objects` and `-c` overrides. */
  options: { timeoutMs?: number; gitOptions?: readonly string[] } = {},
): Promise<Decision<void>> => {
  return authorizeGitMutation(
    authorization,
    path,
    WorktreeAction.ADD,
    cwd,
    () => git(cwd, [...(options.gitOptions ?? []), "-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", path, ref], {
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    }),
  );
};

export const removeWorktree = async (
  cwd: string,
  path: string,
  authorization?: GuardedGitEffect,
  options: { timeoutMs?: number } = {},
): Promise<Decision<void>> => {
  return authorizeGitMutation(
    authorization,
    path,
    WorktreeAction.REMOVE,
    cwd,
    () => git(cwd, ["worktree", "remove", "--force", path], {
      allowFailure: true,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    }),
  );
};

/**
 * Which worktrees git knows about, or a refusal.
 *
 * This used to answer `[]` for a nonzero exit, and an empty list is not "git has no worktrees" --
 * it is "nothing was read". Every reader here decides something about the filesystem from the
 * answer, and four of the five read absence as a fact:
 *
 *   verify/worktree.ts:65   create()   -- an id already in use looks free, so the CONFLICT guard
 *                                        passes and two runs can claim one path
 *   verify/worktree.ts:133  destroy()  -- the `remaining` check certifies ISOLATION_LOST did not
 *                                        happen, having observed nothing. This was reproduced by
 *                                        a merge-gate review on a repository with two real
 *                                        worktrees: exit 128, `fatal: detected dubious ownership`,
 *                                        listing `[]`, removal "verified"
 *   verify/worktree.ts:181  orphans()  -- reports a clean root, which the doctor prints as a
 *                                        finding's absence
 *   verify/worktree.ts:111  the post-add cleanup -- skips removing a tree whose integrity check
 *                                        just failed, which is the one thing that block exists
 *                                        to prevent. That site therefore treats a refusal as
 *                                        "presence unknown" and removes anyway
 *
 * `worktree list --porcelain` exits 0 in any work tree, listing at least the main one, so a
 * nonzero exit is never the shape of an empty repository. The #869 time bound already made the
 * signal, timeout and `ENOENT` shapes throw past `allowFailure`; a genuine nonzero exit -- 128 for
 * every git fatal -- was the one that still arrived here as data.
 */
export const listWorktrees = async (cwd: string): Promise<Array<{ path: string; head: string }>> => {
  const out = await git(cwd, ["worktree", "list", "--porcelain"], { allowFailure: true });
  if (out.exitCode !== 0) {
    // No stderr in evidence: it lands in audit rows, and git's message can carry a path the
    // caller never supplied. The exit code is what distinguishes this from an empty listing.
    fail(ReasonCode.INTERNAL_ERROR, "the git worktree listing did not complete, so which worktrees exist is unknown", {
      cwd,
      exitCode: out.exitCode,
      probe: "worktree list --porcelain",
    });
  }
  const entries: Array<{ path: string; head: string }> = [];
  let path = "";
  for (const line of out.stdout.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice(9).trim();
    else if (line.startsWith("HEAD ")) entries.push({ path, head: line.slice(5).trim() });
  }
  return entries;
};

export const pruneWorktrees = async (
  cwd: string,
  authorization?: GuardedGitEffect,
  options: { timeoutMs?: number } = {},
): Promise<Decision<void>> => {
  return authorizeGitMutation(
    authorization,
    cwd,
    WorktreeAction.PRUNE,
    cwd,
    () => git(cwd, ["worktree", "prune"], {
      allowFailure: true,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    }),
  );
};
