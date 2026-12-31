import assert from "node:assert/strict";
import { GhEngineGitHub } from "../../src/flow/effects/github.ts";
import { mergeHandler } from "../../src/flow/effects/merge.ts";
import { EffectRunner } from "../../src/flow/effects/runner.ts";
import { ProjectSettings } from "../../src/flow/project-settings.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { GREEN, flowWorld, value } from "../helpers/flow-world.ts";
import { fakeMergeExec } from "../process/fake-gh-merge.ts";

async function observe(route: string) {
  const w = await flowWorld();
  w.db.run("UPDATE repositories SET project_id='p1' WHERE repository_id='r2'");
  const start = value(w.ledger.add({ projectId: "p1", repositoryId: "r1", title: "fix", request: "fix" }));
  const build = value(w.ledger.done(start.open!.id, "one"));
  w.pull(7, {}, "acme/other");
  if (route === "first") await w.pass("acme/other");
  const result = w.service.handle("work.done", { step: build.open!.id, outcome: "ok", set: { pr: "acme/other#7", risk: "high" } });
  assert.equal(result.allowed, false);
  if (route === "manual") {
    const set = { pr: 7, ...(result.message.includes("--set risk=high") ? { risk: "high" } : {}) };
    value(w.service.handle("work.add", { project: "p1", title: "fix", repo: "acme/other", set }));
  }
  await w.pass("acme/other");
  await w.reader.stop();
  const pull = w.pull(7, { checks: GREEN }, "acme/other");
  const again = w.make();
  await again.reader.start();
  // The design asks at the merge whether it is reviewed first, so what counts is that it is reviewed before it merges: the
  // engine's merge step, run once, and the read after it.
  const project = new ProjectSettings({ db: w.db, configDir: null });
  const merge = mergeHandler({ db: w.db, ledger: w.ledger, settings: id => project.forRepository(id), github: new GhEngineGitHub(fakeMergeExec(w.gh)) });
  await new EffectRunner({ ledger: w.ledger, handlers: { merge, review: { run: async () => ({ wait: {} }) } } }).pass();
  await again.reader.readNow("acme/other");
  assert.equal(pull.state, "OPEN");
  const owners = w.ledger.list().filter(i => i.repositoryId === "r2" && i.pr === 7 && i.state === "open");
  assert.equal(owners.length, 1);
  return { recorded: w.item(start.id).vars["risk"], node: owners[0]!.node };
}

try {
  const later = await observe("later");
  const first = await observe("first");
  const manual = await observe("manual");
  const expected = later.recorded === "high" ? "review" : later.node;
  assert.deepEqual([later.node, first.node, manual.node], [expected, expected, expected]);
} finally {
  cleanupTempDirs();
}
