import { afterAll, describe, expect, it } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

import {
  ANSWERABLE_RETENTION_SECONDS,
  BuzzChannelRelay,
  IN_BAND_POLL_MS,
  type ChannelNotification,
  type ChannelScheduler,
  type ChannelState,
  type ChannelStateStore,
} from "../../src/buzz/buzz-channel.ts";
import { ceoRecordReader } from "../../src/buzz/buzz-channel-daemon-reads.ts";
import { readCeoRecord } from "../../src/session/ceo-buzz-identity.ts";
import type { BuzzRelaySocketFactory, BuzzRelaySocketHandlers } from "../../src/buzz/buzz-mention-subscriber.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import Database from "better-sqlite3";
import { join } from "node:path";
import { cleanupTempDirs, makeCore, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * "Who is the CEO" (the newest CEO assignment's Buzz identity) and "may this message be delivered now" (that
 * assignment's standing) are decided separately, from the one record. A CEO event is delivered while the CEO is bound,
 * refused when a decision ended the binding, and held, not dropped, while only its runtime is lost (2026-11-30).
 */

const ROOM = "11111111-1111-4111-8111-111111111111";
const LOST = "dead canonical binding recovery: session s process 1 is gone";
/** What the dead-binding recovery records beside the revoke; the reason text alone is not that record. */
const recordRecovery = (core: Core) => {
  const a = core.db.get<{ assignment_id: string; binding_generation: number }>("SELECT assignment_id, binding_generation FROM assignments WHERE role_key = 'CEO' ORDER BY binding_generation DESC LIMIT 1");
  core.audit.record({ kind: "DEAD_BINDING_RECOVERED", reasonCode: ReasonCode.OK, roleKey: ceoRole, evidence: { assignmentId: a!.assignment_id, releasedGeneration: a!.binding_generation } });
};
const lose = (core: Core) => { revoke(core, LOST); recordRecovery(core); };
const cto = generateSecretKey();
const ctoPub = getPublicKey(cto);
const ceoKey = generateSecretKey();
const ceoPub = getPublicKey(ceoKey);
const mention = (key: Uint8Array, content: string, at = 1_000) =>
  finalizeEvent({ kind: 9, created_at: at, tags: [["h", ROOM], ["p", ctoPub]], content }, key);

type Core = ReturnType<typeof makeCore>;
const ceoRole = roleKeyFor(Role.CEO);

const newSession = (core: Core, identity: string | null) => {
  // A key is held by one live session at a time: the session it replaces is gone.
  if (identity !== null) {
    for (const old of core.db.all<{ session_id: string }>("SELECT session_id FROM sessions WHERE buzz_actor_id = ? AND lifecycle IN ('READY','DRAINING')", [identity])) {
      core.sessions.transition(old.session_id, SessionLifecycle.STOPPED, "replaced");
    }
  }
  const s = core.sessions.create({ provider: "scripted", model: "ceo" });
  core.sessions.transition(s.sessionId, SessionLifecycle.READY, "test");
  if (identity !== null) {
    const bound = core.sessions.bindBuzzActor({ sessionId: s.sessionId, sessionSecret: s.sessionSecret!, buzzActorId: identity }, { isAllowedActor: () => true });
    if (!bound.allowed) throw new Error(bound.message);
  }
  return s;
};
const bindCeo = (core: Core, identity: string | null) => {
  const s = newSession(core, identity);
  expect(core.bindings.bind({ roleKey: ceoRole, role: Role.CEO, sessionId: s.sessionId }).allowed).toBe(true);
  return s;
};
const revoke = (core: Core, reason: string) => expect(core.bindings.revoke(ceoRole, reason).allowed).toBe(true);

/** What `ceoRecordReader` answers while the daemon's database cannot be read: no identity, and not a decision. */
const UNREADABLE = { identity: null, standing: "runtime-lost" as const, generation: 0, sameIdentitySince: 0 };

const harness = (core: Core, store?: ChannelStateStore, backlog?: () => { eventId: string; event: ReturnType<typeof mention> }[], failWrites = { n: 0 }, ceoRead = { down: false }) => {
  let ms = 2_000_000_000;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let next = 1;
  const scheduler: ChannelScheduler & { advance(by: number): void } = {
    setTimeout: (fn, delay) => { timers.set(next, { at: ms + delay, fn }); return next++; },
    clearTimeout: (h) => void timers.delete(h as number),
    nowSeconds: () => Math.floor(ms / 1000),
    advance(by) {
      const target = ms + by;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        ms = Math.max(ms, due[1].at);
        due[1].fn();
      }
      ms = target;
    },
  };
  let handlers!: BuzzRelaySocketHandlers;
  const sent: unknown[][] = [];
  const openSocket: BuzzRelaySocketFactory = (_u, h) => { handlers = h; return { send: (f) => void sent.push(JSON.parse(f) as unknown[]), close: () => undefined }; };
  const notifications: ChannelNotification[] = [];
  const diagnostics: string[] = [];
  const relay = new BuzzChannelRelay({
    relayUrl: "wss://relay.example.test", projectId: "demo", secretKey: cto, rooms: [ROOM],
    ceoRecord: () => (ceoRead.down ? UNREADABLE : readCeoRecord(core.db)), ownerPubkeys: [],
    pendingInBand: () => [],
    ...(backlog ? { backlog } : {}),
    onNotification: async (n) => {
      if (failWrites.n > 0) { failWrites.n -= 1; throw new Error("transport closed"); }
      notifications.push(n);
    },
    onDiagnostic: (l) => void diagnostics.push(l),
    openSocket, scheduler, ...(store ? { store } : {}),
  });
  const connect = async () => {
    relay.start();
    handlers.onFrame(JSON.stringify(["AUTH", "c"]));
    await relay.settled();
    const auth = sent.filter((f) => f[0] === "AUTH").at(-1) as [string, { id: string }];
    handlers.onFrame(JSON.stringify(["OK", auth[1].id, true, ""]));
    await relay.settled();
    relay.startInBandNotices();
    await relay.settled();
  };
  const hear = async (event: unknown) => {
    handlers.onFrame(JSON.stringify(["EVENT", "acp-channel-" + ctoPub.slice(0, 12), event]));
    await relay.settled();
  };
  const poll = async () => { scheduler.advance(IN_BAND_POLL_MS); await relay.settled(); };
  return { relay, notifications, diagnostics, connect, hear, poll, scheduler, sent };
};

describe("a CEO event is delivered by the CEO's standing, from the one record", () => {
  it("delivers while the CEO binding is active", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    const h = harness(core);
    expect(h.relay.classify(mention(ceoKey, "hi"))).toMatchObject({ deliver: true, role: "ceo" });
  });

  it("refuses the old key after an operator revoke: the row still existing is not a binding", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    revoke(core, "operator stopped the CEO");
    const h = harness(core);
    expect(h.relay.classify(mention(ceoKey, "hi"))).toEqual({ deliver: false, reason: "ceo-revoked" });
  });

  it("after a key rotation the old key is refused and the new key is delivered", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    revoke(core, "CEO rotated to a new key");
    const newKey = generateSecretKey();
    bindCeo(core, getPublicKey(newKey));
    const h = harness(core);
    expect(h.relay.classify(mention(ceoKey, "old"))).toEqual({ deliver: false, reason: "unbound-actor" });
    expect(h.relay.classify(mention(newKey, "new"))).toMatchObject({ deliver: true, role: "ceo" });
  });

  it("refuses a key that was never the CEO", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    lose(core);
    const h = harness(core);
    expect(h.relay.classify(mention(generateSecretKey(), "x"))).toEqual({ deliver: false, reason: "unbound-actor" });
  });
});

