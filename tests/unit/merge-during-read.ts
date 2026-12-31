import assert from "node:assert/strict";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { MINUTE, flowWorld, value } from "../helpers/flow-world.ts";

const w = await flowWorld();
try {
  const item = w.add();
  w.clock.advance(MINUTE);
  w.pull(7, { state: "MERGED", mergedAt: w.clock.nowIso(), headRefName: "fix/w" + item.id });
  w.clock.advance(10 * MINUTE);
  let changed = false;
  w.setOverride(args => {
    if (!changed && args.includes("name=widget") && args[1] === "graphql") {
      changed = true;
      value(w.ledger.done(item.open!.id, "one"));
    }
    return undefined;
  });
  await w.pass();
  await w.reader.stop();
  await w.make().reader.start();
  assert.equal(w.item(item.id).evidence, "pr:7");
} finally {
  cleanupTempDirs();
}
