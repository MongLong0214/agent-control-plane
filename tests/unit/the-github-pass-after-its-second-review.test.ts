import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { ciVerdict } from "../../src/flow/ci-verdict.ts";
import { GhGitHub } from "../../src/flow/github-state.ts";
import type { WorkItem } from "../../src/flow/ledger.ts";
import { answer, fakeExec, type FakePull } from "../process/fake-gh.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { GREEN, HOUR, MINUTE, RUNNING, flowWorld, job, value } from "../helpers/flow-world.ts";

afterAll(cleanupTempDirs);

/**
 * The GitHub pass after the reviewer's two looks at #1640 (packet J §1): each finding that still held, over the real ledger,
 * delivery and `gh` parsing with GitHub held in memory. Each of these failed before its fix.
 */

const failGraphql = (args: readonly string[]) =>
  args[1] === "graphql" ? { code: 1, stdout: "", stderr: "gh: Bad gateway (HTTP 502)", failure: null } : undefined;

describe("1: a pull request opened and merged between two reads", () => {
  it("is found by the next read, and after a daemon stop of two hours with thirty others merged since", async () => {
    const w = await flowWorld();
    const item = w.atBuild("login");
    await w.pass();
    w.clock.advance(MINUTE);
    w.pull(7, { headRefName: `feat/w${item.id}`, state: "MERGED", mergedAt: w.clock.nowIso(), checks: GREEN });
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ state: "done", evidence: "pr:7" });

    const second = w.atBuild("signup");
    await w.pass();
    await w.reader.stop();
    w.clock.advance(10 * MINUTE);
    w.pull(40, { headRefName: `feat/w${second.id}`, state: "MERGED", mergedAt: w.clock.nowIso(), checks: GREEN });
    for (let n = 0; n < 30; n += 1) {
      w.clock.advance(3 * MINUTE);
      w.pull(100 + n, { headRefName: `other-${n}`, state: "MERGED", mergedAt: w.clock.nowIso() });
    }
    w.clock.advance(2 * HOUR - 100 * MINUTE);
    // Paged by ten, so the one of the item is on the fourth page.
    w.gh.mergedPageSize = 10;
    const restarted = w.make();
    await restarted.reader.start();
    expect(w.item(second.id)).toMatchObject({ state: "done", evidence: "pr:40" });
    // The others are nobody's work: nothing was made of them.
    expect(w.ledger.list().map((one) => one.id)).toEqual([item.id, second.id]);
  });

  it("is not linked to an item made after it merged", async () => {
    const w = await flowWorld();
    w.pull(5, { headRefName: "feat/w1-old", state: "MERGED", mergedAt: w.clock.nowIso() });
    w.clock.advance(HOUR);
    const item = w.atBuild("a new item that happens to be w1");
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ state: "open", node: "build", pr: null });
  });
});

describe("2: an item of another repository than its project's own", () => {
  it("names that repository and its checkout in the step, in work list and in work show", async () => {
    const w = await flowWorld();
    const lib = tempDir("acp-flow-lib-");
    w.db.run("INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r3', 'github:acme/lib', ?, 'p2', 'primary', ?)", [lib, w.clock.nowIso()]);
    w.gh.repositories["acme/lib"] = [];
    const there = value(w.service.handle("work.add", { title: "lib fix", project: "p1", repo: "acme/lib" })) as WorkItem;
    const own = value(w.service.handle("work.add", { title: "own fix", project: "p1" })) as WorkItem;
    const text = (item: WorkItem) => w.rows(`work-step:${item.open!.id}:`)[0]!.payload.text;
    expect(text(there)).toContain(`repository acme/lib · checkout ${lib}`);
    expect(text(own)).not.toContain("repository ");
    const listed = value(w.service.handle("work.list", {})) as Record<string, unknown>[];
    expect(listed.find((one) => one["item"] === `w${there.id}`)).toMatchObject({ repository: "acme/lib", checkout: lib });
    expect(listed.find((one) => one["item"] === `w${own.id}`)).not.toHaveProperty("repository");
    expect(value(w.service.handle("work.show", { item: `w${there.id}` }))).toMatchObject({ repository: "acme/lib", checkout: lib });
  });
});

