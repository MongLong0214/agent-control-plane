import { ciVerdict } from "../../src/flow/ci-verdict.ts";
import { GhGitHub } from "../../src/flow/github-state.ts";
import { afterAll, expect, it, vi } from "vitest";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { flowWorld, job } from "../helpers/flow-world.ts";

await vi.hoisted(async () => {
  const { tempDir } = await import("../helpers/fixtures.ts");
  process.env["HOME"] = tempDir("ci-home-");
});
afterAll(cleanupTempDirs);

it.each(["pass", "fail", "conflict"])("skips bulk step counts once all 50 PRs resolve to %s", async verdict => {
  const w = await flowWorld();
  for (let n = 1; n <= 50; n++) {
    w.pull(n, { mergeable: verdict === "conflict" ? "CONFLICTING" : "MERGEABLE", checks: [
      job("test", "CANCELLED", { run: n, steps: 0 }),
      job(verdict === "pass" ? "test" : "lint", verdict === "fail" ? "FAILURE" : "SUCCESS", { run: n + 50, startedAt: "2026-12-30T00:45:00Z" }),
    ] });
  }
  w.calls.length = 0;
  const read = await new GhGitHub(w.ghExec).readRepository("acme", "widget", []);
  if (!read.ok) throw new Error(read.reason);
  expect(read.value.open).toHaveLength(50);
  for (const pr of read.value.pulls.values()) expect(ciVerdict(pr).verdict).toBe(verdict);
  const pages = w.calls.flat().filter(q => q.includes("contexts(first: 100") && q.includes("steps("))
    .reduce((sum, q) => sum + (q.match(/pullRequest\(number:/gu) ?? []).length, 0);
  expect(pages).toBe(0);
});
