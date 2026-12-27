import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  BUZZ_ANSWER_MARKER_KIND,
  LIVENESS_PROBE_PAGE_LIMIT,
  nativeRelaySocketFactory,
  type BuzzMentionEvent,
  type BuzzMentionLivenessSnapshot,
  type BuzzMentionProbeRefusal,
  type BuzzMentionStallReport,
  type BuzzSubscriberScheduler,
} from "../../src/buzz/buzz-mention-subscriber.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { channelQueueDepsFor } from "../../src/ingress/owner-message-ledger.ts";
import { windowBacklog } from "../../src/buzz/buzz-channel-daemon-reads.ts";
import { createBuzzMessageIngress, startDaemonBuzzMentionSubscriber } from "../../src/buzz/buzz-daemon.ts";
import { Daemon, OPERATOR_METHOD, type AuthenticatedOperatorPeer } from "../../src/daemon/daemon.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { buzzMessageEventId, buzzMessageNonce } from "../../src/ingress/buzz-message.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { channelKey, signedMention, writeSubscriberConfig } from "../helpers/buzz-mention-relay.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { makeHarness } from "../helpers/harness.ts";
import { startLocalWebSocketRelay } from "../helpers/local-websocket-relay.ts";

afterAll(cleanupTempDirs);

/**
 * #1283. The live daemon's mention subscriber held an ESTABLISHED connection per identity to a
 * healthy relay, and doctor was clean, while two CEO replies produced no ingress row, no role
 * message and no wake; a restart replayed both. Those three facts are the counterexample kept
 * here: none of them says a subscription is being answered.
 *
 * The relay is a real WebSocket server on a loopback TCP socket in this process, and the daemon's
 * own `nativeRelaySocketFactory` dials it through Node's `WebSocket`, so "the TCP connection stays
 * open" is a socket's state rather than a stub's flag. Everything downstream is the daemon's own
 * composition: the subscriber over its registry and sink, the Buzz admission seam, the outbox row
 * and the mention's wake. Only the role port's wake is a recorder, and the scheduler's timers are
 * fired by hand; its clock is the control plane's.
 *
 * `checkLiveness` is what the daemon's 30-second health tick calls. It is called optionally, so
 * the same rows run against a build without it: there nothing notices, and the missed mention is
 * never admitted.
 */

const SECRET = "buzz-stall-secret";
const PROJECT = "stall-project";
const ROOM = "room-stall";
const ROLE_KEY = roleKeyFor(Role.PRIMARY_CTO, { projectId: PROJECT });
const STALE = "BUZZ_MENTION_SUBSCRIBER_STALE";
const HISTORY_FAILING = "BUZZ_MENTION_HISTORY_FAILING";
const PEER: AuthenticatedOperatorPeer = {
  channel: "cli",
  peerId: "cli:fixture-operator",
  actor: "fixture-operator",
  incarnation: "incarnation-1",
};

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A connection opens with two requests: the live subscription, then the first history page, closed once answered. */
const OPENING_REQUESTS = 2;
const OPENING_CLOSES = 1;

/** One configured CTO identity: its project and room, and whether a live session holds its role. */
interface CtoSpec {
  readonly project: string;
  readonly room: string;
  readonly live: boolean;
}
const ONE_CTO: readonly CtoSpec[] = [{ project: PROJECT, room: ROOM, live: true }];

/** A live CEO binding, so a notification has someone to be addressed to. */
const bindCeo = (h: ReturnType<typeof makeHarness>): void => {
  const ceo = h.cp.sessions.create({ provider: "scripted", model: "ceo" });
  expect(h.cp.sessions.transition(ceo.sessionId, SessionLifecycle.READY, "test").allowed).toBe(true);
  expect(h.cp.bindings.bind({ role: Role.CEO, sessionId: ceo.sessionId }).allowed).toBe(true);
};

