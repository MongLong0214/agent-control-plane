import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";

import { afterAll, afterEach, expect, it } from "vitest";

import { type BuzzMentionSink, startBuzzMentionSubscriberFromStateDir } from "../../src/buzz/buzz-mention-subscriber.ts";
import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import {
  ADOPTED_CEO_TOOL_SOCKET_FILENAME,
  startAdoptedCeoToolListener,
  type CanonicalCtoAdmittedTuple,
} from "../../src/daemon/canonical-self-claim-listener.ts";
import {
  channelKey,
  movableRegistry,
  seamSink,
  signedMention,
  steppedClock,
  storingRelay,
  writeSubscriberConfig,
} from "../helpers/buzz-mention-relay.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

/**
 * On 2026-12-01 the adopted CEO's tool door neither admitted nor refused anyone for about six minutes after the deploy's
 * new daemon started (02:23:54Z to 02:29:57Z). The mention subscriber, connecting with no `since`, was handed every
 * stored mention again and ran each through the ingress seam (an `INGRESS_REPLAY` audit row about every 240 ms), one
 * frame after another on a promise chain. Nothing in that chain waited on I/O, so the event loop never got a turn: no
 * door connection was read, and the daemon's own 30 s tick reported a relay stall at 282 s against a 90 s bound.
 *
 * Here a backlog of mentions whose admission is slow, synchronous work (as the ingress seam's is on the live database)
 * replays while a client connects to the real adopted CEO door. The door must answer while the replay is still running.
 */

afterAll(cleanupTempDirs);
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const BACKLOG = 200;
const ADMISSION_MS = 10;
const ROOM = "room-repo-factory";
const TUPLE: CanonicalCtoAdmittedTuple = {
  roleKey: "CEO",
  assignmentId: "ceo-assignment",
  bindingGeneration: 1,
  sessionId: "ceo-session",
  sessionIncarnation: "ceo-incarnation",
};

/** Synchronous work of `ms`, as a database read the seam makes would be. */
const until = async (condition: () => boolean, budgetMs = 20_000): Promise<boolean> => {
  for (const begun = performance.now(); performance.now() - begun < budgetMs;) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return condition();
};

const busy = (ms: number): void => {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    /* the seam's read */
  }
};

it("admits a door connection within a second of start, and another while a backlog of mentions is still replaying", async () => {
  const dir = tempDir("acp-door-replay-");
  const cto = channelKey(dir, "cto.key");
  const owner = channelKey(dir, "owner.key");
  writeSubscriberConfig(dir, [{ keyFile: cto.keyFile, rooms: [ROOM] }]);
  const relay = storingRelay();
  for (let index = 0; index < BACKLOG; index += 1) {
    relay.publish(signedMention({ author: owner.secretKey, addressedTo: cto.pubkey, room: ROOM, createdAt: 1_800_000_000 + index, text: `mention ${index}` }));
  }
  const registry = movableRegistry();
  registry.hold(cto.pubkey, { roleKey: "PRIMARY_CTO:repo-factory", buzzActorId: cto.pubkey, bindingGeneration: 1, sessionId: "cto-session", room: ROOM });
  const seam = seamSink();
  const sink: BuzzMentionSink = {
    admit: async (request) => {
      busy(ADMISSION_MS);
      return seam.admit(request);
    },
  };

  // `/tmp` directly: a per-user TMPDIR leaves too little of Darwin's 104-byte `sun_path`.
  const doorDir = mkdtempSync("/tmp/acp-door-");
  roots.push(doorDir);
  const door = await startAdoptedCeoToolListener(
    { lock: { held: () => true } },
    doorDir,
    async () => allow(ReasonCode.OK, TUPLE),
    () => undefined,
  );

  const started = performance.now();
  const handle = startBuzzMentionSubscriberFromStateDir(dir, {
    registry,
    sink,
    ownerAuthors: [owner.pubkey],
    openSocket: relay.factory,
    scheduler: steppedClock().scheduler,
    reportAdmission: () => undefined,
    reportRoleNotHeld: () => undefined,
  });
  // One connection to the door: when its acknowledgement arrived, and how far the replay had got by then.
  const admitted = (): Promise<{ atMs: number; replayed: number }> =>
    new Promise((resolve, reject) => {
      const client = createConnection(join(doorDir, ADOPTED_CEO_TOOL_SOCKET_FILENAME));
      client.once("error", reject);
      client.once("data", (chunk: Buffer) => {
        expect(JSON.parse(chunk.toString("utf8").split("\n")[0]!)).toMatchObject({ ok: true });
        resolve({ atMs: performance.now(), replayed: seam.calls.length });
        client.destroy();
      });
    });
  try {
    // Connected as the daemon starts: admitted within a second of the start.
    const first = await admitted();
    const fromStart = `answered ${Math.round(first.atMs - started)} ms after start, ${first.replayed} of ${BACKLOG} replayed`;
    expect(first.atMs - started, fromStart).toBeLessThan(1_000);

    // Connected while the replay is running: admitted while it still has frames to go, not once it is over.
    expect(await until(() => seam.calls.length >= 20)).toBe(true);
    const connectedAt = performance.now();
    const second = await admitted();
    const midReplay = `answered ${Math.round(second.atMs - connectedAt)} ms after connecting, ${second.replayed} of ${BACKLOG} replayed`;
    expect(second.replayed, midReplay).toBeLessThan(BACKLOG);
    expect(second.atMs - connectedAt, midReplay).toBeLessThan(500);

    await relay.drain(handle);
    // Each admitted once; the recovery page below the first asks that page's oldest second again.
    expect(seam.executions()).toHaveLength(BACKLOG);
  } finally {
    handle.close();
    await door.close();
  }
}, 30_000);