describe("3: one pull request whose checks cannot be read whole", () => {
  it("waits alone, reported once, while the others of its repository go on", async () => {
    const w = await flowWorld();
    const a = w.atBuild("a");
    const b = w.atBuild("b");
    w.pull(7, { headRefName: `feat/w${a.id}`, checks: GREEN });
    w.pull(8, { headRefName: `feat/w${b.id}`, checks: Array.from({ length: 101 }, (_, n) => job(`job-${n}`, "SUCCESS")) });
    w.setOverride((args) => (args.some((arg) => arg.startsWith("after=c")) ? { code: null, stdout: "", stderr: "", failure: "no answer within 60s" } : undefined));
    await w.pass();
    await w.pass();
    expect(w.item(a.id).node).toBe("merge");
    expect(w.item(b.id)).toMatchObject({ node: "ci", pr: 8 });
    expect(w.problems.filter((problem) => problem.includes("the checks of PR 8"))).toEqual([
      "the checks of PR 8 could not be paged: no answer within 60s; PR 8 of acme/widget waits at ci until they read",
    ]);
    w.setOverride(null);
    await w.pass();
    expect(w.item(b.id).node).toBe("merge");
  });
});

describe("4: a stranger's pull request", () => {
  it("is not linked by the number it names, nor one whose author cannot be read; work done --set pr= names either", async () => {
    const w = await flowWorld();
    const item = w.atBuild();
    w.pull(7, { headRefName: `feat/w${item.id}`, author: "stranger", checks: GREEN });
    w.pull(8, { body: `w${item.id}`, author: null, checks: GREEN });
    await w.pass();
    w.pull(7, { state: "MERGED", mergedAt: w.clock.nowIso() });
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ state: "open", node: "build", pr: null });
    expect(w.ledger.list()).toHaveLength(1);
    value(w.service.handle("work.done", { step: w.item(item.id).open!.id, outcome: "ok", set: { pr: 8 } }));
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ node: "merge", pr: 8 });
  });
});

describe("5: a dropped item's pull request that now names another open item", () => {
  it("moves to that item, which ends on its merge, and the dropped one tells nobody", async () => {
    const w = await flowWorld();
    const old = w.atBuild("old");
    w.pull(7, { headRefName: "plain" });
    value(w.ledger.observePr(old.id, { pr: 7, head: "h7", draft: false, verdict: "pending" }));
    value(w.ledger.drop(old.id, "test: replanned"));
    const next = w.atBuild("new");
    w.pull(7, { body: `Goes on with the login.\n\nw${next.id}` });
    await w.pass();
    expect(w.item(old.id)).toMatchObject({ state: "dropped", pr: null });
    expect(w.item(next.id).pr).toBe(7);
    w.pull(7, { state: "MERGED", mergedAt: w.clock.nowIso() });
    await w.pass();
    expect(w.item(next.id)).toMatchObject({ state: "done", evidence: "pr:7" });
    expect(w.db.all("SELECT 1 FROM work_effects WHERE kind = 'tell_merged'")).toEqual([]);
  });
});

describe("6: an adopted pull request closed and opened again", () => {
  it("is followed again by its item, to the end", async () => {
    const w = await flowWorld();
    w.pull(9, { headRefName: "plain", title: "Fix the cache" });
    await w.pass();
    const adopted = w.ledger.list().find((one) => one.origin === "pr:acme/widget#9")!;
    expect(adopted).toMatchObject({ node: "ci", pr: 9 });
    w.pull(9, { state: "CLOSED" });
    await w.pass();
    expect(w.item(adopted.id)).toMatchObject({ node: "triage", pr: null });
    w.pull(9, { state: "OPEN" });
    await w.pass();
    expect(w.item(adopted.id).pr).toBe(9);
    w.pull(9, { state: "MERGED", mergedAt: w.clock.nowIso() });
    await w.pass();
    expect(w.ledger.list()).toHaveLength(1);
    expect(w.item(adopted.id)).toMatchObject({ state: "done", evidence: "pr:9" });
  });
});

