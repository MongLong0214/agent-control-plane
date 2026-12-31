import { afterAll, expect, it, vi } from "vitest";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { flowWorld, job, value } from "../helpers/flow-world.ts";

await vi.hoisted(async () => {
  const { tempDir } = await import("../helpers/fixtures.ts");
  process.env["HOME"] = tempDir("ci-home-");
});
afterAll(cleanupTempDirs);

it.each(["manual retry", "drop"])("rechecks eligibility after a %s during the jobs read", async change => {
  const w = await flowWorld();
  const item = w.atBuild();
  w.pull(7, { headRefName: `feat/w${item.id}` });
  await w.pass();
  expect(w.item(item.id).node).toBe("ci");
  w.gh.runs[77] = { attempt: 2, status: "completed", headSha: "h7" };
  const check = job("test", "CANCELLED", { run: 77, steps: 0 });
  w.pull(7, { checks: [{ ...check, steps: undefined }] });
  let changed = false;
  w.setOverride(args => {
    const path = args.find(arg => arg.includes("/actions/") && arg.includes("/jobs"));
    if (!path) return;
    if (!changed) {
      changed = true;
      if (change === "drop") value(w.ledger.drop(item.id, "no longer needed"));
      else w.gh.runs[77]!.attempt = 3;
    }
    // The individual job has zero steps. The run lists job 1 as unstarted.
    return { code: 0, stdout: path.includes("/actions/jobs/") ? "0\n" : "1\n", stderr: "", failure: null };
  });
  await w.pass();
  expect(w.count("run rerun")).toBe(0);
});
