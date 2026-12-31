import { test } from "node:test";
import assert from "node:assert/strict";
import { GhEngineGitHub } from "../../src/flow/effects/github.ts";
import { mergeHandler } from "../../src/flow/effects/merge.ts";
import { EffectRunner } from "../../src/flow/effects/runner.ts";
import { ProjectSettings } from "../../src/flow/project-settings.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { GREEN, flowWorld, value } from "../helpers/flow-world.ts";
import { fakeMergeExec } from "../process/fake-gh-merge.ts";

const setup = async () => {
  const w = await flowWorld();
  w.db.run("UPDATE repositories SET project_id='p1' WHERE repository_id='r2'");
  return w;
};

test("an old mergeability check cannot replace the explicit result", async t => {
  t.after(cleanupTempDirs);
  const w = await setup();
  const item = w.atBuild();
  w.pull(7, { headRefName: "test/w" + item.id, checks: GREEN, mergeable: "UNKNOWN" });
  w.pull(7, { checks: GREEN, headRefOid: "other" }, "acme/other");
  let reads = 0;
  w.setOverride(args => {
    if (args.includes("name=other")) return { code: 1, stderr: "offline", stdout: "", failure: null };
    if (args[1] === "graphql" && args.includes("name=widget") && ++reads === 2) {
      value(w.service.handle("work.done", { step: item.open!.id, outcome: "ok", set: { pr: "acme/other#7", risk: "high" } }));
      w.pull(7, { mergeable: "MERGEABLE" });
    }
    return undefined;
  });
  await w.pass();
  w.setOverride(null);
  await w.pass("acme/other");
  assert.deepEqual(w.ledger.list().filter(i => i.repositoryId === "r2").map(i => [i.id, i.node]), [[item.id, "review"]]);
});

test("a 404 for the old repository cannot clear the replacement", async t => {
  t.after(cleanupTempDirs);
  const w = await setup();
  const item = w.atBuild();
  w.pull(7, { headRefName: "fix/w" + item.id, isDraft: true });
  await w.pass();
  w.gh.repositories["acme/widget"] = [];
  w.pull(7, { checks: GREEN }, "acme/other");
  // A 404 no longer asks REST for a build step, so the CTO's result comes while the old repository is read. It is refused: an
  // item's repository is set once.
  let refused: ReturnType<typeof w.service.handle> | null = null;
  w.setOverride(args => {
    if (refused === null && args[1] === "graphql" && args.includes("name=widget") && w.item(item.id).open?.id === item.open!.id) {
      refused = w.service.handle("work.done", { step: item.open!.id, outcome: "ok", set: { pr: "acme/other#7", risk: "high" } });
    }
    return undefined;
  });
  await w.pass();
  await w.pass("acme/other");
  assert.equal(refused!.allowed, false);
  // The 404 cleared nothing, and the high-risk other#7 is reviewed, also once made the way the refusal says. The design asks
  // at the merge whether it is reviewed first, so what counts is that it is reviewed before it merges: the engine's merge step,
  // run once, and the read after it.
  const project = new ProjectSettings({ db: w.db, configDir: null });
  const merge = mergeHandler({ db: w.db, ledger: w.ledger, settings: id => project.forRepository(id), github: new GhEngineGitHub(fakeMergeExec(w.gh)) });
  const runner = new EffectRunner({ ledger: w.ledger, handlers: { merge, review: { run: async () => ({ wait: {} }) } } });
  const open = async () => {
    await runner.pass();
    await w.pass("acme/other");
    assert.equal(w.gh.repositories["acme/other"]!.find(p => p.number === 7)!.state, "OPEN");
    return w.ledger.list().filter(i => i.state !== "dropped").map(i => [i.repositoryId, i.pr, i.node]);
  };
  assert.deepEqual(await open(), [["r1", 7, "build"], ["r2", 7, "review"]]);
  value(w.service.handle("work.add", { title: "other", project: "p1", repo: "acme/other", set: { pr: 7, risk: "high" } }));
  await w.pass("acme/other");
  assert.deepEqual(await open(), [["r1", 7, "build"], ["r2", 7, "review"]]);
});