const run = async (core: Core, store: ChannelStateStore | undefined, backlog?: () => { eventId: string; event: ReturnType<typeof mention> }[], failWrites?: { n: number }) => {
  const h = harness(core, store, backlog, failWrites);
  await h.connect();
  return h;
};

describe("a CEO event while only the runtime is lost is held, not delivered and not dropped", () => {
  it("holds it, then delivers it exactly once when the same identity is bound again", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    lose(core);
    const h = await run(core, undefined);
    const event = mention(ceoKey, "while unbound");
    await h.hear(event);
    expect(h.notifications).toEqual([]);
    expect(h.diagnostics.join("\n")).toContain("ceo-held");
    await h.poll();
    expect(h.notifications).toEqual([]);

    bindCeo(core, ceoPub); // the same incumbent, back, and its new session has recorded the same key
    await h.poll();
    expect(h.notifications.map((n) => n.content)).toEqual(["while unbound"]);
    await h.poll();
    await h.hear(event);
    expect(h.notifications).toHaveLength(1);
  });

  it("keeps it across a channel restart while it is held, and delivers it once after the re-bind", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    lose(core);
    let saved: ChannelState | null = null;
    const store: ChannelStateStore = { load: () => saved, save: (s) => void (saved = s) };
    const one = await run(core, store);
    await one.hear(mention(ceoKey, "survives restart"));
    one.relay.close();
    expect(saved).not.toBeNull();
    expect((saved as unknown as ChannelState).held).toHaveLength(1);

    bindCeo(core, ceoPub);
    const two = await run(core, store);
    await two.poll();
    expect(two.notifications.map((n) => n.content)).toEqual(["survives restart"]);
    two.relay.close();
    const three = await run(core, store);
    await three.poll();
    expect(three.notifications).toEqual([]);
  });

  it("discards it, and says so, when a different identity is bound", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    lose(core);
    const h = await run(core, undefined);
    await h.hear(mention(ceoKey, "for the old identity"));
    bindCeo(core, getPublicKey(generateSecretKey()));
    await h.poll();
    expect(h.notifications).toEqual([]);
    expect(h.diagnostics.join("\n")).toContain("discarding held event");
  });

  it("discards it when a decision ends the binding that came back", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    lose(core);
    const h = await run(core, undefined);
    await h.hear(mention(ceoKey, "held"));
    bindCeo(core, ceoPub);
    revoke(core, "operator stopped the CEO");
    await h.poll();
    expect(h.notifications).toEqual([]);
    expect(h.diagnostics.join("\n")).toContain("discarding held event");
  });

  it("does not treat an operator's revoke as a runtime loss because its reason starts with the recovery text", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    revoke(core, "dead canonical binding recovery: leave the CEO disabled until I approve");
    expect(readCeoRecord(core.db)?.standing).toBe("decision");
  });

  it("logs a queued event refused as unbound-actor, as the live path does", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    const event = mention(generateSecretKey(), "queued");
    const h = harness(core, undefined, () => [{ eventId: event.id, event }]);
    await h.connect();
    expect(h.diagnostics.join("\n")).toContain(`refused queued event ${event.id}`);
    expect(h.notifications).toEqual([]);
  });
});

