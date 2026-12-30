import { afterAll, describe, expect, it } from "vitest";

import { Role, roleKeyFor } from "../../src/domain/types.ts";
import { itemNamed } from "../../src/flow/pr-reader.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { GREEN, flowWorld, job, value } from "../helpers/flow-world.ts";

afterAll(cleanupTempDirs);

/**
 * The GitHub pass after the review of #1640 (packet A5 §5): what a pull request's body names, a replacement pull request
 * and a take-over, repositories read while nobody holds the CTO role, `mergeable: UNKNOWN` read again, and the default
 * branch turning red. Over the real ledger, delivery and `gh` parsing, with GitHub held in memory.
 */

describe("G2: a body names an item only on a line of its own", () => {
  it("reads w12 and Work: w12 alone on a line, and not a number used as an example in the text", () => {
    const named = (body: string, branch = "docs/flow") => itemNamed({ headRefName: branch, body });
    expect(named("An item keeps one number, like `w1`, until it ends.")).toBeNull();
    expect(named("Fixes the login.\n\nw12\n")).toBe(12);
    expect(named("Fixes the login.\r\n  Work: w12  \r\n")).toBe(12);
    expect(named("work: w7")).toBe(7);
    expect(named("Closes w12.")).toBeNull();
    expect(named("w12\nw13")).toBeNull();
    expect(named("w12\nWork: w12")).toBe(12);
    // The branch rule stays.
    expect(named("w3", "feat/w9-login")).toBe(9);
  });

  it("does not end an item because a merged pull request used its number as an example", async () => {
    const w = await flowWorld();
    const item = w.atBuild("login");
    w.pull(9, { headRefName: "docs/flow", title: "Describe the ledger", body: `An item keeps one number, like \`w${item.id}\`, until it ends.` });
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ node: "build", pr: null });
    w.pull(9, { state: "MERGED", checks: GREEN });
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ state: "open", node: "build", pr: null });
    // The example pull request was followed as an item of its own.
    expect(w.ledger.list().find((one) => one.origin === "pr:acme/widget#9")).toMatchObject({ state: "done" });
  });
});

describe("G1: a pull request that names an open item is not adopted", () => {
  it("links a replacement pull request once the first one closes", async () => {
    const w = await flowWorld();
    const item = w.atBuild("login");
    w.pull(7, { headRefName: `feat/w${item.id}-login` });
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ pr: 7, node: "ci" });
    w.pull(8, { headRefName: `feat/w${item.id}-login-again` });
    await w.pass();
    expect(w.ledger.list().filter((one) => one.origin?.startsWith("pr:"))).toEqual([]);
    expect(w.item(item.id).pr).toBe(7);

    w.pull(7, { state: "CLOSED" });
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ pr: null, node: "triage" });
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ pr: 8, node: "triage" });
    expect(w.ledger.list()).toHaveLength(1);
  });

  it("lets work done --set pr= take a pull request over from an item the engine adopted, dropping that one without telling the owner", async () => {
    const w = await flowWorld();
    const item = w.atBuild("login");
    w.pull(9, { headRefName: "plain-branch", title: "Fix the login" });
    await w.pass();
    const adopted = w.ledger.list().find((one) => one.origin === "pr:acme/widget#9")!;
    expect(adopted).toMatchObject({ state: "open", pr: 9 });

    const taken = value(w.service.handle("work.done", { step: w.item(item.id).open!.id, outcome: "ok", set: { pr: 9 } })) as { pr: number; node: string };
    expect(taken).toMatchObject({ pr: 9, node: "ci" });
    expect(w.item(adopted.id)).toMatchObject({ state: "dropped", pr: null });
    expect(w.db.all("SELECT kind, state FROM work_effects WHERE kind = 'tell_dropped'")).toEqual([{ kind: "tell_dropped", state: "cancelled" }]);
    expect(w.ledger.pendingEffects()).toEqual([]);

    // An item somebody asked for keeps its pull request: a take-over of that is refused as before.
    const other = w.atBuild("other");
    expect(w.service.handle("work.done", { step: w.item(other.id).open!.id, outcome: "ok", set: { pr: 9 } })).toMatchObject({ allowed: false });
  });
});

