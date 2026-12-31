import { execFile, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

import { withoutCredentials } from "../../core/daemon-credentials.ts";
import { projectPath } from "../project-path.ts";

/**
 * Git for a review: the commits it needs in the repository's checkout, the pull request's diff and patch id, and the
 * temporary worktrees it works in. A worktree's path is derived from the directory of the work it serves, so a review that
 * resumes after a crash finds its worktree again by name; one whose work finished or was deleted is removed by `sweep`.
 */

export class GitError extends Error {}

/** No hooks, no pager, no user diff settings: the same bytes for the same change on any day. */
const PLAIN = [
  "-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false",
  "-c", "diff.relative=false", "-c", "color.ui=false",
];

/** The daemon's environment without its credentials and what would point git or a child at another repository or at ACP's live state. */
export const cleanEnv = (extra: Record<string, string> = {}): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(withoutCredentials(process.env))) {
    if (value === undefined || name.startsWith("GIT_") || name.startsWith("ACP_")) continue;
    env[name] = value;
  }
  return { ...env, PATH: projectPath(), ...extra };
};

/** A git that talks to a remote may hang on the network; a local one on a huge repository. Neither holds a review forever. */
const NETWORK_MS = 2 * 60_000;
const LOCAL_MS = 10 * 60_000;
const limitOf = (args: readonly string[]): number => (args[0] === "fetch" ? NETWORK_MS : LOCAL_MS);