describe("a held event is kept until the session has it, and never delivered twice or for another identity", () => {
  const memory = () => {
    let saved: ChannelState | null = null;
    const store: ChannelStateStore = { load: () => saved, save: (state) => void (saved = state) };
    return { store, saved: () => saved };
  };

  it("saves an event held from the backlog on a fresh channel, before any cursor exists", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    lose(core);
    const m = memory();
    const event = mention(ceoKey, "from the backlog");
    const one = await run(core, m.store, () => [{ eventId: event.id, event }]);
    expect(one.notifications).toEqual([]);
    one.relay.close();
    expect((m.saved() as ChannelState | null)?.held).toHaveLength(1);
    bindCeo(core, ceoPub);
    const two = await run(core, m.store);
    await two.poll();
    expect(two.notifications.map((n) => n.content)).toEqual(["from the backlog"]);
  });

  it("saves that a held message from the queue was released, so a restart before any relay event does not release it again", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    lose(core);
    const m = memory();
    const event = mention(ceoKey, "held from the queue, then released", 1_999_990);
    const one = await run(core, m.store, () => [{ eventId: event.id, event }]);
    bindCeo(core, ceoPub);
    await one.poll();
    expect(one.notifications.map((n) => n.content)).toEqual([event.content]);
    one.relay.close();
    const two = await run(core, m.store);
    await two.poll();
    expect(two.notifications).toEqual([]);
  });

  it("keeps a held event when the first notification write fails, and delivers it on the next poll", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    lose(core);
    const m = memory();
    const failing = { n: 1 };
    const h = await run(core, m.store, undefined, failing);
    await h.hear(mention(ceoKey, "needs a retry"));
    bindCeo(core, ceoPub);
    await h.poll();
    expect(h.notifications).toEqual([]);
    expect((m.saved() as ChannelState).held).toHaveLength(1);
    await h.poll();
    expect(h.notifications.map((n) => n.content)).toEqual(["needs a retry"]);
    expect((m.saved() as ChannelState).held ?? []).toHaveLength(0);
  });

  it("delivers a held event once when a restart replays it from the daemon's backlog as well", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    lose(core);
    const m = memory();
    const event = mention(ceoKey, "both ways");
    const one = await run(core, m.store);
    await one.hear(event);
    // Later traffic moves the cursor on, so the held event is old enough for its dedup entry to be pruned on replay.
    await one.hear(mention(generateSecretKey(), "later traffic", 1_999_000));
    one.relay.close();
    bindCeo(core, ceoPub);
    const two = await run(core, m.store, () => [{ eventId: event.id, event }]);
    await two.poll();
    await two.poll();
    expect(two.notifications.map((n) => n.content)).toEqual(["both ways"]);
  });

  it("does not let a later read of the queue bring back a held event it discarded, when A comes back in the same channel (A, B, A)", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    lose(core);
    const event = mention(ceoKey, "for A only");
    const rows: { eventId: string; event: typeof event }[] = [];
    const h = await run(core, undefined, () => rows);
    await h.hear(event);
    // The daemon admitted it too, and it stays queued: the channel never handed it over.
    rows.push({ eventId: event.id, event });
    bindCeo(core, getPublicKey(generateSecretKey()));
    await h.poll();
    expect(h.diagnostics.join("\n")).toContain("discarding held event");
    revoke(core, "CEO rotated back");
    bindCeo(core, ceoPub);
    await h.poll();
    await h.poll();
    expect(h.notifications).toEqual([]);
  });

  it("does not deliver A's held event when B was bound while the channel was stopped and A came back (A, B, A)", async () => {
    const core = makeCore();
    const first = bindCeo(core, ceoPub);
    lose(core);
    expect(core.sessions.transition(first.sessionId, SessionLifecycle.STOPPED, "gone").allowed).toBe(true);
    const m = memory();
    const one = await run(core, m.store);
    await one.hear(mention(ceoKey, "for A only"));
    one.relay.close();
    const second = bindCeo(core, getPublicKey(generateSecretKey()));
    revoke(core, "CEO rotated back");
    expect(core.sessions.transition(second.sessionId, SessionLifecycle.STOPPED, "rotated").allowed).toBe(true);
    bindCeo(core, ceoPub);
    const two = await run(core, m.store);
    await two.poll();
    expect(two.notifications).toEqual([]);
    expect(two.diagnostics.join("\n")).toContain("discarding held event");
  });

  it("for a held event the relay delivered, reading the queue on every poll and reconnect changes neither the subscription nor what is delivered, A, B, A and a replay included", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    lose(core);
    const event = mention(ceoKey, "for A only");
    const rows: { eventId: string; event: typeof event }[] = [];
    const reads = await run(core, undefined, () => rows);
    const never = await run(core, undefined);
    const both = async (step: (h: typeof reads) => Promise<void>) => { await step(reads); await step(never); };
    await both((h) => h.hear(event));
    // The daemon queued it too, and it stays PENDING: the channel never handed it over.
    rows.push({ eventId: event.id, event });
    bindCeo(core, getPublicKey(generateSecretKey()));
    await both((h) => h.poll());
    revoke(core, "CEO rotated back");
    bindCeo(core, ceoPub);
    await both((h) => h.poll());
    await both((h) => h.poll());
    // A reconnect: the channel that reads the queue reads it again before it subscribes.
    await both((h) => h.connect());
    expect(reads.notifications).toEqual([]);
    const subscriptions = (h: typeof reads) => h.sent.filter((f) => f[0] === "REQ");
    expect(subscriptions(reads)).toEqual(subscriptions(never));
    // The relay's replay of it is settled by the discard, with or without the queue's reads.
    await both((h) => h.hear(event));
    expect(reads.notifications).toEqual([]);
    expect(never.notifications).toEqual([]);
  });

  it("does not deliver from its first read of the queue a held event the poll discarded before the relay accepted the channel", async () => {
    const core = makeCore();
    const first = bindCeo(core, ceoPub);
    lose(core);
    expect(core.sessions.transition(first.sessionId, SessionLifecycle.STOPPED, "gone").allowed).toBe(true);
    const m = memory();
    const event = mention(ceoKey, "for A only");
    const one = await run(core, m.store);
    await one.hear(event);
    one.relay.close();
    const second = bindCeo(core, getPublicKey(generateSecretKey()));
    revoke(core, "CEO rotated back");
    expect(core.sessions.transition(second.sessionId, SessionLifecycle.STOPPED, "rotated").allowed).toBe(true);
    bindCeo(core, ceoPub);
    // The poll starts at the MCP initialize, which can come before the relay accepts the channel.
    const two = harness(core, m.store, () => [{ eventId: event.id, event }]);
    two.relay.startInBandNotices();
    await two.relay.settled();
    expect(two.diagnostics.join("\n")).toContain("discarding held event");
    await two.connect();
    expect(two.notifications).toEqual([]);
  });
});

