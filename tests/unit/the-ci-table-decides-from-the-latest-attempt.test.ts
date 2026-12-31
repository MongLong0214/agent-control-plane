import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { ciVerdict, type Check, type PullRequest } from "../../src/flow/ci-verdict.ts";
import { GhGitHub } from "../../src/flow/github-state.ts";
import { fakeExec, type FakePull } from "../process/fake-gh.ts";

/**
 * PRD §8, the CI table, top to bottom, first match wins; one case per row and per rule of packet A4, and the answers GitHub
 * really gave, saved under `fixtures/github-ci` (a commit's `statusCheckRollup` as `object(oid:)` returns it). The rollup
 * keeps only a run's latest attempt, so `run-52646150835-attempt-1.json` is the REST jobs of that run's attempt 1 put in the
 * rollup's shape, values unchanged.
 */

const fixture = (name: string): { oid: string; checks: unknown[] | null } => {
  const object = (JSON.parse(readFileSync(new URL(`./fixtures/github-ci/${name}.json`, import.meta.url), "utf8")) as {
    data: { repository: { object: { oid: string; statusCheckRollup: { contexts: { nodes: unknown[] } } | null } } };
  }).data.repository.object;
  return { oid: object.oid, checks: object.statusCheckRollup === null ? null : object.statusCheckRollup.contexts.nodes };
};

const BASE: Omit<FakePull, "headRefOid" | "checks"> = {
  number: 7, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefName: "feat/w1-x", title: "t", body: "", createdAt: "2026-12-30T00:00:00Z", author: "owner",
};

/** The pull request as `GhGitHub` reads it from the answer GitHub gives, so the saved shapes go through the real parse. */
const read = async (pull: Partial<FakePull> & Pick<FakePull, "headRefOid" | "checks">): Promise<PullRequest> => {
  const github = new GhGitHub(fakeExec({ viewer: "owner", repositories: { "acme/one": [{ ...BASE, ...pull }] }, runs: {} }));
  const state = await github.readRepository("acme", "one", [7]);
  if (!state.ok) throw new Error(state.reason);
  return state.value.pulls.get(7)!;
};

const fromFixture = async (name: string, more: Partial<FakePull> = {}): Promise<PullRequest> => {
  const { oid, checks } = fixture(name);
  return read({ headRefOid: oid, checks, ...more });
};

let started = 0;
/** A check run node as GraphQL answers it. */
const job = (name: string, conclusion: string | null, more: { status?: string; steps?: number; run?: number | null; workflow?: number; startedAt?: string | null; completedAt?: string | null } = {}) => {
  started += 1;
  const startedAt = more.startedAt === undefined ? `2026-12-30T00:${String(started % 60).padStart(2, "0")}:00Z` : more.startedAt;
  return {
    __typename: "CheckRun",
    name,
    status: more.status ?? (conclusion === null ? "IN_PROGRESS" : "COMPLETED"),
    conclusion,
    startedAt,
    completedAt: more.completedAt === undefined ? (conclusion === null ? null : startedAt) : more.completedAt,
    detailsUrl: `https://github.com/acme/one/actions/runs/${more.run ?? 1}/job/${started}`,
    steps: { totalCount: more.steps ?? 5 },
    checkSuite: more.run === null ? null : { workflowRun: { databaseId: more.run ?? 1, workflow: { databaseId: more.workflow ?? 100 } } },
  };
};
const status = (context: string, state: string) => ({ __typename: "StatusContext", context, state, createdAt: "2026-12-30T00:00:00Z", targetUrl: `https://ci.example/${context}` });

const verdictOf = async (checks: unknown[] | null, more: Partial<FakePull> = {}, ciNone = false) =>
  ciVerdict(await read({ headRefOid: "head", checks, ...more }), { ciNone });

