import assert from "node:assert/strict";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { GREEN, flowWorld, value } from "../helpers/flow-world.ts";

const w = await flowWorld();
try {
  w.db.run("UPDATE repositories SET project_id='p1' WHERE repository_id='r2'");
  const item = w.atBuild();
  value(w.ledger.drop(item.id, "cancelled"));
  w.pull(7, { headRefName: "fix/w" + item.id, checks: GREEN });
  await w.pass();
  assert.deepEqual(w.ledger.list().map(i => [i.id, i.state, i.node]), [[item.id, "dropped", item.node]]);
} finally {
  cleanupTempDirs();
}
