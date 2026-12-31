import assert from "node:assert/strict";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { GREEN, MINUTE, flowWorld, value } from "../helpers/flow-world.ts";

const w = await flowWorld();
try {
  const initial = w.pull(7);
  value(w.ledger.add({ projectId: "p1", title: "disk", request: "disk", set: { pr: 7, risk: "high" } }));
  await w.pass();
  w.clock.advance(2 * MINUTE);
  w.gh.repositories["acme/widget"] = [];
  await w.pass();
  w.pull(7, { ...initial, checks: GREEN });
  await w.pass();
  await w.reader.stop();
  await w.make().reader.start();
  assert.deepEqual(w.ledger.list().map(i => [i.pr, i.node]), [[7, "review"]]);
} finally {
  cleanupTempDirs();
}
