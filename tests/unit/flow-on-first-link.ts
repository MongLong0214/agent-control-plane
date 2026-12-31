import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { GREEN, flowWorld } from "../helpers/flow-world.ts";

const w = await flowWorld();
try {
  w.db.run("UPDATE repositories SET project_id='p1' WHERE repository_id='r2'");
  const code = readFileSync("flows/code.yaml", "utf8");
  for (const [repo, yaml] of [
    ["r1", code.replace(/\bci\b/g, "checks")],
    ["r2", code.replace("low: merge", "low: review")],
  ] as const) {
    const dir = w.checkouts[repo] + "/.agent-control-plane/flows";
    mkdirSync(dir, { recursive: true });
    writeFileSync(dir + "/code.yaml", yaml);
  }
  const item = w.atBuild();
  w.pull(7, { checks: GREEN, headRefName: "fix/w" + item.id }, "acme/other");
  await w.pass("acme/other");
  await w.pass("acme/other");
  assert.deepEqual(w.ledger.list().filter(i => i.repositoryId === "r2" && i.pr === 7).map(i => i.node), ["review"]);
} finally {
  cleanupTempDirs();
}
