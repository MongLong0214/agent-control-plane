import { chmodSync, existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { SingleInstanceLock } from "../../src/db/single-instance.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

/**
 * #1070 ACP-WORKER-03-FC, narrow review 3 — no acquisition crosses a stopped daemon's git fence,
 * whichever way "the predecessor writes its fence and exits" interleaves with "the successor reads the
 * fence / reads the holder / reclaims / installs"; and a fence that names no group stands.
 *
 * The predecessor is a real process: real `Daemon.stop()` with an unconfirmed result naming a real,
 * paused mutation group, the fence written, exit 75. The successor runs here and is paused at a chosen
 * step of `acquire()`; at that pause the predecessor is told to stop, and the successor resumes only
 * once the predecessor has exited.
 */
afterAll(cleanupTempDirs);

/**
 * Run after each case. A group is signalled only while its predecessor has not reported its exit:
 * after that the group is empty and its id may belong to anyone. A mutator is ended through its
 * release file rather than its group id, so it ends even when its group was never reported.
 */
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe("#1070 ACP-WORKER-03-FC-EMPTY a fence that names no group stands", () => {
  it("is never removed as though its groups had ended, and refuses acquisition", () => {
    const lock = new SingleInstanceLock(join(tempDir("acp-fence-empty-"), "agentcpd.lock"));
    lock.fence([], new Date().toISOString());
    expect(lock.acquire(new Date().toISOString()).allowed).toBe(false);
    expect(existsSync(lock.fencePath)).toBe(true);
    expect(lock.liveFence()).toMatchObject({ groups: null, alive: [] });
  });

});

describe("#1070 ACP-WORKER-03-FC narrow review 4: no fence is removed by a read it was not about", () => {
  /** A group id no process holds: `kill(-pgid, 0)` answers ESRCH. */
  const GONE = 2_147_483_000;
  const fenceFiles = (lock: SingleInstanceLock): string[] => {
    const name = `${lock.fencePath.slice(dirname(lock.fencePath).length + 1, -"json".length)}`;
    return readdirSync(dirname(lock.fencePath)).filter((file) => file.startsWith(name) && file.endsWith(".json"));
  };
  it("each fence write is its own file, and the legacy name is a second link to the newest", () => {
    const lock = new SingleInstanceLock(join(tempDir("acp-fence-unique-"), "agentcpd.lock"));
    lock.fence([{ pgid: GONE, leaderStartedAt: null }], new Date().toISOString());
    lock.fence([{ pgid: GONE - 1, leaderStartedAt: null }], new Date().toISOString());
    const files = fenceFiles(lock);
    expect(files.filter((file) => file !== "agentcpd.lock.git-fence.json")).toHaveLength(2);
    expect(files).toContain("agentcpd.lock.git-fence.json");
  });

  it("a lookup that finds a fence's groups gone answers no fence, and removes nothing", () => {
    const lock = new SingleInstanceLock(join(tempDir("acp-fence-lookup-"), "agentcpd.lock"));
    lock.fence([{ pgid: GONE, leaderStartedAt: null }], new Date().toISOString());
    const before = fenceFiles(lock);
    expect(lock.liveFence()).toBeNull();
    expect(fenceFiles(lock)).toEqual(before);
    // Only an acquisition, under the lock it installed, removes it.
    expect(lock.acquire(new Date().toISOString()).allowed).toBe(true);
    expect(fenceFiles(lock)).toEqual([]);
    lock.release();
  });




  it("a fence directory that cannot be listed refuses", () => {
    const directory = tempDir("acp-fence-unlistable-");
    const lock = new SingleInstanceLock(join(directory, "agentcpd.lock"));
    chmodSync(directory, 0o300);
    try {
      expect(lock.acquire(new Date().toISOString()).allowed).toBe(false);
    } finally {
      chmodSync(directory, 0o700);
      lock.release();
    }
  });
});
