import { chmodSync } from "node:fs";

import { finalizeEvent } from "nostr-tools/pure";
import { afterAll, describe, expect, it } from "vitest";

import {
  LIVENESS_PROBE_LOOKBACK_GUARANTEE_SECONDS,
  nativeRelaySocketFactory,
  type BuzzMentionEvent,
  type BuzzMentionProbeRefusal,
  type BuzzMentionStallReport,
  type BuzzSubscriberScheduler,
} from "../../src/buzz/buzz-mention-subscriber.ts";
import { channelQueueDepsFor } from "../../src/ingress/owner-message-ledger.ts";
import { createBuzzMessageIngress, startDaemonBuzzMentionSubscriber } from "../../src/buzz/buzz-daemon.ts";
import { Role, SessionLifecycle } from "../../src/domain/types.ts";
import { buzzMessageEventId } from "../../src/ingress/buzz-message.ts";
import { channelKey, roomMetadata, signedMention, writeSubscriberConfig } from "../helpers/buzz-mention-relay.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { makeHarness } from "../helpers/harness.ts";
import { startLocalWebSocketRelay, type LocalRelayConnection } from "../helpers/local-websocket-relay.ts";

afterAll(cleanupTempDirs);

/**
 * The relay runs a request's filters one after another; when one query fails it logs a warning, sends
 * `EOSE` at once and skips the rest. Read as a short page, that ended recovery, recorded the point and
 * passed probes and sweep pages as clean. Every request now ends with the room's metadata (the answer
 * marker), and an `EOSE` without it is a failed query: asked again, never taken as an answer.
 */

const SECRET = "buzz-failed-query-secret";
const PROJECT = "failed-query-project";
const ROOM = "room-failed-query";
const RELAY_SEND_BUFFER = 1_000;
const DAY = LIVENESS_PROBE_LOOKBACK_GUARANTEE_SECONDS;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A frame the subscriber received: its verb and subscription id. */
type Seen = { readonly verb: string; readonly id: string };

