import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { z } from "zod";

import type { Clock } from "../core/clock.ts";
import { parseGitHubIdentity } from "../core/ids.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import { Role, roleKeyFor } from "../domain/types.ts";
import { ciVerdict, type Check, type FailedCheck, type PullRequest } from "./ci-verdict.ts";
import { defaultFlowsDir, nodeOf, parseFlow, type Flow } from "./flow-file.ts";
import { ENGINE_VARS_KEY, flowProblems } from "./flow-source.ts";
import type { ConfigEntry, GhExec, GitHub, Read, RepositoryState } from "./github-state.ts";
import type { Flows, PrObservation, WorkItem, WorkLedger } from "./ledger.ts";
import { settingsProblem, type WorkSettings } from "./project-settings.ts";
import { defaultConfigDir, syncCopy, type BrokenFile } from "./repo-config.ts";

/**
 * The pass that moves items on what GitHub shows (docs/prd/FLOW_ENGINE_PRD.md §6.6, §8, §9). For one repository it reads
 * the state once and then, from that state alone: keeps the copy of `.agent-control-plane/` on the default branch, links a
 * pull request of the owner's to the item its `w<number>` names (one merged since the last read too), observes every open
 * item's pull request, starts again a run whose job never got a runner, adopts the owner's pull request that names no item,
 * tells the owner of a dropped item's pull request merged after the drop, and gives the CTO an item when the default branch
 * turns red.
 *
 * An answer GitHub did not give moves nothing: a read that fails or is partial changes nothing and is read again at the next
 * pass. One item, pull request or repository that cannot be read or observed does not hold back the others; each problem is
 * reported once per distinct reason. Passes for one repository never overlap: a request during a pass makes one more after.
 */

export interface RepositoryToRead {
  repositoryId: string;
  projectId: string;
  owner: string;
  name: string;
  /** Read only because an open item names it: its items are followed, but nothing new is made from it. */
  follow: boolean;
}

/** The tip of a repository's default branch and the checks of that commit; null for a repository with no commit. */
export interface BranchTip {
  branch: string;
  sha: string;
  /** At most the first 100; a failure among them is a failure. */
  checks: Check[];
}

export interface TipReader {
  defaultBranchTip(owner: string, name: string, signal?: AbortSignal): Promise<Read<BranchTip | null>>;
}

const DROPPED_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** How far GitHub's clock and this one may be apart, and a read's start from the moment GitHub answered it. */
const SKEW_MS = 5 * 60 * 1000;
const LOG_CHARACTERS = 6_000;
/** GitHub's `run_attempt` up to which a run whose job got no runner is started again: two extra tries (§8). */
const LAST_RERUN_ATTEMPT = 2;
/** How many times one pass observes one item: an item that moved into a wait is observed again with the same state. */
const ROUNDS = 6;
/** GitHub works `mergeable` out after a read: a pull request where only that stands before `pass` is read again. */
const MERGEABLE_READS = 3;
const MERGEABLE_PAUSE_MS = 5_000;
/** GitHub may not show a pull request just made yet: a 404 is asked again after this pause. */
const MISSING_PAUSE_MS = 10_000;

/**
 * The item a pull request names: `w<number>` as a whole word in its branch, else the one number its body names on a line
 * of its own, as `w12` or `Work: w12`. A number used as an example in the text names nothing, and a body that names
 * several items is about them, not of one of them, and names none.
 */
export const itemNamed = (pull: Pick<PullRequest, "headRefName" | "body">): number | null => {
  const inBranch = /\bw(\d+)\b/u.exec(pull.headRefName);
  if (inBranch) return Number(inBranch[1]);
  const inBody = new Set(pull.body.split(/\r?\n/u).flatMap((line) => {
    const named = /^\s*(?:work:\s*)?w(\d+)\s*$/iu.exec(line);
    return named ? [Number(named[1])] : [];
  }));
  return inBody.size === 1 ? [...inBody][0]! : null;
};

/**
 * Why a file of `.agent-control-plane/` does not read, or null: what `FlowSource` and `ProjectSettings` would refuse, so the
 * copy keeps only what they can use. A flow's briefs must be among `paths` or shipped.
 */
export const configProblem = (path: string, text: string | null, paths: ReadonlySet<string>): string | null => {
  if (text === null) return "it is not text, or too large to be read";
  if (path === "work.yaml") return settingsProblem(text);
  if (!path.endsWith(".yaml")) return null;
  const name = path.slice("flows/".length, -".yaml".length);
  const parsed = parseFlow(text);
  if (!parsed.ok) return parsed.problems.join("; ");
  const problems = [
    ...flowProblems(parsed.flow, name),
    ...Object.entries(parsed.flow.nodes).flatMap(([node, def]) =>
      def.kind === "task" && !paths.has(`flows/${def.brief}`) && !existsSync(join(defaultFlowsDir(), def.brief)) ? [`${node}: brief ${def.brief} does not exist`] : []),
  ];
  return problems.length > 0 ? problems.join("; ") : null;
};

/** The files of the copy a flow needs to read: the briefs it names that ACP does not ship. */
export const configNeeds = (path: string, text: string): string[] => {
  const parsed = parseFlow(text);
  if (!parsed.ok) return [];
  return Object.values(parsed.flow.nodes).flatMap((def) =>
    def.kind === "task" && !existsSync(join(defaultFlowsDir(), def.brief)) ? [`${path.slice(0, path.lastIndexOf("/") + 1)}${def.brief}`] : []);
};

