import { spawn } from "node:child_process";
import { lstat, realpath, statfs } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";

import { allow, deny, type Decision } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { Db } from "../db/database.ts";
import type { WorkLedger } from "../flow/ledger.ts";

/**
 * ACP's look at the disk (docs/prd/FLOW_ENGINE_PRD.md §9.4): what is large, and what a project wrote under `clean:`, a
 * candidate only when nothing speaks against it. It only reads: no port deletes, moves or writes, and `run` starts only
 * `READS`, none of which runs a git filter or reads an index that reading would touch.
 */

export const DELETES_NOTHING = "ACP deletes nothing: a project's CTO decides what is finished and deletes only what the CEO has agreed to.";

/** Names that say a thing is kept, looked at or kept for getting something back. */
const HELD = ["hold", "held", "keep", "review", "inspect", "recover", "backup", "rescue", "보류", "검수", "복구", "보존"];

/** Every command this module may start, each one that only reads. `run` takes a name from here and nothing else. */
export const READS = {
  worktrees: () => ["git", "worktree", "list", "--porcelain", "-z"],
  gitDirs: () => ["git", "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
  entries: (path: string) => ["du", "-x", "-k", "-d", "1", path],
  size: (path: string) => ["du", "-x", "-sk", path],
  ignored: (path: string) => ["git", "check-ignore", "--no-index", "-q", "--", path],
  inHead: (path: string) => ["git", "ls-tree", "-r", "--name-only", "-z", "HEAD", "--", path],
  inIndex: (path: string) => ["git", "ls-files", "-z", "--", path],
  sharedIndex: (path: string) => ["find", path, "-maxdepth", "1", "-name", "sharedindex.*", "-print", "-quit"],
  content: (path: string) => ["find", path, "(", "-type", "l", "-o", "-type", "f", "-links", "+1", "-o", "-name", ".git", "-o", "-name", "HEAD",
    "-o", "-name", "objects", ...HELD.flatMap((word) => ["-o", "-iname", `*${word}*`]), ")", "-print"],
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
  /** The free and total bytes of the filesystem `path` is on. */
  free(path: string): Promise<{ free: number; total: number } | null>;
}

export type Free = NonNullable<Awaited<ReturnType<DiskPorts["free"]>>> & { path: string; ratio: number };

/** A folder, or a path named under `clean:`: why it is no candidate, null when it is one or only large. */
export interface Folder {
  path: string;
  bytes: number | null;
  why: string | null;
}

export interface ProjectDisk {
  projectId: string | null;
  largest: Folder[];
  /** The `clean:` paths of the registered checkouts that are candidates. */
  candidates: Folder[];
  /** The `clean:` paths, and the places, left out, each with its size and the first reason. */
  left: Folder[];
}

export interface DiskView {
  free: Free | null;
  projects: ProjectDisk[];
}

export const LOW_FREE = 0.1;
const LARGEST = 5;
const LIVE = "SELECT workdir FROM sessions WHERE lifecycle IN ('STARTING','READY','DRAINING') AND workdir IS NOT NULL";
/** Disk items, of this build (`disk:`) or of the clean-up before it (`disk-clean:`). */
const DISK_ITEM = "(substr(origin, 1, 5) = 'disk:' OR substr(origin, 1, 11) = 'disk-clean:')";

interface Repo {
  repository_id: string;
  checkout_path: string;
  project_id: string | null;
}

interface Look {
  live: string[];
  checkouts: Set<string>;
  seen: Set<string>;
  open(): Promise<string[] | string>;
}

const firstLine = (result: RunResult): string => (result.stderr.trim() || result.stdout.trim() || `exit ${String(result.code)}`).split("\n")[0]!;

const inside = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

export const size = (bytes: number | null): string => {
  let unit = 0;
  while (bytes !== null && bytes >= 1024 ** (unit + 1) && unit < 4) unit += 1;
  return bytes === null ? "?" : `${(bytes / 1024 ** unit).toFixed(unit === 0 ? 0 : 1)} ${["B", "KB", "MB", "GB", "TB"][unit]!}`;
};

export class DiskLook {
  readonly #db: Pick<Db, "all">;
  readonly #ports: DiskPorts;
  readonly #clean: (repositoryId: string) => readonly string[];
  readonly #ledger: Pick<WorkLedger, "add"> | null;
  readonly #now: () => number;
  #queue: Promise<unknown> = Promise.resolve();

  constructor({ db, ports, clean = () => [], ledger = null, now = Date.now }: {
    db: Pick<Db, "all">;
    ports: DiskPorts;
    /** A repository's `clean:` paths as its settings read now; none while they do not. */
    clean?: (repositoryId: string) => readonly string[];
    ledger?: Pick<WorkLedger, "add"> | null;
    now?: () => number;
  }) {
    this.#db = db;
    this.#ports = ports;
    this.#clean = clean;
    this.#ledger = ledger;
    this.#now = now;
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
    return this.#serial(async () => ({ free: await this.free(), projects: await this.#look(false) }));
  }

  /**
   * One disk item at a time on the whole machine: while any is open or planned nothing is measured. Otherwise, when less
   * than 10 % is free somewhere, the folders on such a filesystem are measured and the project with the largest of them gets
   * one item with its largest there, at most one a day. Its `w<id>`, or null.
   */
  warn(): Promise<string | null> {
    return this.#serial(async () => {
      if (this.#ledger === null || this.#db.all(`SELECT 1 FROM work_items WHERE state IN ('planned', 'open') AND ${DISK_ITEM}`).length > 0) return null;
      const free = await this.free();
      if (free === null || free.ratio >= LOW_FREE) return null;
      const folders = (await this.#look(true)).flatMap((project) => project.largest.map((folder) => ({ ...folder, projectId: project.projectId })));
      const projectId = folders.filter((folder) => folder.projectId !== null).sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0))[0]?.projectId;
      return projectId ? this.#tell(projectId, folders.filter((folder) => folder.projectId === projectId), free, this.#ledger) : null;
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

  /** The free share of the filesystem `path` is on; 1, not low, when it cannot be read. */
  async #ratio(path: string): Promise<number> {
    const space = await this.#ports.free(path);
    return space === null || space.total <= 0 ? 1 : space.free / space.total;
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  #repos(): Repo[] {
    return this.#db.all<Repo>("SELECT repository_id, checkout_path, project_id FROM repositories WHERE retired_at IS NULL AND registration = 'REGISTERED' ORDER BY created_at, repository_id");
  }

  /** Each project's largest folders: `low`, only those on a filesystem with less than 10 % free; else all, and the `clean:` paths. */
  async #look(low: boolean): Promise<ProjectDisk[]> {
    const real = async (path: string): Promise<string> => (await this.#ports.realpath(path)) ?? normalize(path);
    let open: Promise<string[] | string> | null = null;
    const look: Look = {
      live: await Promise.all(this.#db.all<{ workdir: string }>(LIVE).map((row) => real(row.workdir))),
      // Every registered checkout is looked at as its own repository's, never as another's worktree.
      checkouts: new Set(await Promise.all(this.#db.all<{ checkout_path: string }>("SELECT checkout_path FROM repositories WHERE retired_at IS NULL").map((row) => real(row.checkout_path)))),
      seen: new Set(),
      open: () => (open ??= this.#ports.run("open", "/").then((lsof) => (lsof.code !== 0 ? `open files cannot be read: ${firstLine(lsof)}`
        : lsof.stdout.split("\n").filter((line) => line.startsWith("n/")).map((line) => line.slice(1))))),
    };
    const projects = new Map<string | null, ProjectDisk>();
    for (const repo of this.#repos()) {
      const project = projects.get(repo.project_id) ?? { projectId: repo.project_id, largest: [], candidates: [], left: [] };
      projects.set(repo.project_id, project);
      await this.#lookRepo(repo, project, low, look);
    }
    for (const project of projects.values()) project.largest = project.largest.sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1)).slice(0, LARGEST);
    return [...projects.values()];
  }

  /**
   * The largest entries of the checkout and of each worktree that git there says shares this repository's git; unless
   * `low`, the checkout's `clean:` paths too. A worktree is somebody's work: nothing in it is a candidate.
   */
  async #lookRepo(repo: Repo, project: ProjectDisk, low: boolean, look: Look): Promise<void> {
    const leave = (path: string, why: string): void => void project.left.push({ path, bytes: null, why });
    if (repo.project_id === null) return leave(repo.checkout_path, "owner unclear: the repository belongs to no project");
    const checkout = await this.#ports.realpath(repo.checkout_path);
    if (checkout === null) return leave(repo.checkout_path, "not readable");
    const dirs = await this.#gitDirs(checkout);
    if (typeof dirs === "string") return leave(checkout, dirs);
    const listed = await this.#ports.run("worktrees", checkout);
    if (listed.code !== 0) return leave(checkout, `git worktree list failed: ${firstLine(listed)}`);
    const roots = [checkout];
    let locked = false;
    for (const entry of listed.stdout.split("\0\0")) {
      const fields = entry.split("\0");
      const root = fields[0]?.startsWith("worktree ") ? await this.#ports.realpath(fields[0].slice("worktree ".length)) : null;
      if (root === checkout) locked = fields.some((field) => field === "locked" || field.startsWith("locked "));
      if (root === null || root === checkout || look.checkouts.has(root)) continue;
      const theirs = await this.#gitDirs(root);
      if (typeof theirs !== "string" && theirs.common === dirs.common) roots.push(root);
    }
    for (const root of roots) {
      if (look.seen.has(root) || (low && (await this.#ratio(root)) >= LOW_FREE)) continue;
      look.seen.add(root);
      const entries = await this.#ports.run("entries", root, root);
      for (const line of entries.stdout.split("\n")) {
        const [kilobytes, path] = line.split("\t");
        // Its .git is the repository itself, nothing anyone should think of making smaller.
        if (path && path !== root && basename(path) !== ".git" && /^\d+$/u.test(kilobytes ?? "")) project.largest.push({ path, bytes: Number(kilobytes) * 1024, why: null });
      }
      if (entries.code !== 0) leave(root, `not all of it reads: ${firstLine(entries)}`);
    }
    if (low) return;
    const items = this.#db.all<{ id: number }>(`SELECT id FROM work_items WHERE repository_id = ? AND state IN ('planned', 'open') AND NOT (origin IS NOT NULL AND ${DISK_ITEM}) ORDER BY id`, [repo.repository_id]);
    const held = items.length > 0 ? `w${items[0]!.id} is open on this repository`
      : locked ? "the checkout is locked"
      : look.live.some((workdir) => inside(workdir, checkout)) ? "a live session works in this checkout"
      : null;
    for (const given of this.#clean(repo.repository_id)) {
      const folder = await this.#candidate(checkout, dirs.gitDir, given, held, look);
      if (folder !== null) (folder.why === null ? project.candidates : project.left).push(folder);
    }
  }

  async #gitDirs(root: string): Promise<{ gitDir: string; common: string } | string> {
    const read = await this.#ports.run("gitDirs", root);
    const [gitDir, common] = read.stdout.split("\n");
    if (read.code !== 0 || !gitDir || !common) return `git cannot read it: ${firstLine(read)}`;
    return { gitDir, common: (await this.#ports.realpath(common)) ?? common };
  }

  /** A `clean:` path in the checkout: a candidate, or left out with its size and the first reason; null when nothing is there. */
  async #candidate(checkout: string, gitDir: string, given: string, held: string | null, look: Look): Promise<Folder | null> {
    const rel = relative(checkout, normalize(join(checkout, given)));
    const path = join(checkout, rel);
    if (isAbsolute(given) || rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || rel.split(sep).includes(".git")) return { path: given, bytes: null, why: "not a folder inside the checkout" };
    let why: string | null = null;
    for (let at = checkout, parts = rel.split(sep); why === null && parts.length > 0;) {
      at = join(at, parts.shift()!);
      const kind = await this.#ports.stat(at);
      if (kind === "none") return null;
      why = kind === "link" ? (at === path ? "a symbolic link" : `reached through the link ${at}`) : kind === "dir" ? null : kind === null ? "not readable" : "not a folder";
    }
    const sized = await this.#ports.run("size", "/", path);
    const kilobytes = /^(\d+)\t/u.exec(sized.stdout)?.[1];
    const bytes = sized.code === 0 && kilobytes !== undefined ? Number(kilobytes) * 1024 : null;
    const found = async (read: Read, what: string): Promise<string | null> => {
      const result = await this.#ports.run(read, checkout, rel);
      return result.code !== 0 ? `git cannot read it: ${firstLine(result)}` : result.stdout ? `${what} ${result.stdout.split("\0")[0]!}` : null;
    };
    const checks: (() => Promise<string | null> | string | null)[] = [
      () => why ?? held ?? (bytes === null ? `its size cannot be read: ${firstLine(sized)}` : null),
      async () => {
        const ignored = await this.#ports.run("ignored", checkout, `${rel}/`);
        return ignored.code === 0 ? null : ignored.code === 1 ? "the folder itself is not ignored by git" : `git check-ignore failed: ${firstLine(ignored)}`;
      },
      () => found("inHead", "HEAD tracks"),
      async () => ((await this.#ports.run("sharedIndex", "/", gitDir)).stdout.trim() !== "" ? "the repository has a shared index, which reading would touch" : null),
      () => found("inIndex", "the index has"),
      () => this.#contentWhy(path),
      async () => {
        const open = await look.open();
        const busy = typeof open === "string" ? undefined : open.find((name) => inside(name, path));
        return typeof open === "string" ? open : busy === undefined ? null : `open in a process: ${busy}`;
      },
    ];
    for (const check of checks) {
      const reason = await check();
      if (reason !== null) return { path, bytes, why: reason };
    }
    return { path, bytes, why: null };
  }

  /** What in the folder speaks against it: a link, a file with another hard link, a git repository, a held name. */
  async #contentWhy(path: string): Promise<string | null> {
    const found = await this.#ports.run("content", "/", path);
    if (found.code !== 0) return `what is in it cannot be read: ${firstLine(found)}`;
    const marks = new Map<string, Set<string>>();
    for (const line of found.stdout.split("\n").filter((one) => one !== "")) {
      const name = basename(line);
      if (name === "HEAD" || name === "objects") {
        const seen = marks.get(dirname(line)) ?? new Set();
        marks.set(dirname(line), seen.add(name));
        if (seen.size === 2) return `it holds ${dirname(line)}, which looks like a git repository`;
        continue;
      }
      if (name === ".git") return `it holds ${line}, a git repository`;
      const word = HELD.find((one) => name.toLowerCase().includes(one));
      if (word !== undefined) return `it holds ${line}, named ${word}`;
      return (await this.#ports.stat(line)) === "link" ? `it holds the link ${line}` : `${line} has another hard link`;
    }
    return null;
  }

  #tell(projectId: string, folders: Folder[], free: Free, ledger: Pick<WorkLedger, "add">): string | null {
    const share = `${(free.ratio * 100).toFixed(1)}%`;
    const added = ledger.add({
      projectId,
      flow: "chore",
      title: `Disk ${share} free: your largest folders`,
      request: [
        `${size(free.free)} of ${size(free.total)} is free (${share}) on the filesystem of ${free.path}. This project's largest folders there:`,
        ...folders.map((folder) => `- ${size(folder.bytes)}  ${folder.path}`),
        DELETES_NOTHING,
      ].join("\n"),
      // One a day: the ledger answers a second add with today's origin with the item already made.
      origin: `disk:${projectId}:${new Date(this.#now()).toISOString().slice(0, 10)}`,
    });
    if (!added.allowed) throw new Error(`the item for project ${projectId} could not be added: ${added.message}`);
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
      const found = await lstat(path);
      return found.isSymbolicLink() ? "link" : found.isDirectory() ? "dir" : found.isFile() ? "file" : "other";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR" ? "none" : null;
    }
  },
  realpath: async (path) => realpath(path).catch(() => null),
  free: async (path) => {
    try {
      const space = await statfs(path);
      return { free: space.bavail * space.bsize, total: space.blocks * space.bsize };
    } catch {
      return null;
    }
  },
});

const HOUR = 60 * 60 * 1000;
const TEN_MINUTES = 10 * 60 * 1000;
/** A further fall, as a share of the disk, that looks again while free space stays low. */
const LOW_STEP = 0.02;

/**
 * Free space every ten minutes, which costs nothing. Below 10 % it calls `warn` once, then again only after it was above
 * 12 % in between or fell by another 2 % of the disk, and not more than once an hour. Returns the stop for shutdown.
 */
export const startDiskLook = (
  disk: Pick<DiskLook, "warn" | "free">,
  { checkMs = TEN_MINUTES, lowGapMs = HOUR, now = Date.now }: { checkMs?: number; lowGapMs?: number; now?: () => number } = {},
): { stop(): void } => {
  let lowAt = Number.NEGATIVE_INFINITY;
  let warnedAt: number | null = null;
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
      disk.warn().catch((error: unknown) => {
        process.stderr.write(`disk: the look failed and runs again on the next fall: ${error instanceof Error ? error.message : String(error)}\n`);
      });
    }).catch(() => undefined);
  }, checkMs);
  check.unref();
  return { stop: () => clearInterval(check) };
};
