import { afterAll, describe, expect, it } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

import {
  BuzzChannelRelay,
  IN_BAND_POLL_MS,
  type ChannelNotification,
  type ChannelScheduler,
  type ChannelState,
  type ChannelStateStore,
} from "../../src/buzz/buzz-channel.ts";
import { ceoPubkeysFromDb, ceoStandingFromDb } from "../../src/buzz/buzz-channel-daemon-reads.ts";
import type { BuzzRelaySocketFactory, BuzzRelaySocketHandlers } from "../../src/buzz/buzz-mention-subscriber.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { cleanupTempDirs, makeCore } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * "Who is the CEO" (the newest CEO assignment's Buzz identity) and "may this message be delivered now" (that
 * assignment's standing) are decided separately, from the one record. A CEO event is delivered while the CEO is bound,
 * refused when a decision ended the binding, and held, not dropped, while only its runtime is lost (2026-11-30).
 */

const ROOM = "11111111-1111-4111-8111-111111111111";
const LOST = "dead canonical binding recovery: session s process 1 is gone";
const cto = generateSecretKey();
const ctoPub = getPublicKey(cto);
const ceoKey = generateSecretKey();
const ceoPub = getPublicKey(ceoKey);
const mention = (key: Uint8Array, content: string, at = 1_000) =>
  finalizeEvent({ kind: 9, created_at: at, tags: [["h", ROOM], ["p", ctoPub]], content }, key);

type Core = ReturnType<typeof makeCore>;
const ceoRole = roleKeyFor(Role.CEO);

const newSession = (core: Core, identity: string | null) => {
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
};
const revoke = (core: Core, reason: string) => expect(core.bindings.revoke(ceoRole, reason).allowed).toBe(true);

const harness = (core: Core, store?: ChannelStateStore) => {
  let ms = 2_000_000;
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
    ceoPubkeys: () => ceoPubkeysFromDb(core.db), ceoStanding: () => ceoStandingFromDb(core.db), ownerPubkeys: [],
    pendingInBand: () => [],
    onNotification: async (n) => void notifications.push(n),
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
  return { relay, notifications, diagnostics, connect, hear, poll, scheduler };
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
    revoke(core, LOST);
    const h = harness(core);
    expect(h.relay.classify(mention(generateSecretKey(), "x"))).toEqual({ deliver: false, reason: "unbound-actor" });
  });
});

const run = async (core: Core, store: ChannelStateStore | undefined) => {
  const h = harness(core, store);
  await h.connect();
  return h;
};

describe("a CEO event while only the runtime is lost is held, not delivered and not dropped", () => {
  it("holds it, then delivers it exactly once when the same identity is bound again", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    revoke(core, LOST);
    const h = await run(core, undefined);
    const event = mention(ceoKey, "while unbound");
    await h.hear(event);
    expect(h.notifications).toEqual([]);
    expect(h.diagnostics.join("\n")).toContain("ceo-held");
    await h.poll();
    expect(h.notifications).toEqual([]);

    bindCeo(core, null); // the same incumbent, back: a new ACTIVE assignment that names the same identity
    await h.poll();
    expect(h.notifications.map((n) => n.content)).toEqual(["while unbound"]);
    await h.poll();
    await h.hear(event);
    expect(h.notifications).toHaveLength(1);
  });

  it("keeps it across a channel restart while it is held, and delivers it once after the re-bind", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    revoke(core, LOST);
    let saved: ChannelState | null = null;
    const store: ChannelStateStore = { load: () => saved, save: (s) => void (saved = s) };
    const one = await run(core, store);
    await one.hear(mention(ceoKey, "survives restart"));
    one.relay.close();
    expect(saved).not.toBeNull();
    expect((saved as unknown as ChannelState).held).toHaveLength(1);

    bindCeo(core, null);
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
    revoke(core, LOST);
    const h = await run(core, undefined);
    await h.hear(mention(ceoKey, "for the old identity"));
    bindCeo(core, getPublicKey(generateSecretKey()));
    await h.poll();
    expect(h.notifications).toEqual([]);
    expect(h.diagnostics.join("\n")).toContain("discarding held event");
  });

  it("discards it when the revocation turns out to be a decision", async () => {
    const core = makeCore();
    bindCeo(core, ceoPub);
    revoke(core, LOST);
    const h = await run(core, undefined);
    await h.hear(mention(ceoKey, "held"));
    core.db.run("UPDATE assignments SET revoked_reason = ? WHERE role_key = 'CEO'", ["operator stopped the CEO"]);
    await h.poll();
    expect(h.notifications).toEqual([]);
    expect(h.diagnostics.join("\n")).toContain("discarding held event");
  });
});
