import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { readProcessStartToken } from "../../src/core/process-argv.ts";
import { SingleInstanceLock } from "../../src/db/single-instance.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

/**
 * #1070 ACP-WORKER-03-FC, narrow review 4 — the cases that need a live process group's native start token or macOS file
 * flags. The rest of this witness is tests/unit/an-acquisition-never-crosses-a-git-fence.test.ts.
 */
afterAll(cleanupTempDirs);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const waitFor = async (condition: () => boolean, what: string, timeoutMs = 120_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

describe("#1070 ACP-WORKER-03-FC narrow review 4: no fence is removed by a read it was not about", () => {
  /** A group id no process holds: `kill(-pgid, 0)` answers ESRCH. */
  const GONE = 2_147_483_000;
  const fenceFiles = (lock: SingleInstanceLock): string[] => {
    const name = `${lock.fencePath.slice(dirname(lock.fencePath).length + 1, -"json".length)}`;
    return readdirSync(dirname(lock.fencePath)).filter((file) => file.startsWith(name) && file.endsWith(".json"));
  };
  const liveGroup = async (): Promise<{ pgid: number; token: string | null }> => {
    const child = spawn("/bin/sh", ["-c", "/bin/sleep 60"], { detached: true, stdio: "ignore" });
    cleanups.push(() => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        /* gone */
      }
    });
    await waitFor(() => readProcessStartToken(child.pid!) !== null, "the live group to start");
    return { pgid: child.pid!, token: readProcessStartToken(child.pid!) };
  };



  it("a fence an earlier build left at the legacy name is read, refuses while live, and is adopted before it is cleared", async () => {
    const live = await liveGroup();
    const lock = new SingleInstanceLock(join(tempDir("acp-fence-legacy-"), "agentcpd.lock"));
    writeFileSync(lock.fencePath, JSON.stringify({ pid: 1, recordedAt: "2026-10-01T00:00:00.000Z", groups: [{ pgid: live.pgid, leaderStartedAt: live.token }] }));
    expect(lock.acquire(new Date().toISOString()).allowed).toBe(false);
    expect(existsSync(lock.fencePath), "a live fence at the legacy name was removed").toBe(true);
    // Narrow review 5: under the lock a legacy file no unique name links is adopted under one first,
    // so it is cleared like any other fence once every group it names is confirmed gone — both names
    // of that one file, each only while the path still names it.
    writeFileSync(lock.fencePath, JSON.stringify({ pid: 1, recordedAt: "2026-10-01T00:00:00.000Z", groups: [{ pgid: GONE, leaderStartedAt: null }] }));
    expect(lock.acquire(new Date().toISOString()).allowed).toBe(true);
    expect(fenceFiles(lock)).toEqual([]);
    lock.release();
  });

  it("a new fence adopts an earlier build's live fence at the legacy name instead of replacing it", async () => {
    const live = await liveGroup();
    const lock = new SingleInstanceLock(join(tempDir("acp-fence-adopt-"), "agentcpd.lock"));
    writeFileSync(lock.fencePath, JSON.stringify({ pid: 1, recordedAt: "2026-10-01T00:00:00.000Z", groups: [{ pgid: live.pgid, leaderStartedAt: live.token }] }));
    lock.fence([{ pgid: GONE, leaderStartedAt: null }], new Date().toISOString());
    const refused = lock.acquire(new Date().toISOString());
    expect(refused.allowed, "the earlier build's live fence was lost when the legacy name was reused").toBe(false);
    expect(refused.allowed ? [] : refused.evidence["alive"]).toEqual([{ pgid: live.pgid, leaderStartedAt: live.token }]);
  });

  // `uchg` makes unlink fail for the owner too; macOS only (Linux needs root for `chattr +i`).
  it.skipIf(process.platform !== "darwin")("a stale fence that cannot be removed refuses rather than being passed over", () => {
    const lock = new SingleInstanceLock(join(tempDir("acp-fence-unremovable-"), "agentcpd.lock"));
    lock.fence([{ pgid: GONE, leaderStartedAt: null }], new Date().toISOString());
    const unique = fenceFiles(lock).find((file) => file !== "agentcpd.lock.git-fence.json")!;
    const path = join(dirname(lock.fencePath), unique);
    execFileSync("/usr/bin/chflags", ["uchg", path], { timeout: 10_000 });
    try {
      const refused = lock.acquire(new Date().toISOString());
      expect(refused.allowed, "a fence that could not be removed was passed over").toBe(false);
      expect(lock.held()).toBe(false);
    } finally {
      execFileSync("/usr/bin/chflags", ["nouchg", path], { timeout: 10_000 });
      lock.release();
    }
  });

});