describe("G3: every repository an open item names is read", () => {
  it("sees the merge of a pull request whose CTO's binding ended, and stops reading once nothing names the repository", async () => {
    const w = await flowWorld();
    const item = w.atBuild("login");
    w.pull(7, { headRefName: `feat/w${item.id}`, checks: GREEN });
    await w.pass();
    expect(w.item(item.id).node).toBe("landing");
    value(w.core.bindings.revoke(roleKeyFor(Role.PRIMARY_CTO, { projectId: "p1" }), "test: the CTO is gone"));
    expect(w.reader.repositories().find((repo) => repo.repositoryId === "r1")).toMatchObject({ follow: true });

    w.pull(7, { state: "MERGED" });
    // An adoptable pull request is not adopted from a repository read only for its items.
    w.pull(20, { headRefName: "plain", title: "Someone else's work" });
    await w.reader.readAll();
    expect(w.item(item.id)).toMatchObject({ state: "done", evidence: "pr:7" });
    expect(w.ledger.list().find((one) => one.pr === 20)).toBeUndefined();
    expect(w.reader.repositories().map((repo) => repo.repositoryId)).toEqual(["r2"]);
  });

  it("reads a repository that is no project's primary when an open item names it", async () => {
    const w = await flowWorld();
    w.db.run("INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r9', 'github:acme/lib', '/nonexistent/lib', NULL, 'secondary', ?)", [w.clock.nowIso()]);
    w.gh.repositories["acme/lib"] = [];
    expect(w.reader.repositories().map((repo) => repo.repositoryId)).toEqual(["r1", "r2"]);
    const item = value(w.ledger.add({ projectId: "p1", title: "lib fix", request: "fix lib", repositoryId: "r9" }));
    value(w.ledger.done(item.open!.id, "one"));
    expect(w.reader.repositories().find((repo) => repo.repositoryId === "r9")).toMatchObject({ projectId: "p1", follow: true });
    w.pull(3, { headRefName: `fix/w${item.id}`, checks: GREEN }, "acme/lib");
    await w.reader.readNow("acme/lib");
    expect(w.item(item.id)).toMatchObject({ pr: 3, node: "landing" });
  });
});

describe("G4: mergeable UNKNOWN is read again", () => {
  it("passes a green pull request once GitHub has worked out that it merges, within one pass", async () => {
    const w = await flowWorld();
    const item = w.atBuild("login");
    w.pull(7, { headRefName: `feat/w${item.id}`, checks: GREEN, mergeable: "UNKNOWN" });
    let reads = 0;
    w.setOverride((args) => {
      if (args[1] !== "graphql" || !args.some((arg) => arg.includes("pr7: pullRequest"))) return undefined;
      reads += 1;
      if (reads === 2) w.pull(7, { mergeable: "MERGEABLE" });
      return undefined;
    });
    await w.pass();
    expect(w.item(item.id).node).toBe("landing");
    expect(reads).toBe(2);
  });

  it("reads a few times at most and waits at ci while it stays unknown; a red pull request is not read again", async () => {
    const w = await flowWorld();
    const item = w.atBuild("login");
    w.pull(7, { headRefName: `feat/w${item.id}`, checks: GREEN, mergeable: "UNKNOWN" });
    let before = w.count("api graphql");
    await w.pass();
    expect(w.item(item.id).node).toBe("ci");
    // The pass's own read, and three more.
    expect(w.count("api graphql") - before).toBe(1 + 3 + 1);
    w.pull(7, { checks: [job("test", null)] });
    before = w.count("api graphql");
    await w.pass();
    expect(w.count("api graphql") - before).toBe(1 + 1);
  });
});

describe("the default branch turns red", () => {
  const red = (sha: string, run = 5) => ({ branch: "main", sha, checks: [job("test", "FAILURE", { run }), job("lint", "SUCCESS", { run })] });

  it("gives the CTO one item with the failing log, none while it is open, none twice for a tip, and the CEO nothing", async () => {
    const w = await flowWorld();
    w.gh.runs["5"] = { attempt: 1, status: "completed", headSha: "m1", log: "test\tFAIL src/login.test.ts: expected 1, got 2" };
    w.tips["acme/widget"] = red("m1");
    await w.pass();
    await w.pass();
    const reds = () => w.ledger.list({ projectId: "p1" }).filter((one) => one.origin?.startsWith("red:"));
    expect(reds()).toHaveLength(1);
    const first = reds()[0]!;
    expect(first).toMatchObject({ origin: "red:acme/widget:m1", flow: "code", node: "triage", repositoryId: "r1", state: "open" });
    expect(first.request).toContain("expected 1, got 2");
    expect(first.request).toContain("- test: https://github.com/acme/widget/actions/runs/5/job/1");
    const rows = w.db.all<{ kind: string; role_key: string }>("SELECT kind, role_key FROM outbox ORDER BY rowid");
    expect(rows).toEqual([{ kind: "WORK_STEP", role_key: roleKeyFor(Role.PRIMARY_CTO, { projectId: "p1" }) }]);

    // A later red tip while it is open makes no other.
    w.tips["acme/widget"] = red("m2");
    await w.pass();
    expect(reds()).toHaveLength(1);
    // Closed, the same tip makes none again; a new red tip makes a new one.
    value(w.ledger.drop(first.id, "test: fixed by hand"));
    w.tips["acme/widget"] = red("m1");
    await w.pass();
    expect(reds()).toHaveLength(1);
    w.tips["acme/widget"] = red("m3");
    await w.pass();
    expect(reds().map((one) => one.origin)).toEqual(["red:acme/widget:m1", "red:acme/widget:m3"]);
  });

  it("does not count a cancelled run, one that never got a runner, or one still running as red", async () => {
    const w = await flowWorld();
    w.gh.runs["6"] = { attempt: 3, status: "completed", headSha: "m1" };
    for (const checks of [
      [job("test", "CANCELLED", { run: 6 })],
      [job("test", "CANCELLED", { run: 6, steps: 0 })],
      [job("test", null)],
      [],
    ]) {
      w.tips["acme/widget"] = { branch: "main", sha: "m1", checks };
      await w.pass();
    }
    w.tips["acme/widget"] = null;
    await w.pass();
    expect(w.ledger.list()).toEqual([]);
    expect(w.problems).toEqual([]);
  });
});