const start = async (ctos: readonly CtoSpec[] = ONE_CTO, options: { readonly ceo?: boolean } = {}) => {
  const relay = await startLocalWebSocketRelay();
  const dir = tempDir("acp-stall-");
  chmodSync(dir, 0o700);
  const owner = channelKey(dir, "owner.key");
  const keys = ctos.map((_cto, index) => channelKey(dir, `cto-${index}.key`));
  const cto = keys[0]!;
  const h = makeHarness({ ownerIdentities: [{ channel: "buzz", actor: owner.pubkey }] });
  if (options.ceo === true) bindCeo(h);
  ctos.forEach((spec, index) => {
    h.cp.db.run(`INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)`, [spec.project, spec.project, h.cp.clock.nowIso()]);
    // Configured, with no session carrying its identity: excluded by design, as a paused CTO is.
    if (!spec.live) return;
    const session = h.cp.sessions.create({ provider: "scripted", model: "cto", buzzAddress: spec.room });
    expect(h.cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "test").allowed).toBe(true);
    expect(h.cp.sessions.bindBuzzActor(
      { sessionId: session.sessionId, sessionSecret: session.sessionSecret!, buzzActorId: keys[index]!.pubkey },
      { isAllowedActor: () => true },
    ).allowed).toBe(true);
    expect(h.cp.bindings.bind({ role: Role.PRIMARY_CTO, sessionId: session.sessionId, projectId: spec.project }).allowed).toBe(true);
  });
  writeSubscriberConfig(dir, ctos.map((spec, index) => ({ keyFile: keys[index]!.keyFile, rooms: [spec.room] })));
  const policy = { allowedActors: [owner.pubkey], secret: SECRET };

  // The mentions delivered so far, by the event each one names, in admission order: each admitted
  // event is exactly one durable owner or peer message row.
  const delivered = (): string[] =>
    h.cp.db.all<{ payload_json: string }>(
      `SELECT payload_json FROM outbox WHERE kind IN ('OWNER_MESSAGE','PEER_MESSAGE') ORDER BY rowid`,
    ).map((row) => buzzMessageEventId((JSON.parse(row.payload_json) as { sourceNonce: string }).sourceNonce));
  const seam = createBuzzMessageIngress(h.cp, policy, {
    ownerActors: [owner.pubkey],
  });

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
  // Mentions are signed after the binding, never in its second.
  h.clock.advance(1_000);
  const openedAt = nowSeconds();
  const stalls: BuzzMentionStallReport[] = [];
  const refusals: BuzzMentionProbeRefusal[] = [];
  const startSubscriber = () => startDaemonBuzzMentionSubscriber(h.cp, dir, policy, { seam }, channelQueueDepsFor(h.cp), {
    // The configured relay is a `wss` address; the socket dials the local server instead.
    openSocket: (_url, handlers) => nativeRelaySocketFactory(relay.url, handlers),
    scheduler,
    reportAdmission: () => undefined,
    reportStall: (report) => stalls.push(report),
    reportProbeRefusal: (refusal) => refusals.push(refusal),
  });
  // Replaced by `restart`: a new subscriber over the same control plane, with nothing in memory.
  let subscriber = startSubscriber();

  /** Lets the sockets and the subscriber's frame queue run for a moment. */
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 5; round += 1) {
      await pause(20);
      await subscriber.settled();
    }
  };
  const waitFor = async (what: string, holds: () => boolean, withinMs = 3_000): Promise<void> => {
    const deadline = Date.now() + withinMs;
    while (!holds()) {
      if (Date.now() > deadline) throw new Error(`${what}: did not happen within ${withinMs}ms`);
      await pause(20);
      await subscriber.settled();
    }
    await settle();
  };
  const liveCtos = ctos.filter((spec) => spec.live).length;
  await waitFor("the first subscriptions", () => relay.connections.filter((one) => one.closes.length === OPENING_CLOSES).length === liveCtos);

  const inboundFor = (eventId: string, roleKey = ROLE_KEY) =>
    h.cp.db.all<{ nonce: string }>(
      `SELECT nonce FROM inbound_messages WHERE channel = 'buzz'
        AND (nonce = ? OR nonce = ? OR json_extract(payload_json, '$.sourceEventId') = ?)`,
      [buzzMessageNonce(eventId), buzzMessageNonce(eventId, roleKey), eventId],
    );

  return {
    h,
    relay,
    get subscriber() {
      return subscriber;
    },
    /**
     * The daemon restarts: this subscriber is closed, `downForMs` passes, and a new one starts over
     * the same control plane and database, holding nothing the old one kept in memory.
     */
    restart: async (downForMs = 0): Promise<void> => {
      subscriber.close();
      timers.clear();
      h.clock.advance(downForMs);
      const before = relay.connections.length;
      subscriber = startSubscriber();
      await waitFor("the restarted subscription", () => relay.connections.slice(before).filter((one) => one.closes.length >= OPENING_CLOSES).length === liveCtos);
    },
    get wakes() { return delivered(); },
    stalls,
    refusals,
    openedAt,
    owner,
    cto,
    keys,
    settle,
    waitFor,
    inboundFor,
    mention: (text: string, to = 0): BuzzMentionEvent =>
      signedMention({ author: owner.secretKey, addressedTo: keys[to]!.pubkey, room: ctos[to]!.room, createdAt: nowSeconds(), text }),
    /** The relay connections identity `index` authenticated on, oldest first. */
    connectionsOf: (index: number) => relay.connections.filter((one) => one.authenticatedAs === keys[index]!.pubkey),
    /** The role's holder claims its next owner message and completes it; returns its text. */
    completeNextOwnerMessage: (): string | null => {
      const binding = h.cp.bindings.active(ROLE_KEY)!;
      const holder = {
        roleKey: ROLE_KEY,
        bindingGeneration: binding.bindingGeneration,
        targetSessionId: binding.sessionId,
        sessionIncarnation: binding.sessionIncarnation,
      };
      // What the holder's channel shows next, and the row it then settles: the oldest queued message.
      const [next] = windowBacklog(h.cp.db, ROLE_KEY.split(":")[1]!);
      const row = h.cp.db.get<{ message_id: string }>(
        `SELECT message_id FROM outbox WHERE role_key = ? AND status = 'PENDING' ORDER BY created_at, rowid LIMIT 1`, [ROLE_KEY]);
      if (next === undefined || row === undefined) return null;
      expect(h.cp.outbox.deliverForHolder(row.message_id, holder).allowed).toBe(true);
      expect(h.cp.outbox.completeForHolder(row.message_id, holder).allowed).toBe(true);
      return next.event?.content ?? null;
    },
    ownerMessages: () =>
      h.cp.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM outbox WHERE kind = ?`, [MessageKind.OWNER_MESSAGE])!.n,
    replaysOf: (nonce: string) =>
      h.cp.db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM audit_events WHERE kind = 'INGRESS_REPLAY' AND reason_code = ?
          AND json_extract(evidence_json, '$.nonce') = ?`,
        [ReasonCode.INGRESS_REPLAY_IGNORED, nonce],
      )!.n,
    liveness: (): BuzzMentionLivenessSnapshot | undefined => subscriber.counters().liveness,
    /** Every CEO notification row, oldest first, with the run it names. */
    ceoNotices: () =>
      h.cp.db
        .all<{ run_id: string | null; payload_json: string }>(
          `SELECT run_id, payload_json FROM outbox WHERE kind = ? ORDER BY created_at, rowid`,
          [MessageKind.CEO_NOTIFICATION],
        )
        .map((row) => ({ runId: row.run_id, payload: JSON.parse(row.payload_json) as Record<string, unknown> })),
    /** One daemon health tick: thirty seconds pass and the liveness step runs. */
    tick: async (): Promise<void> => {
      h.clock.advance(30_000);
      (subscriber as { checkLiveness?: () => void }).checkLiveness?.();
      await settle();
    },
    /** The reconnect backoff, and any judgement timer, elapse. */
    fireTimers: (): void => {
      for (const [handle, fire] of [...timers]) {
        timers.delete(handle);
        fire();
      }
    },
    close: async () => {
      subscriber.close();
      await relay.close();
      h.cp.close();
    },
  };
};

