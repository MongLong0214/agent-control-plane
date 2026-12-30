import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { ManualClock } from "../../src/core/clock.ts";
import type { Decision } from "../../src/core/errors.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { defaultFlowsDir } from "../../src/flow/flow-file.ts";
import { FlowSource } from "../../src/flow/flow-source.ts";
import { GhGitHub, type GhExec, type GhResult } from "../../src/flow/github-state.ts";
import { WorkLedger, type WorkItem } from "../../src/flow/ledger.ts";
import { PrReader } from "../../src/flow/pr-reader.ts";
import { ProjectSettings } from "../../src/flow/project-settings.ts";
import { StepDelivery } from "../../src/flow/step-delivery.ts";
import { WorkService } from "../../src/flow/work-service.ts";
import { answer, type FakeGitHub, type FakePull } from "../process/fake-gh.ts";
import { cleanupTempDirs, makeCore, tempDir, type CoreHarness } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * The pass that moves items on what GitHub shows (PRD §6.6, §8, §9, §13.2, §13.7; packet A4), over the real ledger, flow
 * files, delivery and `gh` parsing, with a GitHub held in memory (`tests/process/fake-gh.ts`). Nothing here reaches GitHub.
 */

const NOW = "2026-12-30T00:00:00.000Z";
const HOUR = 60 * 60 * 1000;

const value = <T>(decision: Decision<T>): T => {
  if (!decision.allowed) throw new Error(`${decision.reasonCode}: ${decision.message}`);
  return decision.value;
};

const fixture = (name: string): { oid: string; checks: unknown[] | null } => {
  const object = (JSON.parse(readFileSync(new URL(`./fixtures/github-ci/${name}.json`, import.meta.url), "utf8")) as {
    data: { repository: { object: { oid: string; statusCheckRollup: { contexts: { nodes: unknown[] } } | null } } };
  }).data.repository.object;
  return { oid: object.oid, checks: object.statusCheckRollup === null ? null : object.statusCheckRollup.contexts.nodes };
};

const job = (name: string, conclusion: string | null, more: { steps?: number; run?: number; startedAt?: string; completedAt?: string } = {}) => ({
  __typename: "CheckRun", name, status: conclusion === null ? "IN_PROGRESS" : "COMPLETED", conclusion,
  startedAt: more.startedAt ?? "2026-12-30T00:30:00Z", completedAt: conclusion === null ? null : more.completedAt ?? more.startedAt ?? "2026-12-30T00:31:00Z",
  detailsUrl: `https://github.com/acme/widget/actions/runs/${more.run ?? 1}/job/1`, steps: { totalCount: more.steps ?? 4 },
  checkSuite: { workflowRun: { databaseId: more.run ?? 1 } },
});
const GREEN = [job("test", "SUCCESS")];
const RUNNING = [job("test", null)];

const bindReady = (core: CoreHarness, role: Role, projectId?: string): void => {
  const session = core.sessions.create({ provider: "claude", model: "claude-test", effort: "high" });
  value(core.sessions.transition(session.sessionId, SessionLifecycle.READY, "test"));
  value(core.bindings.bind(role === Role.CEO
    ? { roleKey: roleKeyFor(Role.CEO), role, sessionId: session.sessionId }
    : { role, projectId: projectId!, sessionId: session.sessionId }));
};

type Override = (args: readonly string[]) => GhResult | undefined | Promise<GhResult | undefined>;

const world = async () => {
  const core = makeCore({ clock: new ManualClock(NOW) });
  const { db, clock, audit } = core;
  const checkouts: Record<string, string> = {};
  for (const [project, repository, identity, cto] of [
    ["p1", "r1", "github:acme/widget", true],
    ["p2", "r2", "github:acme/other", true],
    ["p3", "r3", "github:acme/third", false],
  ] as const) {
    checkouts[repository] = tempDir(`acp-reader-${repository}-`);
    db.run("INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)", [project, project, NOW]);
    db.run(
      `INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES (?, ?, ?, ?, 'primary', ?)`,
      [repository, identity, checkouts[repository], project, NOW],
    );
    if (cto) bindReady(core, Role.PRIMARY_CTO, project);
  }
  bindReady(core, Role.CEO);
  const gh: FakeGitHub = { viewer: "owner", repositories: { "acme/widget": [], "acme/other": [], "acme/third": [] }, runs: {} };
  const calls: string[][] = [];
  const problems: string[] = [];
  let override: Override | null = null;
  const exec: GhExec = async (args) => {
    calls.push([...args]);
    return (await override?.(args)) ?? answer(gh, args);
  };
  const make = (ledgerFor?: (ledger: WorkLedger) => WorkLedger) => {
    const flows = new FlowSource({ db, onProblem: () => undefined });
    const settings = new ProjectSettings({ db, onProblem: (problem) => problems.push(problem) });
    const plain = new WorkLedger({ db, clock, audit, flows, settings: (id) => settings.forProject(id) });
    const ledger = ledgerFor ? ledgerFor(plain) : plain;
    const delivery = new StepDelivery({ db, clock, outbox: core.outbox, ledger: plain, flows });
    const reader = new PrReader({
      db, clock, audit, ledger, flows, settings: (id) => settings.forProject(id), delivery, github: new GhGitHub(exec),
      onProblem: (problem) => problems.push(problem),
    });
    const service = new WorkService({ db, audit, ledger: plain, delivery, reader });
    return { ledger: plain, reader, service, delivery };
  };
  const engine = make();
  await engine.reader.start();
  // What GitHub shows from here on was opened after the engine first read each repository.
  clock.advance(HOUR);
  const pulls = (repo = "acme/widget") => gh.repositories[repo]!;
  return {
    core, db, clock, gh, calls, problems, checkouts, ...engine, make,
    setOverride: (next: Override | null) => { override = next; },
    /** Adds or changes a pull request; by the owner, ready, opened now, unless said otherwise. */
    pull: (number: number, more: Partial<FakePull> = {}, repo = "acme/widget"): FakePull => {
      const list = pulls(repo);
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
    /** An item of p1 at build, its PR not opened yet. */
    atBuild: (title = "login bug"): WorkItem => {
      const item = value(engine.ledger.add({ projectId: "p1", title, request: `fix ${title}` }));
      return value(engine.ledger.done(item.open!.id, "one"));
    },
    steps: (id: number) => db.all<{ id: string; node: string; outcome: string | null }>("SELECT id, node, outcome FROM work_steps WHERE item_id = ? ORDER BY rowid", [id]),
    count: (prefix: string) => calls.filter((call) => call.join(" ").startsWith(prefix)).length,
  };
};

describe("a pull request that names an item only in passing", () => {
  it("is not linked to that item", async () => {
    const w = await world();
    const item = w.atBuild("login");
    w.pull(9, { headRefName: "docs/flow", title: "Describe the ledger", body: "An item keeps one number, like `w1`, until it ends." });
    await w.pass();
    expect(w.item(item.id).pr).toBeNull();
    w.pull(9, { state: "MERGED", checks: GREEN });
    await w.pass();
    expect(w.item(item.id).state).toBe("open");
  });
});
