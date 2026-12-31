import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { GhEngineGitHub, matchesGlob } from "../../src/flow/effects/github.ts";
import { mergeHandler } from "../../src/flow/effects/merge.ts";
import type { GhExec } from "../../src/flow/github-state.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { engineWorld, toMerge, value, type EngineWorld } from "../helpers/flow-engine-world.ts";
import { mergeAnswer, type MergeGitHub, type MergePull } from "../process/fake-gh-merge.ts";

afterAll(cleanupTempDirs);

/**
 * The `merge` step (PRD §8, §13.12) over a real SQLite file and the real runner, with a GitHub held in memory: it merges only the
 * commit CI passed, reads the result from the pull request, and after a stop at any point reads the pull request before anything.
 */

const green = (name = "test") => ({
  __typename: "CheckRun", name, status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-30T00:00:00Z", completedAt: "2026-12-30T00:05:00Z",
  detailsUrl: "https://github.com/acme/widget/actions/runs/1/job/1", steps: { totalCount: 4 }, checkSuite: { workflowRun: { databaseId: 1 } },
});
const red = () => ({ ...green(), conclusion: "FAILURE" });

const setup = (pull: Partial<MergePull> = {}, more: Partial<MergeGitHub> = {}) => {
  const world = engineWorld();
  const gh: MergeGitHub = {
    viewer: "owner",
    repositories: {
      "acme/widget": [{
        number: 7, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefOid: "h1", headRefName: "feat/w1-login", title: "Fix the login bug",
        body: "w1\n\nThe session cookie is set again.", createdAt: "2026-12-30T00:00:00Z", author: "owner", checks: [green()], files: ["src/login.ts"], ...pull,
      }],
    },
    runs: {},
    ...more,
  };
  const calls: string[][] = [];
  let before: ((args: readonly string[]) => void) | null = null;
  const exec: GhExec = async (args) => {
    calls.push([...args]);
    before?.(args);
    return mergeAnswer(gh, args);
  };
  const runner = () => world.runner({ merge: mergeHandler({ db: world.db, ledger: world.ledger, settings: (id) => world.settings.forRepository(id), github: new GhEngineGitHub(exec) }) });
  return {
    world, gh, calls, runner,
    pull: () => gh.repositories["acme/widget"]![0]!,
    merges: () => calls.filter((call) => call[0] === "api" && call[2] === "PUT"),
    beforeEachCall: (hook: ((args: readonly string[]) => void) | null) => { before = hook; },
  };
};

const nodes = (world: EngineWorld, id: number) => world.steps(id).map((step) => [step.node, step.outcome]);