/**
 * A daemon over the same control plane, reading the subscriber's counters exactly as `main()`
 * installs them, with its doctor and its `health.json`.
 */
const startDoctor = async (f: Awaited<ReturnType<typeof start>>) => {
  const stateDir = tempDir("acp-stall-daemon-");
  f.h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
  const daemon = new Daemon(f.h.cp, { stateDir });
  expect((await daemon.start()).allowed).toBe(true);
  daemon.setBuzzMentionReceipt({ configuredIdentities: f.subscriber.socketCount, counters: () => f.subscriber.counters() });
  let doctorRuns = 0;
  return {
    staleFindings: async (code = STALE) => {
      doctorRuns += 1;
      const response = await daemon.handleOperatorRequest(
        { requestId: `doctor-${doctorRuns}`, method: OPERATOR_METHOD.DOCTOR_RUN, params: { scope: "system" } },
        PEER,
      );
      expect(response.allowed).toBe(true);
      return (response as { value: { findings: Array<{ code: string; severity: string; observedEvidence: Record<string, unknown> }> } })
        .value.findings.filter((finding) => finding.code === code);
    },
    healthLiveness: () => {
      daemon.writeHealth(null);
      return (JSON.parse(readFileSync(join(stateDir, "health.json"), "utf8")) as { buzzMention: { liveness?: BuzzMentionLivenessSnapshot } })
        .buzzMention.liveness;
    },
    stop: () => daemon.stop(),
  };
};

