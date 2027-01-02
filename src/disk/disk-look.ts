import { spawn } from "node:child_process";
import { realpath, statfs } from "node:fs/promises";
import { isAbsolute, join, normalize, relative, sep } from "node:path";

import { allow, deny, type Decision } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { Db } from "../db/database.ts";
import type { WorkLedger } from "../flow/ledger.ts";

/**
 * ACP's look at the disk (docs/prd/FLOW_ENGINE_PRD.md §9.4): free space, the largest folders, and what a project wrote under
 * `clean:`, repeated as it wrote it. It never says what may go. It only reads: no port deletes, moves or writes, and `run`
 * starts only `READS`.
 */

export const DELETES_NOTHING = "ACP deletes nothing and does not say what may go: the project's CTO decides what is finished, and deletes only what the CEO has agreed to.";
export const NAMED = "named as made again by the project itself; ACP has not checked it";

/** Every command this module may start, each one that only reads. `run` takes a name from here and nothing else. */
export const READS = {
  worktrees: () => ["git", "worktree", "list", "--porcelain", "-z"],
  where: () => ["git", "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
  folders: (path: string) => ["find", path, "-mindepth", "1", "-maxdepth", "1", "-type", "d", "!", "-name", ".git", "-print0"],
  size: (path: string) => ["du", "-x", "-sk", path],
};
export type Read = keyof typeof READS;

export type RunResult = { code: number | null; stdout: string; stderr: string };

export interface DiskPorts {
  /** One of `READS` in `cwd`, on `path` for a read that takes one. */
  run(read: Read, cwd: string, path?: string): Promise<RunResult>;
  realpath(path: string): Promise<string | null>;
  /** The free and total bytes of the filesystem `path` is on. */
  free(path: string): Promise<{ free: number; total: number } | null>;
}

export type Free = { path: string; free: number; total: number; ratio: number };
/** A folder with its size; `note` says why it was not measured, or not looked at. */
export type Folder = { path: string; bytes: number | null; note: string | null };
/** `named` is what the project wrote under `clean:`, its words and not a verdict, never space to be won; `skipped`, places not looked at. */
export type ProjectDisk = { projectId: string; largest: Folder[]; named: Folder[]; skipped: Folder[] };
export type DiskView = { free: Free | null; projects: ProjectDisk[] };

export const LOW_FREE = 0.1;
const LARGEST = 5;
/** Free shares this close to the least are taken as the same low space. */
const SAME_SPACE = 0.005;
/** Disk items, of this build (`disk:`) or of the clean-up before it (`disk-clean:`). */
const DISK_ITEM = "(substr(origin, 1, 5) = 'disk:' OR substr(origin, 1, 11) = 'disk-clean:')";

type Repo = { repository_id: string; checkout_path: string; project_id: string };
/** A repository as git answers for it: its registered checkout and the worktrees that are its own. */
type Place = { repo: Repo; checkout: { path: string; real: string } | null; roots: string[]; skipped: Folder[] };

const firstLine = (result: RunResult): string => (result.stderr.trim() || result.stdout.trim() || `exit ${String(result.code)}`).split("\n")[0]!;
const top = (folders: Folder[]): Folder[] => folders.sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1)).slice(0, LARGEST);

export const size = (bytes: number | null): string => {
  let unit = 0;
  while (bytes !== null && bytes >= 1024 ** (unit + 1) && unit < 4) unit += 1;
  return bytes === null ? "?" : `${(bytes / 1024 ** unit).toFixed(unit === 0 ? 0 : 1)} ${["B", "KiB", "MiB", "GiB", "TiB"][unit]!}`;
};

export class DiskLook {
  readonly #db: Pick<Db, "all">;
  readonly #ports: DiskPorts;
  readonly #clean: (repositoryId: string) => readonly string[];
  readonly #ledger: Pick<WorkLedger, "add"> | null;
  readonly #now: () => number;
  #looking: Promise<DiskView> | null = null;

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

  /** One look at a time: it goes on when its caller stops waiting, and whoever asks meanwhile gets the same one's answer. */
  show(): Promise<DiskView> {
    this.#looking ??= this.#look().finally(() => { this.#looking = null; });
    return this.#looking;
  }