const TIP_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name target { ... on Commit { oid statusCheckRollup { contexts(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes {
      __typename
      ... on CheckRun { name status conclusion startedAt completedAt detailsUrl steps(first: 1) { totalCount } checkSuite { app { databaseId } workflowRun { databaseId workflow { databaseId } } } }
      ... on StatusContext { context state createdAt targetUrl }
    } } } } } }
  }
}`;

const tipAnswer = z.object({
  data: z.object({
    repository: z.object({
      defaultBranchRef: z.object({
        name: z.string(),
        target: z.object({
          oid: z.string().min(1),
          statusCheckRollup: z.object({
            contexts: z.object({
              pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }).optional(),
              nodes: z.array(z.record(z.string(), z.unknown())),
            }),
          }).nullable(),
        }),
      }).nullable(),
    }),
  }),
});

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const int = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) ? value : null);

const tipCheckOf = (node: Record<string, unknown>): Check | null => {
  if (node["__typename"] === "StatusContext") {
    const context = text(node["context"]);
    const state = text(node["state"]);
    return context === null || state === null ? null : { kind: "status", context, state, createdAt: text(node["createdAt"]), url: text(node["targetUrl"]) };
  }
  const name = text(node["name"]);
  const status = text(node["status"]);
  if (node["__typename"] !== "CheckRun" || name === null || status === null) return null;
  const suite = node["checkSuite"] as { app?: { databaseId?: unknown } | null; workflowRun?: { databaseId?: unknown; workflow?: { databaseId?: unknown } | null } | null } | null | undefined;
  const run = suite?.workflowRun;
  return {
    kind: "check",
    name,
    status,
    conclusion: text(node["conclusion"]),
    startedAt: text(node["startedAt"]),
    completedAt: text(node["completedAt"]),
    steps: int((node["steps"] as { totalCount?: unknown } | null | undefined)?.totalCount),
    runId: int(run?.databaseId),
    workflowId: int(run?.workflow?.databaseId),
    appId: int(suite?.app?.databaseId),
    url: text(node["detailsUrl"]),
  };
};

/** At most this many pages of a tip's checks are read: a hundred each. */
const TIP_PAGES = 20;

/** The default branch's tip through `gh api graphql`, its checks page by page. */
export const ghTipReader = (exec: GhExec): TipReader => ({
  async defaultBranchTip(owner, name, signal) {
    const checks: Check[] = [];
    let tip: { branch: string; sha: string } | null = null;
    let after: string | null = null;
    for (let page = 0; page < TIP_PAGES; page += 1) {
      const result = await exec(
        ["api", "graphql", "-f", `query=${TIP_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, ...(after === null ? [] : ["-f", `after=${after}`])],
        { timeoutMs: 60_000, maxBytes: 8 * 1024 * 1024, ...(signal === undefined ? {} : { signal }) },
      );
      if (result.failure !== null) return { ok: false, reason: result.failure };
      if (result.code !== 0) return { ok: false, reason: `gh exited ${result.code ?? "by a signal"}: ${(result.stderr || result.stdout).trim().split("\n")[0]?.slice(0, 300) ?? ""}` };
      let parsed: ReturnType<typeof tipAnswer.safeParse>;
      try {
        parsed = tipAnswer.safeParse(JSON.parse(result.stdout));
      } catch {
        return { ok: false, reason: "the answer is not JSON" };
      }
      if (!parsed.success) return { ok: false, reason: "the answer has no default branch" };
      const ref = parsed.data.data.repository.defaultBranchRef;
      if (ref === null) return { ok: true, value: null };
      // A tip that moved while its checks were paged is read again at the next pass.
      if (tip !== null && ref.target.oid !== tip.sha) return { ok: false, reason: "the default branch moved while its checks were read" };
      tip = { branch: ref.name, sha: ref.target.oid };
      const contexts = ref.target.statusCheckRollup?.contexts;
      for (const node of contexts?.nodes ?? []) {
        const check = tipCheckOf(node);
        if (check !== null) checks.push(check);
      }
      if (contexts?.pageInfo?.hasNextPage !== true || contexts.pageInfo.endCursor === null) return { ok: true, value: { ...tip, checks } };
      after = contexts.pageInfo.endCursor;
    }
    return { ok: false, reason: `the default branch has more checks than ${TIP_PAGES} pages` };
  },
});

const leadsToCi = (flow: Flow, next: Record<string, string>): boolean =>
  Object.values(next).some((target) => {
    const to = nodeOf(flow, target);
    return to?.kind === "wait" && to.for === "github.checks";
  });

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Whole seconds: GitHub gives commit and merge times to the second. */
const second = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

/** An item a pull request of this repository can be linked to: one of this repository, or one of none of its project. */
const linkable = (pass: Pass, item: WorkItem): boolean =>
  item.repositoryId === pass.repo.repositoryId || (item.repositoryId === null && item.projectId === pass.repo.projectId);

/** What an observation of an open item depends on: its repository, its pull request and its open step. */
const stateKey = (repositoryId: string | null, pr: number | null, step: string | null): string => `${repositoryId ?? ""}|${pr ?? ""}|${step ?? ""}`;
const stateOf = (item: WorkItem | null): string | null => (item?.state === "open" ? stateKey(item.repositoryId, item.pr, item.open?.id ?? null) : null);

interface Pass {
  repo: RepositoryToRead;
  where: string;
  state: RepositoryState;
  settings: WorkSettings;
  moved: boolean;
  observed: Set<number>;
  /** Each open item as it was when the read began (`stateOf`): a step opened after that learns nothing from the read. */
  atRead: Map<number, string>;
  /** Every pull request that could be linked was linked without an error: what merged before the read need not be read again. */
  clean: boolean;
  /** Pull requests that named an open item while it had another one, read by number now that it has none. */
  named: number[];
}

export class PrReader {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #audit: AuditLog;
  readonly #ledger: WorkLedger;
  readonly #flows: Flows;
  readonly #settings: (repositoryId: string) => WorkSettings;
  readonly #delivery: { deliverOpenSteps(): unknown };
  readonly #github: GitHub | null;
  readonly #tips: TipReader | null;
  readonly #configDir: string | null;
  readonly #pause: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly #onProblem: (problem: string) => void;
  #started = false;
  #stopped = false;
  #abort = new AbortController();
  readonly #slots = new Map<string, { again: boolean; done: Promise<void> }>();
  /** Where the last read of each repository's merged pull requests stopped short, to read on from at the next. */
  readonly #mergedFrom = new Map<string, string>();
  /** What each problem was last reported as, so a problem that stays is not reported again on every pass. */
  readonly #reported = new Map<string, string>();

  constructor({
    db, clock, audit, ledger, flows, settings, delivery, github, tips = null, configDir = defaultConfigDir(db),
    pause = (ms, signal) => sleep(ms, undefined, { signal }).catch(() => undefined),
    onProblem = (problem) => process.stderr.write(`work: ${problem}\n`),
  }: {
    db: Db;
    clock: Clock;
    audit: AuditLog;
    ledger: WorkLedger;
    flows: Flows;
    /** A repository's own settings, by repository id. */
    settings: (repositoryId: string) => WorkSettings;
    delivery: { deliverOpenSteps(): unknown };
    /** Null reads nothing: a control plane that is not the daemon's has no `gh` to run. */
    github: GitHub | null;
    /** Reads the default branch's tip; null watches no default branch. */
    tips?: TipReader | null;
    /** Where the copies of `.agent-control-plane/` from each default branch are kept; null keeps none. */
    configDir?: string | null;
    /** The wait before a pull request is read again; a stop ends it. */
    pause?: (ms: number, signal: AbortSignal) => Promise<void>;
    onProblem?: (problem: string) => void;
  }) {
    this.#tips = tips;
    this.#pause = pause;
    this.#db = db;
    this.#clock = clock;
    this.#audit = audit;
    this.#ledger = ledger;
    this.#flows = flows;
    this.#settings = settings;
    this.#delivery = delivery;
    this.#github = github;
    this.#configDir = configDir;
    this.#onProblem = onProblem;
  }