describe("the relay's replay of an event never overrides the hold", () => {
  it("does not deliver a discarded event when A comes back and the relay replays it after a reconnect (A, B, A)", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    lose(core);
    const event = mention(ceoKey, "for A only");
    const h = await run(core, undefined);
    await h.hear(event);
    bindCeo(core, getPublicKey(generateSecretKey()));
    await h.poll();
    expect(h.diagnostics.join("\n")).toContain(`discarding held event ${event.id}`);
    revoke(core, "CEO rotated back");
    bindCeo(core, ceoPub);
    await h.poll();
    await h.connect();
    await h.hear(event);
    expect(h.notifications).toEqual([]);
  });

  it("does not deliver a discarded untagged reply whose thread root reached the CTO only through a later read of the queue", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    const root = mention(ceoKey, "root, queued after the channel started", 1_999_900);
    const reply = finalizeEvent({ kind: 9, created_at: 1_999_910, tags: [["h", ROOM], ["e", root.id, "", "reply"]], content: "untagged reply in that thread" }, ceoKey);
    const rows: { eventId: string; event: typeof root }[] = [];
    const h = await run(core, undefined, () => rows);
    rows.push({ eventId: root.id, event: root });
    await h.poll();
    expect(h.notifications.map((n) => n.content)).toEqual([root.content]);
    lose(core);
    // Untagged, it is for this CTO only because its root was delivered here.
    await h.hear(reply);
    expect(h.diagnostics.join("\n")).toContain(`holding event ${reply.id}`);
    bindCeo(core, getPublicKey(generateSecretKey()));
    await h.poll();
    expect(h.diagnostics.join("\n")).toContain(`discarding held event ${reply.id}`);
    revoke(core, "CEO rotated back");
    bindCeo(core, ceoPub);
    await h.poll();
    await h.connect();
    await h.hear(reply);
    expect(h.notifications.map((n) => n.content)).toEqual([root.content]);
  });

  it("leaves a held event to the hold when the relay replays it before the poll has decided it (A, B, A within one poll)", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    lose(core);
    const event = mention(ceoKey, "for A only");
    const h = await run(core, undefined);
    await h.hear(event);
    bindCeo(core, getPublicKey(generateSecretKey()));
    revoke(core, "CEO rotated back");
    bindCeo(core, ceoPub);
    await h.connect();
    await h.hear(event);
    expect(h.notifications).toEqual([]);
    await h.poll();
    expect(h.diagnostics.join("\n")).toContain(`discarding held event ${event.id}`);
    expect(h.notifications).toEqual([]);
  });
});

