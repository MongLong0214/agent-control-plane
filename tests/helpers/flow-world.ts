import { ManualClock } from "../../src/core/clock.ts";
import type { Decision } from "../../src/core/errors.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { FlowSource } from "../../src/flow/flow-source.ts";
import { GhGitHub, type GhExec, type GhResult } from "../../src/flow/github-state.ts";
import { WorkLedger, type WorkItem } from "../../src/flow/ledger.ts";
import { PrReader, ghTipReader } from "../../src/flow/pr-reader.ts";
import { ProjectSettings } from "../../src/flow/project-settings.ts";
import type { SessionActivity } from "../../src/flow/session-activity.ts";
import { StallWatch, type StallSettings } from "../../src/flow/stall.ts";
import { StepDelivery } from "../../src/flow/step-delivery.ts";
import { WorkService } from "../../src/flow/work-service.ts";
import { answer, type FakeGitHub, type FakePull } from "../process/fake-gh.ts";
import { makeCore, tempDir, type CoreHarness } from "./fixtures.ts";

/**
 * The flow engine over a real database with a fake clock and a GitHub held in memory (`tests/process/fake-gh.ts`): projects
 * p1 (CTO bound, repository acme/widget) and p2 (CTO bound, acme/other), a CEO, the ledger, delivery, the pull request
 * reader with the default branch watched, the work service and the quiet-step watch. Nothing reaches GitHub.
 */

export const NOW = "2026-12-30T00:00:00.000Z";
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

export const value = <T>(decision: Decision<T>): T => {
  if (!decision.allowed) throw new Error(`${decision.reasonCode}: ${decision.message}`);
  return decision.value;
};

export const job = (name: string, conclusion: string | null, more: { steps?: number; run?: number; startedAt?: string } = {}) => ({
  __typename: "CheckRun", name, status: conclusion === null ? "IN_PROGRESS" : "COMPLETED", conclusion,
  startedAt: more.startedAt ?? "2026-12-30T00:30:00Z", completedAt: conclusion === null ? null : more.startedAt ?? "2026-12-30T00:31:00Z",
  detailsUrl: `https://github.com/acme/widget/actions/runs/${more.run ?? 1}/job/1`, steps: { totalCount: more.steps ?? 4 },
  checkSuite: { workflowRun: { databaseId: more.run ?? 1 } },
});
export const GREEN = [job("test", "SUCCESS")];
export const RUNNING = [job("test", null)];

export const bindReady = (core: CoreHarness, role: Role, projectId?: string): string => {
  const session = core.sessions.create({ provider: "claude", model: "claude-test", effort: "high" });
  value(core.sessions.transition(session.sessionId, SessionLifecycle.READY, "test"));
  value(core.bindings.bind(role === Role.CEO
    ? { roleKey: roleKeyFor(Role.CEO), role, sessionId: session.sessionId }
    : { role, projectId: projectId!, sessionId: session.sessionId }));
  return session.sessionId;
};

/** The default branch tip by repository, answered for the tip query. */
export type Tips = Record<string, { branch: string; sha: string; checks: unknown[] } | null>;

type Override = (args: readonly string[]) => GhResult | undefined | Promise<GhResult | undefined>;

