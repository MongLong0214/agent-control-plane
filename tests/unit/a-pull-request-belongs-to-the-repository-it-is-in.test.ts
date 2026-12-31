import { afterAll, describe, expect, it } from "vitest";

import type { WorkItem } from "../../src/flow/ledger.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { GREEN, MINUTE, NOW, flowWorld, value } from "../helpers/flow-world.ts";
import { answer } from "../process/fake-gh.ts";

afterAll(cleanupTempDirs);

/**
 * A project with two primary repositories (12-31, w33): an item opened without naming one, a PR number of the other one given
 * to it, and the same PR then taken up by itself as a second item without the first one's risk. An item's repository is set
 * once; a pull request that names an open item is never taken up by itself. p1 has acme/widget (r1) and acme/second (r3).
 * Over the real ledger, delivery and `gh` parsing, with GitHub held in memory.
 */

const twoRepositories = async () => {
  const w = await flowWorld();
  w.db.run(
    "INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r3', 'github:acme/second', ?, 'p1', 'primary', ?)",
    [tempDir("acp-flow-r3-"), NOW],
  );
  w.gh.repositories["acme/second"] = [];
  // Read once, so what is opened there from now on is opened after the engine first read it.
  await w.pass("acme/second");
  w.clock.advance(MINUTE);
  return w;
};

type Added = WorkItem & { repository: string | null; repositories?: string[] };
type World = Awaited<ReturnType<typeof flowWorld>>;

/** A repository's pull requests off the book, as the board shows them and tells the CTO of them. */
const offBook = (w: World, repositoryId: string) =>
  JSON.parse(w.db.get<{ pulls_json: string }>("SELECT pulls_json FROM work_unlinked_prs WHERE repository_id = ?", [repositoryId])?.pulls_json ?? "[]") as
    { number: number; why?: string; high?: boolean }[];
const byItself = (w: World) => w.ledger.list().filter((one) => one.origin?.startsWith("pr:"));

describe("2: an item opened without a repository for a project with two", () => {
  it("is made without one, says so, its first step asks for it, and the outcome names it; a project with one has it named", async () => {
    const w = await twoRepositories();
    const added = value(w.service.handle("work.add", { title: "disk", project: "p1" })) as Added;
    expect(added).toMatchObject({ repositoryId: null, repository: null, repositories: ["acme/widget", "acme/second"] });
    const shown = w.rows(`work-step:${added.open!.id}:`)[0]!.payload.text;
    expect(shown).toContain("acme/widget");
    expect(shown).toContain("acme/second");
    expect(shown).toContain(`agentctl work done ${added.open!.id} <outcome> --set repo=<owner/name>`);

    value(w.service.handle("work.done", { step: added.open!.id, outcome: "one", set: { repo: "acme/second" } }));
    expect(w.item(added.id)).toMatchObject({ repositoryId: "r3", node: "build" });
    expect(w.item(added.id).vars["repo"]).toBeUndefined();
    expect(w.rows(`work-step:${w.item(added.id).open!.id}:`)[0]!.payload.text).toContain("repository acme/second");

    expect(value(w.service.handle("work.add", { title: "other", project: "p2" }))).toMatchObject({ repositoryId: "r2", repository: "acme/other" });

    // An item whose flow has no pull request is not asked for a repository.
    const chore = value(w.service.handle("work.add", { title: "tidy", project: "p1", flow: "chore" })) as Added;
    expect(chore).toMatchObject({ repositoryId: null, repository: null });
    expect(chore).not.toHaveProperty("repositories");
    expect(w.rows(`work-step:${chore.open!.id}:`)[0]!.payload.text).not.toContain("repository not named yet");
  });
});

