import { afterAll, expect, it, vi } from "vitest";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { flowWorld, job } from "../helpers/flow-world.ts";

await vi.hoisted(async () => {
  const { tempDir } = await import("../helpers/fixtures.ts");
  process.env["HOME"] = tempDir("ci-home-");
});
afterAll(cleanupTempDirs);

it("reports a persistent step lookup failure that prevents determining whether to retry", async () => {
  const w = await flowWorld();
  const item = w.atBuild();
  w.gh.runs[77] = { attempt: 1, status: "completed", headSha: "h7" };
  w.pull(7, { headRefName: "feat/w" + item.id, checks: [{ ...job("mac", "CANCELLED", { run: 77 }), steps: undefined }] });
  w.setOverride(args => {
    if (args.some(arg => arg.includes("steps(") || arg.includes("/actions/jobs/"))) {
      return { code: 1, stdout: "", stderr: "gh: Service Unavailable (HTTP 503)", failure: null };
    }
  });
  for (let i = 0; i < 3; i++) {
    await w.pass();
    w.clock.advance(300_000);
  }
  expect(w.item(item.id).node).toBe("ci");
  expect(w.gh.runs[77].attempt).toBe(1);
  expect(w.problems.length).toBeGreaterThan(0);
});
