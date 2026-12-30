import { spawn } from "node:child_process";
import { appendFile, lstat, readdir, readFile, realpath, statfs } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { allow, deny, type Decision } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { Db } from "../db/database.ts";
import type { WorkLedger } from "../flow/ledger.ts";

/**
 * The daemon's disk clean-up (docs/prd/FLOW_ENGINE_PRD.md §9.4). It removes only what can certainly be made again, inside
 * the registered repositories: rebuilt folders and finished worktrees, and the paths a repository names under `clean:` in
 * `.agent-control-plane/work.yaml`. Whatever it cannot read or confirm is skipped with the reason and the run goes on.
 * One look, `#mayGo`, decides for the plan, for `show`, and again right before each removal after its size was read.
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
  repositoryId: string;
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
/**
 * The clean-up removes nothing by itself or by command until its smaller version is reviewed and approved: on 2026-12-30 its
 * first pass on the real machine removed worktrees that nobody had agreed to.
 */
export const CLEAN_IS_OFF = "the disk clean-up is off: nothing was removed; `agentctl disk` shows what it would remove";
const QUIET_MS = 12 * HOUR;
const LIVE_SESSIONS = "('STARTING','READY','DRAINING')";
const ORIGIN = "disk-clean:";

const LOCKS = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];
const PYTHON_LOCKS = ["uv.lock", "poetry.lock", "Pipfile.lock", "requirements.txt"];
/**
 * What a web build writes into a `dist`. Any other kind of file there, an installer, an archive, a video or a binary, may be
 * the product, so that `dist` stays: a list of what may go, since a list of what must stay always misses one.
 */
const BUILT = [
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "map", "css", "html", "htm", "json", "wasm", "txt", "xml", "webmanifest",
  "svg", "png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "woff", "woff2", "ttf", "otf", "eot",
];
/** What git leaves in its folder while an operation waits for the person who started it. */
const UNDER_WAY: [string, string][] = [
  ["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"],
  ["rebase-merge", "rebase"], ["rebase-apply", "rebase"], ["BISECT_LOG", "bisect"],
];
const UNKNOWN = "not known to be rebuildable";
const ASK_BYTES = 1024 * 1024 * 1024;

