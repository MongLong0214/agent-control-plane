import { GhEngineGitHub } from "../../src/flow/effects/github.ts";
import { mergeHandler } from "../../src/flow/effects/merge.ts";
import { EffectRunner } from "../../src/flow/effects/runner.ts";
import { ProjectSettings } from "../../src/flow/project-settings.ts";
import { fakeMergeExec } from "../process/fake-gh-merge.ts";
import assert from "node:assert/strict";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { GREEN, flowWorld, value } from "../helpers/flow-world.ts";

const w = await flowWorld();
try {
  const pull = w.pull(7, { checks: GREEN });
  await w.pass();
  const original = w.ledger.list()[0]!;
  value(w.ledger.plan({ projectId: "p1", title: "next", request: "next", after: [original.id] }));
  const added = w.service.handle("work.add", { project: "p1", title: "sensitive", set: { pr: 7, risk: "high" } });
  if (added.allowed) {
    await w.pass();
    const { db, ledger } = w;
    const project = new ProjectSettings({ db, configDir: null });
    const github = new GhEngineGitHub(fakeMergeExec(w.gh));
    const merge = mergeHandler({ db, ledger, settings: id => project.forRepository(id), github });
    await new EffectRunner({ ledger, handlers: { merge, review: { run: async () => ({ wait: {} }) } } }).pass();
    assert.equal(pull.state, "OPEN");
  }
} finally {
  cleanupTempDirs();
}