describe("a replacement that has not recorded its key yet is not the old key", () => {
  it("keeps A's held event held, and delivers no new A event, while an unidentified B is the active CEO", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    lose(core);
    const h = await run(core, undefined);
    await h.hear(mention(ceoKey, "held for A"));
    bindCeo(core, null);
    expect(readCeoRecord(core.db)).toMatchObject({ identityRecorded: false, standing: "runtime-lost" });
    await h.poll();
    expect(h.notifications).toEqual([]);
    await h.hear(mention(ceoKey, "a new A event"));
    expect(h.notifications).toEqual([]);
  });

  it("after a rotation to an unidentified B the old key is not delivered", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    revoke(core, "CEO rotated");
    bindCeo(core, null);
    const h = harness(core);
    expect(h.relay.classify(mention(ceoKey, "old key"))).toEqual({ deliver: false, reason: "ceo-held" });
  });

  it("does not deliver A's held event after A, then an unidentified B, then A again", async () => {
    const core = makeCore();
    const first = bindCeo(core, ceoPub);
    lose(core);
    expect(core.sessions.transition(first.sessionId, SessionLifecycle.STOPPED, "gone").allowed).toBe(true);
    let saved: ChannelState | null = null;
    const store: ChannelStateStore = { load: () => saved, save: (state) => void (saved = state) };
    const one = await run(core, store);
    await one.hear(mention(ceoKey, "for A only"));
    one.relay.close();
    bindCeo(core, null);
    revoke(core, "CEO rotated back");
    bindCeo(core, ceoPub);
    const two = await run(core, store);
    await two.poll();
    expect(two.notifications).toEqual([]);
    expect(two.diagnostics.join("\n")).toContain("discarding held event");
  });
});

