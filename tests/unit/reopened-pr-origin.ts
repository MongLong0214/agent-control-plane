import assert from "node:assert/strict";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { GREEN, flowWorld, value } from "../helpers/flow-world.ts";

const w = await flowWorld();
try {
  w.db.run("UPDATE repositories SET project_id='p1' WHERE repository_id='r2'");
  w.pull(7);
  await w.pass();
  const item = w.ledger.list()[0]!;
  w.pull(7, { state: "CLOSED" });
  await w.pass();
  const build = value(w.ledger.done(w.item(item.id).open!.id, "one", { set: { risk: "high" } }));
  w.pull(7, { headRefOid: "second" }, "acme/other");
  // An item's repository is set once: other#7 is not given to the item, and the refusal says how to make its item.
  const refused = w.service.handle("work.done", { step: build.open!.id, outcome: "ok", set: { pr: "acme/other#7" } });
  assert.equal(refused.allowed, false);
  assert.match(refused.allowed ? "" : refused.message, /--repo acme\/other --set pr=7 --set risk=high makes the item for it/);
  // The high-risk other#7 never reaches merge without a review: taken up by itself, after the first one is reopened, made
  // the way the refusal says, and after a restart.
  const otherSeven = () => w.ledger.list().filter(i => i.repositoryId === "r2" && i.pr === 7 && i.state !== "dropped");
  const reviewed = () => assert.deepEqual(otherSeven().map(i => [i.pr, i.node, i.vars["risk"]]), [[7, "review", "high"]]);
  await w.pass("acme/other");
  w.pull(7, { state: "OPEN", checks: GREEN });
  await w.pass();
  w.pull(7, { checks: GREEN }, "acme/other");
  await w.pass("acme/other");
  reviewed();
  value(w.service.handle("work.add", { title: "other", project: "p1", repo: "acme/other", set: { pr: 7, risk: "high" } }));
  await w.pass("acme/other");
  reviewed();
  await w.reader.stop();
  await w.make().reader.start();
  reviewed();
  assert.equal(w.ledger.list().some(i => i.repositoryId === "r2" && i.state === "done"), false);
} finally {
  cleanupTempDirs();
}