describe("a Buzz subscription that stops being answered on an open connection (#1283)", () => {
  it("is replaced, and the mention it missed is admitted once, with a role message and a wake", async () => {
    const f = await start();
    try {
      const first = f.mention("첫 번째 답장");
      f.relay.publish(first);
      await f.waitFor("the first mention admitted", () => f.inboundFor(first.id).length === 1);
      expect(f.wakes).toEqual([first.id]);
      // The CTO takes it and finishes it, so its turn is settled: the replay below is a plain one.
      expect(f.completeNextOwnerMessage()).toBe("첫 번째 답장");

      // The relay's end of the connection stops answering and delivering. TCP stays open.
      const stalled = f.relay.connections[0]!;
      stalled.silent = true;
      f.h.clock.advance(5_000);
      const missed = f.mention("두 번째 답장");
      f.relay.publish(missed);
      await f.settle();
      expect(f.inboundFor(missed.id)).toHaveLength(0);

      // Three health ticks, past the 90-second bound, with the connection ESTABLISHED before each.
      for (let tick = 0; tick < 3; tick += 1) {
        expect(stalled.open).toBe(true);
        await f.tick();
      }
      f.fireTimers();
      await f.waitFor("the missed mention admitted", () => f.inboundFor(missed.id).length === 1);

      // A second connection, asking from the preserved window: the first mention's second.
      expect(f.relay.connections).toHaveLength(2);
      expect(f.relay.connections[1]!.requests[0]!.filters[0]).toMatchObject({ since: first.created_at });
      // Admitted exactly once, one role message each, one wake each.
      expect(f.inboundFor(missed.id)).toHaveLength(1);
      expect(f.ownerMessages()).toBe(2);
      expect(f.wakes).toEqual([first.id, missed.id]);
      // The window is inclusive, so the first mention came back with it, and the seam refused it as
      // a replay: still one ingress row, no second message, no second wake.
      const firstRows = f.inboundFor(first.id);
      expect(firstRows).toHaveLength(1);
      expect(f.replaysOf(firstRows[0]!.nonce)).toBe(1);
      expect(f.subscriber.counters().rejections["admission-already-durable"]).toBe(1);

      expect(f.stalls).toEqual([
        expect.objectContaining({ identity: "identities[0]", identityPubkey: f.cto.pubkey, roleKey: ROLE_KEY, cause: "UNANSWERED", boundSeconds: 90 }),
      ]);
      // The replacement's own EOSE is not the end of the outage; the next probe coming back clean is.
      expect(f.liveness()?.identities[0]).toMatchObject({ state: "STALE", outageSinceSeconds: f.stalls[0]!.outageSinceSeconds });
      await f.tick();
      // Its head check, then its sweep's page, both answered and clean.
      await f.waitFor("a clean probe on the replacement", () => f.relay.connections[1]!.closes.length === OPENING_CLOSES + 2);
      expect(f.liveness()?.identities[0]).toMatchObject({ state: "LIVE", stalls: 1, lastStall: { cause: "UNANSWERED" }, outageSinceSeconds: null });
      // And the role message is the one the holder's channel shows.
      expect(f.completeNextOwnerMessage()).toBe("두 번째 답장");
    } finally {
      await f.close();
    }
  });

  it("is replaced when the relay still answers requests but stopped pushing to it", async () => {
    const f = await start();
    try {
      // Requests are still answered on this connection; only the live push to the open
      // subscription has stopped.
      f.relay.connections[0]!.noLivePush = true;
      f.h.clock.advance(2_000);
      const missed = f.mention("세 번째 답장");
      f.relay.publish(missed);
      await f.settle();
      expect(f.inboundFor(missed.id)).toHaveLength(0);

      await f.tick();
      await f.waitFor("the probe finding the missed mention", () => f.stalls.length === 1);
      f.fireTimers();
      await f.waitFor("the mention the live push dropped admitted", () => f.inboundFor(missed.id).length === 1);

      expect(f.relay.connections).toHaveLength(2);
      expect(f.stalls).toEqual([expect.objectContaining({ cause: "MISSED_EVENTS" })]);
      expect(f.inboundFor(missed.id)).toHaveLength(1);
      expect(f.ownerMessages()).toBe(1);
      expect(f.wakes).toEqual([missed.id]);
    } finally {
      await f.close();
    }
  });

  it("is not what a relay that keeps answering looks like: probed every tick, never replaced", async () => {
    const f = await start();
    try {
      const connection = f.relay.connections[0]!;
      for (let tick = 0; tick < 6; tick += 1) {
        await f.tick();
        // Each tick's head check, and the sweep's page that follows it.
        await f.waitFor(`probe ${tick + 1} answered and closed`, () => connection.closes.length === OPENING_CLOSES + 2 * (tick + 1));
      }

      expect(f.relay.connections).toHaveLength(1);
      const probes = connection.requests.slice(OPENING_REQUESTS);
      expect(probes).toHaveLength(12);
      // The subscription's own three filters (mentions, the owner's, its own posts), from the probe's
      // floor: the window its first backlog's durable answers left, here nothing at all; its own posts
      // no further back than their window. One page each, bounded by the page limit.
      expect(probes[0]!.filters).toEqual([
        { kinds: [9], "#p": [f.cto.pubkey], "#h": [ROOM], since: 0, limit: LIVENESS_PROBE_PAGE_LIMIT },
        { kinds: [9], authors: [f.owner.pubkey], "#h": [ROOM], since: 0, limit: LIVENESS_PROBE_PAGE_LIMIT },
        { kinds: [9], authors: [f.cto.pubkey], "#h": [ROOM], since: expect.any(Number), limit: LIVENESS_PROBE_PAGE_LIMIT },
        { kinds: [BUZZ_ANSWER_MARKER_KIND], "#d": [ROOM], limit: 1 },
      ]);
      // Each probe is closed once the relay ends it; the subscription itself stays open.
      expect(connection.closes.slice(OPENING_CLOSES)).toEqual(probes.map((probe) => probe.id));
      expect([...connection.subscriptions.keys()]).toEqual([connection.requests[0]!.id]);
      expect(f.stalls).toEqual([]);
      expect(f.subscriber.counters().rejections).toEqual({});
      expect(f.liveness()).toMatchObject({ staleIdentities: 0, identities: [{ state: "LIVE", stalls: 0 }] });
    } finally {
      await f.close();
    }
  });

  it("is STALE in health and doctor while reconnecting cannot restore it, and not once the relay answers", async () => {
    const f = await start();
    const d = await startDoctor(f);
    try {
      expect(await d.staleFindings()).toEqual([]);

      // The relay answers nothing on this connection, nor on any it accepts from now on.
      f.relay.connections[0]!.silent = true;
      f.relay.silentForNewConnections = true;
      for (let tick = 0; tick < 3; tick += 1) await f.tick();
      f.fireTimers();
      await f.settle();
      for (let tick = 0; tick < 2; tick += 1) await f.tick();

      // Unanswered for 150 seconds, past the 90-second bound, with a replacement that answers nothing.
      expect(await d.staleFindings()).toEqual([
        expect.objectContaining({
          code: STALE,
          severity: "ERROR",
          observedEvidence: expect.objectContaining({
            boundSeconds: 90,
            staleIdentities: [expect.objectContaining({ identity: "identities[0]", roleKey: ROLE_KEY, unansweredForSeconds: 150, stalls: 1 })],
          }),
        }),
      ]);
      expect(d.healthLiveness()).toMatchObject({ staleIdentities: 1, identities: [{ state: "STALE", stalls: 1 }] });
      // The first connection was replaced; its replacement is the one nothing answers.
      expect(f.relay.connections).toHaveLength(2);

      // The relay answers again. The silent replacement is itself replaced, and the finding clears.
      f.relay.silentForNewConnections = false;
      await f.tick();
      f.fireTimers();
      await f.waitFor("an answered third connection", () => f.relay.connections[2]?.requests.length === OPENING_REQUESTS);
      // Answered is not yet delivering: the outage ends when a probe on it comes back clean.
      expect(d.healthLiveness()).toMatchObject({ staleIdentities: 1, identities: [{ state: "STALE", stalls: 2 }] });
      await f.tick();
      await f.waitFor("a clean probe on the third connection", () => f.relay.connections[2]!.closes.length === OPENING_CLOSES + 2);
      expect(await d.staleFindings()).toEqual([]);
      expect(d.healthLiveness()).toMatchObject({ staleIdentities: 0, identities: [{ state: "LIVE", stalls: 2 }] });
      // One outage, one report, however many connections it took.
      expect(f.stalls).toHaveLength(1);
    } finally {
      await d.stop();
      await f.close();
    }
  });

  it("is told apart from a CTO excluded for want of a live session, and from one that is delivering", async () => {
    // As the live daemon after its restart: PARTIAL, one identity excluded by design.
    const DELIVERING = 0;
    const STALLED = 1;
    const ctos: readonly CtoSpec[] = [
      { project: "delivering-project", room: "room-delivering", live: true },
      { project: "stalled-project", room: "room-stalled", live: true },
      { project: "paused-project", room: "room-paused", live: false },
    ];
    const deliveringRole = roleKeyFor(Role.PRIMARY_CTO, { projectId: ctos[DELIVERING]!.project });
    const stalledRole = roleKeyFor(Role.PRIMARY_CTO, { projectId: ctos[STALLED]!.project });
    const f = await start(ctos);
    const d = await startDoctor(f);
    try {
      expect(f.subscriber.admission()).toMatchObject({
        continuity: "PARTIAL",
        admittedIdentities: 2,
        identities: [{ state: "ADMITTED" }, { state: "ADMITTED" }, { state: "EXCLUDED", reason: "NO_LIVE_SESSION" }],
      });

      // Only the stalled identity's relay end goes quiet, and so does every connection it opens.
      f.connectionsOf(STALLED)[0]!.silent = true;
      f.relay.silentForNewConnections = true;
      for (let tick = 0; tick < 3; tick += 1) await f.tick();
      f.fireTimers();
      await f.settle();
      for (let tick = 0; tick < 2; tick += 1) await f.tick();

      // The delivering identity still delivers, on the connection it has had all along.
      f.h.clock.advance(1_000);
      const delivered = f.mention("배달되는 답장", DELIVERING);
      f.relay.publish(delivered);
      await f.waitFor("the delivering identity's mention admitted", () => f.inboundFor(delivered.id, deliveringRole).length === 1);
      expect(f.connectionsOf(DELIVERING)).toHaveLength(1);
      expect(f.wakes).toEqual([delivered.id]);

      // Health: three states, each with what it means.
      expect(d.healthLiveness()).toMatchObject({
        staleIdentities: 1,
        identities: [
          { identity: "identities[0]", state: "LIVE", roleKey: deliveringRole, exclusionReason: null, stalls: 0 },
          { identity: "identities[1]", state: "STALE", roleKey: stalledRole, exclusionReason: null, stalls: 1 },
          { identity: "identities[2]", state: "EXCLUDED", exclusionReason: "NO_LIVE_SESSION", unansweredForSeconds: null, stalls: 0 },
        ],
      });
      // Doctor: the stalled identity alone is the fault, beside the live one and the excluded one.
      expect(await d.staleFindings()).toEqual([
        expect.objectContaining({
          code: STALE,
          observedEvidence: expect.objectContaining({
            staleIdentities: [expect.objectContaining({ identity: "identities[1]", roleKey: stalledRole })],
            liveIdentities: 1,
            excludedIdentities: [{ identity: "identities[2]", reason: "NO_LIVE_SESSION" }],
          }),
        }),
      ]);
    } finally {
      await d.stop();
      await f.close();
    }
  });
});

