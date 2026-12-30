import { spawn } from "node:child_process";
import { appendFile, lstat, readdir, readFile, realpath, statfs } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";

import { z } from "zod";

import { allow, deny, type Decision } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { Db } from "../db/database.ts";
import type { WorkLedger } from "../flow/ledger.ts";

/**
 * The daemon's disk clean-up (docs/prd/FLOW_ENGINE_PRD.md §9.4). It removes only what can certainly be made again, inside
 * the registered repositories: rebuilt folders and finished worktrees, and the paths a project names under `clean:` in
 * `.agent-control-plane/work.yaml`. Whatever it cannot read or confirm is skipped with the reason and the run goes on.
 * Every command is a child process, one at a time, at low priority; each removal is a line of `<stateDir>/disk-clean.jsonl`.
 */

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface DiskPorts {
  run(command: string, args: readonly string[], cwd?: string): Promise<RunResult>;
  /** lstat: a symbolic link is `link`, never what it points at; null for nothing there or nothing readable. */
  stat(path: string): Promise<"dir" | "file" | "link" | "other" | null>;
  realpath(path: string): Promise<string | null>;
  list(dir: string): Promise<string[] | null>;
  read(path: string): Promise<string | null>;
  remove(path: string): Promise<RunResult>;
  free(path: string): Promise<{ free: number; total: number } | null>;
  log(line: string): Promise<void>;
  now(): number;
}

export interface Removal {
  path: string;
  kind: "folder" | "clean" | "worktree";
  bytes: number | null;
  /** The checkout whose git removes a worktree. */
  checkout: string;
  /** The worktree, or the checkout, the path is in. */
  root: string;
}

export interface Skip {
  path: string;
  reason: string;
}

export interface Free {
  path: string;
  free: number;
  total: number;
  ratio: number;
}

export interface DiskPlan {
  free: Free | null;
  removals: Removal[];
  skips: Skip[];
}

export interface DiskOutcome extends DiskPlan {
  removed: Removal[];
  /** The items added for a project's CTO when too little is still free, `w<id>`. */
  asked: string[];
}

export const LOW_FREE = 0.1;
const HOUR = 60 * 60 * 1000;
const QUIET_MS = 12 * HOUR;
const LIVE_SESSIONS = "('STARTING','READY','DRAINING')";
const ORIGIN = "disk-clean:";

const LOCKS = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];
const PYTHON_LOCKS = ["uv.lock", "poetry.lock", "Pipfile.lock", "requirements.txt"];
/** What in a `dist` is a product rather than a build: installers, archives and media. */
const PRODUCTS = [
  "dmg", "pkg", "ipa", "apk", "aab", "msi", "exe", "appimage", "deb", "rpm",
  "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar",
  "mp4", "mov", "m4v", "mkv", "webm", "avi", "wav", "mp3", "m4a", "aac", "flac", "ogg", "aif", "aiff",
];
const UNKNOWN = "not known to be rebuildable";
const ASK_BYTES = 1024 * 1024 * 1024;

const pulls = z.array(z.object({ number: z.number().int(), state: z.enum(["OPEN", "CLOSED", "MERGED"]), headRefOid: z.string() }));
type Pulls = z.infer<typeof pulls>;

interface Tree {
  path: string;
  branch: string | null;
  locked: boolean;
}

interface Status {
  changed: string[];
  untracked: string[];
  ignored: string[];
  /** Tracked files git status was told not to look at, on disk. */
  hidden: string[];
}

interface Repo {
  repository_id: string;
  identity: string;
  checkout_path: string;
  project_id: string | null;
}

const firstLine = (result: RunResult): string => (result.stderr.trim() || result.stdout.trim() || `exit ${String(result.code)}`).split("\n")[0]!;

const inside = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