describe("the CEO record is read fresh for each decision", () => {
  it("names the new key at once after a rotation, never the old one a cache would remember", () => {
    const dir = tempDir("acp-ceo-record-");
    const db = new Database(join(dir, "state.sqlite"));
    db.exec(`CREATE TABLE assignments (assignment_id TEXT, role_key TEXT, binding_generation INTEGER, session_id TEXT, created_at TEXT, status TEXT, revoked_reason TEXT, actor_id TEXT);
      CREATE TABLE sessions (session_id TEXT, buzz_actor_id TEXT, buzz_address TEXT, lifecycle TEXT);
      CREATE TABLE conversational_actors (actor_id TEXT, current_session_id TEXT);
      CREATE TABLE actor_target_bindings (target_binding_id TEXT, target_actor_id TEXT);
      CREATE TABLE actor_target_attestations (target_binding_id TEXT, assignment_id TEXT, binding_generation INTEGER, target_bind_receipt_json TEXT);
      CREATE TABLE audit_events (event_id INTEGER PRIMARY KEY, kind TEXT, session_id TEXT, role_key TEXT, evidence_json TEXT);`);
    const a = ceoPub;
    const b = getPublicKey(generateSecretKey());
    db.prepare("INSERT INTO sessions VALUES ('s1', ?, NULL, 'READY'), ('s2', ?, NULL, 'READY')").run(a, b);
    db.prepare("INSERT INTO assignments VALUES ('as1', 'CEO', 1, 's1', 't', 'ACTIVE', NULL, 'actor:1')").run();
    const read = ceoRecordReader(dir);
    expect(read()).toMatchObject({ identity: a, standing: "active" });
    db.prepare("UPDATE assignments SET status = 'REVOKED', revoked_reason = 'CEO rotated' WHERE assignment_id = 'as1'").run();
    db.prepare("INSERT INTO assignments VALUES ('as2', 'CEO', 2, 's2', 't', 'ACTIVE', NULL, 'actor:2')").run();
    expect(read()).toMatchObject({ identity: b, standing: "active" });
    db.close();
  });
});