/**
 * The review of the liveness probe above (#1283, lane-n-fs). Each row is a way the probe could still
 * leave a mention undelivered while health said LIVE, or leave an outage with nobody told.
 */
describe("a stalled Buzz subscription's recovery, under the probe's review (#1283)", () => {
  it("asks again from a skipped mention even after a newer one was delivered", async () => {
    const f = await start();
    try {
      // The live push skips A; B, signed later, arrives and is admitted, so the window moves to B.
      const skipped = f.mention("건너뛴 답장");
      f.relay.publish(skipped, { push: false });
      f.h.clock.advance(5_000);
      const newer = f.mention("나중 답장");
      f.relay.publish(newer);
      await f.waitFor("the newer mention admitted", () => f.inboundFor(newer.id).length === 1);
      expect(f.inboundFor(skipped.id)).toHaveLength(0);

      // The probe finds A stored and never delivered; the replacement must ask from A, not from B.
      await f.tick();
      await f.waitFor("the probe finding the skipped mention", () => f.stalls.length === 1);
      f.fireTimers();
      await f.waitFor("the skipped mention admitted", () => f.inboundFor(skipped.id).length === 1);

      expect(f.stalls).toEqual([expect.objectContaining({ cause: "MISSED_EVENTS" })]);
      expect(f.relay.connections).toHaveLength(2);
      expect(f.relay.connections[1]!.requests[0]!.filters[0]).toMatchObject({ since: skipped.created_at });
      // Each admitted once: B came back with the wider window and the seam refused it.
      expect(f.inboundFor(skipped.id)).toHaveLength(1);
      expect(f.inboundFor(newer.id)).toHaveLength(1);
      expect(f.ownerMessages()).toBe(2);
      expect(f.wakes).toEqual([newer.id, skipped.id]);
      expect(f.subscriber.counters().rejections["admission-already-durable"]).toBe(1);

      await f.tick();
      await f.waitFor("a clean probe on the replacement", () => f.relay.connections[1]!.closes.length === OPENING_CLOSES + 2);
      expect(f.liveness()?.identities[0]).toMatchObject({ state: "LIVE", stalls: 1, outageSinceSeconds: null });
    } finally {
      await f.close();
    }
  });

  it("does not count a probe the relay refuses as an answer", async () => {
    const f = await start();
    try {
      // One subscription per connection once it has opened, on this one and its replacement: each probe is refused.
      f.relay.maxSubscriptionsPerConnection = 1;
      f.relay.connections[0]!.noLivePush = true;
      f.h.clock.advance(2_000);
      const missed = f.mention("거절된 프로브");
      f.relay.publish(missed);
      await f.settle();
      expect(f.inboundFor(missed.id)).toHaveLength(0);

      // Within the bound's three ticks the refused connection is a stall like an unanswered one.
      for (let tick = 0; tick < 3; tick += 1) await f.tick();
      expect(f.stalls).toEqual([expect.objectContaining({ cause: "UNANSWERED", probe: null })]);
      expect(f.liveness()?.identities[0]).toMatchObject({ state: "STALE", stalls: 1 });
      // A probe each tick until the bound, each refused, and none taken as an answer.
      expect(f.relay.connections[0]!.refused).toHaveLength(2);
      expect(f.refusals).toEqual([0, 1].map(() => ({ identity: "identities[0]", kind: "HEAD", ageSeconds: 0, reason: "restricted: too many subscriptions" })));

      // The replacement asks from the preserved window, so the mention is delivered; but no probe
      // has been answered, so the identity is still not LIVE.
      f.relay.maxSubscriptionsPerConnection = null;
      f.fireTimers();
      await f.waitFor("the missed mention admitted", () => f.inboundFor(missed.id).length === 1);
      expect(f.liveness()?.identities[0]).toMatchObject({ state: "STALE", stalls: 1 });

      // Still refused on the replacement: replaced again within the bound, still one report.
      f.relay.maxSubscriptionsPerConnection = 1;
      for (let tick = 0; tick < 3; tick += 1) await f.tick();
      expect(f.relay.connections[1]!.refused).toHaveLength(2);
      expect(f.liveness()?.identities[0]).toMatchObject({ state: "STALE", stalls: 2 });
      expect(f.stalls).toHaveLength(1);
      expect(f.relay.connections).toHaveLength(2);
      f.relay.maxSubscriptionsPerConnection = null;
      f.fireTimers();
      await f.waitFor("a third connection", () => f.relay.connections[2]?.requests.length === OPENING_REQUESTS);
      expect(f.inboundFor(missed.id)).toHaveLength(1);
      expect(f.wakes).toEqual([missed.id]);
    } finally {
      await f.close();
    }
  });

  it("finds a mention published long after it was signed", async () => {
    const f = await start();
    try {
      const late = f.mention("늦게 게시된 답장");
      // Three healthy ticks: every probe comes back clean and the window moves past `late`'s second.
      const connection = f.relay.connections[0]!;
      for (let tick = 0; tick < 3; tick += 1) {
        await f.tick();
        // Its head check and its sweep's page.
        await f.waitFor(`probe ${tick + 1} answered and closed`, () => connection.closes.length === OPENING_CLOSES + 2 * (tick + 1));
      }
      expect(f.stalls).toEqual([]);

      // Then it reaches the relay, while the live push has stopped.
      connection.noLivePush = true;
      f.relay.publish(late);
      await f.settle();
      expect(f.inboundFor(late.id)).toHaveLength(0);

      // The next tick's probe still reaches back to it.
      await f.tick();
      await f.waitFor("the probe finding the late mention", () => f.stalls.length === 1);
      f.fireTimers();
      await f.waitFor("the late mention admitted", () => f.inboundFor(late.id).length === 1);
      expect(f.stalls).toEqual([expect.objectContaining({ cause: "MISSED_EVENTS" })]);
      expect(f.inboundFor(late.id)).toHaveLength(1);
      expect(f.wakes).toEqual([late.id]);
    } finally {
      await f.close();
    }
  });

  it("tells the CEO once per outage, as a CRITICAL_SYSTEM_FAILURE notice that names no run", async () => {
    const f = await start(ONE_CTO, { ceo: true });
    try {
      await f.tick();
      expect(f.ceoNotices()).toEqual([]);

      // An outage that two replacements do not cure: one notice.
      f.relay.connections[0]!.silent = true;
      f.relay.silentForNewConnections = true;
      for (let round = 0; round < 2; round += 1) {
        for (let tick = 0; tick < 3; tick += 1) await f.tick();
        f.fireTimers();
        await f.settle();
      }
      expect(f.liveness()?.identities[0]).toMatchObject({ state: "STALE", stalls: 2 });
      expect(f.stalls).toHaveLength(1);
      const first = {
        runId: null,
        payload: expect.objectContaining({
          notification: "CRITICAL_SYSTEM_FAILURE",
          runId: null,
          code: STALE,
          identity: "identities[0]",
          roleKey: ROLE_KEY,
          cause: "UNANSWERED",
          boundSeconds: 90,
          outageSinceSeconds: f.stalls[0]!.outageSinceSeconds,
        }),
      };
      expect(f.ceoNotices()).toEqual([first]);
      // Recorded with no run and its evidence kept, the explanation left to the notice itself.
      const audit = f.h.cp.db.all<{ run_id: string | null; reason_code: string | null; evidence_json: string }>(
        `SELECT run_id, reason_code, evidence_json FROM audit_events WHERE kind = 'CEO_NOTIFICATION'`,
      );
      expect(audit).toHaveLength(1);
      expect(audit[0]!.run_id).toBeNull();
      expect(audit[0]!.reason_code).toBeNull();
      const evidence = JSON.parse(audit[0]!.evidence_json) as Record<string, unknown>;
      expect(evidence).toMatchObject({ notification: "CRITICAL_SYSTEM_FAILURE", code: STALE, identity: "identities[0]" });
      expect(evidence).not.toHaveProperty("whyItMatters");

      // The relay answers again: replaced once more, a probe comes back clean, the outage is over.
      f.relay.silentForNewConnections = false;
      for (let tick = 0; tick < 3; tick += 1) await f.tick();
      f.fireTimers();
      await f.waitFor("an answered fourth connection", () => f.relay.connections[3]?.requests.length === OPENING_REQUESTS);
      await f.tick();
      await f.waitFor("a clean probe on it", () => f.relay.connections[3]!.closes.length === OPENING_CLOSES + 2);
      expect(f.liveness()?.identities[0]).toMatchObject({ state: "LIVE", stalls: 3, outageSinceSeconds: null });
      expect(f.ceoNotices()).toEqual([first]);

      // A second outage is a second notice.
      f.relay.connections[3]!.silent = true;
      for (let tick = 0; tick < 3; tick += 1) await f.tick();
      expect(f.stalls).toHaveLength(2);
      expect(f.stalls[1]!.outageSinceSeconds).toBeGreaterThan(f.stalls[0]!.outageSinceSeconds);
      expect(f.ceoNotices()).toEqual([
        first,
        { runId: null, payload: expect.objectContaining({ notification: "CRITICAL_SYSTEM_FAILURE", outageSinceSeconds: f.stalls[1]!.outageSinceSeconds }) },
      ]);
    } finally {
      await f.close();
    }
  });
});

