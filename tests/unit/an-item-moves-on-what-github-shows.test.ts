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
    const plain = new WorkLedger({ db, clock, audit, flows });
    const ledger = ledgerFor ? ledgerFor(plain) : plain;
    const delivery = new StepDelivery({ db, clock, outbox: core.outbox, ledger: plain, flows });
    const reader = new PrReader({
      db, clock, audit, ledger, flows, settings: (id) => settings.forRepository(id), delivery, github: new GhGitHub(exec),
      pause: async () => undefined, onProblem: (problem) => problems.push(problem),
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

describe("linking a pull request to the item it names", () => {
  it("links by branch and by a body line of its own, and not to another repository's item, a finished item or one that has a PR", async () => {
    const w = await world();
    const byBranch = w.atBuild("one");
    const byBody = w.atBuild("two");
    const elsewhere = value(w.ledger.add({ projectId: "p2", title: "other repo", request: "x" }));
    const finished = value(w.ledger.add({ projectId: "p1", title: "a question", request: "?" }));
    value(w.ledger.done(finished.open!.id, "answered", { set: { answer: "yes" } }));
    const hasOne = w.atBuild("three");
    w.pull(20, { headRefName: "feat/its-own" });
    value(w.ledger.observePr(hasOne.id, { pr: 20, head: "h20", draft: false, verdict: "pending" }));

    w.pull(10, { headRefName: `feat/w${byBranch.id}-login`, body: `unlike w${byBody.id}` });
    w.pull(11, { headRefName: "fix-thing", body: `Fixes the thing.\n\nWork: w${byBody.id}` });
    w.pull(12, { headRefName: `w${elsewhere.id}-other` });
    w.pull(13, { body: `w${finished.id}` });
    w.pull(14, { headRefName: `feat/w${hasOne.id}-again` });
    w.pull(15, { headRefName: "feat/w999-nothing" });
    w.pull(16, { headRefName: `feat/w${byBranch.id}x`, body: "no whole word" });
    const waiting = w.atBuild("four");
    w.pull(17, { body: `w${byBody.id}\nw${waiting.id}` });
    await w.pass();

    expect(w.item(byBranch.id)).toMatchObject({ pr: 10, node: "ci" });
    expect(w.item(byBody.id)).toMatchObject({ pr: 11, node: "ci" });
    expect(w.item(elsewhere.id).pr).toBeNull();
    expect(w.item(finished.id)).toMatchObject({ state: "done", pr: null });
    expect(w.item(hasOne.id).pr).toBe(20);
    // A body that names two items is of neither.
    expect(w.item(waiting.id).pr).toBeNull();
    // A PR that names no open item is followed all the same, as an item of its own; not one that names an open item, which is
    // linked once that item's own PR closes, or, of another repository or project, is told of and left alone.
    const items = w.ledger.list();
    for (const number of [13, 15, 16, 17]) {
      expect(items.find((item) => item.pr === number), `PR ${number}`).toMatchObject({ origin: `pr:acme/widget#${number}`, node: "ci" });
    }
    expect(items.find((item) => item.pr === 14)).toBeUndefined();
    expect(items.find((item) => item.pr === 12)).toBeUndefined();
    const offBook = JSON.parse(w.db.get<{ pulls_json: string }>("SELECT pulls_json FROM work_unlinked_prs WHERE repository_id = 'r1'")!.pulls_json) as { number: number; why?: string }[];
    expect(offBook.find((pull) => pull.number === 12)?.why).toBe(`names w${elsewhere.id}, which is of acme/other, so it is not followed`);
  });
});

describe("observing (PRD §13.2, §13.7)", () => {
  it("does not stop at ci when CI finished while the item was at build", async () => {
    const w = await world();
    const item = w.atBuild();
    w.pull(7, { headRefName: `feat/w${item.id}`, checks: GREEN });
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ node: "merge", pr: 7 });
    expect(w.steps(item.id).map((step) => [step.node, step.outcome])).toEqual([["triage", "one"], ["build", "ok"], ["ci", "pass"], ["merge", null]]);

    // Built again on a PR it already has: a new commit with green CI goes through ci in one pass too.
    const again = w.atBuild("second");
    w.pull(8, { headRefName: `feat/w${again.id}`, checks: RUNNING, isDraft: true });
    await w.pass();
    expect(w.item(again.id)).toMatchObject({ node: "build", pr: 8 });
    w.pull(8, { headRefOid: "pushed", checks: GREEN, isDraft: false });
    await w.pass();
    expect(w.item(again.id).node).toBe("merge");

    w.pull(7, { state: "MERGED" });
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ state: "done", evidence: "pr:7" });
    // The engine's own merge was not needed: GitHub showed it merged first, and the merge not started is cancelled.
    expect(w.db.all("SELECT kind, state FROM work_effects WHERE step_id LIKE ?", [`w${item.id}.%`]))
      .toEqual([{ kind: "merge", state: "cancelled" }, { kind: "tell_done", state: "pending" }]);
  });

  it("brings a failure to the CTO's step with the log, and makes no message to the CEO", async () => {
    const w = await world();
    const item = w.atBuild();
    const failed = fixture("failed-test-09ae7fdf");
    const log = `${"setup line\n".repeat(1_000)}FAIL tests/unit/x.test.ts > logs in\nAssertionError: expected 1 to be 2\n`;
    w.gh.runs["51088013579"] = { attempt: 1, status: "completed", headSha: failed.oid, log };
    w.pull(7, { headRefName: `feat/w${item.id}`, headRefOid: failed.oid, checks: RUNNING });
    await w.pass();
    expect(w.item(item.id).node).toBe("ci");
    expect(w.count("run view")).toBe(0);

    w.pull(7, { checks: failed.checks });
    await w.pass();
    const now = w.item(item.id);
    expect(now.node).toBe("build");
    const ciLog = String(now.vars["ci_log"]);
    expect(ciLog).toContain("- vitest (shard 3/4): https://github.com/MongLong0214/agent-control-plane/actions/runs/51088013579/job/");
    expect(ciLog).toContain("- verify: https://github.com/");
    expect(ciLog.endsWith("AssertionError: expected 1 to be 2\n")).toBe(true);
    expect(ciLog.length).toBeLessThan(log.length);
    expect(ciLog.slice(ciLog.indexOf("end of gh run view --log-failed:\n") + "end of gh run view --log-failed:\n".length)).toHaveLength(6_000);
    expect(w.count("run view 51088013579 --log-failed")).toBe(1);

    const rows = w.db.all<{ role_key: string; text: string }>("SELECT role_key, json_extract(payload_json, '$.text') AS text FROM outbox WHERE json_extract(payload_json, '$.workStep') = ?", [now.open!.id]);
    expect(rows.map((row) => row.role_key)).toEqual(["PRIMARY_CTO:p1"]);
    expect(rows[0]!.text).toContain("AssertionError: expected 1 to be 2");
    expect(w.db.all("SELECT 1 FROM outbox WHERE role_key = 'CEO'")).toEqual([]);

    // Back at build on the same head, the failure moves nothing and its log is not fetched again.
    await w.pass();
    expect(w.item(item.id).open!.id).toBe(now.open!.id);
    expect(w.count("run view")).toBe(1);
  });

  it("counts a cancelled run or one that never got a runner as no failure", async () => {
    const w = await world();
    const attempt1 = fixture("run-52646150835-attempt-1");
    const unstarted = w.atBuild("unstarted");
    w.gh.runs["52646150835"] = { attempt: 3, status: "completed", headSha: attempt1.oid };
    w.pull(7, { headRefName: `feat/w${unstarted.id}`, headRefOid: attempt1.oid, checks: attempt1.checks });
    const cancelled = w.atBuild("cancelled");
    w.pull(8, { headRefName: `feat/w${cancelled.id}`, checks: [job("vitest", "CANCELLED", { steps: 6, run: 5, completedAt: "2026-12-30T00:40:00Z" }), job("verify", "FAILURE", { run: 5, startedAt: "2026-12-30T00:41:00Z" })] });
    await w.pass();
    await w.pass();
    for (const item of [unstarted, cancelled]) {
      expect(w.item(item.id).node).toBe("ci");
      expect(w.item(item.id).vars["ci_log"]).toBeUndefined();
    }
    expect(w.count("run view")).toBe(0);
  });

  it("sends an item whose PR is not in its repository back to the step that gave the number, saying so, keeping it; a PR closed is said too", async () => {
    const w = await world();
    const item = w.atBuild();
    value(w.ledger.done(item.open!.id, "ok", { set: { pr: 99 } }));
    expect(w.item(item.id).node).toBe("ci");
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ node: "build", pr: 99 });
    const shown = (step: string) => w.delivery.briefOf({ ...w.item(item.id).open!, projectId: "p1", id: step })!;
    const back = w.item(item.id).open!;
    expect(shown(back.id).input.where).toContain("#99 is not in acme/widget: give it as --set pr=<owner/name>#99 or its URL (w1.3 ci)");

    // Seen at a later read, made before the step it went back to opened, it is that step's result.
    w.pull(99, { headRefName: "late", committedDate: "2026-12-30T00:00:00Z" });
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ node: "ci", pr: 99 });

    w.pull(99, { state: "CLOSED" });
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ node: "triage", pr: null });
    expect(shown(w.item(item.id).open!.id).input.where).toContain(`PR #99 was closed (${w.steps(item.id).at(-2)!.id} ci)`);
  });

  it("does not send back a pull request just made that GitHub shows only a moment later", async () => {
    const w = await world();
    const item = w.atBuild();
    w.pull(98, { headRefName: "plain" });
    value(w.ledger.done(item.open!.id, "ok", { set: { pr: 98 } }));
    // The first GraphQL read and the first REST read do not show it yet.
    let lagging = 2;
    w.setOverride((args) => {
      if (lagging === 0 || !(args.some((arg) => arg.includes("pullRequest(number: 98)")) || args[1] === "repos/acme/widget/pulls/98")) return undefined;
      lagging -= 1;
      const list = w.gh.repositories["acme/widget"]!;
      const kept = list.splice(0);
      try {
        return answer(w.gh, args);
      } finally {
        list.push(...kept);
      }
    });
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ node: "ci", pr: 98 });
    expect(w.count("api repos/acme/widget/pulls/98")).toBe(2);
  });
});

