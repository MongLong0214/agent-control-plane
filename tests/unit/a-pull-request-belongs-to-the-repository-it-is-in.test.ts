import { afterAll, describe, expect, it } from "vitest";

import type { WorkItem } from "../../src/flow/ledger.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { MINUTE, NOW, flowWorld, value } from "../helpers/flow-world.ts";

afterAll(cleanupTempDirs);

/**
 * A project with two primary repositories (12-31, w33): an item opened without naming one, a PR number of the other one given
 * to it, and the same PR then taken up by itself as a second item without the first one's risk. p1 has acme/widget (r1) and
 * acme/second (r3). Over the real ledger, delivery and `gh` parsing, with GitHub held in memory.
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

describe("1: a pull request number names its repository", () => {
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
  });
});

describe("3: a PR that names an open item of the project belongs to it, whatever repository the item had", () => {
  it("seen first, draft then ready: the item moves to the PR's repository with its risk, no second item, and work done after it answers what happened", async () => {
    const w = await twoRepositories();
    const item = value(w.service.handle("work.add", { title: "disk", project: "p1" })) as WorkItem;
    value(w.service.handle("work.done", { step: item.open!.id, outcome: "one", set: { risk: "high" } }));
    const build = w.item(item.id).open!;

    w.pull(1703, { headRefName: `feat/w${item.id}-disk-only-looks`, isDraft: true }, "acme/second");
    await w.pass("acme/second");
    expect(w.item(item.id)).toMatchObject({ repositoryId: "r3", pr: 1703, node: "build" });
    w.pull(1703, { isDraft: false, headRefOid: "h1703b" }, "acme/second");
    await w.pass("acme/second");

    expect(w.ledger.list().filter((one) => one.origin?.startsWith("pr:"))).toEqual([]);
    expect(w.item(item.id)).toMatchObject({ repositoryId: "r3", pr: 1703, node: "ci", vars: { risk: "high" } });
    expect(w.service.handle("work.done", { step: build.id, outcome: "ok", set: { pr: 1703 } })).toMatchObject({ allowed: true, value: { already: { step: build.id } } });
    expect(w.ledger.list()).toHaveLength(1);
  });

  it("given first as a bare number to an item tied to the other repository: it ends as one item in the PR's repository with its risk", async () => {
    const w = await twoRepositories();
    const item = value(w.service.handle("work.add", { title: "disk", project: "p1", repo: "acme/widget" })) as WorkItem;
    value(w.service.handle("work.done", { step: item.open!.id, outcome: "one", set: { risk: "high" } }));
    w.pull(1703, { headRefName: `feat/w${item.id}-disk-only-looks` }, "acme/second");
    value(w.ledger.done(w.item(item.id).open!.id, "ok", { set: { pr: 1703 } }));

    await w.pass("acme/second");
    expect(w.ledger.list().filter((one) => one.origin?.startsWith("pr:"))).toEqual([]);
    await w.pass("acme/widget");
    expect(w.item(item.id)).toMatchObject({ repositoryId: "r1", pr: null, node: "build" });
    await w.pass("acme/second");

    expect(w.ledger.list()).toHaveLength(1);
    expect(w.item(item.id)).toMatchObject({ state: "open", repositoryId: "r3", pr: 1703, node: "ci", vars: { risk: "high" } });
  });
});
