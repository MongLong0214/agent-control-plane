import { afterAll, expect, it, vi } from "vitest";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { flowWorld, job } from "../helpers/flow-world.ts";

await vi.hoisted(async () => {
  const { tempDir } = await import("../helpers/fixtures.ts");
  process.env["HOME"] = tempDir("ci-home-");
});
afterAll(cleanupTempDirs);

it("retries an unstarted workflow even if another pull has no checks", async () => {
  const w = await flowWorld();
  const item = w.atBuild();
  w.gh.runs[77] = { attempt: 1, status: "completed", headSha: "h7" };
  w.pull(7, { headRefName: `feat/w${item.id}`, checks: [job("mac", "CANCELLED", { run: 77, steps: 0 })] });
  w.pull(8, { checks: null });
  await w.pass();
  expect(w.problems).toEqual([]);
  expect(w.gh.runs[77].attempt).toBe(2);
});