describe("one probe the relay refuses or leaves unanswered is asked again, within the same bound", () => {
  it("a probe refused once and answered at the next tick is no stall, and why it was refused is reported", async () => {
    const f = await start();
    try {
      const connection = f.relay.connections[0]!;
      // The relay's subscription limit refuses the first probe, and only it.
      f.relay.maxSubscriptionsPerConnection = 1;
      await f.tick();
      expect(connection.refused).toHaveLength(1);
      expect(f.refusals).toEqual([{ identity: "identities[0]", kind: "HEAD", ageSeconds: 0, reason: "restricted: too many subscriptions" }]);
      f.relay.maxSubscriptionsPerConnection = null;

      await f.tick();
      await f.waitFor("the next tick's head check and sweep page answered", () => connection.closes.length === OPENING_CLOSES + 2);
      for (let tick = 0; tick < 3; tick += 1) await f.tick();
      expect(f.stalls).toEqual([]);
      expect(f.relay.connections).toHaveLength(1);
      expect(f.liveness()?.identities[0]).toMatchObject({ state: "LIVE", stalls: 0 });
    } finally {
      await f.close();
    }
  });

  it("a probe left unanswered for a tick is asked again, and the next tick's answer is no stall", async () => {
    const f = await start();
    try {
      const connection = f.relay.connections[0]!;
      connection.withholdEose = 1;
      await f.tick();
      expect(connection.withheld).toHaveLength(1);
      await f.tick();
      await f.waitFor("the probe asked in its place answered", () => connection.closes.length === OPENING_CLOSES + 3);
      // The unanswered probe is closed once its page is answered.
      expect(connection.closes).toContain(connection.withheld[0]);
      for (let tick = 0; tick < 3; tick += 1) await f.tick();
      expect(f.stalls).toEqual([]);
      expect(f.relay.connections).toHaveLength(1);
      expect(f.liveness()?.identities[0]).toMatchObject({ state: "LIVE", stalls: 0 });
    } finally {
      await f.close();
    }
  });

  it("a relay that answers no probe is still found at the bound, having been asked on every tick", async () => {
    const f = await start();
    try {
      const connection = f.relay.connections[0]!;
      connection.withholdEose = 99;
      await f.tick();
      await f.tick();
      expect(f.stalls).toEqual([]);
      await f.tick();
      expect(f.stalls).toEqual([expect.objectContaining({
        // The one frame is the probe's answer marker, sent before the withheld EOSE.
        cause: "UNANSWERED", quietSeconds: 90, probe: { kind: "HEAD", ageSeconds: 30, framesSince: 1 },
      })]);
      // The opening requests, then one probe a tick until the bound.
      expect(connection.requests).toHaveLength(OPENING_REQUESTS + 2);
      expect(f.relay.connections).toHaveLength(1);
      f.fireTimers();
      await f.waitFor("a replacement connection", () => f.relay.connections[1]?.requests.length === OPENING_REQUESTS);
    } finally {
      await f.close();
    }
  });

  it("a retired probe's late EOSE answers its page, closes the probe asked in its place, and moves the bound", async () => {
    const f = await start();
    try {
      const connection = f.relay.connections[0]!;
      // The relay answers no probe on time from here on; it ends only the first, late.
      connection.withholdEose = 99;
      await f.tick();
      await f.tick();
      const [first, second] = connection.withheld;
      connection.release(first!);
      await f.waitFor("the probe asked in its place closed", () => connection.closes.includes(second!));
      expect(connection.closes).toEqual(expect.arrayContaining([first, second]));
      // Its head check came back clean, so the sweep's page was sent.
      expect(connection.requests).toHaveLength(OPENING_REQUESTS + 3);
      // The bound now counts from that answer: two more ticks without one are not a stall.
      await f.tick();
      await f.tick();
      expect(f.stalls).toEqual([]);
      // The second probe's own EOSE, after it was closed with its page answered, answers nothing.
      connection.release(second!);
      await f.settle();
      // So the third tick without an answer is the stall.
      await f.tick();
      expect(f.stalls).toEqual([expect.objectContaining({ cause: "UNANSWERED", quietSeconds: 90 })]);
    } finally {
      await f.close();
    }
  });

  it("a relay that pushes events but never ends a probe is not left holding one more open probe every tick", async () => {
    const f = await start();
    try {
      const connection = f.relay.connections[0]!;
      connection.withholdEose = 99;
      for (let tick = 0; tick < 8; tick += 1) {
        await f.tick();
        // The live push keeps answering, so the connection is never stalled.
        const pushed = f.mention(`살아있는 연결 ${tick}`);
        f.relay.publish(pushed);
        await f.waitFor(`mention ${tick} admitted`, () => f.inboundFor(pushed.id).length === 1);
      }
      // Never stalled, and told once that no stored query is being answered.
      expect(f.liveness()?.identities[0]).toMatchObject({ state: "LIVE", stalls: 0 });
      expect(f.stalls).toEqual([expect.objectContaining({ cause: "HISTORY_FAILING" })]);
      expect(connection.requests).toHaveLength(OPENING_REQUESTS + 8);
      // Each retired probe is closed once it is older than the bound: the subscription and at most three probes stay open.
      expect(connection.closes.slice(OPENING_CLOSES)).toEqual(connection.requests.slice(OPENING_REQUESTS, OPENING_REQUESTS + 5).map((request) => request.id));
      expect(connection.subscriptions.size).toBe(4);
    } finally {
      await f.close();
    }
  });

  it("finds a mention missed while the probe that saw it first was retired unanswered", async () => {
    const f = await start();
    try {
      const connection = f.relay.connections[0]!;
      connection.noLivePush = true;
      f.h.clock.advance(2_000);
      const missed = f.mention("늦은 프로브가 본 답장");
      f.relay.publish(missed);
      await f.settle();
      expect(f.inboundFor(missed.id)).toHaveLength(0);

      // The first probe gets the stored mention but no EOSE; the one asked in its place gets both.
      connection.withholdEose = 1;
      await f.tick();
      expect(f.stalls).toEqual([]);
      await f.tick();
      await f.waitFor("the probe asked again finding the missed mention", () => f.stalls.length === 1);
      expect(f.stalls).toEqual([expect.objectContaining({ cause: "MISSED_EVENTS" })]);
      // Found when the head check asked again ended, before any sweep page was sent to find it.
      expect(connection.requests).toHaveLength(OPENING_REQUESTS + 2);
      f.fireTimers();
      await f.waitFor("the missed mention admitted", () => f.inboundFor(missed.id).length === 1);
      expect(f.wakes).toEqual([missed.id]);
    } finally {
      await f.close();
    }
  });
});