  async #look(): Promise<DiskView> {
    const projects = new Map<string, ProjectDisk>();
    for (const place of await this.#places()) {
      const project = projects.get(place.repo.project_id) ?? { projectId: place.repo.project_id, largest: [], named: [], skipped: [] };
      projects.set(place.repo.project_id, project);
      project.skipped.push(...place.skipped);
      for (const root of place.roots) project.largest.push(...(await this.#folders(root)));
      if (place.checkout !== null) for (const given of this.#clean(place.repo.repository_id)) project.named.push(await this.#named(place.checkout, given));
    }
    for (const project of projects.values()) project.largest = top(project.largest);
    return { free: await this.free(), projects: [...projects.values()] };
  }

  /**
   * One disk item at a time on the whole machine: while any is open or planned nothing is measured. Otherwise, when less
   * than 10 % is free, the places whose own filesystem is the least free are measured, and the project with the largest
   * folder there gets one item with its largest there, at most one a day. Its `w<id>`, or null.
   */
  async warn(): Promise<string | null> {
    if (this.#ledger === null || this.#db.all(`SELECT 1 FROM work_items WHERE state IN ('planned', 'open') AND ${DISK_ITEM}`).length > 0) return null;
    if (((await this.free())?.ratio ?? 1) >= LOW_FREE) return null;
    const shares: { root: string; projectId: string; free: Free }[] = [];
    for (const place of await this.#places()) {
      for (const root of place.roots) {
        const free = await this.#share(root);
        if (free !== null) shares.push({ root, projectId: place.repo.project_id, free });
      }
    }
    const least = shares.reduce<Free | null>((low, share) => (low === null || share.free.ratio < low.ratio ? share.free : low), null);
    if (least === null || least.ratio >= LOW_FREE) return null;
    const folders: (Folder & { projectId: string })[] = [];
    for (const share of shares.filter((one) => one.free.ratio <= least.ratio + SAME_SPACE)) {
      for (const folder of await this.#folders(share.root)) folders.push({ ...folder, projectId: share.projectId });
    }
    const projectId = [...folders].sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1))[0]?.projectId;
    return projectId === undefined ? null : this.#tell(projectId, top(folders.filter((folder) => folder.projectId === projectId)), least, this.#ledger);
  }

  /** The least free of the filesystems the registered checkouts are on. */
  async free(): Promise<Free | null> {
    let least: Free | null = null;
    for (const repo of this.#repos()) {
      const free = await this.#share(repo.checkout_path);
      if (free !== null && (least === null || free.ratio < least.ratio)) least = free;
    }
    return least;
  }

  async #share(path: string): Promise<Free | null> {
    const space = await this.#ports.free(path);
    return space === null || space.total <= 0 ? null : { path, ...space, ratio: space.free / space.total };
  }

  #repos(): Repo[] {
    return this.#db.all<Repo>("SELECT repository_id, checkout_path, project_id FROM repositories WHERE retired_at IS NULL AND registration = 'REGISTERED' AND project_id IS NOT NULL ORDER BY created_at, repository_id");
  }