describe("when a pass runs", () => {
  it("reads at once for an item that enters a wait, and for a step that leads to ci opened while the item has a PR", async () => {
    const w = await world();
    const item = w.atBuild();
    w.pull(7, { headRefName: "no-number", checks: GREEN, author: "someone else" });
    const reads = () => w.count("api graphql");
    const before = reads();
    value(w.service.handle("work.done", { step: w.item(item.id).open!.id, outcome: "ok", set: { pr: 7 } }));
    await vi.waitFor(() => expect(w.item(item.id).node).toBe("merge"));
    expect(reads()).toBe(before + 1);

    // Moved back to build while it has its PR: the read records the head the step starts from, so only a later commit closes it.
    value(w.service.handle("work.move", { step: w.item(item.id).open!.id, node: "build", why: "test: build again" }));
    await vi.waitFor(() => expect(reads()).toBe(before + 2));
    await w.pass();
    expect(w.item(item.id).node).toBe("build");
    w.pull(7, { headRefOid: "later" });
    await w.pass();
    expect(w.item(item.id).node).toBe("merge");
  });

  it("gives exactly one more pass for two requests made during a pass, and never runs two passes of a repository at once", async () => {
    const w = await world();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let running = 0;
    let most = 0;
    const reads = w.count("api graphql");
    w.setOverride(async (args) => {
      if (args[1] !== "graphql") return undefined;
      running += 1;
      most = Math.max(most, running);
      if (w.count("api graphql") === reads + 1) await held;
      running -= 1;
      return undefined;
    });
    const first = w.pass();
    const second = w.pass();
    const third = w.reader.request("r1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await Promise.all([first, second, third]);
    expect(w.count("api graphql") - reads).toBe(2);
    expect(most).toBe(1);
  });
});

describe("adopting the owner's pull request", () => {
  it("adopts once, across restarts; not one opened before the attach, a draft, a stranger's or a dropped item's", async () => {
    const w = await world();
    const attached = w.db.all<{ repository: string; at: string }>(
      "SELECT json_extract(evidence_json, '$.repository') AS repository, json_extract(evidence_json, '$.at') AS at FROM audit_events WHERE kind = 'WORK_REPOSITORY_ATTACHED' ORDER BY event_id",
    );
    expect(attached).toEqual([{ repository: "r1", at: NOW }, { repository: "r2", at: NOW }]);

    w.pull(30, { createdAt: "2026-12-29T23:00:00Z" });
    w.pull(31, { title: "Speed up the build", body: "Cache the toolchain.", checks: GREEN });
    w.pull(32, { isDraft: true });
    w.pull(33, { author: "stranger" });
    w.pull(34, { title: "Only a title" });
    const dropped = w.atBuild("dropped");
    w.pull(35, { headRefName: "plain-branch" });
    value(w.ledger.observePr(dropped.id, { pr: 35, head: "h35", draft: false, verdict: "pending" }));
    value(w.ledger.drop(dropped.id, "test: not wanted"));
    await w.pass();

    const adopted = w.ledger.list().filter((item) => item.origin?.startsWith("pr:"));
    expect(adopted.map((item) => [item.origin, item.projectId, item.repositoryId, item.title, item.request, item.node])).toEqual([
      ["pr:acme/widget#31", "p1", "r1", "Speed up the build", "Cache the toolchain.", "merge"],
      ["pr:acme/widget#34", "p1", "r1", "Only a title", "Only a title", "ci"],
    ]);
    expect(w.steps(adopted[0]!.id)[0]).toMatchObject({ node: "ci", outcome: "pass" });

    // A restart: a new reader and ledger over the same database adopt nothing more, and keep the attach time.
    const restarted = w.make();
    await restarted.reader.start();
    await restarted.reader.readNow("acme/widget");
    expect(w.ledger.list().filter((item) => item.origin?.startsWith("pr:"))).toHaveLength(2);
    expect(w.db.all("SELECT 1 FROM audit_events WHERE kind = 'WORK_REPOSITORY_ATTACHED'")).toHaveLength(2);
    // Nor one that names a dropped item which never had a PR, and that is said once.
    const early = w.atBuild("dropped before its PR");
    value(w.ledger.drop(early.id, "test: not wanted"));
    w.pull(36, { headRefName: `feat/w${early.id}-late` });
    await w.pass();
    await w.pass();
    expect(w.ledger.list().find((item) => item.pr === 36)).toBeUndefined();
    expect(w.problems.filter((problem) => problem.includes(`names w${early.id}, which was dropped`))).toHaveLength(1);
    // Dropped, an adopted PR is not adopted again either.
    value(w.ledger.drop(adopted[1]!.id, "test: not wanted"));
    await restarted.reader.readNow("acme/widget");
    expect(w.ledger.list().filter((item) => item.origin?.startsWith("pr:"))).toHaveLength(2);
  });
});

describe("starting again a run whose job never got a runner", () => {
  const unstartedPull = (run: number) => ({
    headRefOid: "hu",
    checks: [job("vitest", "CANCELLED", { steps: 0, run, completedAt: "2026-12-30T00:40:00Z" }), job("verify", "FAILURE", { run, startedAt: "2026-12-30T00:41:00Z" })],
  });

  it("asks twice at most, only for a finished run of the head, and never twice for one attempt", async () => {
    const w = await world();
    const item = w.atBuild();
    w.gh.runs["900"] = { attempt: 1, status: "completed", headSha: "hu" };
    w.pull(7, { headRefName: `feat/w${item.id}`, ...unstartedPull(900) });
    await w.pass();
    expect(w.count("run rerun 900 --failed")).toBe(1);
    expect(w.gh.runs["900"]).toMatchObject({ attempt: 2, status: "queued" });
    // Still queued: nothing more is asked, though the checks read the same.
    await w.pass();
    expect(w.count("run rerun")).toBe(1);
    w.gh.runs["900"]!.status = "completed";
    await w.pass();
    expect(w.count("run rerun 900 --failed")).toBe(2);
    w.gh.runs["900"]!.status = "completed";
    await w.pass();
    await w.pass();
    expect(w.count("run rerun")).toBe(2);
    expect(w.item(item.id).node).toBe("ci");
    expect(w.db.all("SELECT json_extract(evidence_json, '$.attempt') AS attempt FROM audit_events WHERE kind = 'WORK_CI_RERUN' ORDER BY event_id")).toEqual([{ attempt: 1 }, { attempt: 2 }]);

    // A run of a commit the PR has moved past is not started again.
    w.gh.runs["901"] = { attempt: 1, status: "completed", headSha: "an older head" };
    const other = w.atBuild("other");
    w.pull(8, { headRefName: `feat/w${other.id}`, ...unstartedPull(901) });
    await w.pass();
    expect(w.count("run rerun 901")).toBe(0);
  });

  it("does not ask again after a restart in the middle, while GitHub still shows the attempt it asked for", async () => {
    const w = await world();
    const item = w.atBuild();
    w.gh.runs["900"] = { attempt: 1, status: "completed", headSha: "hu" };
    w.pull(7, { headRefName: `feat/w${item.id}`, ...unstartedPull(900) });
    // GitHub takes the rerun, and a moment later still answers the old attempt as finished.
    w.setOverride((args) => {
      if (args[0] !== "run" || args[1] !== "rerun") return undefined;
      return { code: 0, stdout: "", stderr: "", failure: null };
    });
    await w.pass();
    expect(w.count("run rerun")).toBe(1);
    const restarted = w.make();
    await restarted.reader.start();
    await restarted.reader.readNow("acme/widget");
    expect(w.count("run rerun")).toBe(1);
  });
});

describe("telling the owner of a dropped item's PR merged later", () => {
  it("records one tell_merged on the item's last step, and none for a PR closed unmerged", async () => {
    const w = await world();
    const merged = w.atBuild("merged later");
    const closed = w.atBuild("closed later");
    w.pull(40, { headRefName: "plain-40" });
    w.pull(41, { headRefName: "plain-41" });
    value(w.ledger.observePr(merged.id, { pr: 40, head: "h40", draft: false, verdict: "pending" }));
    value(w.ledger.observePr(closed.id, { pr: 41, head: "h41", draft: false, verdict: "pending" }));
    value(w.ledger.drop(merged.id, "test: dropped"));
    value(w.ledger.drop(closed.id, "test: dropped"));
    w.pull(40, { state: "MERGED" });
    w.pull(41, { state: "CLOSED" });
    await w.pass();
    await w.pass();
    const effects = w.db.all<{ step_id: string; kind: string; input: string }>("SELECT step_id, kind, input_json AS input FROM work_effects WHERE kind = 'tell_merged'");
    const last = w.steps(merged.id).at(-1)!.id;
    expect(effects).toEqual([{ step_id: last, kind: "tell_merged", input: JSON.stringify({ item: `w${merged.id}`, pr: 40 }) }]);
  });
});

describe("what cannot be read moves nothing", () => {
  it("leaves every item as it is on a failed gh, a partial answer, junk or a timeout, reports each once, and catches up on the next good read", async () => {
    const w = await world();
    const item = w.atBuild();
    w.pull(7, { headRefName: `feat/w${item.id}`, checks: GREEN });
    const bad: GhResult[] = [
      { code: 1, stdout: "", stderr: "gh: Bad gateway (HTTP 502)", failure: null },
      { code: 1, stdout: JSON.stringify({ data: { viewer: { login: "owner" }, repository: { open: { nodes: [] } } }, errors: [{ type: "RATE_LIMITED", message: "rate limited" }] }), stderr: "", failure: null },
      { code: 0, stdout: "<!DOCTYPE html>", stderr: "", failure: null },
      { code: null, stdout: "", stderr: "", failure: "no answer within 60s" },
    ];
    for (const result of bad) {
      w.setOverride((args) => (args[1] === "graphql" ? result : undefined));
      await w.pass();
      await w.pass();
      expect(w.item(item.id)).toMatchObject({ node: "build", pr: null });
    }
    expect(w.problems.filter((problem) => problem.startsWith("acme/widget could not be read"))).toEqual([
      "acme/widget could not be read, so nothing moved; it is read again at the next pass: gh exited 1: gh: Bad gateway (HTTP 502)",
      "acme/widget could not be read, so nothing moved; it is read again at the next pass: GitHub answered with an error: RATE_LIMITED: rate limited",
      "acme/widget could not be read, so nothing moved; it is read again at the next pass: the answer is not JSON",
      "acme/widget could not be read, so nothing moved; it is read again at the next pass: no answer within 60s",
    ]);
    w.setOverride(null);
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ node: "merge", pr: 7 });
  });

  it("does not let one repository, item or pull request that cannot be read or observed hold back the others", async () => {
    const w = await world();
    let broken = -1;
    const engine = w.make((ledger) => new Proxy(ledger, {
      get(target, property) {
        if (property === "observePr") {
          return (item: number, observation: never) => {
            if (item === broken) throw new Error("injected: this item cannot be written");
            return target.observePr(item, observation);
          };
        }
        const member: unknown = Reflect.get(target, property, target);
        return typeof member === "function" ? (member as (...args: unknown[]) => unknown).bind(target) : member;
      },
    }));
    await engine.reader.start();
    const bad = w.atBuild("bad");
    const good = w.atBuild("good");
    broken = bad.id;
    w.pull(7, { headRefName: `feat/w${bad.id}`, checks: GREEN });
    w.pull(8, { headRefName: `feat/w${good.id}`, checks: GREEN });
    // The other repository cannot be read at all.
    const elsewhere = value(w.ledger.add({ projectId: "p2", title: "elsewhere", request: "x" }));
    w.setOverride((args) => (args.includes("owner=acme") && args.includes("name=other") ? { code: 1, stdout: "", stderr: "gh: HTTP 500", failure: null } : undefined));
    await engine.reader.readAll();
    await engine.reader.readAll();
    expect(w.item(good.id).node).toBe("merge");
    expect(w.item(bad.id)).toMatchObject({ node: "build", pr: null });
    expect(w.item(elsewhere.id).node).toBe("triage");
    const reported = (text: string) => w.problems.filter((problem) => problem.includes(text));
    expect(reported(`w${bad.id} could not be observed`)).toHaveLength(1);
    expect(reported("acme/other could not be read")).toHaveLength(1);
    broken = -1;
    await engine.reader.readAll();
    expect(w.item(bad.id).node).toBe("merge");
  });

  it("moves an item on a failure whose log cannot be read, with the links, and goes on when a rerun cannot be asked for", async () => {
    const w = await world();
    const failing = w.atBuild("failing");
    w.pull(7, { headRefName: `feat/w${failing.id}`, headRefOid: "hf", checks: [job("test", "FAILURE", { run: 31 })] });
    const stuck = w.atBuild("stuck");
    w.gh.runs["32"] = { attempt: 1, status: "completed", headSha: "hs" };
    w.pull(8, { headRefName: `feat/w${stuck.id}`, headRefOid: "hs", checks: [job("vitest", "CANCELLED", { steps: 0, run: 32 })] });
    w.setOverride((args) => (args[0] === "run" ? { code: 1, stdout: "", stderr: "gh: HTTP 503", failure: null } : undefined));
    // Into ci, then the failure.
    await w.pass();
    await w.pass();
    expect(w.item(failing.id).node).toBe("build");
    expect(String(w.item(failing.id).vars["ci_log"])).toContain("- test: https://github.com/acme/widget/actions/runs/31/job/1\nthe failed log could not be read (run 31: gh exited 1: gh: HTTP 503); the links show it");
    expect(w.item(stuck.id).node).toBe("ci");
    expect(w.problems.filter((problem) => problem.startsWith("run 32 of acme/widget could not be started again"))).toHaveLength(1);
  });
});

