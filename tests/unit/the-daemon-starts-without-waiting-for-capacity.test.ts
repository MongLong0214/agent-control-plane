import { join } from "node:path";

import { afterAll, expect, it, vi } from "vitest";

import { Daemon } from "../../src/daemon/daemon.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { makeHarness } from "../helpers/harness.ts";

/**
 * A deploy's start used to wait for capacity: the provider refresh, then the startup doctor's sweep of every
 * role-scoped provider. Claude's non-interactive /usage timed out at 20 s for each role at every start of
 * 2026-12-01, so the new daemon opened no door for about 40 s more than it needed. The start now reports what
 * is persisted and takes the same measurement once it has returned.
 */

afterAll(cleanupTempDirs);

const PROBE_MS = 3_000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

it("returns without waiting for the capacity probes, and takes the measurement after it has started", async () => {
  const h = makeHarness();
  // The trusted gate's credential, so the startup doctor has nothing else to block on.
  h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
  const measured: string[] = [];
  vi.spyOn(h.cp.capacity, "refresh").mockImplementation(async () => {
    measured.push("providers");
    await sleep(PROBE_MS);
    return [];
  });
  vi.spyOn(h.cp.continuity, "refreshRoleScopedCapacity").mockImplementation(async () => {
    measured.push("roles");
    await sleep(PROBE_MS);
    return [];
  });
  const daemon = new Daemon(h.cp, { stateDir: join(tempDir("acp-start-no-probe-"), "daemon") });
  try {
    const begun = performance.now();
    const started = await daemon.start();
    const tookMs = performance.now() - begun;
    expect(started.allowed, JSON.stringify(started)).toBe(true);
    expect(tookMs, `start took ${Math.round(tookMs)} ms`).toBeLessThan(PROBE_MS);
    if (started.allowed) {
      expect(started.value.blockingFindings).toEqual([]);
    }
    // The same two steps, after the start: the provider refresh, then the doctor's role sweep.
    await vi.waitFor(() => expect(measured).toEqual(["providers", "providers", "roles"]), { timeout: 4 * PROBE_MS });
  } finally {
    await daemon.stop();
    h.cp.close();
  }
}, 30_000);
