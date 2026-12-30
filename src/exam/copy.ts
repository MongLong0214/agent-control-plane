import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { cleanEnv, ExamError, git, READ_ONLY_GIT, runJob, tail, tryGit } from "./proc.ts";

/**
 * The closed copies an exam works in (ADR-0014): the tree of one commit without its history, one commit of its own, no
 * remote, no tags, in a folder whose name says nothing, with the project's setup done. The model works in one; the grader
 * runs in another, with the model's changes to files that are not tests.
 */

const AUTHOR = { GIT_AUTHOR_NAME: "owner", GIT_AUTHOR_EMAIL: "owner@localhost", GIT_COMMITTER_NAME: "owner", GIT_COMMITTER_EMAIL: "owner@localhost" };

export interface Copy {
  /** The folder around the copy: `bin`, `cfg` and `tmp` for the model's surroundings, and the repository itself. */
  root: string;
  dir: string;
  /** The copy's own commit for the start state. */
  head: string;
}

/**
 * A new folder named by chance. A model works below `/tmp` (`forModel`), because Claude Code keeps its sandbox's temporary
 * files below the folder it is given only while that path is short (44 bytes) and falls back to a shared one otherwise.
 * Everything else (the grader's copies) lies in the per-user temporary folder, which a model's sandbox cannot read.
 */
export const newRoot = (forModel = false): string => {
  const parent = forModel && existsSync("/tmp") ? "/tmp" : tmpdir();
  const root = join(realpathSync(parent), randomBytes(5).toString("hex"));
  mkdirSync(root, { recursive: true });
  return root;
};

