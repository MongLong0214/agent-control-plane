import { afterAll, expect, it, vi } from "vitest";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { flowWorld, job } from "../helpers/flow-world.ts";

await vi.hoisted(async () => {
  const { tempDir } = await import("../helpers/fixtures.ts");
  process.env["HOME"] = tempDir("ci-home-");
});
afterAll(cleanupTempDirs);

it("does not fetch the same completed jobs on every poll after a mid-job cancellation", async () => {
  const w = await flowWorld();
  const item = w.atBuild();
  w.gh.runs[77] = { attempt: 1, status: "completed", headSha: "h7" };
  w.pull(7, { headRefName: `feat/w${item.id}`, checks: [job("mac", "CANCELLED", { run: 77, steps: 4 })] });
  for (let i = 0; i < 12; i++) {
    await w.pass();
    w.clock.advance(5 * 60_000);
  }
  expect(w.item(item.id).node).toBe("ci");
  expect(w.gh.runs[77].attempt).toBe(1);
  const reads = w.calls.filter(args => args.some(arg => arg.includes("/actions/") && arg.includes("/jobs")));
  expect(reads.length).toBeLessThan(12);
});
