import { setTimeout as sleep } from "node:timers/promises";

import { z } from "zod";

import type { Clock } from "../core/clock.ts";
import { parseGitHubIdentity } from "../core/ids.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import { Role, roleKeyFor } from "../domain/types.ts";
import { ciVerdict, type Check, type FailedCheck, type PullRequest } from "./ci-verdict.ts";
import { nodeOf, type Flow } from "./flow-file.ts";
import type { GhExec, GitHub, Read, RepositoryState } from "./github-state.ts";
import type { Flows, PrObservation, WorkLedger } from "./ledger.ts";
import type { WorkSettings } from "./project-settings.ts";

/**
 * The pass that moves items on what GitHub shows (docs/prd/FLOW_ENGINE_PRD.md §6.6, §8, §9). For one repository it reads
 * the state once and then, from that state alone: links a pull request to the item its `w<number>` names, observes every
 * open item's pull request, starts again a run whose job never got a runner, adopts the owner's pull request that names no
 * item, tells the owner of a dropped item's pull request merged later, and gives the CTO an item when the default branch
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
const LOG_CHARACTERS = 6_000;
/** GitHub's `run_attempt` up to which a run whose job got no runner is started again: two extra tries (§8). */
const LAST_RERUN_ATTEMPT = 2;
/** How many times one pass observes one item: an item that moved into a wait is observed again with the same state. */
const ROUNDS = 6;
/** GitHub works `mergeable` out after a read: a pull request where only that stands before `pass` is read again. */
const MERGEABLE_READS = 3;
const MERGEABLE_PAUSE_MS = 5_000;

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