const pulls = z.array(z.object({
  number: z.number().int(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  headRefOid: z.string(),
  headRefName: z.string().optional(),
}));
type Pulls = z.infer<typeof pulls>;

type Read<T> = { ok: true; value: T } | { ok: false; reason: string };

interface Tree {
  path: string;
  /** Its real path; null when it is gone. */
  real: string | null;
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

/** A registered repository as one look found it. */
interface Place {
  repositoryId: string;
  checkout: string;
  /** The real path of the git folder the checkout and its worktrees share. */
  common: string;
  github: string | null;
}

/** What a remote has now: the commit of its HEAD and the tips of its branches and tags. */
interface RemoteRefs {
  head: string | null;
  tips: string[];
}

/**
 * One look at the disk: the plan is one, each removal takes a new one. `memo` holds what this look read, `run` what is read
 * once per run from a remote or from GitHub.
 */
interface Look {
  memo: Map<string, Promise<unknown>>;
  run: Map<string, Promise<unknown>>;
}

const once = <T>(map: Map<string, Promise<unknown>>, key: string, read: () => Promise<T>): Promise<T> => {
  const found = map.get(key) as Promise<T> | undefined;
  if (found) return found;
  const reading = read();
  map.set(key, reading);
  return reading;
};

const firstLine = (result: RunResult): string => (result.stderr.trim() || result.stdout.trim() || `exit ${String(result.code)}`).split("\n")[0]!;

const inside = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/** A `clean:` entry relative to `root`, as it is compared and checked. */
const cleanRel = (root: string, given: string): string => relative(root, normalize(join(root, given)));

const parseWorktrees = (out: string): Omit<Tree, "real">[] => {
  const trees: Omit<Tree, "real">[] = [];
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
  readonly #clean: (repositoryId: string) => readonly string[];
  readonly #gh: string | null;
  readonly #ledger: Pick<WorkLedger, "add"> | null;
  readonly #onProblem: (problem: string) => void;
  readonly #enabled: boolean;
  #queue: Promise<unknown> = Promise.resolve();
  #stopped = false;

  constructor({ db, ports, clean = () => [], gh = null, ledger = null, onProblem = (problem) => process.stderr.write(`disk: ${problem}\n`), enabled = false }: {
    db: Pick<Db, "all" | "get">;
    ports: DiskPorts;
    /** A repository's `clean:` paths as its settings read now; none while they do not read. */
    clean?: (repositoryId: string) => readonly string[];
    gh?: string | null;
    ledger?: Pick<WorkLedger, "add"> | null;
    onProblem?: (problem: string) => void;
    /** Off unless said: the daemon does not say it. */
    enabled?: boolean;
  }) {
    this.#enabled = enabled;
    this.#db = db;
    this.#ports = ports;
    this.#clean = clean;
    this.#gh = gh;
    this.#ledger = ledger;
    this.#onProblem = onProblem;
  }

  /** `disk.show` and `disk.clean` from `agentcpd.work.sock`; the second is refused while the clean-up is off. */
  async handle(method: unknown, params: unknown): Promise<Decision<unknown>> {
    if (method !== "disk.show" && method !== "disk.clean") return deny(ReasonCode.INVALID_ARGUMENT, `unknown disk method ${String(method)}; one of disk.show, disk.clean`);
    if (params != null && (typeof params !== "object" || Object.keys(params).length > 0)) return deny(ReasonCode.INVALID_ARGUMENT, `${method} takes no parameters`);
    if (method === "disk.clean" && !this.#enabled) return deny(ReasonCode.OPERATOR_METHOD_NOT_ALLOWED, CLEAN_IS_OFF);
    try {
      return allow(ReasonCode.OK, method === "disk.show" ? await this.show() : await this.clean());
    } catch (error) {
      return deny(ReasonCode.INTERNAL_ERROR, `${method} failed`, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** What a run now would remove, and what it would skip and why. Removes nothing. */
  show(): Promise<DiskPlan> {
    return this.#serial(async () => this.#checked(await this.#plan(this.#look())));
  }

  /** Refused, whoever asks, unless it was made with `enabled`. */
  clean(): Promise<DiskOutcome> {
    if (!this.#enabled) return Promise.reject(new Error(CLEAN_IS_OFF));
    return this.#serial(async () => {
      const first = this.#look();
      const plan = await this.#plan(first);
      const skips = [...plan.skips];
      const removed: Removal[] = [];
      const kept = new Set<string>();
      for (const removal of plan.removals) {
        // A run is long: the size is read again, then every look of the plan is taken once more, the open files last.
        let why: string | null;
        let bytes = 0;
        if (this.#stopped) why = "the daemon is stopping";
        else if (removal.kind === "worktree" && [...kept].some((path) => inside(path, removal.path))) why = "something in the worktree was not removed";
        else {
          const sized = await this.#du(removal.path);
          if (sized.ok) bytes = sized.value;
          why = sized.ok ? await this.#mayGo(removal, { memo: new Map(), run: first.run }, { openNow: true }) : sized.reason;
        }
        if (why !== null) {
          kept.add(removal.path);
          skips.push({ path: removal.path, reason: why });
          continue;
        }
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
      const asked = free !== null && free.ratio < LOW_FREE ? await this.#askCtos(free, skips, first) : [];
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

  #look(): Look {
    return { memo: new Map(), run: new Map() };
  }

  /** A TEMPORARY repository belongs to one run and is nobody's to clean. */
  #repos(): Repo[] {
    return this.#db.all<Repo>(
      "SELECT repository_id, identity, checkout_path, project_id FROM repositories WHERE retired_at IS NULL AND registration = 'REGISTERED' ORDER BY created_at, repository_id",
    );
  }

  /** A path that is gone is resolved through its nearest parent that is not, so it still compares with real paths. */
  async #real(path: string): Promise<string> {
    const rest: string[] = [];
    for (let at = normalize(path); ; at = dirname(at)) {
      const found = await this.#ports.realpath(at);
      if (found !== null) return join(found, ...rest);
      if (dirname(at) === at) return normalize(path);
      rest.unshift(basename(at));
    }
  }

  async #plan(look: Look): Promise<DiskPlan> {
    const removals: Removal[] = [];
    const skips: Skip[] = [];
    // Every checkout a registration names, a TEMPORARY one as well, is never a candidate.
    const checkouts = new Set(await Promise.all(
      this.#db.all<{ checkout_path: string }>("SELECT checkout_path FROM repositories WHERE retired_at IS NULL").map((row) => this.#real(row.checkout_path)),
    ));
    const seen = new Set<string>();

    for (const repo of this.#repos()) {
      const place = await this.#place(repo.repository_id, look);
      if (typeof place === "string") {
        skips.push({ path: repo.checkout_path, reason: place });
        continue;
      }
      const trees = await this.#trees(place, look);
      if (!trees.ok) {
        skips.push({ path: place.checkout, reason: trees.reason });
        continue;
      }
      const clean = this.#clean(repo.repository_id);
      await this.#planClean(place, place.checkout, clean, removals, skips, look);

      // The first entry is the repository's main worktree; like every registered checkout it is never a candidate.
      for (const { real: path } of trees.value.slice(1)) {
        if (path === null || checkouts.has(path) || seen.has(path)) continue;
        seen.add(path);
        const root = await this.#rootWhy(place, path, look);
        if (root !== null) {
          skips.push({ path, reason: root });
          continue;
        }
        await this.#planClean(place, path, clean, removals, skips, look);
        const done = await this.#doneWhy(place, path, look);
        if (done !== null) {
          skips.push({ path, reason: done });
          continue;
        }
        const read = await this.#statusOf(path, look);
        if (!read.ok) {
          skips.push({ path, reason: read.reason });
          continue;
        }
        const planned = (): string[] => removals.filter((removal) => removal.root === path).map((removal) => removal.path);
        const { candidates, others } = this.#classify(path, read.value.ignored, planned());
        for (const { folder, entries } of candidates) {
          const removal: Removal = { path: folder, kind: "folder", bytes: null, repositoryId: place.repositoryId, checkout: place.checkout, root: path };
          const sized = await this.#sized(removal, look);
          if (sized.ok) removals.push({ ...removal, bytes: sized.value });
          else if (sized.reason === UNKNOWN) others.push(...entries);
          else others.unshift(`${relative(path, folder)}/ (${sized.reason})`);
        }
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
        const removal: Removal = { path, kind: "worktree", bytes: null, repositoryId: place.repositoryId, checkout: place.checkout, root: path };
        const sized = await this.#sized(removal, look, planned());
        if (!sized.ok) {
          skips.push({ path, reason: sized.reason });
          continue;
        }
        const within = removals.filter((one) => one.root === path).reduce((sum, one) => sum + (one.bytes ?? 0), 0);
        removals.push({ ...removal, bytes: Math.max(0, sized.value - within) });
      }
    }
    return { free: await this.free(), removals, skips };
  }

  /** The plan's look at a path, then its size: why not, or how large. */
  async #sized(removal: Removal, look: Look, pending: readonly string[] = []): Promise<Read<number>> {
    const why = await this.#mayGo(removal, look, { pending });
    return why === null ? this.#du(removal.path) : { ok: false, reason: why };
  }

  /**
   * Why `removal` may not go now, or null. The plan, `show` and each removal ask this, the removal after it read the size:
   * the path is still where its repository listed it, no git operation waits there, no live session, open item or open
   * pull request uses it, a folder or worktree holds only finished work, and nothing in the path is more than can be made
   * again. `pending` are the paths of the same worktree that go before it; `openNow` reads the open files, last.
   */
  async #mayGo(removal: Removal, look: Look, { pending = [], openNow = false }: { pending?: readonly string[]; openNow?: boolean } = {}): Promise<string | null> {
    const place = await this.#place(removal.repositoryId, look);
    if (typeof place === "string") return place;
    const root = await this.#rootWhy(place, removal.root, look);
    if (root !== null) return root;
    if (removal.root === place.checkout && (await this.#live(look)).some((workdir) => inside(workdir, removal.path))) return "a live session works in it";
    if (removal.kind !== "clean") {
      const done = await this.#doneWhy(place, removal.root, look);
      if (done !== null) return done;
    }
    const why = removal.kind === "folder" ? await this.#folderWhy(removal, look)
      : removal.kind === "clean" ? await this.#cleanWhy(removal, look)
      : await this.#worktreeWhy(removal, look, pending);
    return why !== null || !openNow ? why : this.#busy(removal.path);
  }

  #place(repositoryId: string, look: Look): Promise<Place | string> {
    return once(look.memo, `place\0${repositoryId}`, async () => {
      const repo = this.#db.get<Repo>(
        "SELECT repository_id, identity, checkout_path, project_id FROM repositories WHERE repository_id = ? AND retired_at IS NULL",
        [repositoryId],
      );
      if (!repo) return "the repository is no longer registered";
      const checkout = await this.#ports.realpath(repo.checkout_path);
      if (checkout === null) return "the checkout cannot be read";
      const where = await this.#where(checkout);
      if (!where.ok) return where.reason;
      return { repositoryId, checkout, common: where.value.common, github: /^github:([^/\s]+\/[^/\s]+)$/iu.exec(repo.identity)?.[1] ?? null };
    });
  }

  /** Where git says the checkout at `path` begins, its own git folder, and the one its worktrees share, as real paths. */
  async #where(path: string): Promise<Read<{ top: string; gitDir: string; common: string }>> {
    const result = await this.#ports.run("git", ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"], path);
    const [top, gitDir, common] = result.stdout.split("\n");
    if (result.code !== 0 || !top || !gitDir || !common) return { ok: false, reason: `git cannot read it: ${firstLine(result)}` };
    return { ok: true, value: { top: await this.#real(top), gitDir: await this.#real(gitDir), common: await this.#real(common) } };
  }

  #trees(place: Place, look: Look): Promise<Read<Tree[]>> {
    return once(look.memo, `trees\0${place.checkout}`, async () => {
      const listed = await this.#ports.run("git", ["worktree", "list", "--porcelain", "-z"], place.checkout);
      if (listed.code !== 0) return { ok: false, reason: `git worktree list failed: ${firstLine(listed)}` };
      const trees: Tree[] = [];
      for (const tree of parseWorktrees(listed.stdout)) trees.push({ ...tree, real: await this.#ports.realpath(tree.path) });
      return { ok: true, value: trees };
    });
  }

  /** The working directories of live sessions, as real paths. */
  #live(look: Look): Promise<string[]> {
    return once(look.memo, "live", async () => Promise.all(this.#db.all<{ workdir: string }>(
      `SELECT workdir FROM sessions WHERE lifecycle IN ${LIVE_SESSIONS} AND workdir IS NOT NULL`,
    ).map((row) => this.#real(row.workdir))));
  }

  #head(root: string, look: Look): Promise<Read<string>> {
    return once(look.memo, `head\0${root}`, async () => {
      const head = await this.#ports.run("git", ["rev-parse", "--verify", "HEAD"], root);
      return head.code === 0 ? { ok: true, value: head.stdout.trim() } : { ok: false, reason: `its HEAD cannot be read: ${firstLine(head)}` };
    });
  }

  #statusOf(root: string, look: Look): Promise<Read<Status>> {
    return once(look.memo, `status\0${root}`, () => this.#status(root));
  }

  /**
   * Why nothing under `root`, the checkout or one of its worktrees, may go now: the git there is not this repository's, or
   * an operation waits in it; and for a worktree, git no longer lists it, it is locked, or a live session, an open item or
   * an open pull request uses it.
   */
  #rootWhy(place: Place, root: string, look: Look): Promise<string | null> {
    return once(look.memo, `root\0${root}`, async () => {
      const where = await this.#where(root);
      if (!where.ok) return where.reason;
      if (where.value.top !== root) return `git's checkout here begins at ${where.value.top}`;
      if (where.value.common !== place.common) return `it is not a worktree of ${place.checkout}: its git is ${where.value.common}`;
      for (const [name, what] of UNDER_WAY) if ((await this.#ports.stat(join(where.value.gitDir, name))) !== null) return `a ${what} is under way in it`;
      if (root === place.checkout) return null;
      const trees = await this.#trees(place, look);
      if (!trees.ok) return trees.reason;
      const tree = trees.value.find((one) => one.real === root);
      if (tree === undefined) return `git does not list it as a worktree of ${place.checkout}`;
      if (tree.locked) return "the worktree is locked";
      if ((await this.#live(look)).some((workdir) => inside(workdir, root))) return "a live session works in it";
      return this.#usedWhy(place, root, tree.branch, look);
    });
  }

  /** Which open item or open pull request uses the worktree: by its name, at its commit, or through its branch. */
  async #usedWhy(place: Place, root: string, branch: string | null, look: Look): Promise<string | null> {
    const open = this.#db.all<{ id: number; repository_id: string | null; pr_number: number | null; vars_json: string }>(
      "SELECT id, repository_id, pr_number, vars_json FROM work_items WHERE state = 'open'",
    );
    const named = [...`${branch ?? ""} ${basename(root)}`.matchAll(/\bw(\d+)\b/gu)].map((match) => Number(match[1])).find((id) => open.some((item) => item.id === id));
    if (named !== undefined) return `open item w${named} uses it`;
    const head = await this.#head(root, look);
    if (!head.ok) return head.reason;
    const mine = open.filter((item) => item.repository_id === place.repositoryId && item.pr_number !== null);
    for (const item of mine) {
      let engine: { head?: unknown; seen?: { head?: unknown } } = {};
      try {
        engine = ((JSON.parse(item.vars_json) as Record<string, unknown>)["$"] ?? {}) as typeof engine;
      } catch {
        // Vars that do not read name no head.
      }
      if (engine.head === head.value || engine.seen?.head === head.value) return `open item w${item.id} has pull request #${item.pr_number!} at its commit`;
    }
    if (place.github === null) return null;
    if (mine.length > 0 && branch !== null) {
      const read = await this.#pulls(place.github, branch, look);
      if (!read.ok) return `whether an open item uses it cannot be read: ${read.reason}`;
      const used = read.value.find((pull) => mine.some((item) => item.pr_number === pull.number));
      if (used) return `open item w${mine.find((item) => item.pr_number === used.number)!.id} uses it through pull request #${used.number}`;
    }
    const opened = await this.#openPulls(place.github, look);
    if (!opened.ok) return `whether a pull request is open at its commit cannot be read: ${opened.reason}`;
    const at = opened.value.find((pull) => pull.headRefOid === head.value || (branch !== null && pull.headRefName === branch));
    return at ? `pull request #${at.number} is open at its ${at.headRefOid === head.value ? "commit" : "branch"}` : null;
  }

  /** Why the worktree is not finished and quiet: its commits are not all on the remote, or something wrote in it. */
  #doneWhy(place: Place, root: string, look: Look): Promise<string | null> {
    return once(look.memo, `done\0${root}`, async () => {
      const trees = await this.#trees(place, look);
      if (!trees.ok) return trees.reason;
      const head = await this.#head(root, look);
      if (!head.ok) return head.reason;
      const done = await this.#finished(place, root, trees.value.find((one) => one.real === root)?.branch ?? null, head.value, look);
      if (done !== null) return done;
      // Files only: removing a folder of the worktree touches its parent folder, which is no sign of work.
      const cutoff = new Date(this.#ports.now() - QUIET_MS).toISOString().replace("T", " ").replace(/\.\d+Z$/u, " +0000");
      const written = await this.#ports.run("find", [root, "-type", "f", "-newermt", cutoff, "-print", "-quit"]);
      if (written.code !== 0) return `whether anything wrote in it for 12 hours cannot be read: ${firstLine(written)}`;
      return written.stdout.trim() === "" ? null : "something wrote in it within 12 hours";
    });
  }

  /**
   * Null when the worktree's work is on the remote now, as `git ls-remote origin` answers this run: its HEAD is in the
   * default branch; or a pull request for its branch is merged or closed and its HEAD is that pull request's head or on a
   * remote branch; or it has no branch and its HEAD is on a remote branch. Otherwise why not.
   */
  async #finished(place: Place, root: string, branch: string | null, head: string, look: Look): Promise<string | null> {
    const remote = await this.#remoteRefs(root, "origin", `origin\0${place.checkout}`, look);
    if (!remote.ok) return `whether its commits are on the remote cannot be read: ${remote.reason}`;
    if (remote.value.head !== null) {
      const merged = await this.#reaches(root, head, [remote.value.head]);
      if (!merged.ok) return `whether its HEAD is in the default branch cannot be read: ${merged.reason}`;
      if (merged.value) return null;
    }
    const onRemote = async (otherwise: string): Promise<string | null> => {
      const pushed = await this.#reaches(root, head, remote.value.tips);
      return !pushed.ok ? `whether its HEAD is on a remote branch cannot be read: ${pushed.reason}` : pushed.value ? null : otherwise;
    };
    // A worktree with no branch only looks at a commit, for a review say: nothing goes on in it, and a pushed commit stays.
    if (branch === null) return onRemote("it has no branch and its HEAD is on no remote branch");
    if (place.github === null) return "its HEAD is not in the default branch and the repository is not on GitHub";
    const read = await this.#pulls(place.github, branch, look);
    if (!read.ok) return `its HEAD is not in the default branch, and its pull requests cannot be read: ${read.reason}`;
    if (read.value.length === 0) return "its HEAD is not in the default branch and no pull request has its branch";
    const opened = read.value.find((pull) => pull.state === "OPEN");
    if (opened) return `pull request #${opened.number} is open`;
    if (read.value.some((pull) => pull.headRefOid === head)) return null;
    return onRemote("its pull request is finished but its HEAD is on no remote branch");
  }

  /** What `remote` has now, asked once per run under `key`: a local remote-tracking ref may be stale, so none is used. */
  #remoteRefs(cwd: string, remote: string, key: string, look: Look): Promise<Read<RemoteRefs>> {
    return once(look.run, `remote\0${key}`, async () => {
      const listed = await this.#ports.run("git", ["ls-remote", "--symref", remote], cwd);
      if (listed.code !== 0) return { ok: false, reason: `git ls-remote ${remote} failed: ${firstLine(listed)}` };
      const refs: RemoteRefs = { head: null, tips: [] };
      for (const line of listed.stdout.split("\n")) {
        const [sha, name] = line.split("\t");
        if (!sha || !name || sha.startsWith("ref:")) continue;
        if (name === "HEAD") refs.head = sha;
        else if (name.startsWith("refs/heads/") || name.startsWith("refs/tags/")) refs.tips.push(sha);
      }
      return { ok: true, value: refs };
    });
  }

  /** Whether `sha` is one of `tips`, or reached from one of them this repository has. */
  async #reaches(cwd: string, sha: string, tips: readonly string[]): Promise<Read<boolean>> {
    if (tips.includes(sha)) return { ok: true, value: true };
    if (tips.length === 0) return { ok: true, value: false };
    const left = await this.#ports.run("git", ["rev-list", "-n", "1", "--ignore-missing", sha, "--not", ...tips], cwd);
    return left.code === 0 ? { ok: true, value: left.stdout.trim() === "" } : { ok: false, reason: `git rev-list failed: ${firstLine(left)}` };
  }

  #pulls(github: string, branch: string, look: Look): Promise<Read<Pulls>> {
    return once(look.run, `pulls\0${github}\0${branch}`, () =>
      this.#readPulls(["pr", "list", "--repo", github, "--head", branch, "--state", "all", "--limit", "100", "--json", "number,state,headRefOid"]));
  }

  #openPulls(github: string, look: Look): Promise<Read<Pulls>> {
    return once(look.run, `open\0${github}`, async () => {
      const read = await this.#readPulls(["pr", "list", "--repo", github, "--state", "open", "--limit", "1000", "--json", "number,state,headRefOid,headRefName"]);
      return read.ok ? { ok: true, value: read.value.filter((pull) => pull.state === "OPEN") } : read;
    });
  }

  async #readPulls(args: string[]): Promise<Read<Pulls>> {
    if (this.#gh === null) return { ok: false, reason: "no gh is configured" };
    const result = await this.#ports.run(this.#gh, args);
    if (result.code !== 0) return { ok: false, reason: `gh failed: ${firstLine(result)}` };
    try {
      const parsed = pulls.safeParse(JSON.parse(result.stdout));
      return parsed.success ? { ok: true, value: parsed.data } : { ok: false, reason: "gh answered something else than a list of pull requests" };
    } catch {
      return { ok: false, reason: "gh's answer is not JSON" };
    }
  }

  async #status(root: string): Promise<Read<Status>> {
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

  /** The ignored folders, and `__pycache__` folders whose files git ignores one by one, that might go; and the rest. */
  #classify(root: string, ignored: string[], planned: string[]): { candidates: { folder: string; entries: string[] }[]; others: string[] } {
    const candidates: { folder: string; entries: string[] }[] = [];
    const others: string[] = [];
    const pyc = new Map<string, string[]>();
    for (const entry of ignored) {
      const path = join(root, entry);
      if (planned.some((covered) => inside(path, covered))) continue;
      if (entry.endsWith("/")) candidates.push({ folder: path.replace(/\/+$/u, ""), entries: [entry] });
      else if (basename(dirname(path)) === "__pycache__" && path.endsWith(".pyc")) pyc.set(dirname(path), [...(pyc.get(dirname(path)) ?? []), entry]);
      else others.push(entry);
    }
    for (const [folder, entries] of pyc) candidates.push({ folder, entries });
    return { candidates, others };
  }

  /** What git sees as the worktree's own under `path`: a change, a file it was told not to look at, a file not ignored. */
  #own(root: string, status: Status, path: string): string | undefined {
    return [...status.changed, ...status.hidden, ...status.untracked].find((entry) => inside(join(root, entry).replace(/\/+$/u, ""), path));
  }

  async #folderWhy(removal: Removal, look: Look): Promise<string | null> {
    const kind = await this.#ports.stat(removal.path);
    if (kind !== "dir") return kind === null ? "it is gone" : "it is not a folder";
    const status = await this.#statusOf(removal.root, look);
    if (!status.ok) return status.reason;
    // A file taken out of git with `git rm --cached` and kept on disk is somebody's edit.
    const own = this.#own(removal.root, status.value, removal.path);
    if (own !== undefined) return `git sees ${own} in it as changed or not ignored`;
    // A `__pycache__` git ignores file by file goes only with files it ignores.
    const files = status.value.ignored.includes(`${relative(removal.root, removal.path)}/`) ? null
      : new Set(status.value.ignored.filter((entry) => dirname(join(removal.root, entry)) === removal.path).map((entry) => basename(entry)));
    return this.#kept(removal.path, files, look);
  }

  /** A `clean:` path is still listed, inside, ignored, nobody's edit, and holds nothing more than a rebuilt folder may. */
  async #cleanWhy(removal: Removal, look: Look): Promise<string | null> {
    const rel = relative(removal.root, removal.path);
    const target = await this.#cleanTarget(removal.root, rel);
    if (target === null) return "it is gone";
    if ("why" in target) return target.why;
    if (!this.#clean(removal.repositoryId).some((given) => cleanRel(removal.root, given) === rel)) return `clean: ${rel} is not in the settings as they read now`;
    // check-ignore answers 1 for a tracked file.
    const ignored = await this.#ports.run("git", ["check-ignore", "-q", "--", rel], removal.root);
    if (ignored.code !== 0) return ignored.code === 1 ? `clean: ${rel} is not ignored by git` : `clean: git check-ignore failed: ${firstLine(ignored)}`;
    const status = await this.#statusOf(removal.root, look);
    if (!status.ok) return status.reason;
    const own = this.#own(removal.root, status.value, removal.path);
    if (own !== undefined) return `git sees ${own} in it as changed or not ignored`;
    return this.#contentKept(removal.path, look);
  }

  async #worktreeWhy(removal: Removal, look: Look, pending: readonly string[]): Promise<string | null> {
    const read = await this.#statusOf(removal.path, look);
    if (!read.ok) return read.reason;
    const left = [
      ...read.value.changed, ...read.value.hidden, ...read.value.untracked,
      ...read.value.ignored.filter((entry) => !pending.some((path) => inside(join(removal.path, entry).replace(/\/+$/u, ""), path))),
    ];
    return left.length === 0 ? null : `the worktree stays: ${left[0]} is in it`;
  }

  /** Null when the table below rebuilds the folder and nothing in it is more than that; otherwise why it stays. */
  async #kept(folder: string, ignoredFiles: Set<string> | null, look: Look): Promise<string | null> {
    if (!(await this.#rebuilt(folder, ignoredFiles))) return UNKNOWN;
    return this.#contentKept(folder, look);
  }

  /**
   * Why what is in a folder is more than a build makes: a git repository of its own, a bare one too; in a `.build` a clone
   * SwiftPM made with edits or at a commit its remote lacks; in DerivedData a test result or an archive; in a `dist` a kind
   * of file a web build does not write; in a Rust `target` a bundle. Null when nothing is.
   */
  async #contentKept(folder: string, look: Look): Promise<string | null> {
    const clones = basename(folder) === ".build" ? [join(folder, "checkouts"), join(folder, "repositories")] : [];
    const prune = clones.length > 0 ? ["(", "-path", clones[0]!, "-o", "-path", clones[1]!, ")", "-prune", "-o"] : [];
    const found = await this.#ports.run("find", [folder, ...prune, "(", "-name", ".git", "-o", "(", "-type", "f", "-name", "HEAD", ")", ")", "-print"]);
    if (found.code !== 0) return `what is in it cannot be read: ${firstLine(found)}`;
    for (const line of found.stdout.split("\n").filter((one) => one !== "")) {
      if (basename(line) === ".git") return `it holds a git repository, ${relative(folder, dirname(line)) || "."}`;
      const dir = dirname(line);
      if ((await this.#ports.stat(join(dir, "objects"))) === "dir" && (await this.#ports.stat(join(dir, "refs"))) === "dir") {
        return `it holds a bare git repository, ${relative(folder, dir) || "."}`;
      }
    }
    for (const parent of clones) {
      if ((await this.#ports.stat(parent)) === null) continue;
      const names = await this.#ports.list(parent);
      if (names === null) return `what is in ${relative(folder, parent)} cannot be read`;
      for (const name of names) {
        const why = await this.#cloneWhy(join(parent, name), folder, look);
        if (why !== null) return why;
      }
    }
    // Xcode keeps a test run only as an `.xcresult` in DerivedData; Tauri puts its installers into `target/**/bundle`.
    const kind = basename(folder);
    const test = kind === "DerivedData" ? ["-type", "d", "(", "-name", "*.xcresult", "-o", "-name", "*.xcarchive", ")"]
      : kind === "dist" ? ["-type", "f", "!", "(", "-name", ".DS_Store", ...BUILT.flatMap((extension) => ["-o", "-iname", `*.${extension}`]), ")"]
      : kind === "target" ? ["-type", "f", "-path", "*/bundle/*"]
      : null;
    if (test === null) return null;
    const product = await this.#ports.run("find", [folder, ...test, "-print", "-quit"]);
    if (product.code !== 0) return `what is in it cannot be read: ${firstLine(product)}`;
    const named = basename(product.stdout.trim());
    if (named === "") return null;
    return kind === "DerivedData" ? `it holds ${named}, a test result or an archive`
      : kind === "dist" ? `it holds ${named}, a kind of file a build does not make, which may be a product`
      : `it holds ${named}, an installer a bundle made`;
  }

  /**
   * Why a clone SwiftPM made in `.build/checkouts` or `.build/repositories` keeps the `.build`: it is not a clone of its own,
   * a checkout has edits, or it stands at a commit its own remote does not have now. A checkout's remote is the mirror beside
   * it, which goes too, so the mirror's remote is asked.
   */
  async #cloneWhy(path: string, build: string, look: Look): Promise<string | null> {
    const rel = relative(build, path);
    const bare = basename(dirname(path)) === "repositories";
    if ((await this.#ports.stat(path)) !== "dir") return `it holds ${rel}, which is not a clone`;
    const where = await this.#ports.run("git", ["rev-parse", "--path-format=absolute", "--is-bare-repository", bare ? "--git-dir" : "--show-toplevel"], path);
    const [isBare, at] = where.stdout.split("\n");
    if (where.code !== 0 || isBare !== String(bare) || !at || (await this.#real(at)) !== path) return `it holds ${rel}, which is not a clone SwiftPM made`;
    if (!bare) {
      const edits = await this.#ports.run("git", ["status", "--porcelain=v1", "-z", "--untracked-files=normal"], path);
      if (edits.code !== 0) return `whether ${rel} has edits cannot be read: ${firstLine(edits)}`;
      if (edits.stdout !== "") return `${rel} has edits`;
    }
    const head = await this.#ports.run("git", ["rev-parse", "--verify", "HEAD"], path);
    if (head.code !== 0) return `the commit ${rel} stands at cannot be read: ${firstLine(head)}`;
    const origin = async (from: string): Promise<string | null> => {
      const url = await this.#ports.run("git", ["config", "--get", "remote.origin.url"], from);
      return url.code === 0 && url.stdout.trim() !== "" ? url.stdout.trim() : null;
    };
    const local = async (url: string): Promise<string | null> =>
      isAbsolute(url) ? this.#real(url) : url.startsWith("file://") ? this.#real(fileURLToPath(url)) : null;
    let url = await origin(path);
    const mirror = url === null ? null : await local(url);
    if (mirror !== null && inside(mirror, build)) url = await origin(mirror);
    if (url === null) return `${rel} has no remote`;
    const near = await local(url);
    if (near !== null && inside(near, build)) return `${rel}'s remote is in the same folder`;
    const refs = await this.#remoteRefs(path, url, url, look);
    if (!refs.ok) return `whether ${rel} stands at a commit its remote has cannot be read: ${refs.reason}`;
    const reached = await this.#reaches(path, head.stdout.trim(), [...(refs.value.head === null ? [] : [refs.value.head]), ...refs.value.tips]);
    if (!reached.ok) return `whether ${rel} stands at a commit its remote has cannot be read: ${reached.reason}`;
    return reached.value ? null : `${rel} stands at a commit its remote does not have`;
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
        // `name.cpython-312.pyc` is made again from `name.py` beside the folder, and from nothing else.
        const names = await this.#ports.list(folder);
        if (names === null) return false;
        for (const name of names) {
          if (!name.endsWith(".pyc") || (ignoredFiles !== null && !ignoredFiles.has(name)) || !(await file(`${name.split(".")[0]!}.py`))) return false;
        }
        return true;
      }
      default:
        return false;
    }
  }

  /** Where a `clean:` entry is under `root`, or why it may not be one; null when nothing is there. */
  async #cleanTarget(root: string, given: string): Promise<{ path: string } | { why: string } | null> {
    const rel = cleanRel(root, given);
    if (isAbsolute(given) || rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return { why: `clean: ${given} is not a path inside the repository` };
    if (rel.split(sep).includes(".git")) return { why: `clean: ${given} is in git's own folder` };
    let at = root;
    for (const part of rel.split(sep)) {
      at = join(at, part);
      const kind = await this.#ports.stat(at);
      if (kind === null) return null;
      if (kind === "link") return { why: `clean: ${given} goes through a symbolic link, ${at}` };
    }
    return { path: join(root, rel) };
  }

  /** The `clean:` paths under `root` that may go, with their sizes; the others are skipped with why. */
  async #planClean(place: Place, root: string, paths: readonly string[], removals: Removal[], skips: Skip[], look: Look): Promise<void> {
    for (const given of paths) {
      const target = await this.#cleanTarget(root, given);
      if (target === null) continue;
      if ("why" in target) {
        skips.push({ path: given, reason: target.why });
        continue;
      }
      if (removals.some((removal) => removal.path === target.path)) continue;
      const removal: Removal = { path: target.path, kind: "clean", bytes: null, repositoryId: place.repositoryId, checkout: place.checkout, root };
      const sized = await this.#sized(removal, look);
      if (sized.ok) removals.push({ ...removal, bytes: sized.value });
      else skips.push({ path: target.path, reason: sized.reason });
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

  /** The size of what is at `path`; one that cannot be read, even in part, keeps it. */
  async #du(path: string): Promise<Read<number>> {
    const result = await this.#ports.run("du", ["-sk", path]);
    const kilobytes = Number(/^(\d+)/u.exec(result.stdout)?.[1] ?? NaN);
    return result.code === 0 && Number.isSafeInteger(kilobytes) ? { ok: true, value: kilobytes * 1024 } : { ok: false, reason: `its size cannot be read: ${firstLine(result)}` };
  }

  /**
   * One item per project for its CTO naming its five largest ignored folders of 1 GB or more that stayed, each with why,
   * unless one it was given is still open. No item when there is no such folder.
   */
  async #askCtos(free: Free, skips: Skip[], look: Look): Promise<string[]> {
    if (this.#ledger === null) return [];
    const asked: string[] = [];
    const projects = [...new Set(this.#repos().map((repo) => repo.project_id).filter((id): id is string => id !== null))];
    for (const projectId of projects) {
      const prefix = `${ORIGIN}${projectId}:`;
      if (this.#db.get("SELECT 1 FROM work_items WHERE state = 'open' AND substr(origin, 1, length(?)) = ?", [prefix, prefix])) continue;
      const largest = await this.#largestIgnored(projectId, skips, look);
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
  async #largestIgnored(projectId: string, skips: Skip[], look: Look): Promise<{ path: string; bytes: number; reason: string }[]> {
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
          if (bytes.ok && bytes.value >= ASK_BYTES) found.push({ path, bytes: bytes.value, root, main: at === 0 || root === (await this.#ports.realpath(repo.checkout_path)) });
        }
      }
    }
    const largest = found.sort((a, b) => b.bytes - a.bytes).slice(0, 5);
    const reasons: { path: string; bytes: number; reason: string }[] = [];
    for (const folder of largest) {
      const kept = await this.#kept(folder.path, null, look);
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
// Under the C locale lsof writes a Korean path as \xNN bytes, which match no real path.
const UTF8 = process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";

/** A command at the lowest priority, its output kept; a command that cannot start answers code null. */
const runLow = (command: string, args: readonly string[], cwd?: string): Promise<RunResult> =>
  new Promise((resolve) => {
    const child = spawn(LOW[0]!, [...LOW.slice(1), command, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", LC_ALL: command === "lsof" ? UTF8 : "C" },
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