describe("stored queries that keep failing while live mentions still arrive", () => {
  it("are one warning of their own per episode, never a stall, and it clears once a query is answered", async () => {
    const f = await start(ONE_CTO, { ceo: true });
    const doctor = await startDoctor(f);
    try {
      /** One health tick, then a live mention that arrives. */
      const tickWithMention = async (text: string): Promise<void> => {
        await f.tick();
        const pushed = f.mention(text);
        f.relay.publish(pushed);
        await f.waitFor(`${text} admitted`, () => f.inboundFor(pushed.id).length === 1);
      };
      // Failures shorter than the bound are logged and nothing more.
      f.relay.failQueries = 4;
      for (let tick = 0; tick < 6; tick += 1) await tickWithMention(`transient ${tick}`);
      expect(f.refusals).toHaveLength(4);
      expect(f.stalls).toEqual([]);

      f.relay.failQueries = 1_000;
      for (let tick = 0; tick < 8; tick += 1) await tickWithMention(`failing ${tick}`);
      expect(f.stalls).toEqual([
        expect.objectContaining({ identity: "identities[0]", roleKey: ROLE_KEY, cause: "HISTORY_FAILING", quietSeconds: 180, boundSeconds: 180 }),
      ]);
      const since = f.stalls[0]!.outageSinceSeconds;
      expect(f.liveness()).toMatchObject({ staleIdentities: 0, identities: [{ state: "LIVE", stalls: 0, historyFailingSinceSeconds: since }] });
      expect(f.relay.connections).toHaveLength(1);
      const notice = (at: number) => ({
        runId: null,
        payload: expect.objectContaining({ code: HISTORY_FAILING, identity: "identities[0]", roleKey: ROLE_KEY, outageSinceSeconds: at }),
      });
      const notices = () => f.ceoNotices().filter((one) => one.payload["code"] === HISTORY_FAILING || one.payload["code"] === STALE);
      expect(notices()).toEqual([notice(since)]);
      expect(await doctor.staleFindings(HISTORY_FAILING)).toEqual([expect.objectContaining({
        severity: "WARN",
        observedEvidence: expect.objectContaining({ failingIdentities: [expect.objectContaining({ roleKey: ROLE_KEY, historyFailingSinceSeconds: since })] }),
      })]);
      expect(await doctor.staleFindings()).toEqual([]);

      f.relay.failQueries = 0;
      await f.tick();
      expect(f.liveness()?.identities[0]).toMatchObject({ state: "LIVE", historyFailingSinceSeconds: null });
      expect(await doctor.staleFindings(HISTORY_FAILING)).toEqual([]);

      f.relay.failQueries = 1_000;
      for (let tick = 0; tick < 6; tick += 1) await tickWithMention(`failing again ${tick}`);
      expect(f.stalls).toHaveLength(2);
      expect(notices()).toEqual([notice(since), notice(f.stalls[1]!.outageSinceSeconds)]);
    } finally {
      await doctor.stop();
      await f.close();
    }
  });
});
