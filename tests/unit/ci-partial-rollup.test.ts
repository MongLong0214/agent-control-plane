import { afterAll, expect, it, vi } from "vitest";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { flowWorld, job } from "../helpers/flow-world.ts";
import { answer } from "../process/fake-gh.ts";

await vi.hoisted(async () => {
  const { tempDir } = await import("../helpers/fixtures.ts");
  process.env["HOME"] = tempDir("ci-home-");
});
afterAll(cleanupTempDirs);

it.each([false, true])("keeps a failure when the second rollup has an error (ci none %s)", async ciNone => {
  const w = await flowWorld({ configDir: true });
  if (ciNone) w.gh.files = { "acme/widget": { "work.yaml": "ci: none\n" } };
  const item = w.atBuild();
  w.pull(7, { headRefName: "feat/w" + item.id, checks: [
    job("mac", "CANCELLED", { run: 77 }), job("lint", "FAILURE", { run: 78 }),
  ] });
  w.setOverride(args => {
    if (!args.some(arg => arg.includes("steps("))) return;
    const body = JSON.parse(answer(w.gh, args).stdout);
    body.data.repository.pr7.commits.nodes[0].commit.statusCheckRollup = null;
    body.errors = [{ type: "INTERNAL", message: "rollup unavailable",
      path: ["repository", "pr7", "commits", "nodes", 0, "commit", "statusCheckRollup"] }];
    return { code: 1, stdout: JSON.stringify(body), stderr: "gh: rollup unavailable", failure: null };
  });
  await w.pass();
  expect(w.item(item.id).node).toBe("build");
  expect(w.item(item.id).vars["ci_log"]).toContain("lint");
});

it("returns to build for a failed check on page two when only its steps fail to load", async () => {
  const w = await flowWorld();
  const item = w.atBuild();
  const green = Array.from({ length: 100 }, (_, i) => job("shard " + i, "SUCCESS"));
  w.pull(7, { headRefName: "feat/w" + item.id, checks: [...green, job("lint", "FAILURE")] });
  w.setOverride(args => {
    if (!args.includes("after=c100") || !args.some(arg => arg.includes("steps("))) return;
    const body = JSON.parse(answer(w.gh, args).stdout);
    body.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.nodes[0].steps = null;
    body.errors = [{ message: "Steps unavailable", path: ["repository", "pullRequest", "commits", "nodes", 0,
      "commit", "statusCheckRollup", "contexts", "nodes", 0, "steps"] }];
    return { code: 1, stdout: JSON.stringify(body), stderr: "gh: Steps unavailable", failure: null };
  });
  await w.pass();
  expect(w.item(item.id).node).toBe("build");
  expect(w.item(item.id).vars["ci_log"]).toContain("lint");
});