describe("1: a pull request number names its repository, and an item's repository is set once", () => {
  it("refuses a bare number for an item with no repository yet, at once, and takes owner/name#number or the URL into that repository", async () => {
    const w = await twoRepositories();
    const item = value(w.service.handle("work.add", { title: "disk", project: "p1" })) as WorkItem;
    const build = (value(w.service.handle("work.done", { step: item.open!.id, outcome: "one" })) as WorkItem).open!;

    const bare = w.service.handle("work.done", { step: build.id, outcome: "ok", set: { pr: 1703 } });
    expect(bare).toMatchObject({ allowed: false });
    expect(bare.allowed ? "" : bare.message).toContain("acme/widget, acme/second");
    expect(bare.allowed ? "" : bare.message).toContain("--set pr=<owner/name>#1703");
    expect(w.item(item.id)).toMatchObject({ node: "build", pr: null, open: { id: build.id } });
    // Another project's repository is not this item's.
    expect(w.service.handle("work.done", { step: build.id, outcome: "ok", set: { pr: "acme/other#5" } })).toMatchObject({ allowed: false });

    value(w.service.handle("work.done", { step: build.id, outcome: "ok", set: { pr: "https://github.com/acme/second/pull/1703" } }));
    expect(w.item(item.id)).toMatchObject({ repositoryId: "r3", pr: 1703, node: "ci" });

    const next = value(w.service.handle("work.add", { title: "more", project: "p1", set: { pr: "acme/second#1704" } })) as Added;
    expect(next).toMatchObject({ repositoryId: "r3", pr: 1704, node: "ci", repository: "acme/second" });
    // work add cannot name a repository and a pull request of another one: there is no item to keep it on, and none is made.
    const items = w.ledger.list().length;
    for (const more of [{ repo: "acme/widget", set: { pr: "acme/second#5" } }, { set: { repo: "acme/widget", pr: "acme/second#5" } }, { repo: "acme/widget", set: { repo: "acme/second" } }]) {
      expect(w.service.handle("work.add", { title: "mixed", project: "p1", ...more })).toMatchObject({ allowed: false });
    }
    expect(w.ledger.list()).toHaveLength(items);
  });

  it("refuses a pull request of another repository for an item that has one, keeps it as given, and that PR taken up by itself is reviewed", async () => {
    const w = await twoRepositories();
    const item = value(w.service.handle("work.add", { title: "disk", project: "p1", repo: "acme/widget" })) as WorkItem;
    const build = (value(w.service.handle("work.done", { step: item.open!.id, outcome: "one", set: { risk: "high" } })) as WorkItem).open!;
    const refused = w.service.handle("work.done", { step: build.id, outcome: "ok", set: { pr: "acme/second#1703" } });
    expect(refused).toMatchObject({ allowed: false });
    expect(refused.allowed ? "" : refused.message).toContain(`w${item.id} is of acme/widget: #1703 is in acme/second; agentctl work add "<title>" --project p1 --repo acme/second --set pr=1703 --set risk=high makes the item for it`);
    expect(w.service.handle("work.done", { step: build.id, outcome: "ok", set: { repo: "acme/second" } })).toMatchObject({ allowed: false });
    expect(w.item(item.id)).toMatchObject({ repositoryId: "r1", pr: null, node: "build", open: { id: build.id } });
    // Whatever the CTO does next, the pull request it was given, taken up by itself, has the item's risk.
    w.pull(1703, { headRefName: "plain", checks: GREEN }, "acme/second");
    await w.pass("acme/second");
    expect(byItself(w).map((one) => [one.repositoryId, one.pr, one.node])).toEqual([["r3", 1703, "review"]]);
  });

  it("makes the item the refusal names, also when the engine has taken that pull request up by itself, and keeps its high risk", async () => {
    const w = await twoRepositories();
    const item = value(w.service.handle("work.add", { title: "disk", project: "p1", repo: "acme/widget" })) as WorkItem;
    const build = (value(w.service.handle("work.done", { step: item.open!.id, outcome: "one", set: { risk: "high" } })) as WorkItem).open!;
    expect(w.service.handle("work.done", { step: build.id, outcome: "ok", set: { pr: "acme/second#7" } })).toMatchObject({ allowed: false });
    w.pull(7, { headRefName: "plain", checks: GREEN }, "acme/second");
    await w.pass("acme/second");
    const [taken] = byItself(w);
    const made = value(w.service.handle("work.add", { title: "other", project: "p1", repo: "acme/second", set: { pr: 7 } })) as WorkItem;
    await w.pass("acme/second");
    expect(w.item(taken!.id).state).toBe("dropped");
    expect(w.item(made.id)).toMatchObject({ repositoryId: "r3", pr: 7, node: "review", vars: { risk: "high" } });
  });
});

