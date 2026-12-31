import assert from "node:assert/strict";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { GREEN, flowWorld } from "../helpers/flow-world.ts";

const w = await flowWorld();
try {
  w.pull(7);
  await w.pass();
  const added = w.service.handle("work.add", { project: "p1", title: "disk", set: { pr: 7, risk: "high" } });
  await w.pass();
  w.pull(7, { state: "CLOSED" });
  await w.pass();
  await w.reader.stop();
  w.pull(7, { state: "OPEN", checks: GREEN });
  await w.make().reader.start();
  const owners = w.ledger.list().filter(i => i.pr === 7 && i.state === "open");
  assert.equal(owners.length, 1);
  if (added.allowed) assert.equal(owners[0]!.vars["risk"], "high");
} finally {
  cleanupTempDirs();
}