describe("the CI table (PRD §8): rows top to bottom", () => {
  it("merged wins over everything below it", async () => {
    expect((await verdictOf([job("test", "FAILURE")], { state: "MERGED", mergeable: "CONFLICTING" })).verdict).toBe("merged");
  });

  it("closed comes next", async () => {
    expect((await verdictOf([job("test", "FAILURE")], { state: "CLOSED", mergeable: "CONFLICTING" })).verdict).toBe("closed");
  });

  it("a conflict with the base comes before any check", async () => {
    expect((await verdictOf([job("test", "FAILURE")], { mergeable: "CONFLICTING" })).verdict).toBe("conflict");
  });

  it("a check that ran and failed is fail, with its name and link (a real failed test, run 51088013579)", async () => {
    const reading = ciVerdict(await fromFixture("failed-test-09ae7fdf"));
    expect(reading.verdict).toBe("fail");
    expect(reading.failed.map((check) => check.name)).toEqual(["vitest (shard 3/4)", "verify"]);
    expect(reading.failed[0]).toMatchObject({ runId: 51088013579, url: expect.stringMatching(/^https:\/\/github\.com\/MongLong0214\/agent-control-plane\/actions\/runs\/51088013579\/job\/\d+$/u) });
  });

  it("a cancelled job waits, its run named to be asked whether it ever got a runner, and the job that gathered after it is no failure (run 52646150835 attempt 1)", async () => {
    const reading = ciVerdict(await fromFixture("run-52646150835-attempt-1"));
    expect(reading).toEqual({ verdict: "pending", failed: [], unstarted: [], uncounted: [52646150835] });
    // Three shards that got no runner, and verify after them: one run to start again.
    expect(ciVerdict(await fromFixture("unstarted-shards-f875b820"))).toEqual({ verdict: "pending", failed: [], unstarted: [], uncounted: [51082141165] });
  });

  it("running, queued, cancelled, none yet, unread or an unknown mergeability is pending", async () => {
    expect(ciVerdict(await fromFixture("queued-138464ad")).verdict).toBe("pending");
    expect(ciVerdict(await fromFixture("no-checks-3377090d")).verdict).toBe("pending");
    expect((await verdictOf([job("test", "CANCELLED", { steps: 4 })])).verdict).toBe("pending");
    expect((await verdictOf([job("test", "SUCCESS")], { mergeable: "UNKNOWN" })).verdict).toBe("pending");
    expect((await verdictOf([job("test", null, { status: "QUEUED", steps: 0, startedAt: null })])).verdict).toBe("pending");
  });

  it("all finished is pass (a real green run)", async () => {
    expect(ciVerdict(await fromFixture("green-1f327e0f"))).toEqual({ verdict: "pass", failed: [], unstarted: [] });
  });
});

