import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import type { PullRequest } from "../../src/flow/ci-verdict.ts";
import { GhGitHub, execGh, repositoryQuery, type GhExec, type GhResult } from "../../src/flow/github-state.ts";
import { answer, fakeExec, type FakeGitHub, type FakePull } from "../process/fake-gh.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * How the flow engine reads GitHub (packet A4): the owner's `gh`, by `execFile` with an argument list, a timeout and an
 * output bound, one GraphQL query per repository, the checks paged past 100. A partial, failed or junk answer is no answer.
 */

const REAL = JSON.parse(readFileSync(new URL("./fixtures/github-ci/repository-1636-and-a-missing-pr.json", import.meta.url), "utf8")) as unknown;

const pullOf = (number: number, more: Partial<FakePull> = {}): FakePull => ({
  number, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefOid: `head${number}`, headRefName: `feat/x${number}`, title: `PR ${number}`,
  body: "", createdAt: "2026-12-30T00:00:00Z", author: "owner", checks: [], ...more,
});

const job = (name: string) => ({
  __typename: "CheckRun", name, status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-30T00:00:00Z", completedAt: "2026-12-30T00:01:00Z",
  detailsUrl: null, steps: { totalCount: 3 }, checkSuite: { workflowRun: { databaseId: 5 } },
});

const scripted = (results: GhResult[], calls: (readonly string[])[] = []): GhExec => async (args) => {
  calls.push(args);
  return results.shift() ?? { code: 1, stdout: "", stderr: "no more answers", failure: null };
};

describe("the steps of a cancelled check", () => {
  const cancelled = (steps: number) => ({ ...job(`cancelled ${steps}`), conclusion: "CANCELLED", steps: { totalCount: steps } });
  const counts = (pull: PullRequest): (number | null)[] => pull.checks!.map((check) => check.kind === "check" ? check.steps : null);

  it("are asked for by its id, in one more query, where a verdict hangs on it alone", async () => {
    const calls: string[][] = [];
    const failed = { ...job("lint"), conclusion: "FAILURE" };
    const gh: FakeGitHub = { viewer: "owner", repositories: { "acme/one": [pullOf(3, { checks: [job("green"), cancelled(0)] }), pullOf(4, { checks: [cancelled(0), failed] }),
      pullOf(5, { checks: [...Array.from({ length: 120 }, (_, at) => job(`shard ${at}`)), cancelled(7)] }), pullOf(9, { state: "CLOSED", checks: [cancelled(0)] })] }, runs: {} };
    const read = await new GhGitHub(fakeExec(gh, calls)).readRepository("acme", "one", [9]);
    if (!read.ok) throw new Error(read.reason);
    expect(counts(read.value.pulls.get(3)!)).toEqual([null, 0]);
    expect(counts(read.value.pulls.get(4)!)).toEqual([null, null]);
    expect(counts(read.value.pulls.get(5)!).at(-1)).toBe(7);
    const asked = calls.flat().filter((arg) => arg.includes("steps("));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('nodes(ids: ["acme/one/3/1","acme/one/5/120"])');
    expect(read.value.unchecked.size).toBe(0);
  });

  it("stay unknown when they cannot be read, which is said, and nothing else of the read is lost", async () => {
    const gh: FakeGitHub = { viewer: "owner", repositories: { "acme/one": [pullOf(3, { checks: [job("green"), cancelled(0)] }), pullOf(4, { checks: [job("green")] })] }, runs: {} };
    const real = fakeExec(gh, []);
    const read = await new GhGitHub((args, options) => args.some((arg) => arg.includes("steps(")) ? Promise.resolve({ code: 1, stdout: "", stderr: "gh: HTTP 502", failure: null }) : real(args, options))
      .readRepository("acme", "one", []);
    expect(read.ok && [3, 4].map((number) => counts(read.value.pulls.get(number)!))).toEqual([[null, null], [null]]);
    expect(read.ok && [...read.value.unchecked]).toEqual([[3, expect.stringMatching(/ever got a runner could not be read: .*HTTP 502/u)]]);
  });
});

