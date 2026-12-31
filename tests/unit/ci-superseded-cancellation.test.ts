import { afterAll, expect, it, vi } from "vitest";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { flowWorld, job } from "../helpers/flow-world.ts";

await vi.hoisted(async () => {
  const { tempDir } = await import("../helpers/fixtures.ts");
  process.env["HOME"] = tempDir("ci-home-");
});
afterAll(cleanupTempDirs);

it("does not rerun a superseded shard when a sibling was cancelled mid-job", async () => {
  const w = await flowWorld();
  const item = w.atBuild();
  const run = 77;
  w.gh.runs[run] = { attempt: 1, status: "completed", headSha: "h7" };
  w.pull(7, { headRefName: `feat/w${item.id}`, checks: [
    job("linux", "CANCELLED", { run, steps: 0 }),
    { ...job("mac", "CANCELLED", { run, steps: 4 }), detailsUrl: "https://github.com/acme/widget/actions/runs/77/job/2" },
    { ...job("linux", "SUCCESS", { run: 78, startedAt: "2026-12-30T00:45:00Z" }), detailsUrl: "https://github.com/acme/widget/actions/runs/78/job/3" },
  ] });
  await w.pass();
  expect(w.item(item.id).node).toBe("ci");
  expect(w.gh.runs[run].attempt).toBe(1);
});