const extract = (checkout: string, commit: string, dir: string): void => {
  const result = spawnSync("/bin/sh", ["-c", 'git -C "$1" archive --format=tar "$2" | tar -x -C "$3"', "sh", checkout, commit, dir], {
    env: cleanEnv(READ_ONLY_GIT), encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) throw new ExamError(`the tree of ${commit.slice(0, 12)} could not be read from ${checkout}: ${result.stderr.trim().slice(-300)}`);
};

/** The objects of `commits` (each commit, its tree and files) a checkout lacks, as a partial clone does; none is fetched. */
export const missingObjects = (checkout: string, commits: readonly string[]): string[] =>
  git(checkout, ["rev-list", "--objects", "--no-walk", "--missing=print", ...commits]).split("\n").filter((line) => line.startsWith("?")).map((line) => line.slice(1));

const commitAll = (dir: string, message: string, date: string): string => {
  // An index from the tree before would trust its sizes and times: a file `git archive` wrote with the same size and the
  // same commit second looks unchanged, and the second commit would repeat the first. Built afresh, every file is read.
  // Every file here came from the commit's tree, so one its .gitignore matches is added too.
  rmSync(join(dir, ".git", "index"), { force: true });
  git(dir, ["add", "-A", "--force"]);
  git(dir, ["commit", "-q", "--allow-empty", "--no-verify", "-m", message], { env: { ...AUTHOR, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  return git(dir, ["rev-parse", "HEAD"]).trim();
};

/** Removes everything but `.git`, so that the next tree replaces the last one whole. */
const empty = (dir: string): void => {
  for (const name of readdirSync(dir)) if (name !== ".git") rmSync(join(dir, name), { recursive: true, force: true });
};

export interface CopyRequest {
  checkout: string;
  /** The repository's name, the copy's folder name. */
  name: string;
  /** The state the copy shows. */
  commit: string;
  /** For a review: the state before the change, as the copy's first commit, with `commit` as its second. */
  base?: string;
  /** Files written into the tree before the first commit and kept in every one: path in the repository and content. */
  extra?: { path: string; content: string }[];
  root?: string;
}

/** A closed copy of `commit` (and, for a review, `base` before it). No setup: `runSetup` does it. */
export const closedCopy = (request: CopyRequest): Copy => {
  const root = request.root ?? newRoot();
  const dir = join(root, request.name);
  mkdirSync(dir, { recursive: true });
  const date = git(request.checkout, ["log", "-1", "--format=%cI", request.commit]).trim();
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "owner"]);
  git(dir, ["config", "user.email", "owner@localhost"]);
  const writeExtra = (): void => {
    for (const file of request.extra ?? []) {
      mkdirSync(dirname(join(dir, file.path)), { recursive: true });
      writeFileSync(join(dir, file.path), file.content);
    }
  };
  if (request.base !== undefined) {
    extract(request.checkout, request.base, dir);
    writeExtra();
    commitAll(dir, "initial", git(request.checkout, ["log", "-1", "--format=%cI", request.base]).trim());
    empty(dir);
  }
  extract(request.checkout, request.commit, dir);
  writeExtra();
  const head = commitAll(dir, request.base === undefined ? "initial" : "update", date);
  return { root, dir, head };
};

/** The project's setup in a copy, before anyone works in it; the reason when it fails, else null. */
export const runSetup = async (copy: Copy, setup: string | null, jobDir: string, minutes = 30, env = cleanEnv({ CI: "1" })): Promise<string | null> => {
  if (setup === null) return null;
  const end = await runJob(jobDir, { argv: ["/bin/sh", "-c", setup], cwd: copy.dir, env, limitMs: minutes * 60_000 });
  if (end === "lost") return `the setup \`${setup}\` stopped without an end`;
  if (end.timedOut) return `the setup \`${setup}\` ran out of time after ${minutes} minutes`;
  if (end.code !== 0) return `the setup \`${setup}\` ended with exit ${end.code}: ${tail(join(jobDir, "err"), 600).trim() || tail(join(jobDir, "out"), 600).trim()}`;
  return null;
};

export const removeCopy = (copy: { root: string }): void => rmSync(copy.root, { recursive: true, force: true });

/** A test, or a file tests read: what the model's changes may not touch for the grader. */
export const isTestPath = (path: string, graderPaths: readonly string[]): boolean =>
  graderPaths.includes(path) ||
  /(^|\/)(tests?|__tests__|spec|specs|fixtures)\//.test(path) ||
  /\.(test|spec)\.[cm]?[jt]sx?$/.test(path) ||
  /(^|\/)test_[^/]+\.py$|_test\.(py|go)$/.test(path);

/** The model's changes in the work copy since its start, without tests, as a binary patch. Nothing changes in `work`'s files. */
export const changesWithoutTests = (work: Copy, graderPaths: readonly string[]): { patch: string; paths: string[]; dropped: string[] } => {
  // Read every file again: an edit of the same size in the second the copy was made would pass for unchanged. The index is
  // the start's tree without its file times, so a tracked file the model's .gitignore now matches stays tracked.
  rmSync(join(work.dir, ".git", "index"), { force: true });
  git(work.dir, ["read-tree", work.head]);
  git(work.dir, ["add", "-A"]);
  const all = git(work.dir, ["diff", "--cached", "--name-only", "--no-renames", work.head]).split("\n").filter((path) => path.length > 0);
  const paths = all.filter((path) => !isTestPath(path, graderPaths));
  const dropped = all.filter((path) => isTestPath(path, graderPaths));
  const patch = paths.length === 0 ? "" : git(work.dir, ["diff", "--cached", "--binary", "--no-renames", work.head, "--", ...paths]);
  return { patch, paths, dropped };
};

/** Applies a patch to a copy at its start; the reason when it does not apply, else null. */
export const applyPatch = (copy: Copy, patch: string): string | null => {
  if (patch === "") return null;
  try {
    git(copy.dir, ["apply", "--binary", "--whitespace=nowarn", "-"], { input: patch });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

/** Puts the grader's files at their paths, over whatever is there. */
export const placeFiles = (copy: Copy, files: { path: string; source: string }[]): void => {
  for (const file of files) {
    mkdirSync(dirname(join(copy.dir, file.path)), { recursive: true });
    copyFileSync(file.source, join(copy.dir, file.path));
  }
};

export interface GradeEnd {
  passed: boolean;
  /** No verdict: the setup or the command could not run as the project runs it. */
  broken: string | null;
  tail: string;
  seconds: number;
}

/** Runs a grading command in a copy, after its setup. */
export const runGrader = async (copy: Copy, setup: string | null, command: string, minutes: number, jobDir: string): Promise<GradeEnd> => {
  const started = Date.now();
  const setupProblem = await runSetup(copy, setup, join(jobDir, "setup"));
  if (setupProblem !== null) return { passed: false, broken: setupProblem, tail: "", seconds: Math.round((Date.now() - started) / 1000) };
  const end = await runJob(join(jobDir, "grade"), { argv: ["/bin/sh", "-c", command], cwd: copy.dir, env: cleanEnv({ CI: "1" }), limitMs: minutes * 60_000 });
  const seconds = Math.round((Date.now() - started) / 1000);
  const out = `${tail(join(jobDir, "grade", "out"), 3_000)}${tail(join(jobDir, "grade", "err"), 1_000)}`;
  if (end === "lost") return { passed: false, broken: "the grader stopped without an end", tail: out, seconds };
  if (end.timedOut) return { passed: false, broken: null, tail: `ran out of time after ${minutes} minutes\n${out}`, seconds };
  if (end.code === 126 || end.code === 127) return { passed: false, broken: `the grading command is missing or cannot run (exit ${end.code})`, tail: out, seconds };
  return { passed: end.code === 0, broken: null, tail: out, seconds };
};

/** The local checkout of `owner/name`: the one the cases lie in when it is that repository, else one ACP registered. */
export const findCheckout = (repository: string, casesDir: string, registered: (name: string) => string | null): string | null => {
  const matches = (dir: string): boolean => {
    const url = tryGit(dir, ["remote", "get-url", "origin"]);
    return url !== null && url.trim().replace(/\.git$/, "").toLowerCase().endsWith(`/${repository.toLowerCase()}`)
      || url !== null && url.trim().replace(/\.git$/, "").toLowerCase().endsWith(`:${repository.toLowerCase()}`);
  };
  const own = existsSync(casesDir) ? tryGit(casesDir, ["rev-parse", "--show-toplevel"])?.trim() ?? null : null;
  if (own && matches(own)) return own;
  const other = registered(repository);
  return other !== null && existsSync(other) ? other : null;
};