describe("the merge step", () => {
  it("merges the head CI passed by one REST request, with its sha and the pull request's own title and body, and reads the result back", async () => {
    const t = setup();
    const item = toMerge(t.world);
    expect(item.open?.node).toBe("merge");
    await t.runner().pass();
    expect(t.merges()).toEqual([[
      "api", "-X", "PUT", "repos/acme/widget/pulls/7/merge", "-f", "merge_method=merge", "-f", "sha=h1",
      "-f", "commit_title=Fix the login bug", "-f", "commit_message=w1\n\nThe session cookie is set again.",
    ]]);
    expect(t.world.item(item.id)).toMatchObject({ state: "done", node: "end", evidence: "pr:7" });
    expect(nodes(t.world, item.id)).toEqual([["triage", "one"], ["build", "ok"], ["ci", "pass"], ["merge", "merged"]]);
    expect(t.world.effects().map((effect) => [effect.kind, effect.state])).toEqual([["merge", "done"], ["tell_done", "pending"]]);
  });

  it("sends a commit pushed after CI passed back to ci, unmerged, whether it came before the read or during the merge (§13.12)", async () => {
    const before = setup({ headRefOid: "h2" });
    const one = toMerge(before.world, { head: "h1" });
    await before.runner().pass();
    expect(before.merges()).toEqual([]);
    expect(before.world.item(one.id)).toMatchObject({ state: "open", node: "ci" });
    expect(before.world.steps(one.id).at(-2)).toMatchObject({ node: "merge", outcome: "moved", note: "h2 was pushed after h1 passed, so it was not merged" });

    const during = setup();
    const two = toMerge(during.world, { head: "h1" });
    during.beforeEachCall((args) => {
      if (args[0] === "api" && args[2] === "PUT") during.pull().headRefOid = "h2";
    });
    await during.runner().pass();
    expect(during.merges()).toHaveLength(1);
    expect(during.pull().state).toBe("OPEN");
    expect(during.world.item(two.id)).toMatchObject({ state: "open", node: "ci" });
    expect(during.world.steps(two.id).at(-2)?.note).toContain("Head branch was modified");
  });

  it("never merges a head whose checks do not pass now", async () => {
    const t = setup({ checks: [red()] });
    const item = toMerge(t.world);
    await t.runner().pass();
    expect(t.merges()).toEqual([]);
    expect(t.world.item(item.id).node).toBe("ci");
    expect(t.world.steps(item.id).at(-2)?.note).toBe("CI is fail on h1, so it was not merged");
  });

  it("reads a pull request GitHub has not worked out yet again, and merges it on the one visit once it has", async () => {
    const t = setup({ mergeable: "UNKNOWN" });
    const item = toMerge(t.world);
    // Each pass is a later look, as the runner makes every few seconds.
    for (let look = 0; look < 5; look += 1) await t.runner().pass();
    expect(t.merges()).toEqual([]);
    expect(t.world.item(item.id).open?.node).toBe("merge");
    expect(t.world.effects().find((effect) => effect.kind === "merge")?.state).toBe("started");
    t.pull().mergeable = "MERGEABLE";
    await t.runner().pass();
    expect(t.merges()).toHaveLength(1);
    expect(t.world.item(item.id)).toMatchObject({ state: "done", evidence: "pr:7" });
    expect(t.world.steps(item.id).filter((step) => step.node === "merge")).toHaveLength(1);
  });

  it("does not merge a head pushed after the review on the review's verdict: GitHub refuses the sha (409), and it goes back to ci", async () => {
    const t = setup();
    const item = toMerge(t.world, { risk: "high" });
    expect(t.world.item(item.id).node).toBe("review");
    const review = t.world.effects().find((row) => row.kind === "review")!;
    value(t.world.ledger.startEffect(review.id));
    value(t.world.ledger.settleEffect(review.id, { result: { outcome: "pass", head: "h1" } }));
    expect(t.world.item(item.id).node).toBe("merge");
    t.beforeEachCall((args) => {
      if (args[0] === "api" && args[2] === "PUT") t.pull().headRefOid = "h2";
    });
    await t.runner().pass();
    expect(t.merges().map((call) => call[7])).toEqual(["sha=h1"]);
    expect(t.pull().state).toBe("OPEN");
    expect(t.world.item(item.id)).toMatchObject({ state: "open", node: "ci" });
    expect(t.world.steps(item.id).at(-2)).toMatchObject({ node: "merge", outcome: "moved" });
    expect(t.world.steps(item.id).at(-2)?.note).toContain("Head branch was modified. Review and try the merge again. (HTTP 409)");
  });

  it("decides nothing on a merge GitHub refused for its rate limit, primary or secondary: the step stays, tried again later, and merges once GitHub takes it", async () => {
    const t = setup({}, { refusals: [{ status: 403, message: "API rate limit exceeded for user ID 1." }, { status: 429, message: "You have exceeded a secondary rate limit." }] });
    const item = toMerge(t.world);
    const runner = t.runner();
    for (let round = 0; round < 40 && t.world.item(item.id).state === "open"; round += 1) {
      await runner.pass();
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    expect(t.merges()).toHaveLength(3);
    expect(t.world.item(item.id)).toMatchObject({ state: "done", evidence: "pr:7" });
    expect(nodes(t.world, item.id)).toEqual([["triage", "one"], ["build", "ok"], ["ci", "pass"], ["merge", "merged"]]);
    // Said once for each reason, in the daemon's log; nothing is written on the step for the CEO.
    expect(t.world.problems.filter((problem) => problem.startsWith("merge for w1.4"))).toEqual([
      expect.stringContaining("GitHub refused the merge for its rate limit: gh: API rate limit exceeded for user ID 1. (HTTP 403)"),
      expect.stringContaining("GitHub refused the merge for its rate limit: gh: You have exceeded a secondary rate limit. (HTTP 429)"),
    ]);
    expect(t.world.db.all("SELECT 1 FROM audit_events WHERE kind = 'WORK_PROBLEM'")).toEqual([]);
  });

  it("ends a merge GitHub refused for another reason as before: behind its base to sync, anything else back to ci", async () => {
    const behind = setup({ mergeState: "behind" });
    const one = toMerge(behind.world);
    await behind.runner().pass();
    expect(behind.merges()).toHaveLength(1);
    expect(behind.world.item(one.id).node).toBe("sync");

    const required = setup({}, { refusals: [{ status: 422, message: "Required status check \"verify\" is expected." }] });
    const two = toMerge(required.world);
    await required.runner().pass();
    expect(required.world.item(two.id)).toMatchObject({ state: "open", node: "ci" });
    expect(required.world.steps(two.id).at(-2)?.note).toBe("PR 7 of acme/widget was not merged; gh said: gh: Required status check \"verify\" is expected. (HTTP 422)");
  });

  it("goes to sync on a conflict", async () => {
    const t = setup({ mergeable: "CONFLICTING" });
    const item = toMerge(t.world);
    await t.runner().pass();
    expect(t.merges()).toEqual([]);
    expect(t.world.item(item.id).node).toBe("sync");
  });

  it("merges with the method a repository allows when it allows no merge commit", async () => {
    const t = setup({}, { allowed: { "acme/widget": { merge: false, squash: true, rebase: false } } });
    const item = toMerge(t.world);
    await t.runner().pass();
    expect(t.merges()[0]?.slice(4, 8)).toEqual(["-f", "merge_method=squash", "-f", "sha=h1"]);
    expect(t.pull().mergedWith).toEqual({ method: "squash", subject: "Fix the login bug", body: "w1\n\nThe session cookie is set again." });
    expect(t.world.item(item.id).state).toBe("done");
  });

  it("makes a pull request that changes a high-risk path high, back through ci to its review, and does not merge it", async () => {
    const t = setup({ files: ["src/login.ts", "src/db/migrations/0042-sessions.sql"] });
    const item = toMerge(t.world);
    await t.runner().pass();
    expect(t.merges()).toEqual([]);
    expect(t.world.item(item.id)).toMatchObject({ node: "ci", vars: { risk: "high" } });
    value(t.world.ledger.observePr(item.id, { pr: 7, head: "h1", draft: false, verdict: "pass" }));
    expect(t.world.item(item.id).node).toBe("review");
  });

  it("reads the repository's own high list from work.yaml", async () => {
    const t = setup({ files: ["infra/terraform/main.tf"] });
    mkdirSync(join(t.world.checkout, ".agent-control-plane"), { recursive: true });
    writeFileSync(join(t.world.checkout, ".agent-control-plane", "work.yaml"), "high: ['infra/**']\n");
    const item = toMerge(t.world);
    await t.runner().pass();
    expect(t.world.item(item.id)).toMatchObject({ node: "ci", vars: { risk: "high" } });
    expect(matchesGlob("db/migrations/1.sql", "**/migrations/**")).toBe(true);
    expect(matchesGlob("migrations/1.sql", "**/migrations/**")).toBe(true);
    expect(matchesGlob("src/db/migrations.ts", "**/migrations.*")).toBe(true);
    expect(matchesGlob("schema.sql", "**/schema.sql")).toBe(true);
    expect(matchesGlob("deploy/install.sh", "deploy/**")).toBe(true);
    expect(matchesGlob("src/deploy/install.sh", "deploy/**")).toBe(false);
    expect(matchesGlob("src/db/schemas.sql", "**/schema.sql")).toBe(false);
  });

  it("after a stop before the merge, merges once; during it, reads the merge GitHub made; after it, does nothing", async () => {
    // Killed before: the effect is written, nothing ran.
    const before = setup();
    const one = toMerge(before.world);
    before.world.restart();
    await before.runner().pass();
    expect(before.merges()).toHaveLength(1);
    expect(before.world.item(one.id).state).toBe("done");

    // Killed during: the effect was started and GitHub merged, and nothing was written after.
    const during = setup();
    const two = toMerge(during.world);
    const effect = during.world.effects().find((row) => row.kind === "merge")!;
    value(during.world.ledger.startEffect(effect.id));
    during.pull().state = "MERGED";
    during.world.restart();
    await during.runner().pass();
    expect(during.merges()).toEqual([]);
    expect(during.world.item(two.id)).toMatchObject({ state: "done", evidence: "pr:7" });

    // Killed during, before gh was asked: started, still open on GitHub.
    const asked = setup();
    const three = toMerge(asked.world);
    value(asked.world.ledger.startEffect(asked.world.effects().find((row) => row.kind === "merge")!.id));
    asked.world.restart();
    await asked.runner().pass();
    expect(asked.merges()).toHaveLength(1);
    expect(asked.world.item(three.id).state).toBe("done");

    // Killed after: settled; a new runner finds nothing to do.
    const settled = setup();
    toMerge(settled.world);
    await settled.runner().pass();
    const calls = settled.calls.length;
    settled.world.restart();
    await settled.runner().pass();
    expect(settled.calls.length).toBe(calls);
    expect(settled.merges()).toHaveLength(1);
  });

  it("does not merge for an item that moved away while the merge waited, and lets a started merge be read", async () => {
    const t = setup();
    const item = toMerge(t.world);
    value(t.world.ledger.edit(item.id, "fix the login bug and the logout bug"));
    expect(t.world.effects().find((row) => row.kind === "merge")?.state).toBe("cancelled");
    await t.runner().pass();
    expect(t.merges()).toEqual([]);

    // Edited while the merge ran, and GitHub merged it: the item ends with that merge and the new request is a new item.
    const late = setup();
    const two = toMerge(late.world);
    value(late.world.ledger.startEffect(late.world.effects().find((row) => row.kind === "merge")!.id));
    value(late.world.ledger.edit(two.id, "fix the login bug and the logout bug"));
    late.pull().state = "MERGED";
    await late.runner().pass();
    expect(late.world.item(two.id)).toMatchObject({ state: "done", evidence: "pr:7" });
    expect(late.world.ledger.list().map((one) => [one.id, one.request, one.state])).toEqual([
      [two.id, "fix the login bug and the logout bug", "done"],
      [two.id + 1, "fix the login bug and the logout bug", "open"],
    ]);
  });

  it("tries a read that fails again after a pause, and records the problem on the step once", async () => {
    const t = setup();
    const item = toMerge(t.world);
    let failing = 3;
    const keep = t.pull();
    // The first three reads find no repository; the ones after it do.
    t.beforeEachCall((args) => {
      t.gh.repositories["acme/widget"] = args[0] === "api" && args[1] === "graphql" && failing-- > 0 ? (undefined as unknown as MergePull[]) : [keep];
    });
    const runner = t.runner();
    for (let round = 0; round < 40 && t.world.item(item.id).state === "open"; round += 1) {
      await runner.pass();
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    expect(t.world.item(item.id).state).toBe("done");
    // A failure the engine tries again is kept on the effect and said in the log, not written on the step for the CEO.
    expect(t.world.db.all("SELECT 1 FROM audit_events WHERE kind = 'WORK_PROBLEM'")).toEqual([]);
    const said = t.world.problems.filter((problem) => problem.startsWith("merge for w1.4"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("merge for w1.4 failed and is tried again: PR 7 of acme/widget could not be read");
  });
});
