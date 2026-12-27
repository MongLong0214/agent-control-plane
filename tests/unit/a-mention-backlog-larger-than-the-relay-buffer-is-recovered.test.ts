import { chmodSync } from "node:fs";

import { afterAll, describe, expect, it } from "vitest";

import {
  LIVENESS_PROBE_LOOKBACK_GUARANTEE_SECONDS,
  nativeRelaySocketFactory,
  type BuzzMentionEvent,
  type BuzzMentionStallReport,
  type BuzzSubscriberScheduler,
} from "../../src/buzz/buzz-mention-subscriber.ts";
import { channelQueueDepsFor } from "../../src/ingress/owner-message-ledger.ts";
import { createBuzzMessageIngress, startDaemonBuzzMentionSubscriber } from "../../src/buzz/buzz-daemon.ts";
import { Role, SessionLifecycle } from "../../src/domain/types.ts";
import { buzzMessageEventId } from "../../src/ingress/buzz-message.ts";
import { channelKey, signedMention, writeSubscriberConfig } from "../helpers/buzz-mention-relay.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { makeHarness } from "../helpers/harness.ts";
import { startLocalWebSocketRelay, type LocalRelayConnection } from "../helpers/local-websocket-relay.ts";

afterAll(cleanupTempDirs);

/**
 * 2026-12-27, right after a restart: the subscriber's first request asked for the whole history, the
 * relay queued it newest first into its 1,000-frame send buffer and, full, stopped with no `EOSE`. The
 * subscriber was never caught up, stayed STALE until the stall bound replaced the connection, and the
 * replacement asked only from the newest admitted event, so what the relay cut off was never asked
 * for. The helper relay here has the same bounded buffer; everything downstream is the daemon's own
 * composition over a real loopback socket.
 */

const SECRET = "buzz-backlog-secret";
const PROJECT = "backlog-project";
const ROOM = "room-backlog";
const RELAY_SEND_BUFFER = 1_000;
const DAY = LIVENESS_PROBE_LOOKBACK_GUARANTEE_SECONDS;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A frame the subscriber received: its verb and subscription id. */
type Seen = { readonly verb: string; readonly id: string };

const start = async () => {
  const relay = await startLocalWebSocketRelay();
  relay.sendBuffer = RELAY_SEND_BUFFER;
  const dir = tempDir("acp-backlog-");
  chmodSync(dir, 0o700);
  const owner = channelKey(dir, "owner.key");
  const cto = channelKey(dir, "cto.key");
  const h = makeHarness({ ownerIdentities: [{ channel: "buzz", actor: owner.pubkey }] });
  h.cp.db.run(`INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)`, [PROJECT, PROJECT, h.cp.clock.nowIso()]);
  const session = h.cp.sessions.create({ provider: "scripted", model: "cto", buzzAddress: ROOM });
  expect(h.cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "test").allowed).toBe(true);
  expect(h.cp.sessions.bindBuzzActor(
    { sessionId: session.sessionId, sessionSecret: session.sessionSecret!, buzzActorId: cto.pubkey },
    { isAllowedActor: () => true },
  ).allowed).toBe(true);
  expect(h.cp.bindings.bind({ role: Role.PRIMARY_CTO, sessionId: session.sessionId, projectId: PROJECT }).allowed).toBe(true);
  writeSubscriberConfig(dir, [{ keyFile: cto.keyFile, rooms: [ROOM] }]);
  const policy = { allowedActors: [owner.pubkey], secret: SECRET };
  const seam = createBuzzMessageIngress(h.cp, policy, { ownerActors: [owner.pubkey] });

  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  const nowSeconds = (): number => Math.floor(h.clock.now().getTime() / 1000);
  const scheduler: BuzzSubscriberScheduler = {
    setTimer: (_ms, fire) => {
      const handle = nextTimer++;
      timers.set(handle, fire);
      return handle;
    },
    clearTimer: (handle) => {
      timers.delete(handle);
    },
    nowSeconds,
  };
  // Every backlog below is signed after the binding, never in its second.
  h.clock.advance(5_000_000);
  const stalls: BuzzMentionStallReport[] = [];
  /** Called with every frame the subscriber receives, before it is handled. */
  let onSeen: (seen: Seen) => void = () => undefined;
  const startSubscriber = () => startDaemonBuzzMentionSubscriber(h.cp, dir, policy, { seam }, channelQueueDepsFor(h.cp), {
    openSocket: (_url, handlers) => nativeRelaySocketFactory(relay.url, {
      ...handlers,
      onFrame: (raw) => {
        const frame = JSON.parse(raw) as unknown[];
        onSeen({ verb: String(frame[0]), id: String(frame[1]) });
        handlers.onFrame(raw);
      },
    }),
    scheduler,
    reportAdmission: () => undefined,
    reportStall: (report) => stalls.push(report),
    reportProbeRefusal: () => undefined,
  });
  let subscriber: ReturnType<typeof startSubscriber> | null = null;

  const waitFor = async (what: string, holds: () => boolean, withinMs = 60_000): Promise<void> => {
    const deadline = Date.now() + withinMs;
    while (!holds()) {
      if (Date.now() > deadline) throw new Error(`${what}: did not happen within ${withinMs}ms; admitted ${delivered().length}; requests ${JSON.stringify(relay.connections.map((c) => c.requests.map((r) => [r.id.slice(0, 8), r.filters[0]])))}`);
      await pause(20);
      await subscriber?.settled();
    }
    for (let round = 0; round < 5; round += 1) {
      await pause(20);
      await subscriber?.settled();
    }
  };
  /** The mentions admitted so far, by event id, in admission order: one durable row each. */
  const delivered = (): string[] =>
    h.cp.db.all<{ payload_json: string }>(
      `SELECT payload_json FROM outbox WHERE kind IN ('OWNER_MESSAGE','PEER_MESSAGE') ORDER BY rowid`,
    ).map((row) => buzzMessageEventId((JSON.parse(row.payload_json) as { sourceNonce: string }).sourceNonce));
  const mention = (createdAt: number, text: string): BuzzMentionEvent =>
    signedMention({ author: owner.secretKey, addressedTo: cto.pubkey, room: ROOM, createdAt, text });

  return {
    h,
    relay,
    stalls,
    nowSeconds,
    mention,
    delivered,
    waitFor,
    set onSeen(hook: (seen: Seen) => void) {
      onSeen = hook;
    },
    /** Starts a subscriber (closing the one before, as a restart does) and waits for its connection. */
    begin: async (): Promise<LocalRelayConnection> => {
      subscriber?.close();
      timers.clear();
      const before = relay.connections.length;
      subscriber = startSubscriber();
      await waitFor("the subscription", () => relay.connections.slice(before).some((one) => one.requests.length >= 1));
      return relay.connections[relay.connections.length - 1]!;
    },
    fireTimers: (): void => {
      for (const [handle, fire] of [...timers]) {
        timers.delete(handle);
        fire();
      }
    },
    /** One daemon health tick. */
    tick: async (): Promise<void> => {
      h.clock.advance(30_000);
      subscriber?.checkLiveness();
      await waitFor("the tick", () => true);
    },
    close: async () => {
      subscriber?.close();
      await relay.close();
      h.cp.close();
    },
  };
};