describe("the repository query", () => {
  it("asks once, with an argument list and no shell, for the open pull requests and every number asked for", async () => {
    const calls: (readonly string[])[] = [];
    const gh: FakeGitHub = { viewer: "owner", repositories: { "acme/one": [pullOf(3), pullOf(9, { state: "MERGED" })] }, runs: {} };
    const read = await new GhGitHub(fakeExec(gh, calls as string[][])).readRepository("acme", "one", [9, 3, 9]);
    expect(read.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const [args] = calls;
    expect(args!.slice(0, 2)).toEqual(["api", "graphql"]);
    expect(args).toContain("owner=acme");
    expect(args).toContain("name=one");
    const query = args!.find((arg) => arg.startsWith("query="))!;
    expect(query).toBe(`query=${repositoryQuery([3, 9])}`);
    for (const field of ["pullRequests(states: OPEN, first: 50, orderBy: { field: UPDATED_AT, direction: DESC })", "pr3: pullRequest(number: 3)",
      "pr9: pullRequest(number: 9)", "viewer { login }", "isDraft", "mergeable", "headRefOid", "headRefName", "baseRefName", "body", "createdAt",
      "author { login }", "commits(last: 1)", "contexts(first: 100)", "checkSuite { app { databaseId } workflowRun { databaseId workflow { databaseId } } }",
      "mergedAt", "commit { oid committedDate",
      "... on StatusContext { context state createdAt"]) {
      expect(query, field).toContain(field);
    }
    // GitHub prices a query by the most it could answer: a connection inside each check makes a read 51 points of 5000 an hour.
    expect(query.slice(query.indexOf("contexts(first: 100)"))).not.toContain("steps(");
    if (read.ok) {
      expect(read.value.open).toEqual([3]);
      expect([...read.value.pulls.keys()].sort()).toEqual([3, 9]);
      expect(read.value.pulls.get(9)!.state).toBe("MERGED");
    }
  });

  it("reads GitHub's real answer, a number that names no pull request included", async () => {
    const read = await new GhGitHub(scripted([{ code: 1, stdout: JSON.stringify(REAL), stderr: "gh: Could not resolve to a PullRequest with the number of 999999.", failure: null }]))
      .readRepository("MongLong0214", "agent-control-plane", [1636, 999999]);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.viewer).toBe("MongLong0214");
    expect(read.value.open).toEqual([1638]);
    expect(read.value.missing).toEqual([999999]);
    expect(read.value.pulls.get(1636)).toMatchObject({ state: "MERGED", headRefName: "feat/flow-engine-files", author: "MongLong0214" });
    expect(read.value.pulls.get(1638)!.checks!.length).toBeGreaterThan(0);
  });

  it("pages the checks of a pull request with more than one page", async () => {
    const calls: string[][] = [];
    const checks = ["a", "b", "c", "d", "e"].map(job);
    const gh: FakeGitHub = { viewer: "owner", repositories: { "acme/one": [pullOf(4, { checks })] }, runs: {}, pageSize: 2 };
    const read = await new GhGitHub(fakeExec(gh, calls)).readRepository("acme", "one", []);
    expect(read.ok && read.value.pulls.get(4)!.checks!.map((check) => (check.kind === "check" ? check.name : ""))).toEqual(["a", "b", "c", "d", "e"]);
    expect(calls).toHaveLength(3);
    expect(calls[1]).toContain("after=c2");
  });

  it("leaves unread the checks that changed while they were paged, and only those of that pull request", async () => {
    const gh: FakeGitHub = { viewer: "owner", repositories: { "acme/one": [pullOf(4, { checks: ["a", "b", "c"].map(job) }), pullOf(5, { checks: [job("a")] })] }, runs: {}, pageSize: 2 };
    let first = true;
    const exec: GhExec = async (args) => {
      const result = answer(gh, args);
      if (first) {
        first = false;
        gh.repositories["acme/one"]![0]!.headRefOid = "pushed meanwhile";
      }
      return result;
    };
    const read = await new GhGitHub(exec).readRepository("acme", "one", []);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.unchecked).toEqual(new Map([[4, "the checks of PR 4 changed or did not read while they were paged"]]));
    expect(read.value.pulls.get(4)).toMatchObject({ headRefOid: "head4", checks: null });
    expect(read.value.pulls.get(5)!.checks).toHaveLength(1);
  });

  it("is no answer when it fails, is partial, is junk or has an error other than a number that names nothing", async () => {
    const github = (result: GhResult) => new GhGitHub(scripted([result])).readRepository("acme", "one", [3]);
    expect(await github({ code: 1, stdout: "", stderr: "gh: Bad gateway (HTTP 502)\n", failure: null })).toEqual({ ok: false, reason: "gh exited 1: gh: Bad gateway (HTTP 502)" });
    expect(await github({ code: 0, stdout: "<html>rate limited</html>", stderr: "", failure: null })).toEqual({ ok: false, reason: "the answer is not JSON" });
    expect(await github({ code: null, stdout: "", stderr: "", failure: "no answer within 60s" })).toEqual({ ok: false, reason: "no answer within 60s" });
    const partial = { data: { viewer: { login: "owner" }, repository: { open: { nodes: [] }, pr3: null } }, errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] };
    expect(await github({ code: 1, stdout: JSON.stringify(partial), stderr: "", failure: null })).toEqual({ ok: false, reason: "GitHub answered with an error: RATE_LIMITED: API rate limit exceeded" });
    const cut = { data: { viewer: { login: "owner" }, repository: { open: { nodes: [] } } } };
    expect(await github({ code: 0, stdout: JSON.stringify(cut), stderr: "", failure: null })).toEqual({ ok: false, reason: "the answer has no pr3" });
    const wrong = { data: { viewer: { login: "owner" }, repository: { open: { nodes: [{ number: 1 }] }, pr3: null } } };
    const read = await github({ code: 0, stdout: JSON.stringify(wrong), stderr: "", failure: null });
    expect(read.ok === false && read.reason).toMatch(/^the answer is not what was asked for/u);
  });
});