export const git = (cwd: string, args: string[], input?: string): string => {
  const result = spawnSync("git", [...PLAIN, ...args], {
    cwd, env: cleanEnv({ GIT_TERMINAL_PROMPT: "0" }), input, encoding: "utf8", maxBuffer: 512 * 1024 * 1024,
    // SIGTERM lets git remove its lock files.
    timeout: limitOf(args), killSignal: "SIGTERM",
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
    throw new GitError(`git ${args[0]} gave no answer within ${limitOf(args) / 1000} s`);
  }
  if (result.error) throw new GitError(`git ${args[0]} could not start: ${result.error.message}`);
  if (result.status !== 0) throw new GitError(`git ${args.join(" ")}: ${(result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ")}`);
  return result.stdout;
};

const tryGit = (cwd: string, args: string[]): string | null => {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
};

export const hasCommit = (checkout: string, rev: string): boolean => tryGit(checkout, ["cat-file", "-e", `${rev}^{commit}`]) !== null;

/** A file as the commit `rev` has it; null when it has none there. */
export const fileAt = (checkout: string, rev: string, path: string): string | null =>
  tryGit(checkout, ["ls-tree", "--name-only", rev, "--", path])?.trim() ? tryGit(checkout, ["show", `${rev}:${path}`]) : null;

/** The head commit in the checkout, fetched from `origin` (by itself, then as the pull request's head) when it is not there. */
export const ensureHead = (checkout: string, head: string, pr: number): void => {
  if (hasCommit(checkout, head)) return;
  tryGit(checkout, ["fetch", "--quiet", "--no-tags", "origin", head]);
  if (!hasCommit(checkout, head)) tryGit(checkout, ["fetch", "--quiet", "--no-tags", "origin", `refs/pull/${pr}/head`]);
  if (!hasCommit(checkout, head)) throw new GitError(`the head ${head} is not in ${checkout} and could not be fetched from origin`);
};

/** The base as a commit: a commit id as it is (fetched when missing), a branch name as `origin` has it now. */
export const resolveBase = (checkout: string, base: string): string => {
  if (/^[0-9a-f]{40}$/i.test(base)) {
    if (!hasCommit(checkout, base)) tryGit(checkout, ["fetch", "--quiet", "--no-tags", "origin", base]);
    if (!hasCommit(checkout, base)) throw new GitError(`the base ${base} is not in ${checkout} and could not be fetched from origin`);
    return base.toLowerCase();
  }
  const branch = base.replace(/^refs\/heads\//, "").replace(/^origin\//, "");
  tryGit(checkout, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  for (const rev of [`refs/remotes/origin/${branch}`, base]) {
    const sha = tryGit(checkout, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
    if (sha) return sha.trim();
  }
  throw new GitError(`the base ${base} names no commit in ${checkout}`);
};

export const mergeBase = (checkout: string, base: string, head: string): string => {
  const found = tryGit(checkout, ["merge-base", base, head]);
  if (!found) throw new GitError(`${base.slice(0, 12)} and ${head.slice(0, 12)} have no merge base`);
  return found.trim();
};

export const diff = (checkout: string, from: string, to: string, paths: readonly string[] = []): string =>
  git(checkout, ["diff", "--no-ext-diff", "--no-textconv", "--binary", from, to, ...(paths.length > 0 ? ["--", ...paths] : [])]);

export const changedPaths = (checkout: string, from: string, to: string): string[] =>
  git(checkout, ["diff", "--no-ext-diff", "--name-only", "--no-renames", from, to]).split("\n").filter((path) => path.length > 0);

/** `git patch-id --stable` of the change from the merge base to the head; "" for an empty change. */
export const patchId = (checkout: string, from: string, to: string): string => {
  const patch = diff(checkout, from, to);
  if (patch.length === 0) return "";
  return git(checkout, ["patch-id", "--stable"], patch).split(" ")[0]?.trim() ?? "";
};

// --- worktrees --------------------------------------------------------------------------------------------------------

const PREFIX = "acp-review-";
const root = (): string => join(realpathSync(tmpdir()), "acp-review");

const hashOf = (workDir: string): string => createHash("sha256").update(workDir).digest("hex").slice(0, 16);

/** The one name `freshWorktree` gives a worktree: the prefix, 16 hex of its work's hash, "-", 8 hex of this attempt. */
const MADE_NAME = /^acp-review-([0-9a-f]{16})-[0-9a-f]{8}$/;

/**
 * Whether `path` is a worktree this module made: a name of the exact form, and a real path (its parent's while the folder
 * is gone) directly in `root()`. Only such a path is ever removed; whatever else a note or git names is left alone.
 */
const madeHere = (path: string): boolean => {
  if (!MADE_NAME.test(basename(path))) return false;
  try {
    const base = root();
    if (dirname(resolve(path)) !== base) return false;
    try {
      if (realpathSync(base) !== base) return false;
    } catch {
      // The temporary folder was emptied: nothing is on disk there, and only git's registration is taken away.
      try {
        lstatSync(base);
        return false;
      } catch {
        return true;
      }
    }
    try {
      return realpathSync(path) === resolve(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
      // Gone, and not a link to something gone.
      try {
        lstatSync(path);
        return false;
      } catch {
        return true;
      }
    }
  } catch {
    return false;
  }
};

const noteOf = (path: string): string | null => {
  try {
    return readFileSync(`${path}.owner`, "utf8");
  } catch {
    return null;
  }
};

/** Written whole: a reader sees the old content or the new, never half. */
const writeWhole = (path: string, content: string): void => {
  writeFileSync(`${path}.${process.pid}.tmp`, content);
  renameSync(`${path}.${process.pid}.tmp`, path);
};

/**
 * The worktree of the work in `workDir`: the one its last attempt made, or, before any attempt, a path no worktree is ever
 * made at (it is no `MADE_NAME`), so that nothing takes it for one.
 */
export const worktreeOf = (workDir: string): string => {
  try {
    const path = readFileSync(join(workDir, "worktree"), "utf8");
    if (path) return path;
  } catch {
    // no attempt yet
  }
  return join(root(), `${PREFIX}${hashOf(workDir)}.none`);
};

/** Every review worktree by its owner note: `[worktree, the work it serves]`. */
const notes = (): [string, string][] => {
  let names: string[] = [];
  try {
    names = readdirSync(root());
  } catch {
    return [];
  }
  return names.filter((name) => name.startsWith(PREFIX) && name.endsWith(".owner")).flatMap((name): [string, string][] => {
    try {
      return [[join(root(), name.slice(0, -".owner".length)), readFileSync(join(root(), name), "utf8")]];
    } catch {
      return [];
    }
  });
};

/**
 * A worktree at `commit` made afresh for the work in `workDir`, at a path of this attempt alone: a `git worktree add` that
 * a killed attempt left running writes into its own path, never into this one. The worktrees of earlier attempts go first.
 */
export const freshWorktree = (checkout: string, workDir: string, commit: string): string => {
  dropWorktrees(checkout, workDir);
  mkdirSync(root(), { recursive: true });
  // Made only where it can be removed again (`madeHere`).
  if (realpathSync(root()) !== root()) throw new GitError(`${root()} is not a folder at its own place (a link?): no review worktree is made there`);
  // The work's directory before its note, and the note whole: another review's sweep then never reads a note that names
  // no work, or half a note, and takes the worktree away while its work goes on.
  mkdirSync(workDir, { recursive: true });
  const path = join(root(), `${PREFIX}${hashOf(workDir)}-${randomBytes(4).toString("hex")}`);
  writeWhole(`${path}.owner`, workDir);
  writeWhole(join(workDir, "worktree"), path);
  git(checkout, ["worktree", "add", "--detach", "--force", path, commit]);
  return path;
};

export const removeWorktree = (checkout: string, path: string): void => {
  if (!madeHere(path) || resolve(path) === resolve(checkout)) return;
  tryGit(checkout, ["worktree", "remove", "--force", "--force", path]);
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // something still writes there; once its note is gone, `sweep` takes what is left
  }
  // With the folder gone, a second remove drops this one registration, also the locked one a `git worktree add` killed
  // before it wrote the folder's `.git` leaves. Never `git worktree prune`: it drops every registration whose folder is
  // away at that moment, a person's included.
  tryGit(checkout, ["worktree", "remove", "--force", "--force", path]);
  rmSync(`${path}.owner`, { force: true });
};

/** Removes every worktree made for the work in `workDir`: its current one and what killed attempts left. */
export const dropWorktrees = (checkout: string, workDir: string): void => {
  const paths = new Set([worktreeOf(workDir), ...notes().filter(([, owner]) => owner === workDir).map(([path]) => path)]);
  // Never one another work noted.
  for (const path of paths) if ((noteOf(path) ?? workDir) === workDir) removeWorktree(checkout, path);
};

/** Marks the work in `workDir` finished and removes its worktrees; a crash in between leaves them for `sweep`. */
export const finishWork = (checkout: string, workDir: string): void => {
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, "finished"), "");
  dropWorktrees(checkout, workDir);
};

/**
 * Removes every worktree git lists that this module made for a work in `work` (each one that ever had a worktree holds a
 * `worktree` file), unless another work's note names it: for a review that has ended, when all of its work is over. What
 * a killed attempt's git wrote after its note was gone, or late, goes with it.
 */
export const dropNamed = (checkout: string, work: string): void => {
  const hashes = new Set<string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else if (entry.name === "worktree") hashes.add(hashOf(dir));
    }
  };
  walk(work);
  const ours = (owner: string | null): boolean => owner === null || owner === work || owner.startsWith(`${work}${sep}`);
  const porcelain = tryGit(checkout, ["worktree", "list", "--porcelain"]);
  for (const path of porcelain === null ? [] : listed(porcelain)) {
    const hash = MADE_NAME.exec(basename(path))?.[1];
    if (hash !== undefined && hashes.has(hash) && ours(noteOf(path))) removeWorktree(checkout, path);
  }
};