describe("the CI table: what counts", () => {
  it("counts only the latest attempt of each check name", async () => {
    const older = job("vitest", "FAILURE", { startedAt: "2026-12-30T00:01:00Z" });
    const newer = job("vitest", "SUCCESS", { startedAt: "2026-12-30T00:09:00Z" });
    expect((await verdictOf([older, newer])).verdict).toBe("pass");
    expect((await verdictOf([newer, older])).verdict).toBe("pass");
    expect((await verdictOf([job("vitest", "SUCCESS", { startedAt: "2026-12-30T00:01:00Z" }), job("vitest", "FAILURE", { startedAt: "2026-12-30T00:09:00Z" })])).verdict).toBe("fail");
    // Another workflow's job of the same name is another check, and does not cover a failure.
    const other = { run: 2, workflow: 200 };
    expect((await verdictOf([older, job("vitest", "SUCCESS", { ...other, startedAt: "2026-12-30T00:09:00Z" })])).verdict).toBe("fail");
    // An attempt that has not started yet is the latest one.
    expect((await verdictOf([older, job("vitest", null, { status: "QUEUED", startedAt: null })])).verdict).toBe("pending");
  });

  it("FAILURE, TIMED_OUT, STARTUP_FAILURE, ACTION_REQUIRED and a status ERROR or FAILURE fail; SKIPPED and NEUTRAL are good; STALE waits", async () => {
    for (const conclusion of ["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED"]) {
      expect((await verdictOf([job("a", "SUCCESS"), job("b", conclusion)])).verdict, conclusion).toBe("fail");
    }
    for (const state of ["ERROR", "FAILURE"]) expect((await verdictOf([status("ext", state)])).verdict, state).toBe("fail");
    expect((await verdictOf([job("a", "SKIPPED"), job("b", "NEUTRAL"), status("ext", "SUCCESS")])).verdict).toBe("pass");
    expect((await verdictOf([job("a", "STALE")])).verdict).toBe("pending");
    expect((await verdictOf([status("ext", "PENDING")])).verdict).toBe("pending");
  });

  it("a run is named to be asked only while a cancelled job of a workflow decides: a failure, or a later attempt that passed, decides first", async () => {
    const run = 77;
    const cancelled = job("vitest", "CANCELLED", { steps: 0, run, startedAt: "2026-12-30T00:01:00Z", completedAt: "2026-12-30T00:10:00Z" });
    const gatherer = job("verify", "FAILURE", { run, startedAt: "2026-12-30T00:10:05Z" });
    expect(await verdictOf([cancelled, gatherer])).toEqual({ verdict: "pending", failed: [], unstarted: [], uncounted: [77] });
    const again = job("vitest", "SUCCESS", { run: 80, startedAt: "2026-12-30T00:20:00Z" });
    expect(await verdictOf([cancelled, again])).toEqual({ verdict: "pass", failed: [], unstarted: [] });
    const before = job("lint", "FAILURE", { run, startedAt: "2026-12-30T00:02:00Z", completedAt: "2026-12-30T00:03:00Z" });
    expect(await verdictOf([cancelled, before])).toMatchObject({ verdict: "fail" });
    expect((await verdictOf([cancelled, before])).uncounted).toBeUndefined();
    // A failure in another run is not gathered by this one's cancellation.
    expect((await verdictOf([cancelled, job("verify", "FAILURE", { run: 78, startedAt: "2026-12-30T00:10:05Z" })])).verdict).toBe("fail");
    // A check no workflow made has no steps to count: cancelled, it waits.
    expect(await verdictOf([job("app", "CANCELLED", { steps: 0, run: null })])).toEqual({ verdict: "pending", failed: [], unstarted: [] });
  });

  it("a cancelled run is no failure: what gathered after a job cancelled midway waits (§13.7)", async () => {
    const run = 79;
    const cancelled = job("vitest", "CANCELLED", { steps: 6, run, startedAt: "2026-12-30T00:01:00Z", completedAt: "2026-12-30T00:10:00Z" });
    expect((await verdictOf([cancelled, job("verify", "FAILURE", { run, startedAt: "2026-12-30T00:10:05Z" })])).verdict).toBe("pending");
  });

  it("no checks at all wait, or pass when the project's settings say ci: none", async () => {
    expect((await verdictOf(null)).verdict).toBe("pending");
    expect((await verdictOf([])).verdict).toBe("pending");
    expect((await verdictOf(null, {}, true)).verdict).toBe("pass");
    expect((await verdictOf(null, { mergeable: "UNKNOWN" }, true)).verdict).toBe("pending");
  });

  it("a cancelled run replaced by a newer commit is not read as the head's: the head's checks are unread until GitHub shows them", async () => {
    const replaced = fixture("cancelled-replaced-7cd7ceac");
    const green = fixture("green-1f327e0f");
    // GitHub still answers the old commit as the last one: its checks are not the head's, and nothing is decided from them.
    const stale = await read({ headRefOid: green.oid, commitOid: replaced.oid, checks: replaced.checks });
    expect(stale.checks).toBeNull();
    expect(ciVerdict(stale).verdict).toBe("pending");
    // Once the head's own checks are there, they decide.
    expect(ciVerdict(await read({ headRefOid: green.oid, checks: green.checks })).verdict).toBe("pass");
  });

  it("reads the check fields the table needs", async () => {
    const pull = await fromFixture("run-52646150835-attempt-1");
    expect(pull.checks!.find((check): check is Extract<Check, { kind: "check" }> => check.kind === "check" && check.name === "vitest")).toEqual({
      kind: "check",
      name: "vitest",
      status: "COMPLETED",
      conclusion: "CANCELLED",
      startedAt: "2026-12-30T00:29:36Z",
      completedAt: "2026-12-30T00:44:37Z",
      steps: null,
      runId: 52646150835, workflowId: null, appId: null,
      url: "https://github.com/MongLong0214/agent-control-plane/actions/runs/52646150835/job/162919956047",
    });
  });
});
