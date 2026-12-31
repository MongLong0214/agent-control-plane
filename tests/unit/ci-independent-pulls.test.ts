import { setImmediate } from "node:timers/promises";
import { afterAll, expect, it, vi } from "vitest";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { flowWorld, GREEN, job } from "../helpers/flow-world.ts";

await vi.hoisted(async () => {
  const { tempDir } = await import("../helpers/fixtures.ts");
  process.env["HOME"] = tempDir("ci-home-");
});
afterAll(cleanupTempDirs);

it("advances a green PR while another PR's cancelled run is unavailable", async () => {
  const w = await flowWorld();
  const first = w.atBuild("first");
  const second = w.atBuild("second");
  w.pull(7, { headRefName: `feat/w${first.id}` });
  w.pull(8, { headRefName: `feat/w${second.id}` });
  await w.pass();
  expect(w.item(second.id).node).toBe("ci");
  w.gh.runs[77] = { attempt: 1, status: "completed", headSha: "h7" };
  w.pull(7, { checks: [job("mac", "CANCELLED", { run: 77, steps: 4 })] });
  w.pull(8, { checks: GREEN });
  let blocked = false;
  w.setOverride(async args => {
    if (!args.some(arg => arg.endsWith("/actions/runs/77"))) return;
    await setImmediate();
    blocked = w.item(second.id).node === "ci";
    return { code: null, stdout: "", stderr: "", failure: "no answer within 30s" };
  });
  await w.pass();
  expect(w.item(second.id).node).toBe("merge");
  expect(blocked).toBe(false);
});