  /** Passes run from now on: the daemon's start, which reads every repository once. */
  start(): Promise<void> {
    if (this.#github === null) return Promise.resolve();
    this.#started = true;
    this.#stopped = false;
    if (this.#abort.signal.aborted) this.#abort = new AbortController();
    return this.readAll();
  }

  /** Ends the passes: what runs is stopped, its `gh` killed, and waited for. A pass stopped midway writes nothing more. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#abort.abort();
    await Promise.allSettled([...this.#slots.values()].map((slot) => slot.done));
  }

  /** A pass for every repository read, and a read of the flows and settings of every other primary one. */
  async readAll(): Promise<void> {
    let repositories: RepositoryToRead[];
    try {
      repositories = [...this.repositories(), ...this.#configOnly()];
    } catch (error) {
      this.#report("repositories", `the repositories to read could not be listed: ${messageOf(error)}`);
      return;
    }
    this.#clear("repositories");
    await Promise.all(repositories.map((repo) => this.request(repo.repositoryId)));
  }

  /** A pass for one repository, by id or `owner/name`, now: what a webhook calls. */
  readNow(repository: string): Promise<void> {
    const wanted = repository.toLowerCase();
    let found: RepositoryToRead | undefined;
    try {
      found = [...this.repositories(), ...this.#configOnly()]
        .find((repo) => repo.repositoryId === repository || `${repo.owner}/${repo.name}`.toLowerCase() === wanted);
    } catch (error) {
      this.#report("repositories", `the repositories to read could not be listed: ${messageOf(error)}`);
    }
    return found ? this.request(found.repositoryId) : Promise.resolve();
  }

  /** A pass for one repository; asked during one, exactly one more runs after it. Resolves when the passes are done. */
  request(repositoryId: string): Promise<void> {
    if (!this.#started || this.#stopped || this.#github === null) return Promise.resolve();
    const running = this.#slots.get(repositoryId);
    if (running) {
      running.again = true;
      return running.done;
    }
    const slot = { again: false, done: Promise.resolve() };
    slot.done = (async () => {
      try {
        do {
          slot.again = false;
          await this.#pass(repositoryId).catch((error: unknown) => {
            this.#report(`pass:${repositoryId}`, `a pass over repository ${repositoryId} failed and runs again at the next one: ${messageOf(error)}`);
          });
        } while (slot.again && !this.#stopped);
      } finally {
        this.#slots.delete(repositoryId);
      }
    })();
    this.#slots.set(repositoryId, slot);
    return slot.done;
  }

  /**
   * Steps a write just opened. An item that entered a wait, or whose step that leads to ci opened while it has a PR, has its
   * repository read at once: the wait sees what is there now, and the step learns the head it starts from.
   */
  stepsOpened(stepIds: readonly string[]): void {
    if (!this.#started || this.#stopped) return;
    const repositories = new Set<string>();
    for (const stepId of stepIds) {
      try {
        const row = this.#db.get<{ node: string; repository_id: string | null; pr_number: number | null; flow: string; project_id: string }>(
          `SELECT s.node, i.repository_id, i.pr_number, i.flow, i.project_id FROM work_steps s JOIN work_items i ON i.id = s.item_id
            WHERE s.id = ? AND s.ended_at IS NULL`,
          [stepId],
        );
        if (!row?.repository_id) continue;
        const lookup = this.#flows.flowFor(row.project_id, row.flow, row.repository_id);
        const node = lookup.ok ? nodeOf(lookup.flow, row.node) : undefined;
        if (!lookup.ok || node === undefined) continue;
        if (node.kind === "wait" || (row.pr_number !== null && node.kind === "task" && leadsToCi(lookup.flow, node.next))) {
          repositories.add(row.repository_id);
        }
      } catch {
        // The periodic pass reads it anyway.
      }
    }
    for (const repositoryId of repositories) void this.request(repositoryId);
  }

  /**
   * The repositories read: the primary ones, with a GitHub remote, of projects neither retired nor suspended that have an
   * ACTIVE CTO binding or whose settings name the project whose CTO does their work; and every repository an open item
   * names, whatever its project, role or binding, so a merge is seen while nobody holds the CTO role (`follow`).
   */
  repositories(): RepositoryToRead[] {
    const watched = this.#primaries().filter((row) => {
      const cto = this.#db.get("SELECT 1 FROM assignments WHERE role_key = ? AND status = 'ACTIVE'", [
        roleKeyFor(Role.PRIMARY_CTO, { projectId: row.projectId }),
      ]) !== undefined;
      return cto || this.#settings(row.repositoryId).cto !== null;
    });
    const named = this.#db.all<{ repository_id: string; identity: string; project_id: string }>(
      `SELECT r.repository_id, r.identity,
              COALESCE(r.project_id, (SELECT i.project_id FROM work_items i WHERE i.repository_id = r.repository_id AND i.state = 'open' ORDER BY i.id LIMIT 1)) AS project_id
         FROM repositories r
        WHERE EXISTS (SELECT 1 FROM work_items i WHERE i.repository_id = r.repository_id AND i.state = 'open')
        ORDER BY r.created_at, r.repository_id`,
    ).flatMap((row) => {
      const remote = parseGitHubIdentity(row.identity);
      if (!remote || watched.some((one) => one.repositoryId === row.repository_id)) return [];
      return [{ repositoryId: row.repository_id, projectId: row.project_id, owner: remote.owner, name: remote.repo, follow: true }];
    });
    return [...watched, ...named];
  }

  /** The registered primary GitHub repositories of projects neither retired nor suspended. */
  #primaries(): RepositoryToRead[] {
    return this.#db.all<{ repository_id: string; identity: string; project_id: string }>(
      `SELECT r.repository_id, r.identity, r.project_id FROM repositories r JOIN projects p ON p.project_id = r.project_id
        WHERE r.repository_role = 'primary' AND r.retired_at IS NULL AND r.registration = 'REGISTERED'
          AND p.retired_at IS NULL AND p.suspended = 0
        ORDER BY r.created_at, r.repository_id`,
    ).flatMap((row) => {
      const remote = parseGitHubIdentity(row.identity);
      return remote ? [{ repositoryId: row.repository_id, projectId: row.project_id, owner: remote.owner, name: remote.repo, follow: false }] : [];
    });
  }

  /**
   * The primary repositories not read for their pull requests: only their flows and settings are, so a `cto:` added on the
   * default branch is seen. None when no copies are kept.
   */
  #configOnly(): RepositoryToRead[] {
    if (this.#configDir === null) return [];
    const read = new Set(this.repositories().map((repo) => repo.repositoryId));
    return this.#primaries().filter((repo) => !read.has(repo.repositoryId));
  }

  // ---- one pass -----------------------------------------------------------------------------------------------------

  async #pass(repositoryId: string): Promise<void> {
    const github = this.#github!;
    const problem = `read:${repositoryId}`;
    let pass: Omit<Pass, "state">;
    let rows: { id: number; pr_number: number }[];
    let attachedAt: string;
    let since: string | null;
    let lastRead: string | null;
    let readStart: string;
    try {
      const repo = this.repositories().find((one) => one.repositoryId === repositoryId);
      if (!repo) {
        const only = this.#configOnly().find((one) => one.repositoryId === repositoryId);
        if (only) await this.#configPass(only);
        return;
      }
      pass = {
        repo, where: `${repo.owner}/${repo.name}`, settings: this.#settings(repo.repositoryId), moved: false, observed: new Set(), atRead: new Map(), clean: true,
        named: this.#ledger.namedPrs(repositoryId),
      };
      attachedAt = this.#attachedAt(repo);
      rows = this.#db.all<{ id: number; pr_number: number }>(
        `SELECT id, pr_number FROM work_items WHERE repository_id = ? AND pr_number IS NOT NULL
            AND (state = 'open' OR (state = 'dropped' AND updated_at >= ?)) ORDER BY pr_number, id`,
        [repositoryId, new Date(this.#clock.now().getTime() - DROPPED_WINDOW_MS).toISOString()],
      );
      lastRead = this.#db.get<{ read_at: string }>("SELECT read_at FROM work_unlinked_prs WHERE repository_id = ?", [repositoryId])?.read_at ?? null;
      since = this.#mergedSince(repo, lastRead);
      // This repository's open items and its project's of none, any of which a pull request read here can be linked to.
      for (const row of this.#db.all<{ id: number; repository_id: string | null; pr_number: number | null; step: string | null }>(
        `SELECT i.id, i.repository_id, i.pr_number, s.id AS step FROM work_items i LEFT JOIN work_steps s ON s.item_id = i.id AND s.ended_at IS NULL
          WHERE i.state = 'open' AND (i.repository_id = ? OR (i.repository_id IS NULL AND i.project_id = ?))`,
        [repositoryId, repo.projectId],
      )) pass.atRead.set(row.id, stateKey(row.repository_id, row.pr_number, row.step));
      readStart = this.#clock.nowIso();
    } catch (error) {
      this.#report(problem, `repository ${repositoryId} could not be prepared for a read, which is tried again at the next pass: ${messageOf(error)}`);
      return;
    }
    const numbers = [...new Set([...rows.map((row) => row.pr_number), ...pass.named])];
    const read = await github.readRepository(pass.repo.owner, pass.repo.name, numbers, this.#abort.signal, {
      mergedSince: since, mergedAfter: since === null ? null : this.#mergedFrom.get(repositoryId) ?? null, config: this.#configDir !== null,
    });
    if (this.#stopped) return;
    if (!read.ok) {
      this.#report(problem, `${pass.where} could not be read, so nothing moved; it is read again at the next pass: ${read.reason}`);
      return;
    }
    this.#clear(problem);
    if (read.value.mergedResume === null) this.#mergedFrom.delete(repositoryId);
    else this.#mergedFrom.set(repositoryId, read.value.mergedResume);
    const full: Pass = { ...pass, state: read.value };
    for (const number of read.value.pulls.keys()) {
      const why = read.value.unchecked.get(number);
      if (why === undefined) this.#clear(`unchecked:${repositoryId}#${number}`);
      else this.#report(`unchecked:${repositoryId}#${number}`, `${why}; PR ${number} of ${full.where} waits at ci until they read`);
    }
    const config = read.value.config;
    if (config !== null) {
      await this.#syncConfig(full, () => Promise.resolve({ ok: true as const, value: config }));
      if (this.#stopped) return;
      full.settings = this.#settings(repositoryId);
      // Who follows the repository is decided again on the settings just read: a `cto:` removed there takes nothing more in.
      const now = this.repositories().find((one) => one.repositoryId === repositoryId);
      if (!now) return;
      full.repo = now;
    }
    await this.#link(full);
    await this.#observeAll(full);
    if (!full.repo.follow) await this.#adopt(full, attachedAt);
    this.#tell(full);
    if (!full.repo.follow && this.#tips !== null) await this.#watchTip(full);
    // Merged pull requests are read again from where this read began only when every one this read gave was linked.
    const readAt = full.clean && read.value.mergedComplete ? readStart : lastRead ?? since ?? readStart;
    if (!this.#stopped) this.#keepUnlinked(full, readAt);
    if (full.moved && !this.#stopped) {
      try {
        this.#delivery.deliverOpenSteps();
        this.#clear("delivery");
      } catch (error) {
        this.#report("delivery", `the delivery pass after an observation failed and is retried on the next pass: ${messageOf(error)}`);
      }
    }
  }

  /**
   * From when merged pull requests are read: since the last good read began, and not before the oldest open item with no
   * pull request was made (of this repository, or of none of its project), each less the clocks' skew; null when no open
   * item could be linked to one.
   */
  #mergedSince(repo: RepositoryToRead, lastRead: string | null): string | null {
    const oldest = this.#db.get<{ at: string | null }>(
      `SELECT MIN(created_at) AS at FROM work_items WHERE state = 'open' AND pr_number IS NULL
          AND (repository_id = ? OR (repository_id IS NULL AND project_id = ?))`,
      [repo.repositoryId, repo.projectId],
    )?.at;
    if (typeof oldest !== "string") return null;
    const from = Math.max(Date.parse(oldest), lastRead === null ? Number.NEGATIVE_INFINITY : Date.parse(lastRead));
    return new Date(from - SKEW_MS).toISOString();
  }

  /** When the engine first read the repository; written at that first read. Pull requests opened before it are not adopted. */
  #attachedAt(repo: RepositoryToRead): string {
    const row = this.#db.get<{ at: string | null }>(
      `SELECT json_extract(evidence_json, '$.at') AS at FROM audit_events
        WHERE kind = 'WORK_REPOSITORY_ATTACHED' AND json_extract(evidence_json, '$.repository') = ? ORDER BY event_id LIMIT 1`,
      [repo.repositoryId],
    );
    if (typeof row?.at === "string") return row.at;
    const at = this.#clock.nowIso();
    this.#audit.record({
      kind: "WORK_REPOSITORY_ATTACHED",
      projectId: repo.projectId,
      evidence: { repository: repo.repositoryId, github: `${repo.owner}/${repo.name}`, at },
    });
    return at;
  }

  // ---- flows and settings from the default branch ---------------------------------------------------------------------

  /** A repository read only for its flows and settings; once those name a CTO, its pull requests are read at once. */
  async #configPass(repo: RepositoryToRead): Promise<void> {
    const pass: Pass = {
      repo, where: `${repo.owner}/${repo.name}`, settings: this.#settings(repo.repositoryId), moved: false, observed: new Set(), atRead: new Map(), clean: true,
      named: [], state: { viewer: "", open: [], merged: [], mergedComplete: true, mergedResume: null, pulls: new Map(), missing: [], unchecked: new Map(), config: null },
    };
    await this.#syncConfig(pass, () => this.#github!.readConfig(repo.owner, repo.name, this.#abort.signal));
    if (!this.#stopped && this.repositories().some((one) => one.repositoryId === repo.repositoryId)) await this.#pass(repo.repositoryId);
  }

  /**
   * Brings the repository's copy of `.agent-control-plane/` to its default branch, fetching only what changed. A file that
   * does not read keeps its last good version; it is reported once, and its CTO gets an item to fix it, once per version:
   * one that could not be made is made at a later pass, its origin keeps it single.
   */
  async #syncConfig(pass: Pass, entries: () => Promise<Read<ConfigEntry[]>>): Promise<void> {
    const key = `config:${pass.repo.repositoryId}`;
    const kept = "the last good copy stays in use, or the shipped flows while there is none";
    try {
      const listed = await entries();
      if (this.#stopped) return;
      const synced = !listed.ok ? listed : await syncCopy({
        configDir: this.#configDir!,
        repositoryId: pass.repo.repositoryId,
        entries: listed.value,
        fetch: (oids) => this.#github!.readBlobs(pass.repo.owner, pass.repo.name, oids, this.#abort.signal),
        problem: configProblem,
        needs: configNeeds,
      });
      if (this.#stopped) return;
      if (!synced.ok) {
        this.#report(key, `the flows and settings of ${pass.where} could not be read from its default branch; ${kept}: ${synced.reason}`);
        return;
      }
      this.#clear(key);
      for (const broken of synced.value.broken) this.#tellBroken(pass, broken);
    } catch (error) {
      this.#report(key, `the flows and settings of ${pass.where} could not be kept from its default branch; ${kept}: ${messageOf(error)}`);
    }
  }

  #tellBroken(pass: Pass, broken: BrokenFile): void {
    const file = `.agent-control-plane/${broken.path}`;
    const instead = broken.kept ? "its last good version stays in use" : "it is left out, so what ACP ships stands in";
    if (broken.fresh) this.#report(`config:${pass.repo.repositoryId}:${broken.path}`, `${file} on the default branch of ${pass.where} does not read, and ${instead}: ${broken.problem}`);
    const key = `config-item:${pass.repo.repositoryId}:${broken.path}`;
    const origin = `broken:${pass.where}:${broken.path}:${broken.oid}`;
    try {
      if (this.#db.get("SELECT 1 FROM work_items WHERE origin = ?", [origin])) return;
      const added = this.#ledger.add({
        projectId: this.#settings(pass.repo.repositoryId).cto ?? pass.repo.projectId,
        title: `${file} of ${pass.where} does not read`,
        request: `${file} on the default branch of ${pass.where} (blob ${broken.oid.slice(0, 12)}) does not read, and ${instead}. Make it read again.\n\n${broken.problem}`,
        flow: "code",
        repositoryId: pass.repo.repositoryId,
        origin,
      });
      if (!added.allowed) this.#report(key, `the CTO could not be given an item for ${file} of ${pass.where}: ${added.message}`);
      else {
        this.#clear(key);
        pass.moved = true;
      }
    } catch (error) {
      this.#report(key, `the CTO could not be given an item for ${file} of ${pass.where}: ${messageOf(error)}`);
    }
  }

  // ---- pull requests --------------------------------------------------------------------------------------------------

  /**
   * A pull request of the owner's, open or merged since the last read, linked to no item or to a dropped one, whose
   * `w<number>` names an open item with no PR of this repository, or of none of its project (which then gets this one), is
   * linked to it (§3, §8); one that names no open item, to the open item with no PR that had it last (`itemThatHad`). A merged
   * one only when it merged after the item was made. A stranger's, or one whose author cannot be read, is left alone.
   */
  async #link(pass: Pass): Promise<void> {
    for (const number of new Set([...pass.state.open, ...pass.state.merged, ...pass.named])) {
      if (this.#stopped) return;
      const pull = pass.state.pulls.get(number);
      if (!pull || pull.author === null || pull.author !== pass.state.viewer) continue;
      const key = `link:${pass.repo.repositoryId}#${number}`;
      try {
        const holder = this.#ledger.itemForPr(pass.repo.repositoryId, number);
        if (holder && holder.state !== "dropped") continue;
        const named = itemNamed(pull);
        const own = named === null ? null : this.#ledger.get(named);
        const item = own?.state === "open" ? own : this.#ledger.itemThatHad(pass.repo.repositoryId, number);
        if (!item || item.state !== "open" || !linkable(pass, item) || item.pr !== null || item.id === holder?.id) continue;
        // Merged before the item was made, it is not the item's work: GitHub gives the time to the second, so that is all compared.
        if (pull.state === "MERGED" && typeof pull.mergedAt === "string" && second(pull.mergedAt) < second(item.createdAt)) continue;
        if (await this.#observe(pass, item.id, number)) this.#clear(key);
        else pass.clean = false;
      } catch (error) {
        pass.clean = false;
        this.#report(key, `PR ${number} of ${pass.where} could not be linked, which is tried again at the next pass: ${messageOf(error)}`);
      }
    }
  }

  async #observeAll(pass: Pass): Promise<void> {
    const items = this.#db.all<{ id: number }>(
      "SELECT id FROM work_items WHERE repository_id = ? AND state = 'open' AND pr_number IS NOT NULL ORDER BY id",
      [pass.repo.repositoryId],
    );
    for (const { id } of items) {
      if (this.#stopped) return;
      if (!pass.observed.has(id)) await this.#observe(pass, id, null);
    }
  }

  /**
   * Observes one item's pull request, again while the observation moves it: an item that moved into a wait sees the state
   * just read, so CI that finished during the build does not stop it there (§13.2). `linking` is the number to link it to;
   * `was`, the item as the read found it (`stateOf`). Answers whether it was observed: not when anything was refused or
   * failed, nor when the item changed since the read began or while GitHub was asked (`#unchanged`).
   */
  async #observe(pass: Pass, id: number, linking: number | null, was = pass.atRead.get(id) ?? null): Promise<boolean> {
    pass.observed.add(id);
    const key = `item:${pass.repo.repositoryId}:w${id}`;
    try {
      let restarted = false;
      let settled = false;
      for (let round = 0; round < ROUNDS && !this.#stopped; round += 1) {
        const item = this.#ledger.get(id);
        if (stateOf(item) !== was) return false;
        if (item?.state !== "open") break;
        const number = item.pr ?? (round === 0 ? linking : null);
        if (number === null) break;
        let pull = pass.state.pulls.get(number);
        if (pull && !settled) {
          settled = true;
          pull = await this.#settleMergeable(pass, pull);
          if (!this.#unchanged(id, was)) return false;
        }
        let observation: PrObservation;
        if (pull) {
          // A new head on an open pull request is news of the step (§9): the time it was first seen is kept.
          if (pull.state === "OPEN") this.#ledger.noteHead(id, `${pass.repo.repositoryId}#${number}`, pull.headRefOid);
          const reading = ciVerdict(pull, { ciNone: pass.settings.ci === "none" });
          observation = { pr: number, head: pull.headRefOid, draft: pull.isDraft, verdict: reading.verdict };
          const uncounted = reading.uncounted ?? [];
          if ((reading.verdict === "unstarted" || uncounted.length > 0) && !restarted) {
            restarted = true;
            await this.#rerun(pass, pull, reading.unstarted, uncounted);
            if (!this.#unchanged(id, was)) return false;
          }
          const node = this.#openNode(item);
          if (node?.kind === "task" && reading.verdict === "merged") this.#keepOwed(item, pull);
          else if (node?.kind === "task" && reading.verdict !== "closed" && !this.#judgeHead(pass, item, pull)) break;
          // The log is fetched only when a wait closes on the failure: that is where it is kept.
          if (reading.verdict === "fail" && node?.kind === "wait" && this.#ledger.wouldMove(id, observation)) {
            observation.log = await this.#log(pass, reading.failed);
            observation.failed = reading.failed.map((check) => check.name);
          }
          if (!this.#unchanged(id, was)) return false;
        } else {
          // GitHub says no such pull request is in this repository, and has never shown it for the item: the engine's own wait or
          // review for it goes back to where the number was given, which is told so; the item keeps the number.
          const kind = this.#openNode(item)?.kind;
          if (item.pr === number && pass.state.missing.includes(number) && (kind === "wait" || kind === "review")
            && this.#engine(id).seen?.pull !== `${pass.repo.repositoryId}#${number}` && await this.#notThere(pass, id, number, was)) {
            const back = this.#ledger.prMissing(id, number, pass.where);
            if (!back.allowed) this.#report(key, `w${id}'s PR ${number} is not in ${pass.where}, and w${id} could not go back: ${back.message}`);
            else pass.moved = true;
          }
          break;
        }
        const before = `${item.state}:${item.open?.id ?? ""}`;
        // An item of none gets this repository with its pull request.
        const observed = this.#ledger.observePr(id, observation, item.repositoryId === null ? pass.repo.repositoryId : undefined);
        if (!observed.allowed) {
          this.#report(key, `w${id} did not take what ${pass.where} shows of PR ${number}, and is observed again at the next pass: ${observed.message}`);
          return false;
        }
        was = stateOf(observed.value);
        if (`${observed.value.state}:${observed.value.open?.id ?? ""}` === before) break;
        pass.moved = true;
      }
      this.#clear(key);
      return true;
    } catch (error) {
      this.#report(key, `w${id} could not be observed, and is observed again at the next pass: ${messageOf(error)}`);
      return false;
    }
  }

  /**
   * Whether a pull request the read did not find is really not there: GraphQL can lag a few seconds behind a pull request just
   * made. Only a 404 by REST counts, asked twice with a pause between; any other answer, none, or an item that changed
   * meanwhile leaves it for the next pass.
   */
  async #notThere(pass: Pass, id: number, number: number, was: string | null): Promise<boolean> {
    for (let ask = 0; ask < 2; ask += 1) {
      if (ask > 0) await this.#pause(MISSING_PAUSE_MS, this.#abort.signal);
      if (!this.#unchanged(id, was)) return false;
      const there = await this.#github!.pullThere(pass.repo.owner, pass.repo.name, number, this.#abort.signal);
      if (!this.#unchanged(id, was) || !there.ok || there.value) return false;
    }
    return true;
  }

  /**
   * After every await: whether the item is still as the read found it, its repository, pull request and open step. When it
   * is not, what was read is thrown away and the next pass decides.
   */
  #unchanged(id: number, was: string | null): boolean {
    return !this.#stopped && stateOf(this.#ledger.get(id)) === was;
  }

  /** The flow node of an item's open step; undefined with none, or when its flow does not read. */
  #openNode(item: WorkItem) {
    if (item.open === null) return undefined;
    const lookup = this.#flows.flowFor(item.projectId, item.flow, item.repositoryId);
    return lookup.ok ? nodeOf(lookup.flow, item.open.node) : undefined;
  }

  /**
   * A merge found late that came before the request was last changed carries only what was asked before it (§6.7): the
   * step starts from the merged head, so the ledger does not count the merge as built and what the change added stays owed.
   */
  #keepOwed(item: WorkItem, pull: PullRequest): void {
    if (typeof pull.mergedAt !== "string" || this.#engine(item.id).owed !== true) return;
    const changed = this.#db.get<{ at: string | null }>("SELECT MAX(ended_at) AS at FROM work_steps WHERE item_id = ? AND outcome = 'edited'", [item.id])?.at;
    if (typeof changed === "string" && Date.parse(pull.mergedAt) < Date.parse(changed)) this.#ledger.startHead(item.open!.id, pull.headRefOid);
  }

  /**
   * Where a task's PR head stands (§6.6): a commit that was there before the step opened never ends it, one pushed after it
   * does. A read that began before the step opened says nothing of it: false, nothing is observed. The head the ledger wrote
   * down for the step comes first, and its own rule ends the step on any other. Only a step with none yet (opened while the
   * PR was there, or linking one now) is judged by commit time: a commit made in the second the step opened or later is a
   * result, an older one is where the step starts. An edited request, or a commit with no time, is left to the ledger's rule;
   * a draft on a step with no head yet waits until it is ready.
   */
  #judgeHead(pass: Pass, item: WorkItem, pull: PullRequest): boolean {
    const step = item.open!;
    const lookup = this.#flows.flowFor(item.projectId, item.flow, item.repositoryId);
    const node = lookup.ok ? nodeOf(lookup.flow, step.node) : undefined;
    if (!lookup.ok || node?.kind !== "task" || !leadsToCi(lookup.flow, node.next)) return true;
    if (pass.atRead.get(item.id) !== stateOf(item)) return false;
    const engine = this.#engine(item.id);
    const unseen = engine.unseen === true;
    if (pull.isDraft) return !unseen;
    if (engine.edited === true || typeof pull.committedAt !== "string" || (!unseen && typeof engine.head === "string")) return true;
    const result = second(pull.committedAt) >= second(step.startedAt);
    if (!result || unseen) this.#ledger.startHead(step.id, result ? null : pull.headRefOid);
    return true;
  }

  #engine(id: number): { head?: unknown; unseen?: unknown; edited?: unknown; owed?: unknown; seen?: { pull?: unknown } } {
    const row = this.#db.get<{ vars_json: string }>("SELECT vars_json FROM work_items WHERE id = ?", [id]);
    const engine = row ? (JSON.parse(row.vars_json) as Record<string, unknown>)[ENGINE_VARS_KEY] : undefined;
    return typeof engine === "object" && engine !== null ? engine : {};
  }

  /**
   * A pull request whose only obstacle to `pass` is `mergeable: UNKNOWN`, which GitHub works out only after it is asked, is
   * read again a few seconds later, a few times; the answer replaces the one this pass read.
   */
  async #settleMergeable(pass: Pass, pull: PullRequest): Promise<PullRequest> {
    let current = pull;
    const ciNone = pass.settings.ci === "none";
    for (let read = 0; read < MERGEABLE_READS && !this.#stopped; read += 1) {
      if (current.mergeable !== "UNKNOWN" || ciVerdict({ ...current, mergeable: "MERGEABLE" }, { ciNone }).verdict !== "pass") break;
      await this.#pause(MERGEABLE_PAUSE_MS, this.#abort.signal);
      if (this.#stopped) break;
      const again = await this.#github!.readRepository(pass.repo.owner, pass.repo.name, [current.number], this.#abort.signal);
      const fresh = again.ok ? again.value.pulls.get(current.number) : undefined;
      if (!fresh) break;
      current = fresh;
      pass.state.pulls.set(current.number, current);
    }
    return current;
  }

  /**
   * The default branch's tip failed its checks (the table of §8: not started or cancelled is no failure): the repository's
   * CTO gets one item with the failing log. While one is open, a later red tip makes no other; a tip that had one never
   * makes another, its origin says so.
   */
  async #watchTip(pass: Pass): Promise<void> {
    const key = `tip:${pass.repo.repositoryId}`;
    try {
      const read = await this.#tips!.defaultBranchTip(pass.repo.owner, pass.repo.name, this.#abort.signal);
      if (this.#stopped) return;
      if (!read.ok) {
        this.#report(key, `the default branch of ${pass.where} could not be read, which is tried again at the next pass: ${read.reason}`);
        return;
      }
      this.#clear(key);
      const tip = read.value;
      if (tip === null) return;
      const reading = ciVerdict({
        number: 0, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefOid: tip.sha, headRefName: tip.branch, baseRefName: tip.branch,
        title: "", body: "", createdAt: "", author: null, checks: tip.checks,
      });
      if (reading.verdict !== "fail") return;
      const prefix = `red:${pass.where}:`;
      const open = this.#db.get("SELECT 1 FROM work_items WHERE state = 'open' AND origin >= ? AND origin < ? LIMIT 1", [prefix, `${prefix.slice(0, -1)};`]);
      if (open || this.#db.get("SELECT 1 FROM work_items WHERE origin = ?", [`${prefix}${tip.sha}`])) return;
      const log = await this.#log(pass, reading.failed);
      if (this.#stopped) return;
      const projectId = pass.settings.cto ?? pass.repo.projectId;
      // The one-task flow where the project has it: the item is the CTO's to see to, and a fix is work of its own.
      const chore = this.#flows.flowFor(projectId, "chore", pass.repo.repositoryId).ok;
      const added = this.#ledger.add({
        projectId,
        title: `${tip.branch} of ${pass.where} is red at ${tip.sha.slice(0, 7)}`,
        request: `The checks of ${tip.branch} at ${tip.sha} in ${pass.where} fail. Make them pass again.` +
          `${chore ? " A fix goes through a pull request of its own." : ""}\n\n${log}`,
        flow: chore ? "chore" : "code",
        repositoryId: pass.repo.repositoryId,
        origin: `${prefix}${tip.sha}`,
      });
      if (!added.allowed) {
        this.#report(key, `the red ${tip.branch} of ${pass.where} could not become an item, which is tried again at the next pass: ${added.message}`);
        return;
      }
      pass.moved = true;
    } catch (error) {
      this.#report(key, `the default branch of ${pass.where} could not be watched, which is tried again at the next pass: ${messageOf(error)}`);
    }
  }

  /**
   * A run with a job that never got a runner is started again while GitHub's own attempt is 1 or 2, and only a finished run
   * of the head now. The attempt is read again right before asking, and an attempt asked for is recorded, so no attempt is
   * asked for twice, across a restart too.
   */
  async #rerun(pass: Pass, pull: PullRequest, runs: readonly number[], uncounted: readonly number[]): Promise<void> {
    const github = this.#github!;
    for (const runId of [...runs, ...uncounted]) {
      if (this.#stopped) return;
      const key = `rerun:${pass.repo.repositoryId}:${runId}`;
      const run = await github.run(pass.repo.owner, pass.repo.name, runId, this.#abort.signal);
      if (this.#stopped) return;
      if (!run.ok) {
        this.#report(key, `run ${runId} of ${pass.where}, where a job never got a runner, could not be read; it is read again at the next pass: ${run.reason}`);
        continue;
      }
      const { attempt, status, headSha } = run.value;
      if (headSha !== pull.headRefOid || status !== "completed" || attempt > LAST_RERUN_ATTEMPT || this.#asked(pass.repo.repositoryId, runId, attempt)) {
        this.#clear(key);
        continue;
      }
      if (uncounted.includes(runId)) {
        const never = await github.neverStarted(pass.repo.owner, pass.repo.name, runId, this.#abort.signal);
        if (this.#stopped) return;
        if (!never.ok) this.#report(key, `whether a cancelled job of run ${runId} of ${pass.where} ever got a runner could not be read; it is read again at the next pass: ${never.reason}`);
        else if (!never.value) this.#clear(key);
        if (!never.ok || !never.value) continue;
      }
      const asked = await github.rerunFailed(pass.repo.owner, pass.repo.name, runId, this.#abort.signal);
      if (!asked.ok) {
        if (!this.#stopped) this.#report(key, `run ${runId} of ${pass.where} could not be started again; it is asked again at the next pass: ${asked.reason}`);
        continue;
      }
      this.#audit.record({
        kind: "WORK_CI_RERUN",
        projectId: pass.repo.projectId,
        evidence: { repository: pass.repo.repositoryId, pr: pull.number, run: runId, attempt },
      });
      this.#clear(key);
    }
  }

  #asked(repositoryId: string, runId: number, attempt: number): boolean {
    return this.#db.get(
      `SELECT 1 FROM audit_events WHERE kind = 'WORK_CI_RERUN' AND json_extract(evidence_json, '$.repository') = ?
          AND json_extract(evidence_json, '$.run') = ? AND json_extract(evidence_json, '$.attempt') = ? LIMIT 1`,
      [repositoryId, runId, attempt],
    ) !== undefined;
  }

  /** Each failed check's name and link, and the last 6,000 characters of the failed runs' logs. */
  async #log(pass: Pass, failed: readonly FailedCheck[]): Promise<string> {
    const texts: string[] = [];
    const unread: string[] = [];
    for (const runId of [...new Set(failed.flatMap((check) => (check.runId === null ? [] : [check.runId])))]) {
      const log = await this.#github!.failedLog(pass.repo.owner, pass.repo.name, runId, this.#abort.signal);
      if (log.ok) texts.push(log.value);
      else unread.push(`run ${runId}: ${log.reason}`);
    }
    const tail = texts.join("\n").slice(-LOG_CHARACTERS);
    return [
      "failed checks:",
      ...failed.map((check) => `- ${check.name}: ${check.url ?? "no link"}`),
      ...(unread.length > 0 ? [`the failed log could not be read (${unread.join("; ")}); the links show it`] : []),
      ...(tail === "" ? [] : ["", "end of gh run view --log-failed:", tail]),
    ].join("\n");
  }

  /**
   * A ready pull request by the owner's account, linked to no item, dropped ones included, and opened after the engine first
   * read the repository, becomes an item at `ci`, once: its origin names it. One that names an item that is finished or does
   * not exist becomes one too, or nobody would follow it. Never one that names an open or dropped item, whatever repository or
   * project either has: dropped work does not come back by itself, and an open item's is linked once it has no other pull
   * request, or, when it cannot be (`linkable`), stays off the book, saying why (`#keepUnlinked`).
   */
  async #adopt(pass: Pass, attachedAt: string): Promise<void> {
    for (const number of pass.state.open) {
      if (this.#stopped) return;
      const pull = pass.state.pulls.get(number);
      if (!pull || pull.isDraft || pull.author === null || pull.author !== pass.state.viewer) continue;
      if (!(Date.parse(pull.createdAt) >= Date.parse(attachedAt))) continue;
      const key = `adopt:${pass.repo.repositoryId}#${number}`;
      try {
        if (this.#ledger.itemForPr(pass.repo.repositoryId, number)) continue;
        const named = itemNamed(pull);
        const item = named === null ? null : this.#ledger.get(named);
        if (item?.state === "dropped") {
          this.#report(key, `PR ${number} of ${pass.where} names w${item.id}, which was dropped, and is not followed; agentctl work add takes it up again`);
          continue;
        }
        if (item?.state === "open") {
          if (linkable(pass, item) && item.pr !== null && item.pr !== number) this.#ledger.noteNamedPr(item.id, number);
          continue;
        }
        // One an open item had is that item's to follow again (`#link`).
        if (this.#ledger.itemThatHad(pass.repo.repositoryId, number)) continue;
        const added = this.#ledger.add({
          projectId: pass.settings.cto ?? pass.repo.projectId,
          title: pull.title,
          request: pull.body.trim() === "" ? pull.title : pull.body,
          at: "ci",
          repositoryId: pass.repo.repositoryId,
          pr: number,
          origin: `pr:${pass.where}#${number}`,
        });
        if (!added.allowed) {
          this.#report(key, `PR ${number} of ${pass.where} could not become an item, which is tried again at the next pass: ${added.message}`);
          continue;
        }
        this.#clear(key);
        if (added.value.state === "open" && added.value.pr === number) {
          pass.moved = true;
          await this.#observe(pass, added.value.id, number, stateOf(added.value));
        }
      } catch (error) {
        this.#report(key, `PR ${number} of ${pass.where} could not become an item, which is tried again at the next pass: ${messageOf(error)}`);
      }
    }
  }

  /** A dropped item's pull request merged after the drop: one notice to the owner. Merged before it, there is nothing to tell. */
  #tell(pass: Pass): void {
    const dropped = this.#db.all<{ id: number; pr_number: number; updated_at: string }>(
      `SELECT id, pr_number, updated_at FROM work_items WHERE repository_id = ? AND state = 'dropped' AND pr_number IS NOT NULL AND updated_at >= ?
        ORDER BY id`,
      [pass.repo.repositoryId, new Date(this.#clock.now().getTime() - DROPPED_WINDOW_MS).toISOString()],
    );
    for (const { id, pr_number: number, updated_at: droppedAt } of dropped) {
      if (this.#stopped) return;
      const pull = pass.state.pulls.get(number);
      if (pull?.state !== "MERGED") continue;
      if (typeof pull.mergedAt === "string" && second(pull.mergedAt) < second(droppedAt)) continue;
      const key = `tell:${pass.repo.repositoryId}:w${id}`;
      try {
        const told = this.#ledger.tellMerged(id, number);
        if (told.allowed) this.#clear(key);
        else this.#report(key, `the owner could not be told that w${id}'s PR ${number} merged: ${told.message}`);
      } catch (error) {
        this.#report(key, `the owner could not be told that w${id}'s PR ${number} merged: ${messageOf(error)}`);
      }
    }
  }

  /**
   * The owner's open pull requests no item is linked to, drafts and those from before the engine included, as this read left
   * them: the board's "off the book" (§9.1), kept so a restart does not show it empty. One that names an open item it cannot be
   * linked to says which and why (`why`). `readAt` is when the read began from which merged pull requests need not be read again.
   */
  #keepUnlinked(pass: Pass, readAt: string): void {
    const key = `unlinked:${pass.repo.repositoryId}`;
    try {
      const pulls = pass.state.open.flatMap((number) => {
        const pull = pass.state.pulls.get(number);
        return pull ? [pull] : [];
      })
        .filter((pull) => pull.author !== null && pull.author === pass.state.viewer && !this.#ledger.itemForPr(pass.repo.repositoryId, pull.number))
        .map((pull) => {
          const named = itemNamed(pull);
          const item = named === null ? null : this.#ledger.get(named);
          const of = item === null || item.state !== "open" || linkable(pass, item) ? null : item.repositoryId === null ? `project ${item.projectId}`
            : this.#db.get<{ identity: string }>("SELECT identity FROM repositories WHERE repository_id = ?", [item.repositoryId])?.identity.replace(/^github:/u, "") ?? item.repositoryId;
          return { number: pull.number, title: pull.title, draft: pull.isDraft, ...(of === null ? {} : { why: `names w${item!.id}, which is of ${of}, so it is not followed` }) };
        });
      this.#db.run(
        `INSERT INTO work_unlinked_prs (repository_id, project_id, pulls_json, read_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (repository_id) DO UPDATE SET project_id = excluded.project_id, pulls_json = excluded.pulls_json, read_at = excluded.read_at`,
        [pass.repo.repositoryId, pass.settings.cto ?? pass.repo.projectId, JSON.stringify(pulls), readAt],
      );
      this.#clear(key);
    } catch (error) {
      this.#report(key, `the unlinked PRs of ${pass.where} could not be kept for the board, and are kept at the next pass: ${messageOf(error)}`);
    }
  }

  #report(key: string, message: string): void {
    if (this.#reported.get(key) === message) return;
    this.#reported.set(key, message);
    try {
      this.#onProblem(message);
    } catch {
      /* a report that cannot be written is not the pass's failure */
    }
  }

  #clear(key: string): void {
    this.#reported.delete(key);
  }
}