describe("gh runs by execFile, bounded", () => {
  const program = (body: string): string => {
    const path = join(tempDir("acp-fake-gh-"), "gh");
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };

  it("passes its arguments as they are and returns what it printed and its exit status", async () => {
    const echo = program(`printf '%s|' "$@"; echo; echo said >&2; exit 3`);
    const result = await execGh(echo)(["api", "graphql", "-f", "query=a b; $(touch /nope)"], { timeoutMs: 10_000, maxBytes: 4096 });
    expect(result).toEqual({ code: 3, stdout: "api|graphql|-f|query=a b; $(touch /nope)|\n", stderr: "said\n", failure: null });
  });

  it("stops one that takes longer than its timeout, one that prints more than its bound, and says when there is none", async () => {
    expect((await execGh(program("sleep 5"))([], { timeoutMs: 1_000, maxBytes: 4096 })).failure).toBe("no answer within 1s");
    expect((await execGh(program("head -c 10000 /dev/zero"))([], { timeoutMs: 10_000, maxBytes: 1024 })).failure).toBe("the answer is larger than 1024 bytes");
    expect((await execGh("/nonexistent/gh")([], { timeoutMs: 10_000, maxBytes: 1024 })).failure).toBe("/nonexistent/gh was not found");
  });

  it("stops at once when the reader stops", async () => {
    const abort = new AbortController();
    const running = execGh(program("sleep 5"))([], { timeoutMs: 30_000, maxBytes: 4096, signal: abort.signal });
    abort.abort();
    expect((await running).failure).toBe("stopped");
  });
});

describe("a run, its failed log and a rerun", () => {
  it("are asked for with the run id and the repository", async () => {
    const calls: string[][] = [];
    const gh: FakeGitHub = { viewer: "owner", repositories: {}, runs: { "52646150835": { attempt: 1, status: "completed", headSha: "h", log: "the log" } } };
    const github = new GhGitHub(fakeExec(gh, calls));
    expect(await github.run("MongLong0214", "agent-control-plane", 52646150835)).toEqual({ ok: true, value: { attempt: 1, status: "completed", headSha: "h" } });
    expect(await github.failedLog("MongLong0214", "agent-control-plane", 52646150835)).toEqual({ ok: true, value: "the log" });
    expect(await github.rerunFailed("MongLong0214", "agent-control-plane", 52646150835)).toEqual({ ok: true, value: null });
    expect(calls).toEqual([
      ["api", "repos/MongLong0214/agent-control-plane/actions/runs/52646150835"],
      ["run", "view", "52646150835", "--log-failed", "-R", "MongLong0214/agent-control-plane"],
      ["run", "rerun", "52646150835", "--failed", "-R", "MongLong0214/agent-control-plane"],
    ]);
    expect(await github.run("acme", "one", 1)).toEqual({ ok: false, reason: "gh exited 1: gh: Not Found (HTTP 404)" });
  });
});