describe("a held event and a queued message are never lost to what the channel could not see at the time", () => {
  /** The harness clock's first second. */
  const START = 2_000_000;
  const replyTo = (root: ReturnType<typeof mention>, content: string, at: number) =>
    finalizeEvent({ kind: 9, created_at: at, tags: [["h", ROOM], ["e", root.id, "", "reply"]], content }, ceoKey);

  it("keeps the thread root a held untagged reply is addressed by, so a poll that first delivers another queued message still releases the reply", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    // Five seconds inside retention: any state written after that would otherwise drop it.
    const root = mention(ceoKey, "root, near the end of its retention", START - ANSWERABLE_RETENTION_SECONDS + 5);
    const reply = replyTo(root, "untagged reply in that thread", START - 1);
    const rows = [{ eventId: root.id, event: root }];
    const h = await run(core, undefined, () => rows);
    expect(h.notifications.map((n) => n.content)).toEqual([root.content]);
    lose(core);
    await h.hear(reply);
    expect(h.diagnostics.join("\n")).toContain(`holding event ${reply.id}`);
    bindCeo(core, ceoPub);
    const other = mention(ceoKey, "another queued message", START - 2);
    rows.push({ eventId: other.id, event: other });
    await h.poll();
    expect(h.notifications.map((n) => n.content)).toEqual([root.content, other.content, reply.content]);
  });

  it("keeps the thread root a held untagged reply is addressed by when a relay replay of the reply is settled and written before the poll releases it", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    const root = mention(ceoKey, "root, near the end of its retention", START - ANSWERABLE_RETENTION_SECONDS + 5);
    const reply = replyTo(root, "untagged reply in that thread", START - 1);
    const h = await run(core, undefined, () => [{ eventId: root.id, event: root }]);
    lose(core);
    await h.hear(reply);
    expect(h.diagnostics.join("\n")).toContain(`holding event ${reply.id}`);
    bindCeo(core, ceoPub);
    // Ten seconds on, the relay sends the reply again: the hold owns it, so the replay delivers nothing but writes the state.
    h.scheduler.advance(10_000);
    await h.hear(reply);
    expect(h.notifications.map((n) => n.content)).toEqual([root.content]);
    await h.poll();
    expect(h.notifications.map((n) => n.content)).toEqual([root.content, reply.content]);
  });

  it("delivers exactly once a queued CEO message that names nobody, held while the runtime was lost, when the same CEO returns", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    lose(core);
    // The daemon addressed it to this CTO by queueing it; the relay's own rules would not.
    const event = finalizeEvent({ kind: 9, created_at: START - 10, tags: [["h", ROOM]], content: "queued, names nobody" }, ceoKey);
    const h = await run(core, undefined, () => [{ eventId: event.id, event }]);
    expect(h.diagnostics.join("\n")).toContain(`holding queued event ${event.id}`);
    bindCeo(core, ceoPub);
    await h.poll();
    await h.poll();
    expect(h.notifications.map((n) => n.content)).toEqual([event.content]);
  });

  it("keeps that a held message came from the queue across a restart, and delivers it once there", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    lose(core);
    let saved: ChannelState | null = null;
    const store: ChannelStateStore = { load: () => saved, save: (state) => void (saved = state) };
    const event = finalizeEvent({ kind: 9, created_at: START - 10, tags: [["h", ROOM]], content: "queued, names nobody" }, ceoKey);
    const one = await run(core, store, () => [{ eventId: event.id, event }]);
    one.relay.close();
    bindCeo(core, ceoPub);
    const two = await run(core, store, () => [{ eventId: event.id, event }]);
    await two.poll();
    await two.poll();
    expect(two.notifications.map((n) => n.content)).toEqual([event.content]);
  });

  it("leaves a queued CEO message undecided while the CEO record cannot be read, and delivers it once the record is back", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    const outage = { down: false };
    const rows: { eventId: string; event: ReturnType<typeof mention> }[] = [];
    const h = harness(core, undefined, () => rows, { n: 0 }, outage);
    await h.connect();
    const event = mention(ceoKey, "queued while the record could not be read");
    outage.down = true;
    rows.push({ eventId: event.id, event });
    await h.poll();
    expect(h.notifications).toEqual([]);
    outage.down = false;
    await h.poll();
    await h.poll();
    expect(h.notifications.map((n) => n.content)).toEqual([event.content]);
  });
});