  /**
   * Each repository's roots: its registered checkout and its worktrees, each only when git there answers that very folder
   * as its top level and this repository's common directory. Every other registered checkout is looked at as its own.
   */
  async #places(): Promise<Place[]> {
    const checkouts = new Set(await Promise.all(this.#db.all<{ checkout_path: string }>("SELECT checkout_path FROM repositories WHERE retired_at IS NULL")
      .map(async (row) => (await this.#ports.realpath(row.checkout_path)) ?? row.checkout_path)));
    const seen = new Set<string>();
    const places: Place[] = [];
    for (const repo of this.#repos()) {
      const place: Place = { repo, checkout: null, roots: [], skipped: [] };
      places.push(place);
      const real = await this.#ports.realpath(repo.checkout_path);
      const own = real === null ? "not readable" : await this.#where(repo.checkout_path, real);
      if (typeof own === "string") {
        place.skipped.push({ path: repo.checkout_path, bytes: null, note: own });
        continue;
      }
      place.checkout = { path: repo.checkout_path, real: real! };
      // Paths as they were registered or as git keeps them; compared by their real paths.
      const listed = await this.#ports.run("worktrees", repo.checkout_path);
      for (const root of [repo.checkout_path, ...listed.stdout.split("\0").filter((field) => field.startsWith("worktree ")).map((field) => field.slice(9))]) {
        const at = root === repo.checkout_path ? real! : await this.#ports.realpath(root);
        if (at === null || seen.has(at) || (at !== real && checkouts.has(at))) continue;
        seen.add(at);
        const where = at === real ? own : await this.#where(root, at);
        const note = typeof where === "string" ? where : where.common === own.common ? null : `git there answers another repository, ${where.common}`;
        if (note !== null) place.skipped.push({ path: root, bytes: null, note });
        else place.roots.push(root);
      }
    }
    return places;
  }

  /** The common directory git answers at `root` when it answers `real`, root's real path, as its top level; else why not. */
  async #where(root: string, real: string): Promise<{ common: string } | string> {
    const read = await this.#ports.run("where", root);
    const [level, common] = read.stdout.split("\n");
    if (read.code !== 0 || !level || !common) return `git cannot read it: ${firstLine(read)}`;
    const answered = (await this.#ports.realpath(level)) ?? level;
    return answered === real ? { common: (await this.#ports.realpath(common)) ?? common } : `git there answers ${answered} as its top level`;
  }

  /** The direct sub-folders of `root`, its `.git` apart, each with its size. */
  async #folders(root: string): Promise<Folder[]> {
    const found = await this.#ports.run("folders", root, root);
    const folders: Folder[] = [];
    for (const path of found.stdout.split("\0").filter((one) => one !== "")) folders.push({ path, bytes: await this.#size(path), note: null });
    return folders;
  }

  async #size(path: string): Promise<number | null> {
    const kilobytes = /^(\d+)\t/u.exec((await this.#ports.run("size", "/", path)).stdout)?.[1];
    return kilobytes === undefined ? null : Number(kilobytes) * 1024;
  }

  /** A `clean:` path as the project wrote it, measured only when it is where it says, inside the checkout and not through a link. */
  async #named(checkout: { path: string; real: string }, given: string): Promise<Folder> {
    const path = normalize(join(checkout.path, given));
    const rel = relative(checkout.path, path);
    if (isAbsolute(given) || rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) return { path: given, bytes: null, note: "outside the checkout, not measured" };
    const real = await this.#ports.realpath(path);
    if (real === null) return { path, bytes: null, note: "not there" };
    if (real !== join(checkout.real, rel)) return { path, bytes: null, note: "a symbolic link or reached through one, not measured" };
    return { path, bytes: await this.#size(path), note: null };
  }

  #tell(projectId: string, folders: Folder[], free: Free, ledger: Pick<WorkLedger, "add">): string | null {
    const share = `${(free.ratio * 100).toFixed(1)}%`;
    const added = ledger.add({
      projectId,
      flow: "chore",
      title: `Disk ${share} free: your largest folders`,
      request: [
        `${size(free.free)} of ${size(free.total)} is free (${share}) where ${free.path} is. This project's largest folders there:`,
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

const COMMAND_TIMEOUT_MS = 30 * 60 * 1000;
// On macOS nice lowers only the CPU; taskpolicy -b lowers the disk too, and a wide find has held up renders here before.
const LOW = process.platform === "darwin" ? ["/usr/sbin/taskpolicy", "-b"] : ["nice", "-n", "19"];

/** One of `READS` at the lowest priority, its output kept; one that cannot start answers code null. */
const runRead = (read: Read, cwd: string, path = "."): Promise<RunResult> =>
  new Promise((resolve) => {
    const [command, ...args] = READS[read](path);
    // A partial clone must not fetch what it lacks.
    const child = spawn(LOW[0]!, [...LOW.slice(1), command!, ...args], {
      cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const finish = (result: RunResult): void => {
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, stdout: "", stderr: `${command!} did not finish within ${COMMAND_TIMEOUT_MS / 60_000} minutes` });
    }, COMMAND_TIMEOUT_MS);
    timer.unref();
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", (error) => finish({ code: null, stdout: "", stderr: error.message }));
    child.once("close", (code) => finish({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
  });

/** The ports the daemon uses: the reading commands at low priority and the real filesystem, read only. */
export const diskPorts = (): DiskPorts => ({
  run: runRead,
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
