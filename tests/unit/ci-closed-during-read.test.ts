import { afterAll, expect, it, vi } from "vitest";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { flowWorld, job } from "../helpers/flow-world.ts";
import { answer } from "../process/fake-gh.ts";

await vi.hoisted(async () => {
  const { tempDir } = await import("../helpers/fixtures.ts");
  process.env["HOME"] = tempDir("ci-home-");
});
afterAll(cleanupTempDirs);

it("does not send a newly discovered PR to triage when it is already closed on the second read", async () => {
  const w = await flowWorld();
  w.pull(7, { checks: [job("mac", "CANCELLED", { run: 77 })] });
  w.setOverride(args => {
    if (!args.some(arg => arg.includes("open: pullRequests"))) return;
    const first = answer(w.gh, args);
    w.pull(7, { state: "CLOSED" });
    return first;
  });
  await w.pass();
  const adopted = w.ledger.list().find(item => item.origin === "pr:acme/widget#7");
  expect(adopted?.node).not.toBe("triage");
});