const start = async () => {
  const relay = await startLocalWebSocketRelay();
  relay.sendBuffer = RELAY_SEND_BUFFER;
  const dir = tempDir("acp-failed-query-");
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
  const refusals: BuzzMentionProbeRefusal[] = [];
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
    reportProbeRefusal: (refusal) => refusals.push(refusal),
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
    refusals,
    owner,
    nowSeconds,
    /** The points recorded so far, oldest first. */
    points: (): number[] => h.cp.db.all<{ through: number }>(
      `SELECT json_extract(evidence_json, '$.through') AS through FROM audit_events WHERE kind = 'BUZZ_MENTION_HISTORY_RECOVERED' ORDER BY event_id`,
    ).map((row) => row.through),
    /** Lets the subscriber run until the number of admitted mentions stops changing. */
    quiet: async (): Promise<void> => {
      for (let last = -1; last !== delivered().length;) {
        last = delivered().length;
        for (let round = 0; round < 10; round += 1) {
          await pause(30);
          await subscriber?.settled();
        }
      }
    },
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

type Fixture = Awaited<ReturnType<typeof start>>;

/** `count` mentions one second apart from `from`, published. */
const backlog = (f: Fixture, from: number, count: number): BuzzMentionEvent[] => {
  const events: BuzzMentionEvent[] = [];
  for (let i = 0; i < count; i += 1) events.push(f.mention(from + i, `old ${i}`));
  for (const event of events) f.relay.publish(event);
  return events;
};

/** Every expected mention admitted, and each exactly once. */
const expectEachOnce = (f: Fixture, expected: readonly BuzzMentionEvent[]): void => {
  const got = f.delivered();
  expect(got.length - new Set(got).size, "mentions admitted twice").toBe(0);
  const missing = expected.filter((event) => !got.includes(event.id));
  expect(missing.length, "mentions never admitted").toBe(0);
  expect(got.length).toBe(expected.length);
};

/** A completed first recovery over an empty history: the point it records, then the subscriber is stopped. */
const recordPoint = async (f: Fixture): Promise<number> => {
  const at = f.nowSeconds();
  await f.begin();
  await f.waitFor("the point recorded", () => f.points().length === 1);
  return at;
};

const recoveryPage = (id: string): boolean => id.startsWith("back-");

describe("a relay query that failed is not an empty page", () => {
  it("(a) the subscription's first page fails: nothing recorded, same connection, all recovered on the next tick", { timeout: 120_000 }, async () => {
    const f = await start();
    try {
      const point = await recordPoint(f);
      const events = backlog(f, point + 10, 50);
      f.h.clock.advance(3 * DAY * 1_000);
      f.relay.failQueries = 1;
      const connection = await f.begin();
      await f.quiet();
      const pointsWhileFailing = f.points().length;
      const live = f.mention(f.nowSeconds(), "live");
      f.relay.publish(live);
      await f.waitFor("the live mention", () => f.delivered().includes(live.id));
      await f.tick();
      await f.quiet();
      expectEachOnce(f, [...events, live]);
      expect(pointsWhileFailing).toBe(1);
      expect(f.points()).toHaveLength(2);
      expect(f.relay.connections.at(-1)).toBe(connection);
      expect(f.refusals).toEqual([expect.objectContaining({ kind: "RECOVERY" })]);
    } finally {
      await f.close();
    }
  });

  it("(b) a recovery page fails mid-backlog: the page is asked again on the next tick, on the same connection", { timeout: 180_000 }, async () => {
    const f = await start();
    try {
      const events = backlog(f, f.nowSeconds() - 2_000, 1_200);
      let failed = false;
      f.onSeen = (seen) => {
        if (!failed && seen.verb === "EOSE" && recoveryPage(seen.id) && seen.id.endsWith("-2")) {
          failed = true;
          f.relay.failQueries = 1;
        }
      };
      const connection = await f.begin();
      await f.quiet();
      const pointsWhileFailing = f.points().length;
      await f.tick();
      await f.quiet();
      expectEachOnce(f, events);
      expect(pointsWhileFailing).toBe(0);
      expect(f.points()).toHaveLength(1);
      expect(f.relay.connections).toEqual([connection]);
    } finally {
      await f.close();
    }
  });

  it("(c) a restart while the query fails asks again from the old point and recovers everything once", { timeout: 120_000 }, async () => {
    const f = await start();
    try {
      const point = await recordPoint(f);
      const events = backlog(f, point + 10, 50);
      f.h.clock.advance(3 * DAY * 1_000);
      f.relay.failQueries = 1;
      await f.begin();
      await f.quiet();
      const restarted = await f.begin();
      await f.quiet();
      expectEachOnce(f, events);
      expect(restarted.requests[0]!.filters[0]!["since"]).toBe(point - DAY);
    } finally {
      await f.close();
    }
  });

  it("(d) a later filter fails after the first answered: the answer is not complete", { timeout: 120_000 }, async () => {
    const f = await start();
    try {
      const point = await recordPoint(f);
      // Owner messages with no `p` tag: only the owner filter, the second, finds them.
      const events = Array.from({ length: 20 }, (_none, i) => finalizeEvent(
        { kind: 9, created_at: point + 10 + i, tags: [["h", ROOM]], content: `owner ${i}` }, f.owner.secretKey) as BuzzMentionEvent);
      for (const event of events) f.relay.publish(event);
      f.h.clock.advance(3 * DAY * 1_000);
      f.relay.failQueries = 1;
      f.relay.failAfterFirstFilter = true;
      await f.begin();
      await f.quiet();
      await f.tick();
      await f.quiet();
      expectEachOnce(f, events);
      expect(f.points()).toHaveLength(2);
    } finally {
      await f.close();
    }
  });

  it("(e) a genuinely empty history completes and records, with no retry", { timeout: 60_000 }, async () => {
    const f = await start();
    try {
      const connection = await f.begin();
      await f.waitFor("the point recorded", () => f.points().length === 1);
      await f.tick();
      expect(connection.requests.filter((one) => recoveryPage(one.id))).toHaveLength(1);
      expect(f.refusals).toEqual([]);
      expect(f.stalls).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it("(f) a failed probe and a failed sweep page are no stall, and a mention missed before them is still found", { timeout: 60_000 }, async () => {
    const f = await start();
    try {
      const connection = await f.begin();
      await f.waitFor("caught up", () => f.points().length === 1);
      await f.tick();
      // Stored with no live push, signed before the next head check asks from: only a sweep finds it.
      const missed = f.mention(f.nowSeconds() - 60, "missed");
      f.relay.publish(missed, { push: false });
      f.relay.failQueries = 1;
      await f.tick();
      expect(f.refusals.map((one) => one.kind)).toEqual(["HEAD"]);
      f.onSeen = (seen) => {
        if (seen.verb === "EOSE" && seen.id.startsWith("live-") && seen.id.includes("h")) {
          f.onSeen = () => undefined;
          f.relay.failQueries = 1;
        }
      };
      await f.tick();
      expect(f.refusals.map((one) => one.kind)).toEqual(["HEAD", "SWEEP"]);
      expect(f.stalls).toEqual([]);
      expect(f.relay.connections).toEqual([connection]);
      await f.tick();
      expect(f.stalls).toEqual([expect.objectContaining({ cause: "MISSED_EVENTS" })]);
      f.fireTimers();
      await f.waitFor("the missed mention", () => f.delivered().includes(missed.id));
      expectEachOnce(f, [missed]);
    } finally {
      await f.close();
    }
  });

  it("(g) a recovery page the relay CLOSEs is asked again on the next tick, on the same connection", { timeout: 60_000 }, async () => {
    const f = await start();
    try {
      const events = backlog(f, f.nowSeconds() - 2_000, 300);
      f.relay.maxSubscriptionsPerConnection = 1;
      const connection = await f.begin();
      await f.waitFor("the page refused", () => connection.refused.length === 1);
      expect(f.delivered().length).toBeLessThan(events.length);
      f.relay.maxSubscriptionsPerConnection = null;
      await f.tick();
      await f.waitFor("every mention admitted", () => f.delivered().length >= events.length);
      expectEachOnce(f, events);
      expect(f.relay.connections).toEqual([connection]);
      expect(f.refusals).toEqual([expect.objectContaining({ kind: "RECOVERY" })]);
    } finally {
      await f.close();
    }
  });

  it("(h) queries that keep failing are a stall at the bound, reported once", { timeout: 60_000 }, async () => {
    const f = await start();
    try {
      const events = backlog(f, f.nowSeconds() - 2_000, 10);
      f.relay.failQueries = 1_000;
      await f.begin();
      for (let tick = 0; tick < 2; tick += 1) await f.tick();
      expect(f.stalls).toEqual([]);
      await f.tick();
      expect(f.stalls).toEqual([expect.objectContaining({ cause: "UNANSWERED", quietSeconds: 90 })]);
      await f.tick();
      expect(f.stalls).toHaveLength(1);
      expect(f.points()).toEqual([]);
      f.relay.failQueries = 0;
      f.fireTimers();
      await f.waitFor("every mention admitted", () => f.delivered().length >= events.length);
      expectEachOnce(f, events);
    } finally {
      await f.close();
    }
  });

  it.each([["as it is signed", 0], ["long after it was signed", 60]])(
    "(i) room metadata pushed live %s, while the query fails, is not its answer: nothing recorded, all recovered on the next tick", { timeout: 120_000 }, async (_when, late) => {
    const f = await start();
    try {
      const point = await recordPoint(f);
      const events = backlog(f, point + 10, 50);
      f.h.clock.advance(3 * DAY * 1_000);
      f.relay.failQueries = 1;
      f.relay.liveWhileFailing = roomMetadata(ROOM, f.nowSeconds() - late);
      await f.begin();
      await f.quiet();
      expect(f.points()).toHaveLength(1);
      expect(f.refusals).toEqual([expect.objectContaining({ kind: "RECOVERY" })]);
      await f.tick();
      await f.quiet();
      expectEachOnce(f, events);
      expect(f.points()).toHaveLength(2);
    } finally {
      await f.close();
    }
  });
});