describe("a project's work settings", () => {
  it("passes a PR with no checks under ci: none, and keeps the last good settings when the file breaks, telling it once", async () => {
    const w = await world();
    const dir = join(w.checkouts["r1"]!, ".agent-control-plane");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "work.yaml"), "ci: none\n");
    const item = w.atBuild();
    w.pull(7, { headRefName: `feat/w${item.id}`, checks: null });
    await w.pass();
    expect(w.item(item.id).node).toBe("merge");

    writeFileSync(join(dir, "work.yaml"), "ci: [broken\n");
    const second = w.atBuild("second");
    w.pull(8, { headRefName: `feat/w${second.id}`, checks: null });
    await w.pass();
    await w.pass();
    expect(w.item(second.id).node).toBe("merge");
    expect(w.problems.filter((problem) => problem.includes("work.yaml"))).toHaveLength(1);
    expect(w.problems.find((problem) => problem.includes("work.yaml"))).toContain("the last good settings stay in use");
  });

  it("reads a repository another project's CTO works on, adopts into that project, and takes work added there with --repo", async () => {
    const w = await world();
    expect(w.reader.repositories().map((repo) => repo.repositoryId)).toEqual(["r1", "r2"]);
    const dir = join(w.checkouts["r3"]!, ".agent-control-plane");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "work.yaml"), "cto: p1\n");
    expect(w.reader.repositories().map((repo) => repo.repositoryId)).toEqual(["r1", "r2", "r3"]);
    // A suspended project's repository is not read.
    w.db.run("UPDATE projects SET suspended = 1 WHERE project_id = 'p2'");
    expect(w.reader.repositories().map((repo) => repo.repositoryId)).toEqual(["r1", "r3"]);

    await w.reader.readNow("acme/third");
    w.clock.advance(HOUR);
    w.pull(50, { title: "Third repo fix", body: "body", checks: GREEN }, "acme/third");
    await w.reader.readNow("acme/third");
    expect(w.ledger.list().find((item) => item.origin === "pr:acme/third#50")).toMatchObject({ projectId: "p1", repositoryId: "r3", node: "merge" });

    const added = value(w.service.handle("work.add", { title: "on the third repo", project: "p1", repo: "acme/third" })) as WorkItem;
    expect(added).toMatchObject({ projectId: "p1", repositoryId: "r3" });
    // Its flow is the repository's own, not the one of the project whose CTO does the work.
    const flows = join(dir, "flows");
    mkdirSync(flows, { recursive: true });
    writeFileSync(join(flows, "code.yaml"), readFileSync(join(defaultFlowsDir(), "code.yaml"), "utf8").replace("next: { one: build,", "next: { straight: build,"));
    const own = value(w.service.handle("work.add", { title: "by its own flow", project: "p1", repo: "acme/third" })) as WorkItem;
    expect(value(w.service.handle("work.done", { step: own.open!.id, outcome: "straight" }))).toMatchObject({ node: "build" });
    const elsewhere = value(w.service.handle("work.add", { title: "by the default flow", project: "p1" })) as WorkItem;
    expect(w.service.handle("work.done", { step: elsewhere.open!.id, outcome: "straight" })).toMatchObject({ allowed: false });
    // Any project adds work to any registered repository, named in its settings or not.
    expect(value(w.service.handle("work.add", { title: "in another project's", project: "p1", repo: "acme/widget" }))).toMatchObject({ projectId: "p1", repositoryId: "r1" });
    expect(value(w.service.handle("work.add", { title: "not its CTO", project: "p2", repo: "acme/widget" }))).toMatchObject({ projectId: "p2", repositoryId: "r1" });
    expect(w.service.handle("work.add", { title: "no such", project: "p1", repo: "acme/none" })).toMatchObject({ allowed: false, message: "there is no registered repository acme/none" });
  });
});
