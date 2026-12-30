import { spawn } from "node:child_process";
import { lstat, realpath, statfs } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";

import { allow, deny, type Decision } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { Db } from "../db/database.ts";
import type { WorkLedger } from "../flow/ledger.ts";

/**
 * ACP's look at the disk (docs/prd/FLOW_ENGINE_PRD.md §9.4): free space, each project's largest folders, and the paths a
 * project names under `clean:` in `.agent-control-plane/work.yaml` as temporary and made again. It only reads: its ports
 * have no way to delete, move or write, and `run` starts only the commands in `READS`.
 */

export const DELETES_NOTHING = "ACP deletes nothing: a project's CTO decides what is finished and deletes only what the CEO has agreed to.";

/** Every command this module may start, each one that only reads. `run` takes a name from here and nothing else. */
export const READS = {
  worktrees: () => ["git", "worktree", "list", "--porcelain", "-z"],
  untracked: () => ["git", "status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=normal"],
  own: (path: string) => ["git", "ls-files", "-z", "-t", "--cached", "--others", "--exclude-standard", "--", path],
  repository: (path: string) => ["find", path, "-name", ".git", "-print", "-quit"],
  size: (path: string) => ["du", "-sk", path],
  open: () => ["lsof", "-n", "-P", "-w", "-F", "n"],
};
export type Read = keyof typeof READS;

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface DiskPorts {
  /** One of `READS` in `cwd`, on `path` for a read that takes one. */
  run(read: Read, cwd: string, path?: string): Promise<RunResult>;
  /** lstat: a symbolic link is `link`; `none` for nothing there, null for what cannot be read. */
  stat(path: string): Promise<"dir" | "file" | "link" | "other" | "none" | null>;
  realpath(path: string): Promise<string | null>;
  free(path: string): Promise<{ free: number; total: number } | null>;
}

export interface Free {
  path: string;
  free: number;
  total: number;
  ratio: number;
}

/** A folder, or a path named under `clean:`: why it is no candidate, null when it is one. */
export interface Folder {
  path: string;
  bytes: number | null;
  why: string | null;
}

export interface ProjectDisk {
  projectId: string | null;
  largest: Folder[];
  /** The `clean:` paths that are candidates. */
  candidates: Folder[];
  /** The `clean:` paths, and the places, left out, each with why. */
  left: Folder[];
}

export interface DiskView {
  free: Free | null;
  projects: ProjectDisk[];
}

export const LOW_FREE = 0.1;
const LARGEST = 5;
const NOT_NAMED = "not named under clean:";
const LIVE = "SELECT workdir FROM sessions WHERE lifecycle IN ('STARTING','READY','DRAINING') AND workdir IS NOT NULL";
/** A name that says the path is kept, looked at or kept for getting something back. */
const HELD = /hold|held|keep|review|recover|backup|rescue/iu;

interface Repo {
  repository_id: string;
  checkout_path: string;
  project_id: string | null;
}

interface Tree {
  path: string;
  branch: string | null;
  locked: boolean;
}