describe("3: a PR that names an open item belongs to it, or to nothing", () => {
  it("seen first, draft then ready: the item of no repository gets the PR's with its risk, no second item, and work done after it answers what happened", async () => {
    const w = await twoRepositories();
    const item = value(w.service.handle("work.add", { title: "disk", project: "p1" })) as WorkItem;
    value(w.service.handle("work.done", { step: item.open!.id, outcome: "one", set: { risk: "high" } }));
    const build = w.item(item.id).open!;

    w.pull(1703, { headRefName: `feat/w${item.id}-disk-only-looks`, isDraft: true }, "acme/second");
    await w.pass("acme/second");
    expect(w.item(item.id)).toMatchObject({ repositoryId: "r3", pr: 1703, node: "build" });
    w.pull(1703, { isDraft: false, headRefOid: "h1703b" }, "acme/second");
    await w.pass("acme/second");

    expect(byItself(w)).toEqual([]);
    expect(w.item(item.id)).toMatchObject({ repositoryId: "r3", pr: 1703, node: "ci", vars: { risk: "high" } });
    expect(w.service.handle("work.done", { step: build.id, outcome: "ok", set: { pr: 1703 } })).toMatchObject({ allowed: true, value: { already: { step: build.id } } });
    expect(w.ledger.list()).toHaveLength(1);
  });

  it("the incident: a bare number of the other repository, and the PR named the item: nothing is made or merged, the item goes back keeping it, the PR is off the book saying why", async () => {
    const w = await twoRepositories();
    const item = value(w.service.handle("work.add", { title: "disk", project: "p1", repo: "acme/widget" })) as WorkItem;
    value(w.service.handle("work.done", { step: item.open!.id, outcome: "one", set: { risk: "high" } }));
    w.pull(1703, { headRefName: `feat/w${item.id}-disk-only-looks`, checks: GREEN }, "acme/second");
    value(w.ledger.done(w.item(item.id).open!.id, "ok", { set: { pr: 1703 } }));

    await w.pass("acme/second");
    await w.pass("acme/widget");
    await w.pass("acme/second");

    expect(w.ledger.list()).toHaveLength(1);
    expect(w.item(item.id)).toMatchObject({ state: "open", repositoryId: "r1", pr: 1703, node: "build", vars: { risk: "high" } });
    expect(offBook(w, "r3")).toEqual([{ number: 1703, title: "PR 1703", draft: false, why: `names w${item.id}, which is of acme/widget, so it is not followed`, high: true }]);
  });

  it("taken up by itself, a PR takes risk over from the item it names that is done, and from one that ever had it", async () => {
    const w = await flowWorld();
    const had = w.atBuild("had it");
    w.pull(7, { headRefName: "plain" });
    value(w.ledger.done(had.open!.id, "ok", { set: { pr: 7, risk: "high" } }));
    w.pull(7, { state: "CLOSED" });
    await w.pass();
    expect(w.item(had.id)).toMatchObject({ pr: null, node: "triage" });
    w.pull(7, { state: "OPEN", headRefName: "plain" });
    await w.pass();
    expect(byItself(w).find((one) => one.pr === 7)).toMatchObject({ vars: { risk: "high" } });

    const done = value(w.ledger.add({ projectId: "p1", title: "asked", request: "?", set: { risk: "high" } }));
    value(w.ledger.done(done.open!.id, "answered", { set: { answer: "yes" } }));
    w.pull(8, { headRefName: `feat/w${done.id}-more` });
    await w.pass();
    expect(byItself(w).find((one) => one.pr === 8)).toMatchObject({ vars: { risk: "high" } });
  });
});