describe("7: the head a step that leads to ci starts from", () => {
  /** An item at ci on PR 7, whose head was made `ago` before now. */
  const atCi = async (ago = 10 * MINUTE) => {
    const w = await flowWorld();
    const item = value(w.ledger.add({ projectId: "p1", title: "login", request: "fix login", at: "ci", pr: 7 }));
    w.pull(7, { headRefName: "login", headRefOid: "h1", committedDate: new Date(w.clock.now().getTime() - ago).toISOString(), checks: RUNNING });
    await w.pass();
    expect(w.item(item.id).node).toBe("ci");
    w.clock.advance(MINUTE);
    return { w, item };
  };

  it("is not taken from a read that began before the step opened: a commit pushed in between does not end it, a later one does", async () => {
    const { w, item } = await atCi();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let begun!: () => void;
    const reading = new Promise<void>((resolve) => { begun = resolve; });
    let hold = true;
    w.setOverride(async (args) => {
      if (!hold || args[1] !== "graphql" || !args.some((arg) => arg.includes("pr7: pullRequest"))) return undefined;
      hold = false;
      const snapshot = answer(w.gh, args);
      begun();
      await held;
      return snapshot;
    });
    const first = w.pass();
    await reading;
    w.clock.advance(MINUTE);
    w.pull(7, { headRefOid: "already-pushed", committedDate: w.clock.nowIso() });
    w.clock.advance(MINUTE);
    value(w.service.handle("work.move", { step: w.item(item.id).open!.id, node: "build" }));
    release();
    await first;
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ node: "build" });
    w.clock.advance(MINUTE);
    w.pull(7, { headRefOid: "actually-new", committedDate: w.clock.nowIso() });
    await w.pass();
    expect(w.item(item.id).node).toBe("ci");
  });

  it("is the head a pull request found after the step opened already had, when its commit is older than the step", async () => {
    const w = await flowWorld();
    const item = w.add("login");
    w.clock.advance(MINUTE);
    w.pull(8, { headRefName: `feat/w${item.id}`, headRefOid: "old", committedDate: w.clock.nowIso(), checks: GREEN });
    w.setOverride(failGraphql);
    await w.pass();
    w.clock.advance(MINUTE);
    value(w.ledger.done(item.open!.id, "one"));
    w.setOverride(null);
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ node: "build", pr: 8 });
    w.clock.advance(MINUTE);
    w.pull(8, { headRefOid: "new", committedDate: w.clock.nowIso() });
    await w.pass();
    expect(w.item(item.id).node).toBe("merge");
  });

  it("is ended by a commit made after the step opened while the reads failed", async () => {
    const { w, item } = await atCi();
    w.setOverride(failGraphql);
    value(w.ledger.move(w.item(item.id).open!.id, "build"));
    await w.pass();
    w.clock.advance(MINUTE);
    w.pull(7, { headRefOid: "h2", committedDate: w.clock.nowIso(), checks: GREEN });
    w.setOverride(null);
    await w.pass();
    expect(w.item(item.id).node).toBe("merge");
  });

  it("is ended by an older commit pushed after a read since the step opened saw another head", async () => {
    const { w, item } = await atCi();
    value(w.service.handle("work.move", { step: w.item(item.id).open!.id, node: "build" }));
    await w.pass();
    expect(w.item(item.id).node).toBe("build");
    w.pull(7, { headRefOid: "made-before-the-step", committedDate: new Date(w.clock.now().getTime() - 30_000).toISOString(), checks: GREEN });
    await w.pass();
    expect(w.item(item.id).node).toBe("merge");
  });
});

describe("8: ci and cto settings of one repository", () => {
  it("apply to that repository, not to the project's other one", async () => {
    const w = await flowWorld();
    const lib = tempDir("acp-flow-lib-");
    w.db.run("INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r3', 'github:acme/lib', ?, 'p1', 'primary', ?)", [lib, "2026-12-30T00:00:01.000Z"]);
    w.gh.repositories["acme/lib"] = [];
    for (const [dir, settings] of [[w.checkouts["r1"]!, "ci: none\n"], [lib, "cto: p2\n"]] as const) {
      mkdirSync(join(dir, ".agent-control-plane"), { recursive: true });
      writeFileSync(join(dir, ".agent-control-plane", "work.yaml"), settings);
    }
    await w.reader.readNow("acme/lib");
    const own = w.atBuild("own");
    w.pull(7, { headRefName: `feat/w${own.id}`, checks: null });
    await w.pass();
    expect(w.item(own.id).node).toBe("merge");
    const there = value(w.ledger.add({ projectId: "p1", title: "lib fix", request: "fix lib", repositoryId: "r3" }));
    value(w.ledger.done(there.open!.id, "one"));
    w.pull(3, { headRefName: `fix/w${there.id}`, checks: null }, "acme/lib");
    w.pull(4, { headRefName: "chore", title: "Lib chore" }, "acme/lib");
    await w.reader.readNow("acme/lib");
    expect(w.item(there.id)).toMatchObject({ node: "ci", pr: 3 });
    expect(w.ledger.list().find((one) => one.origin === "pr:acme/lib#4")).toMatchObject({ projectId: "p2" });
    w.pull(9, { headRefName: "plain" });
    await w.pass();
    expect(w.ledger.list().find((one) => one.origin === "pr:acme/widget#9")).toMatchObject({ projectId: "p1" });
  });
});