/** `configDir`: keep copies of each repository's `.agent-control-plane/` from GitHub, as the daemon does, in a folder of its own. */
export const flowWorld = async (options: { configDir?: boolean } = {}) => {
  const core = makeCore({ clock: new ManualClock(NOW) });
  const configDir = options.configDir === true ? tempDir("acp-repo-config-") : null;
  const { db, clock, audit } = core;
  const checkouts: Record<string, string> = {};
  for (const [project, repository, identity] of [["p1", "r1", "github:acme/widget"], ["p2", "r2", "github:acme/other"]] as const) {
    checkouts[repository] = tempDir(`acp-flow-${repository}-`);
    db.run("INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)", [project, project, NOW]);
    db.run(
      "INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES (?, ?, ?, ?, 'primary', ?)",
      [repository, identity, checkouts[repository], project, NOW],
    );
    bindReady(core, Role.PRIMARY_CTO, project);
  }
  bindReady(core, Role.CEO);
  const gh: FakeGitHub = { viewer: "owner", repositories: { "acme/widget": [], "acme/other": [] }, runs: {} };
  const tips: Tips = {};
  const calls: string[][] = [];
  const problems: string[] = [];
  let override: Override | null = null;
  const exec: GhExec = async (args) => {
    calls.push([...args]);
    const query = args.find((arg) => arg.startsWith("query=")) ?? "";
    if (query.includes("defaultBranchRef")) {
      const option = (name: string): string | undefined => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
      const repo = `${option("owner")}/${option("name")}`;
      const tip = tips[repo] ?? null;
      // A hundred checks a page, as GitHub answers; `after` is the cursor `c<offset>`.
      const from = Number(option("after")?.slice(1) ?? 0);
      const nodes = tip === null ? [] : tip.checks.slice(from, from + 100);
      const more = tip !== null && from + 100 < tip.checks.length;
      const contexts = { pageInfo: { hasNextPage: more, endCursor: more ? `c${from + 100}` : null }, nodes };
      return {
        code: 0, stderr: "", failure: null,
        stdout: JSON.stringify({ data: { repository: { defaultBranchRef: tip === null ? null : { name: tip.branch, target: { oid: tip.sha, statusCheckRollup: { contexts } } } } } }),
      };
    }
    return (await override?.(args)) ?? answer(gh, args);
  };
  const settings: StallSettings = { quietMinutes: 60, capMinutes: 180 };
  const activity = new Map<string, SessionActivity>();
  /** Roles whose session's process is proven gone. */
  const gone = new Set<string>();
  /** `work run`s by step: which run, when each step's last one ended, and when a running one's log last grew. */
  const runs = { runningSteps: new Set<string>(), ends: new Map<string, string>(), outputs: new Map<string, string>() };
  const make = () => {
    const flows = new FlowSource({ db, configDir, onProblem: () => undefined });
    const workSettings = new ProjectSettings({ db, configDir, onProblem: (problem) => problems.push(problem) });
    const ledger = new WorkLedger({ db, clock, audit, flows, settings: (id) => workSettings.forRepository(id) });
    const delivery = new StepDelivery({ db, clock, outbox: core.outbox, ledger, flows });
    const reader = new PrReader({
      db, clock, audit, ledger, flows, settings: (id) => workSettings.forRepository(id), delivery, github: new GhGitHub(exec),
      tips: ghTipReader(exec), configDir, pause: async () => undefined, onProblem: (problem) => problems.push(problem),
    });
    const service = new WorkService({ db, audit, ledger, delivery, reader });
    const stall = new StallWatch({
      db, clock, outbox: core.outbox, ledger, delivery, settings: () => settings,
      activity: (roleKey) => activity.get(roleKey) ?? "unknown",
      runs: {
        running: (step) => runs.runningSteps.has(step),
        lastEnd: (step) => runs.ends.get(step) ?? null,
        lastOutput: (step) => (runs.runningSteps.has(step) ? runs.outputs.get(step) ?? null : null),
      },
      gone: (roleKey) => gone.has(roleKey),
      onProblem: (problem) => problems.push(problem),
    });
    return { flows, ledger, delivery, reader, service, stall };
  };
  const engine = make();
  await engine.reader.start();
  return {
    core, db, clock, gh, tips, calls, problems, settings, activity, gone, runs, make, configDir, checkouts, ...engine,
    /** The fake `gh` the world's reader runs. */
    ghExec: exec,
    setOverride: (next: Override | null) => { override = next; },
    /** Adds or changes a pull request: by the owner, ready, opened now, unless said otherwise. */
    pull: (number: number, more: Partial<FakePull> = {}, repo = "acme/widget"): FakePull => {
      const list = gh.repositories[repo]!;
      const at = list.findIndex((one) => one.number === number);
      const next: FakePull = {
        number, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefOid: `h${number}`, headRefName: `branch-${number}`, title: `PR ${number}`,
        body: "", createdAt: clock.nowIso(), author: "owner", checks: RUNNING, ...(at === -1 ? {} : list[at]), ...more,
      };
      if (at === -1) list.push(next);
      else list[at] = next;
      return next;
    },
    pass: (repo = "acme/widget") => engine.reader.readNow(repo),
    item: (id: number): WorkItem => engine.ledger.get(id)!,
    /** An item of p1 at triage. */
    add: (title = "login bug", projectId = "p1"): WorkItem => value(engine.ledger.add({ projectId, title, request: `fix ${title}` })),
    /** An item of p1 at build, its PR not opened yet. */
    atBuild: (title = "login bug"): WorkItem => {
      const item = value(engine.ledger.add({ projectId: "p1", title, request: `fix ${title}` }));
      return value(engine.ledger.done(item.open!.id, "one"));
    },
    count: (prefix: string) => calls.filter((call) => call.join(" ").startsWith(prefix)).length,
    /** The rows queued under an idempotency key prefix, oldest first. */
    rows: (prefix: string) => db.all<{ message_id: string; kind: string; status: string; target_session_id: string; payload_json: string; created_at: string }>(
      "SELECT message_id, kind, status, target_session_id, payload_json, created_at FROM outbox WHERE idempotency_key LIKE ? ORDER BY rowid",
      [`${prefix}%`],
    ).map((row) => ({ ...row, payload: JSON.parse(row.payload_json) as { steps?: string[]; text: string; workStep?: string } })),
    /** The channel showed the row to its session now. */
    show: (messageId: string): void => {
      db.run("UPDATE outbox SET status = 'ACKED', sent_at = ?, acked_at = ? WHERE message_id = ?", [clock.nowIso(), clock.nowIso(), messageId]);
    },
    /** A new session takes the role over. */
    replace: (role: Role, projectId?: string): string => {
      const roleKey = role === Role.CEO ? roleKeyFor(Role.CEO) : roleKeyFor(role, { projectId: projectId! });
      value(core.bindings.revoke(roleKey, "test: replaced"));
      return bindReady(core, role, projectId);
    },
  };
};

export type FlowWorld = Awaited<ReturnType<typeof flowWorld>>;