describe("a discard is a decision that survives a restart", () => {
  it("delivers a discarded event 0 times after A, B, A and a restart, from the queue or the relay's replay", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    lose(core);
    let saved: ChannelState | null = null;
    const store: ChannelStateStore = { load: () => saved, save: (state) => void (saved = state) };
    const event = mention(ceoKey, "for A only", 1_999_990);
    const one = await run(core, store);
    await one.hear(event);
    bindCeo(core, getPublicKey(generateSecretKey()));
    await one.poll();
    expect(one.diagnostics.join("\n")).toContain(`discarding held event ${event.id}`);
    revoke(core, "CEO rotated back");
    bindCeo(core, ceoPub);
    one.relay.close();
    // The daemon still holds it PENDING, and the relay replays it to the restarted channel.
    const two = await run(core, store, () => [{ eventId: event.id, event }]);
    await two.hear(event);
    await two.poll();
    expect(two.notifications).toEqual([]);
  });
});

describe("acceptance: through a restart and a relay re-subscribe, a discard holds and pending mail arrives once", () => {
  it("delivers the discarded event 0 times and each normal pending message exactly once", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    let saved: ChannelState | null = null;
    const store: ChannelStateStore = { load: () => saved, save: (state) => void (saved = state) };
    const first = mention(ceoKey, "pending before the switch", 1_999_900);
    const held = mention(ceoKey, "for A only", 1_999_910);
    const during = mention(ceoKey, "sent once A is back", 1_999_920);
    const later = mention(ceoKey, "queued while the channel was down", 1_999_930);
    const rows = [{ eventId: first.id, event: first }];
    const one = await run(core, store, () => rows);
    lose(core);
    await one.hear(held);
    rows.push({ eventId: held.id, event: held });
    bindCeo(core, getPublicKey(generateSecretKey()));
    await one.poll();
    expect(one.diagnostics.join("\n")).toContain(`discarding held event ${held.id}`);
    revoke(core, "CEO rotated back");
    bindCeo(core, ceoPub);
    await one.hear(during);
    rows.push({ eventId: during.id, event: during });
    one.relay.close();
    rows.push({ eventId: later.id, event: later });
    // The daemon still lists every row; the restarted channel reads them, re-subscribes, and the relay replays all four.
    const two = await run(core, store, () => rows);
    await two.connect();
    for (const event of [first, held, during, later]) await two.hear(event);
    await two.poll();
    const delivered = [...one.notifications, ...two.notifications].map((n) => n.content);
    expect(delivered.filter((content) => content === held.content)).toHaveLength(0);
    for (const message of [first, during, later]) expect(delivered.filter((content) => content === message.content)).toHaveLength(1);
  });
});