describe("9: two CI apps with a check of the same name", () => {
  it("are two checks: the success of one does not cover the failure of the other", async () => {
    const check = (app: number, conclusion: string, minute: string) => ({
      __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion,
      startedAt: `2026-12-30T00:${minute}:00Z`, completedAt: `2026-12-30T00:${minute}:30Z`,
      detailsUrl: `https://app-${app}.example/jobs/1`, steps: null,
      checkSuite: { app: { databaseId: app }, workflowRun: null },
    });
    const pull: FakePull = {
      number: 7, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefOid: "abc", headRefName: "login", title: "login", body: "",
      createdAt: "2026-12-30T00:00:00Z", author: "owner", checks: [check(1, "FAILURE", "01"), check(2, "SUCCESS", "02")],
    };
    const read = await new GhGitHub(fakeExec({ viewer: "owner", repositories: { "acme/app": [pull] }, runs: {} })).readRepository("acme", "app", [7]);
    if (!read.ok) throw new Error(read.reason);
    const reading = ciVerdict(read.value.pulls.get(7)!);
    expect(reading.verdict).toBe("fail");
    expect(reading.failed).toEqual([{ name: "test", url: "https://app-1.example/jobs/1", runId: null }]);
  });
});

describe("10: tell_merged", () => {
  it("is recorded only when the merge came after the drop", async () => {
    const w = await flowWorld();
    const shipped = w.atBuild("shipped before the drop");
    const later = w.atBuild("merged after the drop");
    w.pull(7, { headRefName: "plain-7" });
    w.pull(8, { headRefName: "plain-8" });
    value(w.ledger.observePr(shipped.id, { pr: 7, head: "h7", draft: false, verdict: "pending" }));
    value(w.ledger.observePr(later.id, { pr: 8, head: "h8", draft: false, verdict: "pending" }));
    w.clock.advance(MINUTE);
    w.pull(7, { state: "MERGED", mergedAt: w.clock.nowIso() });
    w.clock.advance(MINUTE);
    value(w.ledger.drop(shipped.id, "test: it is in already"));
    value(w.ledger.drop(later.id, "test: not wanted"));
    w.clock.advance(MINUTE);
    w.pull(8, { state: "MERGED", mergedAt: w.clock.nowIso() });
    await w.pass();
    await w.pass();
    expect(w.db.all("SELECT input_json AS input FROM work_effects WHERE kind = 'tell_merged'")).toEqual([{ input: JSON.stringify({ item: `w${later.id}`, pr: 8 }) }]);
  });
});

describe("11: counts and logs", () => {
  it("sends each item back at the read that misses its pull request, whatever an earlier item with that number did", async () => {
    const w = await flowWorld();
    const first = value(w.ledger.add({ projectId: "p1", title: "a", request: "a", at: "ci", pr: 7 }));
    await w.pass();
    expect(w.item(first.id)).toMatchObject({ node: "triage", pr: null });
    w.pull(7, { isDraft: true, headRefName: "topic" });
    await w.pass();
    const second = value(w.ledger.add({ projectId: "p1", title: "b", request: "b", at: "ci", pr: 7 }));
    await w.pass();
    expect(w.item(second.id)).toMatchObject({ node: "ci", pr: 7 });
    w.gh.repositories["acme/widget"] = [];
    await w.pass();
    expect(w.item(second.id)).toMatchObject({ node: "triage", pr: null });
  });

  it("reads a failed job's log once, when ci closes on it", async () => {
    const w = await flowWorld();
    const item = w.atBuild();
    w.gh.runs["9"] = { attempt: 1, status: "completed", headSha: "abc", log: "AssertionError: login returned 500" };
    w.pull(7, { headRefName: `feat/w${item.id}`, headRefOid: "abc", checks: [job("test", "FAILURE", { run: 9 })] });
    let logs = 0;
    w.setOverride((args) => (args[0] === "run" && args[1] === "view" && ++logs > 1 ? { code: 1, stdout: "", stderr: "HTTP 503", failure: null } : undefined));
    await w.pass();
    expect(w.item(item.id).node).toBe("build");
    expect(String(w.item(item.id).vars["ci_log"])).toContain("AssertionError: login returned 500");
    expect(logs).toBe(1);
  });
});