/**
 * `count` mentions one second apart from `from`, and `crowded` more all in the middle one of those
 * seconds: a second holding more than a page, below the newest so the head check never meets it.
 */
const backlog = (f: Awaited<ReturnType<typeof start>>, from: number, count: number, crowded = 0): BuzzMentionEvent[] => {
  const events: BuzzMentionEvent[] = [];
  for (let i = 0; i < count; i += 1) events.push(f.mention(from + i, `old ${i}`));
  for (let i = 0; i < crowded; i += 1) events.push(f.mention(from + Math.floor(count / 2), `crowded ${i}`));
  for (const event of events) f.relay.publish(event);
  return events;
};

/** Every expected mention admitted, and each exactly once. */
const expectEachOnce = (f: Awaited<ReturnType<typeof start>>, expected: readonly BuzzMentionEvent[]): void => {
  const got = f.delivered();
  expect(got.length - new Set(got).size, "mentions admitted twice").toBe(0);
  const missing = expected.filter((event) => !got.includes(event.id));
  expect(missing.length, "mentions never admitted").toBe(0);
  expect(got.length).toBe(expected.length);
};

const recoveryPage = (id: string): boolean => id.startsWith("back-");

describe("a mention backlog larger than the relay's send buffer is recovered page by page", () => {
  it("(a) admits every mention once, with no stall, and the subscriber catches up", { timeout: 180_000 }, async () => {
    const f = await start();
    try {
      const events = backlog(f, f.nowSeconds() - 2_000, 1_000, 250);
      expect(events.length).toBeGreaterThan(RELAY_SEND_BUFFER);
      const connection = await f.begin();
      await f.waitFor("every mention admitted", () => f.delivered().length >= events.length);
      expectEachOnce(f, events);
      // Caught up: the health tick asks a probe, which it asks only of a recovered subscription.
      await f.tick();
      expect(connection.requests.some((one) => one.id.startsWith("live-"))).toBe(true);
      expect(f.stalls).toEqual([]);
      expect(f.relay.connections).toHaveLength(1);
      // The crowded second was asked alone, with no limit.
      expect(connection.requests.some((one) => recoveryPage(one.id) && one.filters[0]!["limit"] === undefined)).toBe(true);
    } finally {
      await f.close();
    }
  });

  it("(b) admits a live mention arriving mid-recovery once, and still recovers everything older", { timeout: 180_000 }, async () => {
    const f = await start();
    try {
      const events = backlog(f, f.nowSeconds() - 2_000, 1_200);
      const live = f.mention(f.nowSeconds(), "live");
      let published = false;
      f.onSeen = (seen) => {
        if (!published && seen.verb === "EVENT" && recoveryPage(seen.id)) {
          published = true;
          f.relay.publish(live);
        }
      };
      await f.begin();
      await f.waitFor("every mention admitted", () => f.delivered().length >= events.length + 1);
      expect(published).toBe(true);
      expectEachOnce(f, [...events, live]);
    } finally {
      await f.close();
    }
  });

  it("(c) recovers the rest on the replacement after the connection drops mid-recovery", { timeout: 180_000 }, async () => {
    const f = await start();
    try {
      const events = backlog(f, f.nowSeconds() - 2_000, 1_200);
      let dropped = false;
      f.onSeen = (seen) => {
        if (!dropped && seen.verb === "EOSE" && seen.id.endsWith("-2") && recoveryPage(seen.id)) {
          dropped = true;
          f.relay.connections[0]!.socket.destroy();
        }
      };
      await f.begin();
      await f.waitFor("the drop", () => dropped && !f.relay.connections[0]!.open);
      await f.waitFor("the drop noticed", () => f.relay.connections.length === 1);
      expect(f.delivered().length).toBeLessThan(events.length);
      f.fireTimers();
      await f.waitFor("every mention admitted", () => f.delivered().length >= events.length);
      expect(f.relay.connections.length).toBe(2);
      expectEachOnce(f, events);
    } finally {
      await f.close();
    }
  });

  it("(d) recovers everything after a restart mid-recovery, past a newer live admission more than a day newer", { timeout: 180_000 }, async () => {
    const f = await start();
    try {
      const events = backlog(f, f.nowSeconds(), 1_200);
      f.h.clock.advance((2 * DAY + 2_000) * 1_000);
      const live = f.mention(f.nowSeconds(), "live");
      let published = false;
      let silenced = false;
      f.onSeen = (seen) => {
        if (!published && seen.verb === "EVENT" && recoveryPage(seen.id)) {
          published = true;
          f.relay.publish(live);
        }
        // The relay stops answering after the second page: the process dies there.
        if (!silenced && seen.verb === "EOSE" && seen.id.endsWith("-2") && recoveryPage(seen.id)) {
          silenced = true;
          f.relay.connections[0]!.silent = true;
        }
      };
      await f.begin();
      await f.waitFor("the live mention admitted and the relay silenced", () => silenced && f.delivered().includes(live.id));
      expect(f.delivered().length).toBeLessThan(events.length + 1);
      f.onSeen = () => undefined;
      await f.begin();
      await f.waitFor("every mention admitted", () => f.delivered().length >= events.length + 1);
      expectEachOnce(f, [...events, live]);
    } finally {
      await f.close();
    }
  });

  it("(e) asks an unfinished first page again from where it asked, not from what that page delivered", { timeout: 180_000 }, async () => {
    const f = await start();
    try {
      const events = backlog(f, f.nowSeconds(), 1_200);
      f.h.clock.advance((2 * DAY + 2_000) * 1_000);
      // The relay stops halfway through the first page, with no `EOSE`, and the connection drops.
      f.relay.sendBuffer = 100;
      await f.begin();
      await f.waitFor("half a page admitted", () => f.delivered().length >= 100);
      expect(f.delivered()).toHaveLength(100);
      f.relay.sendBuffer = RELAY_SEND_BUFFER;
      f.relay.connections[0]!.socket.destroy();
      await f.waitFor("the drop", () => !f.relay.connections[0]!.open);
      f.fireTimers();
      await f.waitFor("every mention admitted", () => f.delivered().length >= events.length);
      expectEachOnce(f, events);
    } finally {
      await f.close();
    }
  });

  it("(f) a start after a completed recovery asks from a day before the recorded point", { timeout: 180_000 }, async () => {
    const f = await start();
    try {
      const events = backlog(f, f.nowSeconds() - 2_000, 300);
      const firstAskedAt = f.nowSeconds();
      await f.begin();
      await f.waitFor("every mention admitted", () => f.delivered().length >= events.length);
      f.h.clock.advance(3_600_000);
      const restarted = await f.begin();
      expect(restarted.requests[0]!.filters[0]!["since"]).toBe(firstAskedAt - DAY);
      await f.waitFor("the restarted subscription answered", () => true);
      expectEachOnce(f, events);
    } finally {
      await f.close();
    }
  });
});