const TIP_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name target { ... on Commit { oid statusCheckRollup { contexts(first: 100) { nodes {
      __typename
      ... on CheckRun { name status conclusion startedAt completedAt detailsUrl steps(first: 1) { totalCount } checkSuite { workflowRun { databaseId workflow { databaseId } } } }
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
          statusCheckRollup: z.object({ contexts: z.object({ nodes: z.array(z.record(z.string(), z.unknown())) }) }).nullable(),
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
  const run = (node["checkSuite"] as { workflowRun?: { databaseId?: unknown; workflow?: { databaseId?: unknown } | null } | null } | null | undefined)?.workflowRun;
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
    url: text(node["detailsUrl"]),
  };
};

/** The default branch's tip through `gh api graphql`, one call. */
export const ghTipReader = (exec: GhExec): TipReader => ({
  async defaultBranchTip(owner, name, signal) {
    const result = await exec(
      ["api", "graphql", "-f", `query=${TIP_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`],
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
    const checks = (ref.target.statusCheckRollup?.contexts.nodes ?? []).flatMap((node) => {
      const check = tipCheckOf(node);
      return check === null ? [] : [check];
    });
    return { ok: true, value: { branch: ref.name, sha: ref.target.oid, checks } };
  },
});

const leadsToCi = (flow: Flow, next: Record<string, string>): boolean =>
  Object.values(next).some((target) => {
    const to = nodeOf(flow, target);
    return to?.kind === "wait" && to.for === "github.checks";
  });

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface Pass {
  repo: RepositoryToRead;
  where: string;
  state: RepositoryState;
  settings: WorkSettings;
  moved: boolean;
  observed: Set<number>;
}

export class PrReader {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #audit: AuditLog;
  readonly #ledger: WorkLedger;
  readonly #flows: Flows;
  readonly #settings: (projectId: string) => WorkSettings;
  readonly #delivery: { deliverOpenSteps(): unknown };
  readonly #github: GitHub | null;
  readonly #tips: TipReader | null;
  readonly #pause: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly #onProblem: (problem: string) => void;
  #started = false;
  #stopped = false;
  #abort = new AbortController();
  readonly #slots = new Map<string, { again: boolean; done: Promise<void> }>();
  /** How many reads in a row could not find a pull request an open item has, by `<repository>#<number>`. */
  readonly #misses = new Map<string, number>();
  /** What each problem was last reported as, so a problem that stays is not reported again on every pass. */
  readonly #reported = new Map<string, string>();

  constructor({
    db, clock, audit, ledger, flows, settings, delivery, github, tips = null,
    pause = (ms, signal) => sleep(ms, undefined, { signal }).catch(() => undefined),
    onProblem = (problem) => process.stderr.write(`work: ${problem}\n`),
  }: {
    db: Db;
    clock: Clock;
    audit: AuditLog;
    ledger: WorkLedger;
    flows: Flows;
    settings: (projectId: string) => WorkSettings;
    delivery: { deliverOpenSteps(): unknown };
    /** Null reads nothing: a control plane that is not the daemon's has no `gh` to run. */
    github: GitHub | null;
    /** Reads the default branch's tip; null watches no default branch. */
    tips?: TipReader | null;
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

  /** A pass for every repository read. */
  async readAll(): Promise<void> {
    let repositories: RepositoryToRead[];
    try {
      repositories = this.repositories();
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
      found = this.repositories().find((repo) => repo.repositoryId === repository || `${repo.owner}/${repo.name}`.toLowerCase() === wanted);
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
    const rows = this.#db.all<{ repository_id: string; identity: string; project_id: string }>(
      `SELECT r.repository_id, r.identity, r.project_id FROM repositories r JOIN projects p ON p.project_id = r.project_id
        WHERE r.repository_role = 'primary' AND r.retired_at IS NULL AND r.registration = 'REGISTERED'
          AND p.retired_at IS NULL AND p.suspended = 0
        ORDER BY r.created_at, r.repository_id`,
    );
    const watched = rows.flatMap((row) => {
      const remote = parseGitHubIdentity(row.identity);
      if (!remote) return [];
      const cto = this.#db.get("SELECT 1 FROM assignments WHERE role_key = ? AND status = 'ACTIVE'", [
        roleKeyFor(Role.PRIMARY_CTO, { projectId: row.project_id }),
      ]) !== undefined;
      if (!cto && this.#settings(row.project_id).cto === null) return [];
      return [{ repositoryId: row.repository_id, projectId: row.project_id, owner: remote.owner, name: remote.repo, follow: false }];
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

  // ---- one pass -----------------------------------------------------------------------------------------------------

  async #pass(repositoryId: string): Promise<void> {
    const github = this.#github!;
    const problem = `read:${repositoryId}`;
    let pass: Omit<Pass, "state">;
    let numbers: number[];
    let attachedAt: string;
    try {
      const repo = this.repositories().find((one) => one.repositoryId === repositoryId);
      if (!repo) return;
      pass = { repo, where: `${repo.owner}/${repo.name}`, settings: this.#settings(repo.projectId), moved: false, observed: new Set() };
      attachedAt = this.#attachedAt(repo);
      numbers = this.#db.all<{ pr_number: number }>(
        `SELECT DISTINCT pr_number FROM work_items WHERE repository_id = ? AND pr_number IS NOT NULL
            AND (state = 'open' OR (state = 'dropped' AND updated_at >= ?)) ORDER BY pr_number`,
        [repositoryId, new Date(this.#clock.now().getTime() - DROPPED_WINDOW_MS).toISOString()],
      ).map((row) => row.pr_number);
    } catch (error) {
      this.#report(problem, `repository ${repositoryId} could not be prepared for a read, which is tried again at the next pass: ${messageOf(error)}`);
      return;
    }
    const read = await github.readRepository(pass.repo.owner, pass.repo.name, numbers, this.#abort.signal);
    if (this.#stopped) return;
    if (!read.ok) {
      this.#report(problem, `${pass.where} could not be read, so nothing moved; it is read again at the next pass: ${read.reason}`);
      return;
    }
    this.#clear(problem);
    const full: Pass = { ...pass, state: read.value };
    for (const number of numbers) {
      const key = `${repositoryId}#${number}`;
      if (read.value.missing.includes(number)) this.#misses.set(key, (this.#misses.get(key) ?? 0) + 1);
      else this.#misses.delete(key);
    }
    await this.#link(full);
    await this.#observeAll(full);
    if (!full.repo.follow) await this.#adopt(full, attachedAt);
    this.#tell(full);
    if (!full.repo.follow && this.#tips !== null) await this.#watchTip(full);
    if (!this.#stopped) this.#keepUnlinked(full);
    if (full.moved && !this.#stopped) {
      try {
        this.#delivery.deliverOpenSteps();
        this.#clear("delivery");
      } catch (error) {
        this.#report("delivery", `the delivery pass after an observation failed and is retried on the next pass: ${messageOf(error)}`);
      }
    }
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

  /** An open pull request linked to no item, whose `w<number>` names an open item of this repository with no PR, is linked to it. */
  async #link(pass: Pass): Promise<void> {
    for (const number of pass.state.open) {
      if (this.#stopped) return;
      const key = `link:${pass.repo.repositoryId}#${number}`;
      try {
        if (this.#ledger.itemForPr(pass.repo.repositoryId, number)) continue;
        const named = itemNamed(pass.state.pulls.get(number)!);
        if (named === null) continue;
        const item = this.#ledger.get(named);
        if (!item || item.state !== "open" || item.repositoryId !== pass.repo.repositoryId || item.pr !== null) continue;
        await this.#observe(pass, item.id, number);
        this.#clear(key);
      } catch (error) {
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
   * just read, so CI that finished during the build does not stop it there (§13.2). `linking` is the number to link it to.
   */
  async #observe(pass: Pass, id: number, linking: number | null): Promise<void> {
    pass.observed.add(id);
    const key = `item:${pass.repo.repositoryId}:w${id}`;
    try {
      let restarted = false;
      let settled = false;
      for (let round = 0; round < ROUNDS && !this.#stopped; round += 1) {
        const item = this.#ledger.get(id);
        if (!item || item.state !== "open") break;
        const number = item.pr ?? (round === 0 ? linking : null);
        if (number === null) break;
        let pull = pass.state.pulls.get(number);
        if (pull && !settled) {
          settled = true;
          pull = await this.#settleMergeable(pass, pull);
          if (this.#stopped) return;
        }
        let observation: PrObservation;
        if (pull) {
          // A new head on an open pull request is news of the step (§9): the time it was first seen is kept.
          if (pull.state === "OPEN") this.#ledger.noteHead(id, pull.headRefOid);
          const reading = ciVerdict(pull, { ciNone: pass.settings.ci === "none" });
          observation = { pr: number, head: pull.headRefOid, draft: pull.isDraft, verdict: reading.verdict };
          if (reading.verdict === "unstarted" && !restarted) {
            restarted = true;
            await this.#rerun(pass, pull, reading.unstarted);
          }
          // The log is fetched only when the item moves on it.
          if (reading.verdict === "fail" && this.#ledger.wouldMove(id, observation)) observation.log = await this.#log(pass, reading.failed);
          if (this.#stopped) return;
        } else if ((this.#misses.get(`${pass.repo.repositoryId}#${number}`) ?? 0) >= 2) {
          // Two reads in a row could not find it.
          observation = { pr: number, head: "", draft: false, verdict: "closed" };
        } else {
          break;
        }
        const before = `${item.state}:${item.open?.id ?? ""}`;
        const observed = this.#ledger.observePr(id, observation);
        if (!observed.allowed) {
          this.#report(key, `w${id} did not take what ${pass.where} shows of PR ${number}, and is observed again at the next pass: ${observed.message}`);
          return;
        }
        if (`${observed.value.state}:${observed.value.open?.id ?? ""}` === before) break;
        pass.moved = true;
      }
      this.#clear(key);
    } catch (error) {
      this.#report(key, `w${id} could not be observed, and is observed again at the next pass: ${messageOf(error)}`);
    }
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
  async #rerun(pass: Pass, pull: PullRequest, runs: readonly number[]): Promise<void> {
    const github = this.#github!;
    for (const runId of runs) {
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
   * not exist becomes one too, or nobody would follow it. Not one that names an open item, whether or not that has another
   * pull request: it is linked once the first one closes. Nor one that names a dropped item: dropped work does not come back
   * by itself.
   */
  async #adopt(pass: Pass, attachedAt: string): Promise<void> {
    for (const number of pass.state.open) {
      if (this.#stopped) return;
      const pull = pass.state.pulls.get(number)!;
      if (pull.isDraft || pull.author === null || pull.author !== pass.state.viewer) continue;
      if (!(Date.parse(pull.createdAt) >= Date.parse(attachedAt))) continue;
      const key = `adopt:${pass.repo.repositoryId}#${number}`;
      try {
        if (this.#ledger.itemForPr(pass.repo.repositoryId, number)) continue;
        const named = itemNamed(pull);
        const item = named === null ? null : this.#ledger.get(named);
        if (item && item.repositoryId === pass.repo.repositoryId) {
          if (item.state === "dropped") {
            this.#report(key, `PR ${number} of ${pass.where} names w${item.id}, which was dropped, and is not followed; agentctl work add takes it up again`);
            continue;
          }
          // Its own item is open: linked at a pass where the item has no pull request.
          if (item.state === "open") continue;
        }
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
          await this.#observe(pass, added.value.id, null);
        }
      } catch (error) {
        this.#report(key, `PR ${number} of ${pass.where} could not become an item, which is tried again at the next pass: ${messageOf(error)}`);
      }
    }
  }

  /** A dropped item's pull request merged after the drop: one notice to the owner. */
  #tell(pass: Pass): void {
    const dropped = this.#db.all<{ id: number; pr_number: number }>(
      `SELECT id, pr_number FROM work_items WHERE repository_id = ? AND state = 'dropped' AND pr_number IS NOT NULL AND updated_at >= ?
        ORDER BY id`,
      [pass.repo.repositoryId, new Date(this.#clock.now().getTime() - DROPPED_WINDOW_MS).toISOString()],
    );
    for (const { id, pr_number: number } of dropped) {
      if (this.#stopped) return;
      if (pass.state.pulls.get(number)?.state !== "MERGED") continue;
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
   * them: the board's "off the book" (§9.1), kept so a restart does not show it empty.
   */
  #keepUnlinked(pass: Pass): void {
    const key = `unlinked:${pass.repo.repositoryId}`;
    try {
      const pulls = pass.state.open.map((number) => pass.state.pulls.get(number)!)
        .filter((pull) => pull.author !== null && pull.author === pass.state.viewer && !this.#ledger.itemForPr(pass.repo.repositoryId, pull.number))
        .map((pull) => ({ number: pull.number, title: pull.title, draft: pull.isDraft }));
      this.#db.run(
        `INSERT INTO work_unlinked_prs (repository_id, project_id, pulls_json, read_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (repository_id) DO UPDATE SET project_id = excluded.project_id, pulls_json = excluded.pulls_json, read_at = excluded.read_at`,
        [pass.repo.repositoryId, pass.settings.cto ?? pass.repo.projectId, JSON.stringify(pulls), this.#clock.nowIso()],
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
