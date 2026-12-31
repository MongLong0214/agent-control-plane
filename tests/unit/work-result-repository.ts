import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { GREEN, flowWorld, value } from "../helpers/flow-world.ts";

const setup = async () => {
  const w = await flowWorld();
  w.db.run("UPDATE repositories SET project_id='p1' WHERE repository_id='r2'");
  return w;
};

test("repo alone cannot transplant a draft number", async t => {
  t.after(cleanupTempDirs);
  const w = await setup();
  const start = w.add();
  const item = value(w.ledger.done(start.open!.id, "one", { set: { risk: "high" } }));
  const branch = "fix/w" + item.id;
  w.pull(7, { isDraft: true, headRefName: branch });
  await w.pass();
  assert.equal(w.item(item.id).pr, 7);
  w.pull(7, { state: "MERGED", mergedAt: w.clock.nowIso() }, "acme/other");
  w.service.handle("work.done", { step: item.open!.id, outcome: "ok", set: { repo: "acme/other" } });
  await w.pass("acme/other");
  w.pull(7, { isDraft: false, checks: GREEN });
  await w.pass();
  assert.deepEqual(w.ledger.list().map(i => [i.repositoryId, i.pr, i.node]), [["r1", 7, "review"]]);
});

test("the destination can already have an item for the old number", async t => {
  t.after(cleanupTempDirs);
  const w = await setup();
  const item = w.atBuild();
  w.pull(7, { isDraft: true, headRefName: "fix/w" + item.id });
  await w.pass();
  w.pull(7, {}, "acme/other");
  await w.pass("acme/other");
  w.pull(8, {}, "acme/other");
  // An item's repository is set once: other#8 is refused as a conflict that says how to make its item, not as a failed write,
  // and that way makes it, beside the destination's own #7.
  const refused = w.service.handle("work.done", { step: item.open!.id, outcome: "ok", set: { pr: "acme/other#8" } });
  assert.equal(refused.allowed, false);
  assert.equal(refused.reasonCode, "CONFLICT");
  assert.match(refused.allowed ? "" : refused.message, /--repo acme\/other --set pr=8 makes the item for it/);
  value(w.service.handle("work.add", { title: "eight", project: "p1", repo: "acme/other", set: { pr: 8 } }));
  await w.pass("acme/other");
  assert.equal(w.item(item.id).repositoryId, "r1");
  assert.equal(w.item(item.id).pr, 7);
  assert.equal(w.ledger.list().filter(i => i.pr === 8 && i.repositoryId === "r2" && i.state !== "dropped").length, 1);
  assert.equal(w.ledger.list().filter(i => i.pr === 7 && i.repositoryId === "r2").length, 1);
});