interface Look {
  live: string[];
  checkouts: Set<string>;
  seen: Set<string>;
  items: { id: number; project_id: string; text: string }[];
  open(): Promise<string[] | string>;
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

export const size = (bytes: number | null): string => {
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

export class DiskLook {
  readonly #db: Pick<Db, "all">;
  readonly #ports: DiskPorts;
  readonly #clean: (repositoryId: string) => readonly string[];
  readonly #ledger: Pick<WorkLedger, "add"> | null;
  readonly #onProblem: (problem: string) => void;
  #queue: Promise<unknown> = Promise.resolve();

  constructor({ db, ports, clean = () => [], ledger = null, onProblem = (problem) => process.stderr.write(`disk: ${problem}\n`) }: {
    db: Pick<Db, "all">;
    ports: DiskPorts;
    /** A repository's `clean:` paths as its settings read now; none while they do not read. */
    clean?: (repositoryId: string) => readonly string[];
    ledger?: Pick<WorkLedger, "add"> | null;
    onProblem?: (problem: string) => void;
  }) {
    this.#db = db;
    this.#ports = ports;
    this.#clean = clean;
    this.#ledger = ledger;
    this.#onProblem = onProblem;
  }

  /** `disk.show` from `agentcpd.work.sock`, the only disk method. */
  async handle(method: unknown, params: unknown): Promise<Decision<unknown>> {
    if (method !== "disk.show") return deny(ReasonCode.INVALID_ARGUMENT, `unknown disk method ${String(method)}; disk.show is the only one. ${DELETES_NOTHING}`);
    if (params != null && (typeof params !== "object" || Object.keys(params).length > 0)) return deny(ReasonCode.INVALID_ARGUMENT, "disk.show takes no parameters");
    try {
      return allow(ReasonCode.OK, await this.show());
    } catch (error) {
      return deny(ReasonCode.INTERNAL_ERROR, "disk.show failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  show(): Promise<DiskView> {
    return this.#serial(() => this.#look());
  }

  /**
   * A look, and when less than 10 % is free one item for the CTO of the project whose largest folders take the most, with
   * their paths and sizes; the same folders are the same state and get no second item. The item's `w<id>`, or null.
   */
  warn(): Promise<{ view: DiskView; warned: string | null }> {
    return this.#serial(async () => {
      const view = await this.#look();
      return { view, warned: view.free !== null && view.free.ratio < LOW_FREE ? this.#tell(view, view.free) : null };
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

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  #repos(): Repo[] {
    return this.#db.all<Repo>(
      "SELECT repository_id, checkout_path, project_id FROM repositories WHERE retired_at IS NULL AND registration = 'REGISTERED' ORDER BY created_at, repository_id",
    );
  }

  async #look(): Promise<DiskView> {
    const real = async (path: string): Promise<string> => (await this.#ports.realpath(path)) ?? normalize(path);
    let open: Promise<string[] | string> | null = null;
    const look: Look = {
      live: await Promise.all(this.#db.all<{ workdir: string }>(LIVE).map((row) => real(row.workdir))),
      // Every registered checkout is looked at as its own repository's, never as another's worktree.
      checkouts: new Set(await Promise.all(this.#db.all<{ checkout_path: string }>("SELECT checkout_path FROM repositories WHERE retired_at IS NULL").map((row) => real(row.checkout_path)))),
      seen: new Set(),
      items: this.#db.all<Look["items"][number]>("SELECT id, project_id, title || ' ' || request AS text FROM work_items WHERE state IN ('planned', 'open')"),
      open: () => (open ??= this.#openFiles()),
    };
    const projects = new Map<string | null, ProjectDisk>();
    for (const repo of this.#repos()) {
      const project = projects.get(repo.project_id) ?? { projectId: repo.project_id, largest: [], candidates: [], left: [] };
      projects.set(repo.project_id, project);
      await this.#lookRepo(repo, project, look);
    }
    for (const project of projects.values()) {
      const named = new Map([...project.candidates, ...project.left].map((folder) => [folder.path, folder.why]));
      project.largest = project.largest.sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1)).slice(0, LARGEST)
        .map((folder) => ({ ...folder, why: named.has(folder.path) ? named.get(folder.path)! : NOT_NAMED }));
    }
    return { free: await this.free(), projects: [...projects.values()] };
  }

  /** The checkout and each worktree of one repository: the folders git does not track, with sizes, and the `clean:` paths. */
  async #lookRepo(repo: Repo, project: ProjectDisk, look: Look): Promise<void> {
    const leave = (path: string, why: string): void => void project.left.push({ path, bytes: null, why });
    if (repo.project_id === null) return leave(repo.checkout_path, "owner unclear: the repository belongs to no project");
    const checkout = await this.#ports.realpath(repo.checkout_path);
    if (checkout === null) return leave(repo.checkout_path, "not readable");
    const listed = await this.#ports.run("worktrees", checkout);
    if (listed.code !== 0) return leave(checkout, `git worktree list failed: ${firstLine(listed)}`);
    const trees = new Map<string, Tree>();
    for (const tree of parseWorktrees(listed.stdout)) {
      const root = await this.#ports.realpath(tree.path);
      if (root !== null && (root === checkout || !look.checkouts.has(root))) trees.set(root, tree);
    }
    const clean = this.#clean(repo.repository_id);
    for (const root of new Set([checkout, ...trees.keys()])) {
      if (look.seen.has(root)) continue;
      look.seen.add(root);
      const status = await this.#ports.run("untracked", root);
      if (status.code !== 0) leave(root, `git status failed: ${firstLine(status)}`);
      for (const entry of status.code === 0 ? status.stdout.split("\0") : []) {
        if (!/^(\?\?|!!) .+\/$/u.test(entry)) continue;
        const path = join(root, entry.slice(3, -1));
        const sized = await this.#size(path);
        project.largest.push({ path, bytes: typeof sized === "number" ? sized : null, why: null });
      }
      for (const given of clean) {
        const folder = await this.#candidate(repo.project_id, root, root === checkout ? null : trees.get(root) ?? null, given, look);
        if (folder !== null) (folder.why === null ? project.candidates : project.left).push(folder);
      }
    }
  }

  /**
   * A `clean:` path under `root`, a candidate or left out with why; null when nothing is there. `tree` is the worktree it is
   * in, null for the checkout. Whatever cannot be told leaves it out.
   */
  async #candidate(projectId: string, root: string, tree: Tree | null, given: string, look: Look): Promise<Folder | null> {
    const rel = relative(root, normalize(join(root, given)));
    const path = join(root, rel);
    const out = (why: string): Folder => ({ path: isAbsolute(given) ? given : path, bytes: null, why });
    if (isAbsolute(given) || rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) return out("outside the repository");
    if (rel.split(sep).includes(".git")) return out("in git's own folder");
    let at = root;
    for (const part of rel.split(sep)) {
      at = join(at, part);
      const kind = await this.#ports.stat(at);
      if (kind === "none") return null;
      if (kind === null) return out("not readable");
      if (kind === "link") return out(at === path ? "a symbolic link" : `reached through the symbolic link ${at}`);
      if (at !== path && (await this.#ports.stat(join(at, ".git"))) !== "none") return out(`owner unclear: it is inside ${at}, a git repository of its own`);
    }
    const held = this.#heldWhy(projectId, path, root, tree, look);
    if (held !== null) return out(held);
    const own = await this.#ports.run("own", root, rel);
    if (own.code !== 0) return out(`git cannot tell whether it tracks it: ${firstLine(own)}`);
    const first = own.stdout.split("\0")[0];
    if (first) return out(first.startsWith("? ") ? `not ignored by git: ${first.slice(2)}` : `tracked by git: ${first.slice(2)}`);
    const repository = await this.#ports.run("repository", root, path);
    if (repository.code !== 0) return out(`not readable: ${firstLine(repository)}`);
    if (repository.stdout.trim() !== "") return out(`owner unclear: it holds ${dirname(repository.stdout.trim().split("\n")[0]!)}, a git repository of its own`);
    const bytes = await this.#size(path);
    if (typeof bytes === "string") return out(bytes);
    const open = await look.open();
    if (typeof open === "string") return out(open);
    const busy = open.find((name) => inside(name, path));
    return busy === undefined ? { path, bytes, why: null } : out(`open in a process: ${busy}`);
  }

  /** Why a path is held: its worktree is locked, a name says so, a live item names it, or a live session works there. */
  #heldWhy(projectId: string, path: string, root: string, tree: Tree | null, look: Look): string | null {
    if (tree?.locked) return "held: the worktree is locked";
    const names = [relative(root, path), ...(tree === null ? [] : [basename(root), tree.branch ?? ""])];
    const word = names.map((name) => HELD.exec(name)?.[0]).find((found) => found !== undefined);
    if (word !== undefined) return `held: its name says ${word}`;
    const ids = names.flatMap((name) => [...name.matchAll(/\bw(\d+)\b/gu)].map((match) => Number(match[1])));
    const item = look.items.find((one) => one.project_id === projectId && (ids.includes(one.id) || one.text.includes(path) || (tree !== null && one.text.includes(root))));
    if (item !== undefined) return `held: item w${item.id} names it`;
    if (look.live.some((workdir) => inside(workdir, path) || (tree !== null && inside(workdir, root)))) return "a live session works in it";
    return null;
  }

  /** Every open file and working directory, or why they cannot be read. */
  async #openFiles(): Promise<string[] | string> {
    const lsof = await this.#ports.run("open", "/");
    if (lsof.code !== 0) return `open files cannot be read: ${firstLine(lsof)}`;
    return lsof.stdout.split("\n").filter((line) => line.startsWith("n/")).map((line) => line.slice(1));
  }

  /** The bytes at `path`, or why they cannot be read. */
  async #size(path: string): Promise<number | string> {
    const result = await this.#ports.run("size", "/", path);
    const kilobytes = Number(/^(\d+)/u.exec(result.stdout)?.[1] ?? NaN);
    return result.code === 0 && Number.isSafeInteger(kilobytes) ? kilobytes * 1024 : `not readable: ${firstLine(result)}`;
  }

  #tell(view: DiskView, free: Free): string | null {
    if (this.#ledger === null) return null;
    const total = (project: ProjectDisk): number => project.largest.reduce((sum, folder) => sum + (folder.bytes ?? 0), 0);
    const project = view.projects.filter((one) => one.projectId !== null && one.largest.length > 0).sort((a, b) => total(b) - total(a))[0];
    if (project === undefined) return null;
    const share = `${(free.ratio * 100).toFixed(1)}%`;
    const added = this.#ledger.add({
      projectId: project.projectId!,
      flow: "chore",
      title: `Disk ${share} free: your largest folders`,
      request: [
        `${size(free.free)} of ${size(free.total)} is free (${share}). This project's largest folders:`,
        ...project.largest.map((folder) => `- ${size(folder.bytes)}  ${folder.path}`),
        DELETES_NOTHING,
      ].join("\n"),
      // The same folders are the same state: the ledger answers this origin with the item already made.
      origin: `disk:${project.projectId!}:${project.largest.map((folder) => folder.path).join("\n")}`,
    });
    if (!added.allowed) {
      this.#onProblem(`the item for project ${project.projectId!} could not be added: ${added.message}`);
      return null;
    }
    return added.evidence["idempotent"] === true ? null : `w${added.value.id}`;
  }
}

const MAX_OUTPUT = 256 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 30 * 60 * 1000;

// On macOS nice lowers only the CPU; taskpolicy -b lowers the disk too, and a wide find has held up renders here before.
const LOW = process.platform === "darwin" ? ["/usr/sbin/taskpolicy", "-b"] : ["nice", "-n", "19"];
// Under the C locale lsof writes a Korean path as \xNN bytes, which match no real path.
const UTF8 = process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";

/** One of `READS` at the lowest priority, its output kept; one that cannot start answers code null. */
const runRead = (read: Read, cwd: string, path = "."): Promise<RunResult> =>
  new Promise((resolve) => {
    const [command, ...args] = READS[read](path);
    const child = spawn(LOW[0]!, [...LOW.slice(1), command!, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: read === "open" ? UTF8 : "C" },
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
      finish({ code: null, stdout: "", stderr: `${command!} did not finish within ${COMMAND_TIMEOUT_MS / 60_000} minutes` });
    }, COMMAND_TIMEOUT_MS);
    timer.unref();
    const keep = (into: Buffer[]) => (chunk: Buffer): void => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT) {
        child.kill("SIGKILL");
        finish({ code: null, stdout: "", stderr: `${command!} wrote more than ${MAX_OUTPUT} bytes` });
        return;
      }
      into.push(chunk);
    };
    child.stdout.on("data", keep(out));
    child.stderr.on("data", keep(err));
    child.once("error", (error) => finish({ code: null, stdout: "", stderr: error.message }));
    child.once("close", (code) => finish({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
  });

/** The ports the daemon uses: the reading commands at low priority and the real filesystem, read only. */
export const diskPorts = (): DiskPorts => ({
  run: runRead,
  stat: async (path) => {
    try {
      const stat = await lstat(path);
      return stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR" ? "none" : null;
    }
  },
  realpath: async (path) => realpath(path).catch(() => null),
  free: async (path) => {
    try {
      const stat = await statfs(path);
      return { free: stat.bavail * stat.bsize, total: stat.blocks * stat.bsize };
    } catch {
      return null;
    }
  },
});

const HOUR = 60 * 60 * 1000;
const SIX_HOURS = 6 * HOUR;
const TEN_MINUTES = 10 * 60 * 1000;
/** A further fall, as a share of the disk, that looks again while free space stays low. */
const LOW_STEP = 0.02;

/**
 * Every six hours; and when a check every ten minutes finds less than 10 % free, once, then again only after it was above
 * 12 % in between or fell by another 2 % of the disk, and not more than once an hour. Each turn is `warn`, a look that
 * can only read and write one item. Returns the stop for shutdown.
 */
export const startDiskLook = (
  disk: Pick<DiskLook, "warn" | "free">,
  { everyMs = SIX_HOURS, checkMs = TEN_MINUTES, lowGapMs = HOUR, now = Date.now }: { everyMs?: number; checkMs?: number; lowGapMs?: number; now?: () => number } = {},
): { stop(): void } => {
  let lowAt = Number.NEGATIVE_INFINITY;
  let warnedAt: number | null = null;
  const run = (): void => {
    disk.warn().catch((error: unknown) => {
      process.stderr.write(`disk: the look failed and runs again on its next turn: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  };
  const every = setInterval(run, everyMs);
  const check = setInterval(() => {
    disk.free().then((free) => {
      if (free === null) return;
      if (free.ratio >= LOW_FREE) {
        // Clearly above, not back and forth over the line.
        if (free.ratio >= LOW_FREE + LOW_STEP) warnedAt = null;
        return;
      }
      if ((warnedAt !== null && free.ratio > warnedAt - LOW_STEP) || now() - lowAt < lowGapMs) return;
      warnedAt = free.ratio;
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
    },
  };
};