/** A review worktree whose work finished or no longer exists: what a crash left behind. */
const leftOver = (path: string): boolean => {
  if (!madeHere(path)) return false;
  const owner = noteOf(path);
  return owner === null || !existsSync(owner) || existsSync(join(owner, "finished"));
};

const listed = (porcelain: string): string[] =>
  porcelain.split("\n").filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length));

/**
 * Removes the review worktrees of this checkout whose work finished or no longer exists. A worktree whose work is not
 * finished stays for the review that resumes it.
 */
export const sweep = (checkout: string): void => {
  const porcelain = tryGit(checkout, ["worktree", "list", "--porcelain"]);
  if (porcelain === null) return;
  for (const path of listed(porcelain)) if (leftOver(path)) removeWorktree(checkout, path);
  for (const path of strays()) rmSync(path, { recursive: true, force: true });
};

/**
 * What a crash left in the worktrees' folder: notes whose worktree is gone and whose work is over, and worktree folders
 * with no note. A note is written before its worktree and removed after it, so a folder without one is no live worktree.
 */
const strays = (): string[] => {
  let names: string[] = [];
  try {
    names = readdirSync(root());
  } catch {
    return [];
  }
  const noted = new Set(notes().map(([path]) => path));
  const notes_ = [...noted].filter((path) => !existsSync(path) && leftOver(path)).map((path) => `${path}.owner`);
  const folders = names.filter((name) => MADE_NAME.test(name)).map((name) => join(root(), name))
    .filter((path) => !noted.has(path) && madeHere(path));
  return [...notes_, ...folders];
};

const gitAsync = (cwd: string, args: string[]): Promise<string | null> =>
  new Promise((resolve) => {
    execFile("git", [...PLAIN, ...args], {
      cwd, env: cleanEnv({ GIT_TERMINAL_PROMPT: "0" }), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: limitOf(args), killSignal: "SIGTERM",
    }, (error, stdout) => resolve(error ? null : stdout));
  });

/** `sweep` for the daemon: the same, without holding its event loop. */
export const sweepAsync = async (checkout: string): Promise<void> => {
  const porcelain = await gitAsync(checkout, ["worktree", "list", "--porcelain"]);
  if (porcelain === null) return;
  for (const path of listed(porcelain)) {
    if (!leftOver(path)) continue;
    await gitAsync(checkout, ["worktree", "remove", "--force", "--force", path]);
    await rm(path, { recursive: true, force: true });
    // This registration only, never `prune` (`removeWorktree`).
    await gitAsync(checkout, ["worktree", "remove", "--force", "--force", path]);
    await rm(`${path}.owner`, { force: true });
  }
  for (const path of strays()) await rm(path, { recursive: true, force: true });
};