const parseWorktrees = (out: string): Tree[] => {
  const trees: Tree[] = [];
  for (const line of out.split("\0")) {
    if (line.startsWith("worktree ")) trees.push({ path: line.slice("worktree ".length), branch: null, locked: false });
    const tree = trees.at(-1);
    if (!tree) continue;
    if (line.startsWith("branch ")) tree.branch = line.slice("branch ".length).replace(/^refs\/heads\//u, "");
    else if (line === "locked" || line.startsWith("locked ")) tree.locked = true;
  }
  return trees;
};

const parseStatus = (out: string): Status => {
  const status: Status = { changed: [], untracked: [], ignored: [], hidden: [] };
  const tokens = out.split("\0");
  for (let at = 0; at < tokens.length; at += 1) {
    const token = tokens[at]!;
    if (token.length < 4) continue;
    const code = token.slice(0, 2);
    const path = token.slice(3);
    if (code === "??") status.untracked.push(path);
    else if (code === "!!") status.ignored.push(path);
    else {
      status.changed.push(path);
      if (code[0] === "R" || code[0] === "C") at += 1;
    }
  }
  return status;
};

const size = (bytes: number | null): string => {
  if (bytes === null) return "?";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
};

export class DiskClean {
  readonly #db: Pick<Db, "all" | "get">;
  readonly #ports: DiskPorts;
  readonly #clean: (checkout: string) => readonly string[];
  readonly #gh: string | null;
  readonly #ledger: Pick<WorkLedger, "add"> | null;
  readonly #onProblem: (problem: string) => void;
  #queue: Promise<unknown> = Promise.resolve();
  #stopped = false;

  constructor({ db, ports, clean = () => [], gh = null, ledger = null, onProblem = (problem) => process.stderr.write(`disk: ${problem}\n`) }: {
    db: Pick<Db, "all" | "get">;
    ports: DiskPorts;
    /** The `clean:` paths of a checkout's project settings. */
    clean?: (checkout: string) => readonly string[];
    gh?: string | null;
    ledger?: Pick<WorkLedger, "add"> | null;
    onProblem?: (problem: string) => void;
  }) {
    this.#db = db;
    this.#ports = ports;
    this.#clean = clean;
    this.#gh = gh;
    this.#ledger = ledger;
    this.#onProblem = onProblem;
  }

  /** `disk.show` and `disk.clean` from `agentcpd.work.sock`. */
  async handle(method: unknown, params: unknown): Promise<Decision<unknown>> {
    if (method !== "disk.show" && method !== "disk.clean") return deny(ReasonCode.INVALID_ARGUMENT, `unknown disk method ${String(method)}; one of disk.show, disk.clean`);
    if (params != null && (typeof params !== "object" || Object.keys(params).length > 0)) return deny(ReasonCode.INVALID_ARGUMENT, `${method} takes no parameters`);
    try {
      return allow(ReasonCode.OK, method === "disk.show" ? await this.show() : await this.clean());
    } catch (error) {
      return deny(ReasonCode.INTERNAL_ERROR, `${method} failed`, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** What a run now would remove, and what it would skip and why. Removes nothing. */
  show(): Promise<DiskPlan> {
    return this.#serial(async () => this.#checked(await this.#plan()));
  }

  clean(): Promise<DiskOutcome> {
    return this.#serial(async () => {
      const plan = await this.#plan();
      const skips = [...plan.skips];
      const removed: Removal[] = [];
      const kept = new Set<string>();
      for (const removal of plan.removals) {
        // A run is long: the last look at the worktree and the read of open files come right before each removal.
        const why = this.#stopped ? "the daemon is stopping"
          : (removal.kind === "worktree" ? await this.#worktreeStays(removal, kept) : null) ?? (await this.#busy(removal.path));
        if (why !== null) {
          kept.add(removal.path);
          skips.push({ path: removal.path, reason: why });
          continue;
        }
        const bytes = removal.kind === "worktree" ? await this.#du(removal.path) : removal.bytes;
        const result = removal.kind === "worktree"
          ? await this.#ports.run("git", ["worktree", "remove", removal.path], removal.checkout)
          : await this.#ports.remove(removal.path);
        if (result.code !== 0 || (await this.#ports.stat(removal.path)) !== null) {
          kept.add(removal.path);
          skips.push({ path: removal.path, reason: `the removal failed: ${firstLine(result)}` });
          continue;
        }
        removed.push({ ...removal, bytes });
        await this.#ports.log(JSON.stringify({ path: removal.path, bytes, at: new Date(this.#ports.now()).toISOString() }));
      }
      const free = await this.free();
      const asked = free !== null && free.ratio < LOW_FREE ? await this.#askCtos(free, skips) : [];
      return { free, removals: plan.removals, skips, removed, asked };
    });
  }

  /** The least free of the filesystems the registered checkouts are on. */
  async free(): Promise<Free | null> {
    let least: Free | null = null;
    for (const repo of this.#repos()) {
      const space = await this.#ports.free(repo.checkout_path);
      if (space === null || space.total <= 0) continue;
      const ratio = space.free / space.total;
      if (least === null || ratio < least.ratio) least = { path: repo.checkout_path, ...space, ratio };
    }
    return least;
  }

  /** A run in progress stops before its next removal. */
  stop(): void {
    this.#stopped = true;
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  #repos(): Repo[] {
    return this.#db.all<Repo>(
      "SELECT repository_id, identity, checkout_path, project_id FROM repositories WHERE retired_at IS NULL ORDER BY created_at, repository_id",
    );
  }

  async #plan(): Promise<DiskPlan> {
    const repos = this.#repos();
    const removals: Removal[] = [];
    const skips: Skip[] = [];
    // A path that is gone is resolved through its nearest parent that is not, so it still compares with real paths.
    const real = async (path: string): Promise<string> => {
      const rest: string[] = [];
      for (let at = normalize(path); ; at = dirname(at)) {
        const found = await this.#ports.realpath(at);
        if (found !== null) return join(found, ...rest);
        if (dirname(at) === at) return normalize(path);
        rest.unshift(basename(at));
      }
    };
    const checkouts = new Set(await Promise.all(repos.map((repo) => real(repo.checkout_path))));
    const live = await Promise.all(this.#db.all<{ workdir: string }>(
      `SELECT workdir FROM sessions WHERE lifecycle IN ${LIVE_SESSIONS} AND workdir IS NOT NULL`,
    ).map((row) => real(row.workdir)));
    const open = this.#db.all<{ id: number; repository_id: string | null; pr_number: number | null }>(
      "SELECT id, repository_id, pr_number FROM work_items WHERE state = 'open'",
    );
    const openIds = new Set(open.map((item) => item.id));
    const seen = new Set<string>();
    // The one form both BSD and GNU find read for -newermt.
    const cutoff = new Date(this.#ports.now() - QUIET_MS).toISOString().replace("T", " ").replace(/\.\d+Z$/u, " +0000");

    for (const repo of repos) {
      const checkout = await this.#ports.realpath(repo.checkout_path);
      if (checkout === null) {
        skips.push({ path: repo.checkout_path, reason: "the checkout cannot be read" });
        continue;
      }
      const listed = await this.#ports.run("git", ["worktree", "list", "--porcelain", "-z"], checkout);
      if (listed.code !== 0) {
        skips.push({ path: checkout, reason: `git worktree list failed: ${firstLine(listed)}` });
        continue;
      }
      const clean = this.#clean(repo.checkout_path);
      await this.#planClean(checkout, checkout, clean, removals, skips);
      const defaultRef = await this.#ports.run("git", ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"], checkout);
      const github = /^github:([^/\s]+\/[^/\s]+)$/iu.exec(repo.identity)?.[1] ?? null;
      const openPrs = new Map(open.filter((item) => item.repository_id === repo.repository_id && item.pr_number !== null).map((item) => [item.pr_number!, item.id]));

      // The first entry is the repository's main worktree; like every registered checkout it is never a candidate.
      for (const tree of parseWorktrees(listed.stdout).slice(1)) {
        const path = await this.#ports.realpath(tree.path);
        if (path === null || checkouts.has(path) || seen.has(path)) continue;
        seen.add(path);
        if (tree.locked) {
          skips.push({ path, reason: "the worktree is locked" });
          continue;
        }
        if (live.some((workdir) => inside(workdir, path))) {
          skips.push({ path, reason: "a live session works in it" });
          continue;
        }
        const named = [...`${tree.branch ?? ""} ${basename(path)}`.matchAll(/\bw(\d+)\b/gu)].map((match) => Number(match[1])).find((id) => openIds.has(id));
        if (named !== undefined) {
          skips.push({ path, reason: `open item w${named} uses it` });
          continue;
        }
        let prs: { ok: true; value: Pulls } | { ok: false; reason: string } | null = null;
        const readPrs = async (): Promise<{ ok: true; value: Pulls } | { ok: false; reason: string }> => (prs ??= await this.#pulls(github, tree.branch));
        if (openPrs.size > 0 && tree.branch !== null) {
          const read = await readPrs();
          if (!read.ok) {
            skips.push({ path, reason: `whether an open item uses it cannot be read: ${read.reason}` });
            continue;
          }
          const used = read.value.find((pull) => openPrs.has(pull.number));
          if (used) {
            skips.push({ path, reason: `open item w${openPrs.get(used.number)!} uses it through pull request #${used.number}` });
            continue;
          }
        }
        await this.#planClean(checkout, path, clean, removals, skips);

        const done = await this.#finished(path, defaultRef.code === 0 ? defaultRef.stdout.trim() : null, tree.branch, readPrs);
        if (done !== null) {
          skips.push({ path, reason: done });
          continue;
        }
        const written = await this.#ports.run("find", [path, "-newermt", cutoff, "-print", "-quit"]);
        if (written.code !== 0) {
          skips.push({ path, reason: `whether anything wrote in it for 12 hours cannot be read: ${firstLine(written)}` });
          continue;
        }
        if (written.stdout.trim() !== "") {
          skips.push({ path, reason: "something wrote in it within 12 hours" });
          continue;
        }
        const read = await this.#status(path);
        if (!read.ok) {
          skips.push({ path, reason: read.reason });
          continue;
        }
        const planned = removals.filter((removal) => removal.root === path).map((removal) => removal.path);
        const { folders, others } = await this.#classify(path, read.value.ignored, planned);
        for (const folder of folders) removals.push({ path: folder, kind: "folder", bytes: await this.#du(folder), checkout, root: path });
        const stays = [
          ...(read.value.changed.length > 0 ? [`${read.value.changed.length} changed`] : []),
          ...(read.value.hidden.length > 0 ? [`${read.value.hidden.length} hidden from git status, like ${read.value.hidden[0]}`] : []),
          ...(read.value.untracked.length > 0 ? [`${read.value.untracked.length} untracked`] : []),
          ...(others.length > 0 ? [`${others.length} other ignored, like ${others[0]}`] : []),
        ];
        if (stays.length > 0) {
          skips.push({ path, reason: `the worktree stays: ${stays.join(", ")}` });
          continue;
        }
        const whole = await this.#du(path);
        const within = removals.filter((removal) => removal.root === path).reduce((sum, removal) => sum + (removal.bytes ?? 0), 0);
        removals.push({ path, kind: "worktree", bytes: whole === null ? null : Math.max(0, whole - within), checkout, root: path });
      }
    }
    return { free: await this.free(), removals, skips };
  }

  /**
   * Null when the worktree's work is kept elsewhere: its HEAD is in the remote's default branch, or a pull request for its
   * branch is merged or closed and its HEAD is on a remote branch or is that pull request's head, or it has no branch and its
   * HEAD is on a remote branch. Otherwise why not.
   */
  async #finished(
    path: string,
    defaultRef: string | null,
    branch: string | null,
    readPrs: () => Promise<{ ok: true; value: Pulls } | { ok: false; reason: string }>,
  ): Promise<string | null> {
    if (defaultRef !== null) {
      const merged = await this.#ports.run("git", ["merge-base", "--is-ancestor", "HEAD", defaultRef], path);
      if (merged.code === 0) return null;
      if (merged.code !== 1) return `whether its HEAD is in ${defaultRef} cannot be read: ${firstLine(merged)}`;
    }
    const onRemote = async (): Promise<string | null | false> => {
      const remote = await this.#ports.run("git", ["for-each-ref", "--contains", "HEAD", "--format=%(refname)", "refs/remotes"], path);
      if (remote.code !== 0) return `whether its HEAD is on a remote branch cannot be read: ${firstLine(remote)}`;
      return remote.stdout.trim() !== "" ? null : false;
    };
    // A worktree with no branch only looks at a commit, for a review say: nothing goes on in it, and a pushed commit stays.
    if (branch === null) {
      const pushed = await onRemote();
      return pushed === false ? "it has no branch and its HEAD is on no remote branch" : pushed;
    }
    const read = await readPrs();
    if (!read.ok) return `its HEAD is not in the default branch, and its pull requests cannot be read: ${read.reason}`;
    if (read.value.length === 0) return "its HEAD is not in the default branch and no pull request has its branch";
    const opened = read.value.find((pull) => pull.state === "OPEN");
    if (opened) return `pull request #${opened.number} is open`;
    const head = await this.#ports.run("git", ["rev-parse", "HEAD"], path);
    if (head.code !== 0) return `its HEAD cannot be read: ${firstLine(head)}`;
    if (read.value.some((pull) => pull.headRefOid === head.stdout.trim())) return null;
    const pushed = await onRemote();
    return pushed === false ? "its pull request is finished but its HEAD is on no remote branch" : pushed;
  }

  async #pulls(github: string | null, branch: string | null): Promise<{ ok: true; value: Pulls } | { ok: false; reason: string }> {
    if (branch === null) return { ok: true, value: [] };
    if (github === null) return { ok: false, reason: "the repository is not on GitHub" };
    if (this.#gh === null) return { ok: false, reason: "no gh is configured" };
    const result = await this.#ports.run(this.#gh, ["pr", "list", "--repo", github, "--head", branch, "--state", "all", "--limit", "100", "--json", "number,state,headRefOid"]);
    if (result.code !== 0) return { ok: false, reason: `gh failed: ${firstLine(result)}` };
    try {
      const parsed = pulls.safeParse(JSON.parse(result.stdout));
      return parsed.success ? { ok: true, value: parsed.data } : { ok: false, reason: "gh answered something else than a list of pull requests" };
    } catch {
      return { ok: false, reason: "gh's answer is not JSON" };
    }
  }

  async #status(root: string): Promise<{ ok: true; value: Status } | { ok: false; reason: string }> {
    const result = await this.#ports.run("git", ["status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=normal"], root);
    if (result.code !== 0) return { ok: false, reason: `git status failed: ${firstLine(result)}` };
    // git status does not look at a file marked skip-worktree (S) or assume-unchanged (a lower-case tag): an edit there is
    // invisible to it, so such a file on disk counts as a change.
    const listed = await this.#ports.run("git", ["ls-files", "-v", "-z"], root);
    if (listed.code !== 0) return { ok: false, reason: `git ls-files failed: ${firstLine(listed)}` };
    const status = parseStatus(result.stdout);
    for (const token of listed.stdout.split("\0")) {
      const tag = token.slice(0, 1);
      if ((tag === "S" || tag !== tag.toUpperCase()) && (await this.#ports.stat(join(root, token.slice(2)))) !== null) status.hidden.push(token.slice(2));
    }
    return { ok: true, value: status };
  }

  /**
   * Ignored entries that a planned path covers or the table rebuilds, and the others, which keep the worktree. A table
   * folder kept for what is in it comes first among the others, with why.
   */
  async #classify(root: string, ignored: string[], planned: string[]): Promise<{ folders: string[]; others: string[] }> {
    const folders = new Set<string>();
    const others: string[] = [];
    const pyc = new Map<string, Set<string>>();
    const sort = async (folder: string, entries: string[], files: Set<string> | null): Promise<void> => {
      const kept = (await this.#ports.stat(folder)) === "dir" ? await this.#kept(folder, files) : UNKNOWN;
      if (kept === null) folders.add(folder);
      else if (kept === UNKNOWN) others.push(...entries);
      else others.unshift(`${relative(root, folder)}/ (${kept})`);
    };
    for (const entry of ignored) {
      const path = join(root, entry);
      if (planned.some((covered) => inside(path, covered))) continue;
      if (entry.endsWith("/")) await sort(path.replace(/\/+$/u, ""), [entry], null);
      else if (basename(dirname(path)) === "__pycache__" && path.endsWith(".pyc")) {
        pyc.set(dirname(path), (pyc.get(dirname(path)) ?? new Set()).add(basename(path)));
      } else others.push(entry);
    }
    // A `*.pyc` pattern lists the files one by one: the folder goes when every file in it is one of them.
    for (const [folder, files] of pyc) await sort(folder, [...files].map((file) => relative(root, join(folder, file))), files);
    return { folders: [...folders], others };
  }

  /**
   * Null when the table below rebuilds the folder and nothing in it is more than that: no git repository of its own, and in
   * a `dist` or a Rust bundle no installer, archive or media, which are a product. Otherwise why it stays.
   */
  async #kept(folder: string, ignoredFiles: Set<string> | null): Promise<string | null> {
    if (!(await this.#rebuilt(folder, ignoredFiles))) return UNKNOWN;
    // SwiftPM clones the dependencies into these two itself; without this no `.build` with a dependency would ever go.
    const cloned = basename(folder) === ".build" ? ["(", "-path", join(folder, "checkouts"), "-o", "-path", join(folder, "repositories"), ")", "-prune", "-o"] : [];
    const git = await this.#ports.run("find", [folder, ...cloned, "-name", ".git", "-print", "-quit"]);
    if (git.code !== 0) return `what is in it cannot be read: ${firstLine(git)}`;
    if (git.stdout.trim() !== "") return `it holds a git repository, ${relative(folder, dirname(git.stdout.trim())) || "."}`;
    // Xcode keeps a test run only as an `.xcresult` in DerivedData; Tauri puts its installers into `target/**/bundle`.
    if (basename(folder) === "DerivedData") {
      const kept = await this.#ports.run("find", [folder, "-type", "d", "(", "-name", "*.xcresult", "-o", "-name", "*.xcarchive", ")", "-print", "-quit"]);
      if (kept.code !== 0) return `what is in it cannot be read: ${firstLine(kept)}`;
      return kept.stdout.trim() === "" ? null : `it holds ${basename(kept.stdout.trim())}, a test result or an archive`;
    }
    const where = basename(folder) === "dist" ? [] : basename(folder) === "target" ? ["-path", "*/bundle/*"] : null;
    if (where === null) return null;
    const products = PRODUCTS.flatMap((extension, at) => [...(at === 0 ? [] : ["-o"]), "-iname", `*.${extension}`]);
    const product = await this.#ports.run("find", [
      folder, ...where, "(", "(", "-type", "f", "(", ...products, ")", ")", "-o", "(", "-type", "d", "(", "-iname", "*.app", "-o", "-iname", "*.xcarchive", ")", ")", ")", "-print", "-quit",
    ]);
    if (product.code !== 0) return `what is in it cannot be read: ${firstLine(product)}`;
    return product.stdout.trim() === "" ? null : `it holds ${basename(product.stdout.trim())}, an installer, archive or media, which may be a product`;
  }

  /**
   * The table of folders that something beside them rebuilds; nothing else is removed for being rebuilt.
   * `ignoredFiles`, for a `__pycache__` listed file by file, are the names in it git ignores.
   */
  async #rebuilt(folder: string, ignoredFiles: Set<string> | null): Promise<boolean> {
    const dir = dirname(folder);
    const file = async (name: string): Promise<boolean> => (await this.#ports.stat(join(dir, name))) === "file";
    const any = async (names: string[]): Promise<boolean> => {
      for (const name of names) if (await file(name)) return true;
      return false;
    };
    const buildScript = async (): Promise<boolean> => {
      try {
        return typeof (JSON.parse((await this.#ports.read(join(dir, "package.json"))) ?? "null") as { scripts?: { build?: unknown } } | null)?.scripts?.build === "string";
      } catch {
        return false;
      }
    };
    switch (basename(folder)) {
      case "node_modules":
        return (await file("package.json")) && any(LOCKS);
      case ".build":
        return file("Package.swift");
      case "DerivedData":
        return (await file("Package.swift")) || ((await this.#ports.list(dir)) ?? []).some((name) => /\.(xcodeproj|xcworkspace)$/u.test(name));
      case "target":
        return file("Cargo.toml");
      case "dist":
      case ".next":
        return buildScript();
      case ".venv":
        return (await this.#ports.stat(join(folder, "pyvenv.cfg"))) === "file" && any(PYTHON_LOCKS);
      case "__pycache__": {
        const names = await this.#ports.list(folder);
        return names !== null && names.every((name) => name.endsWith(".pyc") && (ignoredFiles === null || ignoredFiles.has(name)));
      }
      default:
        return false;
    }
  }

  /** `clean:` paths under `root`: relative, inside it, through no symbolic link, ignored by git and holding nothing tracked. */
  async #planClean(checkout: string, root: string, paths: readonly string[], removals: Removal[], skips: Skip[]): Promise<void> {
    for (const given of paths) {
      const rel = relative(root, normalize(join(root, given)));
      if (isAbsolute(given) || rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        skips.push({ path: given, reason: `clean: ${given} is not a path inside the repository` });
        continue;
      }
      const path = join(root, rel);
      let at = root;
      let kind: Awaited<ReturnType<DiskPorts["stat"]>> = "dir";
      for (const part of rel.split(sep)) {
        at = join(at, part);
        kind = await this.#ports.stat(at);
        if (kind === null || kind === "link") break;
      }
      if (kind === null) continue;
      if (kind === "link") {
        skips.push({ path, reason: `clean: ${given} goes through a symbolic link, ${at}` });
        continue;
      }
      if (removals.some((removal) => removal.path === path)) continue;
      // check-ignore answers 1 for a tracked file and for a folder that holds one.
      const ignored = await this.#ports.run("git", ["check-ignore", "-q", "--", rel], root);
      if (ignored.code !== 0) {
        skips.push({ path, reason: ignored.code === 1 ? `clean: ${given} is not ignored by git` : `clean: git check-ignore failed: ${firstLine(ignored)}` });
        continue;
      }
      removals.push({ path, kind: "clean", bytes: await this.#du(path), checkout, root });
    }
  }

  /** Every open file and working directory, by real path; why not when they cannot be read. */
  async #openFiles(): Promise<{ ok: true; names: string[] } | { ok: false; reason: string }> {
    const lsof = await this.#ports.run("lsof", ["-n", "-P", "-w", "-F", "n"]);
    if (lsof.code !== 0) return { ok: false, reason: `open files cannot be read: ${firstLine(lsof)}` };
    return { ok: true, names: lsof.stdout.split("\n").filter((line) => line.startsWith("n/")).map((line) => line.slice(1)) };
  }

  /** Why a process keeps `path`: a file open under it or its working directory in it; null when none does. */
  async #busy(path: string): Promise<string | null> {
    const open = await this.#openFiles();
    if (!open.ok) return open.reason;
    const busy = open.names.find((name) => inside(name, path));
    return busy === undefined ? null : `a process has ${busy} open`;
  }

  /** What `show` answers: the plan with what open files keep now, read once. */
  async #checked(plan: DiskPlan): Promise<DiskPlan> {
    if (plan.removals.length === 0) return plan;
    const open = await this.#openFiles();
    const removals: Removal[] = [];
    const skips = [...plan.skips];
    const kept = new Set<string>();
    for (const removal of plan.removals) {
      const busy = open.ok ? open.names.find((name) => inside(name, removal.path)) : undefined;
      const why = !open.ok ? open.reason : busy !== undefined ? `a process has ${busy} open`
        : removal.kind === "worktree" && kept.has(removal.root) ? "something in the worktree stays" : null;
      if (why !== null) {
        kept.add(removal.root);
        skips.push({ path: removal.path, reason: why });
      } else removals.push(removal);
    }
    return { ...plan, removals, skips };
  }

  /** Why a worktree whose folders went must still stay: one of them did not go, or something else is now in it. */
  async #worktreeStays(removal: Removal, kept: Set<string>): Promise<string | null> {
    if ([...kept].some((path) => inside(path, removal.path))) return "something in the worktree was not removed";
    const read = await this.#status(removal.path);
    if (!read.ok) return read.reason;
    const left = [...read.value.changed, ...read.value.hidden, ...read.value.untracked, ...read.value.ignored];
    return left.length === 0 ? null : `the worktree stays: ${left[0]} is in it`;
  }

  async #du(path: string): Promise<number | null> {
    const result = await this.#ports.run("du", ["-sk", path]);
    const kilobytes = Number(/^(\d+)/u.exec(result.stdout)?.[1] ?? NaN);
    return result.code === 0 && Number.isSafeInteger(kilobytes) ? kilobytes * 1024 : null;
  }

  /**
   * One item per project for its CTO naming its five largest ignored folders of 1 GB or more that stayed, each with why,
   * unless one it was given is still open. No item when there is no such folder.
   */
  async #askCtos(free: Free, skips: Skip[]): Promise<string[]> {
    if (this.#ledger === null) return [];
    const asked: string[] = [];
    const projects = [...new Set(this.#repos().map((repo) => repo.project_id).filter((id): id is string => id !== null))];
    for (const projectId of projects) {
      const prefix = `${ORIGIN}${projectId}:`;
      if (this.#db.get("SELECT 1 FROM work_items WHERE state = 'open' AND substr(origin, 1, length(?)) = ?", [prefix, prefix])) continue;
      const largest = await this.#largestIgnored(projectId, skips);
      if (largest.length === 0) continue;
      const added = this.#ledger.add({
        projectId,
        flow: "chore",
        title: `Disk ${(free.ratio * 100).toFixed(1)}% free: the largest ignored folders`,
        request: [
          `After the disk clean-up ${size(free.free)} of ${size(free.total)} is free (${(free.ratio * 100).toFixed(1)}%).`,
          "These ignored folders of this project, of 1 GB or more, were not removed:",
          ...largest.map((folder) => `- ${size(folder.bytes)}  ${folder.path}  (${folder.reason})`),
          "Remove what is not needed, or name the paths that can always go under clean: in .agent-control-plane/work.yaml.",
        ].join("\n"),
        origin: `${prefix}${new Date(this.#ports.now()).toISOString()}`,
      });
      if (added.allowed) asked.push(`w${added.value.id}`);
      else this.#onProblem(`the item for project ${projectId} could not be added: ${added.message}`);
    }
    return asked;
  }

  /** Why each stayed: in use where the run kept the folder or its worktree, else what the table says of it. */
  async #largestIgnored(projectId: string, skips: Skip[]): Promise<{ path: string; bytes: number; reason: string }[]> {
    const found: { path: string; bytes: number; root: string; main: boolean }[] = [];
    for (const repo of this.#repos().filter((one) => one.project_id === projectId)) {
      const listed = await this.#ports.run("git", ["worktree", "list", "--porcelain", "-z"], repo.checkout_path);
      const roots = listed.code === 0 ? parseWorktrees(listed.stdout).map((tree) => tree.path) : [repo.checkout_path];
      for (const [at, given] of roots.entries()) {
        const root = await this.#ports.realpath(given);
        if (root === null || (await this.#ports.stat(root)) !== "dir") continue;
        const read = await this.#status(root);
        if (!read.ok) continue;
        for (const entry of read.value.ignored.filter((one) => one.endsWith("/"))) {
          const path = join(root, entry).replace(/\/+$/u, "");
          const bytes = await this.#du(path);
          if (bytes !== null && bytes >= ASK_BYTES) found.push({ path, bytes, root, main: at === 0 || root === (await this.#ports.realpath(repo.checkout_path)) });
        }
      }
    }
    const largest = found.sort((a, b) => b.bytes - a.bytes).slice(0, 5);
    const reasons: { path: string; bytes: number; reason: string }[] = [];
    for (const folder of largest) {
      const kept = await this.#kept(folder.path, null);
      const where = skips.find((skip) => skip.path === folder.path) ?? skips.find((skip) => skip.path === folder.root);
      const reason = kept !== null ? kept : folder.main ? "in use: it is in the checkout" : `in use: ${where?.reason ?? "its worktree stays"}`;
      reasons.push({ path: `${folder.path}/`, bytes: folder.bytes, reason });
    }
    return reasons;
  }
}

const MAX_OUTPUT = 256 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 30 * 60 * 1000;

// On macOS nice lowers only the CPU; taskpolicy -b lowers the disk too, and a wide find has held up renders here before.
const LOW = process.platform === "darwin" ? ["/usr/sbin/taskpolicy", "-b"] : ["nice", "-n", "19"];

/** A command at the lowest priority, its output kept; a command that cannot start answers code null. */
const runLow = (command: string, args: readonly string[], cwd?: string): Promise<RunResult> =>
  new Promise((resolve) => {
    const child = spawn(LOW[0]!, [...LOW.slice(1), command, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", LC_ALL: "C" },
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const finish = (result: RunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, stdout: "", stderr: `${command} did not finish within ${COMMAND_TIMEOUT_MS / 60_000} minutes` });
    }, COMMAND_TIMEOUT_MS);
    timer.unref();
    const keep = (into: Buffer[]) => (chunk: Buffer): void => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT) {
        child.kill("SIGKILL");
        finish({ code: null, stdout: "", stderr: `${command} wrote more than ${MAX_OUTPUT} bytes` });
        return;
      }
      into.push(chunk);
    };
    child.stdout.on("data", keep(out));
    child.stderr.on("data", keep(err));
    child.once("error", (error) => finish({ code: null, stdout: "", stderr: error.message }));
    child.once("close", (code) => finish({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
  });

/** The ports the daemon uses: real commands at low priority, the real filesystem, `<stateDir>/disk-clean.jsonl`. */
export const diskPorts = (stateDir: string): DiskPorts => ({
  run: runLow,
  stat: async (path) => {
    try {
      const stat = await lstat(path);
      return stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other";
    } catch {
      return null;
    }
  },
  realpath: async (path) => realpath(path).catch(() => null),
  list: async (dir) => readdir(dir).catch(() => null),
  read: async (path) => readFile(path, "utf8").catch(() => null),
  remove: (path) => runLow("rm", ["-rf", "--", path]),
  free: async (path) => {
    try {
      const stat = await statfs(path);
      return { free: stat.bavail * stat.bsize, total: stat.blocks * stat.bsize };
    } catch {
      return null;
    }
  },
  log: (line) => appendFile(join(stateDir, "disk-clean.jsonl"), `${line}\n`, { mode: 0o600 }),
  now: () => Date.now(),
});

const SIX_HOURS = 6 * HOUR;
const TEN_MINUTES = 10 * 60 * 1000;

/** A further fall, as a share of the disk, that runs the clean-up again while free space stays low. */
const LOW_STEP = 0.02;

/**
 * Every six hours; and when a check every ten minutes finds less than 10 % free, once, then again only after it was above
 * 12 % in between or fell by another 2 % of the disk, and not more than once an hour. A disk that lives near 10 % would
 * otherwise run it all day. Runs never overlap: `DiskClean` takes one at a time. Returns the stop for shutdown.
 */
export const startDiskClean = (
  disk: Pick<DiskClean, "clean" | "free" | "stop">,
  { everyMs = SIX_HOURS, checkMs = TEN_MINUTES, lowGapMs = HOUR, now = Date.now }: { everyMs?: number; checkMs?: number; lowGapMs?: number; now?: () => number } = {},
): { stop(): void } => {
  let lowAt = Number.NEGATIVE_INFINITY;
  let ranAt: number | null = null;
  const run = (): void => {
    disk.clean().catch((error: unknown) => {
      process.stderr.write(`disk: the clean-up failed and runs again on its next turn: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  };
  const every = setInterval(run, everyMs);
  const check = setInterval(() => {
    disk.free().then((free) => {
      if (free === null) return;
      if (free.ratio >= LOW_FREE) {
        // Clearly above, not back and forth over the line.
        if (free.ratio >= LOW_FREE + LOW_STEP) ranAt = null;
        return;
      }
      if ((ranAt !== null && free.ratio > ranAt - LOW_STEP) || now() - lowAt < lowGapMs) return;
      ranAt = free.ratio;
      lowAt = now();
      run();
    }).catch(() => undefined);
  }, checkMs);
  every.unref();
  check.unref();
  return {
    stop: () => {
      clearInterval(every);
      clearInterval(check);
      disk.stop();
    },
  };
};