describe("the second review's findings", () => {
  it("1: a number given by work add that GitHub shows a moment later is not let go, and a high one is reviewed", async () => {
    const w = await flowWorld();
    w.pull(7, { checks: GREEN });
    // The first GraphQL read and the first REST read do not show it yet.
    const lagging = new Set(["graphql", "repos/acme/widget/pulls/7"]);
    w.setOverride((args) => (lagging.delete(args[1]!) ? answer({ ...w.gh, repositories: { "acme/widget": [] } }, args) : undefined));
    value(w.service.handle("work.add", { project: "p1", title: "disk", set: { pr: 7, risk: "high" } }));
    await w.pass();
    await w.pass();
    expect(w.ledger.list().map((one) => [one.pr, one.node])).toEqual([[7, "review"]]);
  });

  it("2, 3, 4: no step's result moves an item to another repository, nor replaces its pull request with another repository's", async () => {
    const w = await twoRepositories();
    const item = value(w.service.handle("work.add", { title: "disk", project: "p1" })) as WorkItem;
    value(w.ledger.done(item.open!.id, "one", { set: { risk: "high" } }));
    w.pull(7, { isDraft: true, headRefName: `fix/w${item.id}` });
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ repositoryId: "r1", pr: 7 });
    w.pull(7, { state: "MERGED", mergedAt: w.clock.nowIso() }, "acme/second");
    const build = w.item(item.id).open!.id;
    for (const set of [{ repo: "acme/second" }, { pr: "acme/second#7" }, { pr: "acme/second#8", risk: "high" }]) {
      expect(w.service.handle("work.done", { step: build, outcome: "ok", set })).toMatchObject({ allowed: false });
    }
    await w.pass("acme/second");
    w.pull(7, { isDraft: false, checks: GREEN });
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ repositoryId: "r1", pr: 7, node: "review" });
  });

  it("4b: a refused result's PR, and the high risk it asked for, stay with the item: taken up by itself, that PR is reviewed", async () => {
    const w = await twoRepositories();
    const item = value(w.ledger.add({ projectId: "p1", repositoryId: "r1", title: "fix", request: "fix" }));
    const build = value(w.ledger.done(item.open!.id, "one")).open!.id;
    expect(w.service.handle("work.done", { step: build, outcome: "ok", set: { pr: "acme/second#7", risk: "high" } })).toMatchObject({ allowed: false });
    expect(w.item(item.id)).toMatchObject({ repositoryId: "r1", pr: null, node: "build", open: { id: build }, vars: { risk: "high" } });
    w.pull(7, { checks: GREEN }, "acme/second");
    await w.pass("acme/second");
    expect(byItself(w).map((one) => [one.repositoryId, one.pr, one.node])).toEqual([["r3", 7, "review"]]);
  });

  it("4: what a read found is thrown away when the item changed while GitHub was asked", async () => {
    const w = await twoRepositories();
    const item = value(w.service.handle("work.add", { title: "disk", project: "p1" })) as WorkItem;
    value(w.ledger.done(item.open!.id, "one"));
    w.pull(7, { headRefName: `test/w${item.id}`, checks: GREEN, mergeable: "UNKNOWN" });
    w.pull(7, { checks: GREEN, headRefOid: "other" }, "acme/second");
    let reads = 0;
    w.setOverride((args) => {
      if (args[1] === "graphql" && args.includes("name=widget") && ++reads === 2) {
        value(w.service.handle("work.done", { step: w.item(item.id).open!.id, outcome: "ok", set: { pr: "acme/second#7", risk: "high" } }));
        w.pull(7, { mergeable: "MERGEABLE" });
      }
      return undefined;
    });
    await w.pass();
    w.setOverride(null);
    await w.pass("acme/second");
    expect(w.ledger.list().map((one) => [one.id, one.repositoryId, one.node])).toEqual([[item.id, "r3", "review"]]);

    // Moved by its CTO while a 404 was being confirmed: the step it is at now is not the wait the read was about.
    const other = value(w.ledger.add({ projectId: "p1", repositoryId: "r1", title: "other", request: "other" }));
    value(w.ledger.done(value(w.ledger.done(other.open!.id, "one")).open!.id, "ok", { set: { pr: 99 } }));
    let moved: string | null = null;
    w.setOverride((args) => {
      if (args[1] === "repos/acme/widget/pulls/99" && moved === null) moved = (value(w.service.handle("work.move", { step: w.item(other.id).open!.id, node: "build" })) as WorkItem).open!.id;
      return undefined;
    });
    await w.pass();
    expect(w.item(other.id)).toMatchObject({ node: "build", pr: 99, open: { id: moved } });
  });

  it("5, 6, 7: a PR of another repository that names an item tied to one is not its: no move, no merge, no review or issue there", async () => {
    const w = await flowWorld();
    const item = value(w.ledger.add({ projectId: "p1", repositoryId: "r2", issue: 31, title: "other", request: "fix acme/other#31" }));
    value(w.ledger.done(item.open!.id, "one", { set: { risk: "high" } }));
    w.pull(4, { headRefName: `try/w${item.id}` });
    await w.pass();
    expect(offBook(w, "r1").map((pull) => pull.why)).toEqual([`names w${item.id}, which is of acme/other, so it is not followed`]);
    w.pull(4, { state: "MERGED", mergedAt: w.clock.nowIso() });
    await w.pass();
    expect(w.ledger.list().map((one) => [one.id, one.repositoryId, one.state])).toEqual([[item.id, "r2", "open"]]);
    w.pull(7, { body: `w${item.id}`, checks: GREEN }, "acme/other");
    await w.pass("acme/other");
    expect(w.ledger.list().map((one) => [one.repositoryId, one.pr, one.node])).toEqual([["r2", 7, "review"]]);
  });

  it("8: a 404 leaves alone every step but the engine's own wait or review for that number", async () => {
    const w = await flowWorld();
    const build = w.atBuild();
    value(w.ledger.done(build.open!.id, "ok", { set: { pr: 77 } }));
    const edit = value(w.ledger.edit(build.id, "Split the change into two parts"));
    const plan = value(w.ledger.done(edit.open!.id, "many"));
    value(w.ledger.done(plan.open!.id, "many", { set: { parts: ["API", "UI"].map((title) => ({ title, request: title })) } }));
    await w.pass();
    await w.pass();
    expect(w.ledger.list().filter((one) => one.splitStep).map((one) => one.state)).toEqual(["open", "open"]);
    expect(w.item(build.id).node).toBe("parts");
  });

  it("9: a PR merged while nobody looked is found for an item of no repository", async () => {
    const w = await twoRepositories();
    const item = value(w.service.handle("work.add", { title: "disk", project: "p1" })) as WorkItem;
    value(w.ledger.done(item.open!.id, "one"));
    await w.reader.stop();
    w.clock.advance(MINUTE);
    w.pull(7, { headRefName: `fix/w${item.id}`, state: "MERGED", mergedAt: w.clock.nowIso() });
    const restarted = w.make();
    await restarted.reader.start();
    expect(w.item(item.id)).toMatchObject({ state: "done", repositoryId: "r1", evidence: "pr:7" });
  });
});
