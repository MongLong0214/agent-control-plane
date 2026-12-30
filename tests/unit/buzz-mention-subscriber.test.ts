import { chmodSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it, vi } from "vitest";

import {
  BUZZ_ANSWER_MARKER_KIND,
  BUZZ_MENTION_KIND,
  LIVENESS_PROBE_PAGE_LIMIT,
  BUZZ_SUBSCRIBER_CONFIG_FILENAME,
  RELAY_RECONNECT_BACKOFF_MS,
  ROLE_NOT_HELD_REPORT_AFTER,
  startBuzzMentionSubscriberFromStateDir,
  type BuzzMentionAdmission,
  type BuzzMentionAdmissionChange,
  type BuzzMentionRegistry,
  type BuzzMentionRoleNotHeldReport,
  type BuzzMentionSink,
  type BuzzMentionSubscriberHandle,
  type BuzzRelaySocketFactory,
  type BuzzRelaySocketHandlers,
  type BuzzSubscriberScheduler,
} from "../../src/buzz/buzz-mention-subscriber.ts";
import {
  assertCanonicalRoomsAreSubscribed,
  buzzMentionSubscriberRegistry,
  subscribedBuzzRoomsFrom,
} from "../../src/buzz/buzz-daemon.ts";
import { Role, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { answersHistory } from "../helpers/buzz-mention-relay.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { makeHarness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/** The secret as its file holds it. Local, so this file declares no dependency of its own. */
const asHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

const RELAY = "wss://relay.example.invalid/buzz";
const ROOM = "buzz-room-1";
const ROLE_KEY = "PRIMARY_CTO:proj-1";

/* ------------------------------------------------------------------ transport and clock seams */

/** One relay connection, held open by nothing: the test is the network and the test is the clock. */
interface ManualSocket {
  url: string;
  sent: string[];
  closed: boolean;
  handlers: BuzzRelaySocketHandlers;
}

const manualTransport = (): { sockets: ManualSocket[]; factory: BuzzRelaySocketFactory } => {
  const sockets: ManualSocket[] = [];
  const factory: BuzzRelaySocketFactory = (url, handlers) => {
    const socket: ManualSocket = { url, sent: [], closed: false, handlers };
    sockets.push(socket);
    return {
      send: (frame) => socket.sent.push(frame),
      close: () => {
        socket.closed = true;
      },
    };
  };
  return { sockets, factory };
};

/**
 * A clock the test steps.
 *
 * The reconnect schedule caps at thirty seconds, and the row that proves the cap has to reach the
 * seventh attempt. Against a real timer that row costs 61 seconds of wall clock and would be the
 * first thing anyone deleted; here it costs seven function calls and asserts the *sequence*, which
 * a `setTimeout`-based row could not do at all.
 */
interface VirtualClock {
  scheduler: BuzzSubscriberScheduler;
  /** Every delay ever requested, in order. */
  delays: number[];
  pending: () => number;
  fireAll: () => void;
  /** Moves the injected wall clock, for the rows that measure the timestamp clamp. */
  setNow: (seconds: number) => void;
}

/** The default "now" every row runs at, comfortably after every fixture timestamp below. */
const CLOCK_NOW_SECONDS = 1_900_000_000;

const virtualClock = (): VirtualClock => {
  const timers = new Map<number, () => void>();
  const delays: number[] = [];
  let next = 1;
  let now = CLOCK_NOW_SECONDS;
  return {
    scheduler: {
      setTimer: (ms, fire) => {
        const handle = next++;
        delays.push(ms);
        timers.set(handle, fire);
        return handle;
      },
      clearTimer: (handle) => {
        timers.delete(handle);
      },
      // Deterministic, and injected like every other clock in this module: a row that reached for
      // `Date.now()` would be asserting against whatever second the suite happened to run in.
      nowSeconds: () => now,
    },
    delays,
    setNow: (seconds: number) => {
      now = seconds;
    },
    pending: () => timers.size,
    fireAll: () => {
      for (const [handle, fire] of [...timers]) {
        timers.delete(handle);
        fire();
      }
    },
  };
};

/* ------------------------------------------------------------------------------- key fixtures */

interface Identity {
  secretKey: Uint8Array;
  pubkey: string;
  keyFile: string;
}

/** A key file exactly as the config requires one: absolute, regular, owner-only. */
const keyFileIn = (dir: string, name: string, contents: string, mode = 0o600): string => {
  const path = join(dir, name);
  writeFileSync(path, contents, { mode });
  chmodSync(path, mode);
  return path;
};

const hexIdentity = (dir: string, name: string): Identity => {
  const secretKey = generateSecretKey();
  return {
    secretKey,
    pubkey: getPublicKey(secretKey),
    keyFile: keyFileIn(dir, name, `${asHex(secretKey)}\n`),
  };
};

/* ------------------------------------------------------------------------- config and harness */

const writeConfig = (stateDir: string, value: unknown): void => {
  writeFileSync(
    join(stateDir, BUZZ_SUBSCRIBER_CONFIG_FILENAME),
    typeof value === "string" ? value : JSON.stringify(value),
  );
};

const configFor = (
  identities: readonly { keyFile: string; encoding: string; rooms?: readonly string[] }[],
  relayUrl = RELAY,
) => ({
  relayUrl,
  identities: identities.map((identity) => ({
    privateKeyFile: identity.keyFile,
    encoding: identity.encoding,
    rooms: identity.rooms ?? [ROOM],
  })),
});

/**
 * Every answer carries the session's stored room, as the daemon's registry's does; `room` is the
 * room it answers with when an entry names none. Admission requires one, so a fixture that admits
 * has to state where its CTO answers.
 */
const registryHolding = (
  bindings: Readonly<Record<string, { roleKey: string; buzzActorId: string; room?: string | null }>>,
  room: string = ROOM,
): BuzzMentionRegistry => ({
  primaryCtoBindingFor: (pubkey) => {
    const bound = bindings[pubkey];
    return bound ? { room, ...bound } : null;
  },
});

interface RecordingSink extends BuzzMentionSink {
  admitted: { eventId: string; text: string; conversation: string; roleKey: string }[];
  frozen: unknown[];
  answer: BuzzMentionAdmission;
  throwOnce: boolean;
}

const recordingSink = (answer: BuzzMentionAdmission = "DURABLE"): RecordingSink => {
  const sink: RecordingSink = {
    admitted: [],
    frozen: [],
    answer,
    throwOnce: false,
    admit: async (request) => {
      sink.admitted.push({
        eventId: request.event.id,
        text: request.event.content,
        conversation: request.conversation,
        roleKey: request.roleKey,
      });
      sink.frozen.push(request.event);
      if (sink.throwOnce) {
        sink.throwOnce = false;
        throw new Error("the seam threw");
      }
      return sink.answer;
    },
  };
  return sink;
};

/* ------------------------------------------------------------------------------ wire fixtures */

const mentionEvent = (input: {
  author: Uint8Array;
  addressedTo: string;
  /**
   * Further `p` recipients, signed alongside the first.
   *
   * Inside the signature like every other tag, so a row built with these is a genuinely valid
   * event that is wrong for one reason only: how many people it is addressed to.
   */
  alsoAddressedTo?: readonly string[];
  room?: string | readonly string[];
  text?: string;
  kind?: number;
  createdAt?: number;
}) => {
  const rooms =
    input.room === undefined ? [ROOM] : typeof input.room === "string" ? [input.room] : input.room;
  return finalizeEvent(
    {
      kind: input.kind ?? BUZZ_MENTION_KIND,
      created_at: input.createdAt ?? 1_800_000_000,
      tags: [
        ["p", input.addressedTo],
        ...(input.alsoAddressedTo ?? []).map((recipient) => ["p", recipient]),
        ...rooms.map((room) => ["h", room]),
      ],
      content: input.text ?? "CTO, 지금 상태 보고해줘",
    },
    input.author,
  );
};

const frame = (value: unknown): string => JSON.stringify(value);

const sentFrames = (socket: ManualSocket): unknown[][] =>
  socket.sent.map((raw) => JSON.parse(raw) as unknown[]);

/** Walks a connection through NIP-42 and returns the `REQ` the relay was sent, if any. */
const authenticate = async (
  socket: ManualSocket,
  handle: BuzzMentionSubscriberHandle,
  accepted = true,
): Promise<void> => {
  socket.handlers.onFrame(frame(["AUTH", "challenge-0001"]));
  await handle.settled();
  const auth = sentFrames(socket).at(-1) as [string, { id: string }];
  expect(auth[0]).toBe("AUTH");
  socket.handlers.onFrame(frame(["OK", auth[1].id, accepted, ""]));
  await handle.settled();
};

/** A started subscriber with one identity that does hold the role, and its live socket. */
const startOne = (options: {
  answer?: BuzzMentionAdmission;
}): {
  stateDir: string;
  owner: Identity;
  identity: Identity;
  sink: RecordingSink;
  clock: VirtualClock;
  sockets: ManualSocket[];
  handle: BuzzMentionSubscriberHandle;
} => {
  const stateDir = tempDir("acp-buzz-sub-");
  const keys = tempDir("acp-buzz-keys-");
  const identity = hexIdentity(keys, "cto.key");
  const owner = hexIdentity(keys, "owner.key");
  writeConfig(stateDir, configFor([{ keyFile: identity.keyFile, encoding: "hex" }]));
  const sink = recordingSink(options.answer ?? "DURABLE");
  const clock = virtualClock();
  const transport = manualTransport();
  const handle = startBuzzMentionSubscriberFromStateDir(stateDir, {
    registry: registryHolding({
      [identity.pubkey]: { roleKey: ROLE_KEY, buzzActorId: identity.pubkey },
    }),
    sink,
    openSocket: transport.factory,
    scheduler: clock.scheduler,
  });
  return { stateDir, owner, identity, sink, clock, sockets: transport.sockets, handle };
};

const live = (sockets: readonly ManualSocket[]): ManualSocket => {
  const socket = sockets.at(-1);
  if (!socket) throw new Error("no relay socket was opened");
  return socket;
};

/* ------------------------------------------------------- the production adapter's own fixtures */

/**
 * A stand-in for Node 22's `globalThis.WebSocket`.
 *
 * The rows below are the only ones that exercise `nativeRelaySocketFactory` — every other row
 * injects its own socket and therefore says nothing at all about the adapter. That gap is exactly
 * where an abandoned native connection can live: the wrapper's reference is dropped, a reconnect
 * is scheduled, and the real socket stays open with its listeners still attached.
 *
 * So this fake counts the two things the wrapper cannot fake away — how many times `close()` was
 * called on the underlying socket, and how many listeners are still registered on it — and hands
 * back the listener functions themselves, so a row can call a *stale* one after retirement.
 */
interface FakeWebSocketRecord {
  url: string;
  sent: string[];
  closeCalls: number;
  listenerCount: () => number;
  emit: (type: string, event?: { data?: unknown }) => void;
  /** The listener functions as they were registered, kept even after they are removed. */
  captured: (type: string) => ((event: { data?: unknown }) => void)[];
}

const installFakeWebSocket = (): { sockets: FakeWebSocketRecord[]; restore: () => void } => {
  const sockets: FakeWebSocketRecord[] = [];
  type Listener = (event: { data?: unknown }) => void;

  class FakeWebSocket {
    readonly #live = new Map<string, Listener[]>();
    readonly #everRegistered = new Map<string, Listener[]>();
    readonly #record: FakeWebSocketRecord;

    constructor(url: string) {
      this.#record = {
        url,
        sent: [],
        closeCalls: 0,
        listenerCount: () => [...this.#live.values()].reduce((total, list) => total + list.length, 0),
        emit: (type, event) => {
          for (const listener of [...(this.#live.get(type) ?? [])]) listener(event ?? {});
        },
        captured: (type) => [...(this.#everRegistered.get(type) ?? [])],
      };
      sockets.push(this.#record);
    }

    send(data: string): void {
      this.#record.sent.push(data);
    }

    close(): void {
      this.#record.closeCalls += 1;
    }

    addEventListener(type: string, listener: Listener): void {
      this.#live.set(type, [...(this.#live.get(type) ?? []), listener]);
      this.#everRegistered.set(type, [...(this.#everRegistered.get(type) ?? []), listener]);
    }

    removeEventListener(type: string, listener: Listener): void {
      this.#live.set(
        type,
        (this.#live.get(type) ?? []).filter((registered) => registered !== listener),
      );
    }
  }

  const previous = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  Object.defineProperty(globalThis, "WebSocket", {
    value: FakeWebSocket,
    configurable: true,
    writable: true,
  });
  return {
    sockets,
    restore: () => {
      if (previous) Object.defineProperty(globalThis, "WebSocket", previous);
      else delete (globalThis as { WebSocket?: unknown }).WebSocket;
    },
  };
};

/** A subscriber on the **production** adapter: no `openSocket` is injected, only the clock. */
const startOnNativeAdapter = <T extends BuzzMentionSink>(
  sink: T = recordingSink("DURABLE") as unknown as T,
): {
  owner: Identity;
  identity: Identity;
  sink: T;
  clock: VirtualClock;
  handle: BuzzMentionSubscriberHandle;
} => {
  const stateDir = tempDir("acp-buzz-native-");
  const keys = tempDir("acp-buzz-native-keys-");
  const identity = hexIdentity(keys, "cto.key");
  const owner = hexIdentity(keys, "owner.key");
  writeConfig(stateDir, configFor([{ keyFile: identity.keyFile, encoding: "hex" }]));
  const clock = virtualClock();
  const handle = startBuzzMentionSubscriberFromStateDir(stateDir, {
    registry: registryHolding({
      [identity.pubkey]: { roleKey: ROLE_KEY, buzzActorId: identity.pubkey },
    }),
    sink,
    scheduler: clock.scheduler,
  });
  return { owner, identity, sink, clock, handle };
};

/** NIP-42 over the fake native socket; answers with the subscription id the relay must use. */
const authenticateNative = async (
  socket: FakeWebSocketRecord,
  handle: BuzzMentionSubscriberHandle,
): Promise<string> => {
  socket.emit("message", { data: frame(["AUTH", "native-challenge"]) });
  await handle.settled();
  const auth = JSON.parse(socket.sent.at(-1) ?? "[]") as [string, { id: string }];
  expect(auth[0]).toBe("AUTH");
  socket.emit("message", { data: frame(["OK", auth[1].id, true, ""]) });
  await handle.settled();
  const req = socket.sent.map((raw) => JSON.parse(raw) as unknown[]).find((sent) => sent[0] === "REQ");
  if (!req) throw new Error("the subscriber sent no REQ over the native adapter");
  return req[1] as string;
};

/* ====================================================================== production adapter rows */

describe("the buzz mention subscriber's native WebSocket adapter", () => {
  /**
   * The whole of the defect this row exists for: a binary frame and an error both mean "this
   * connection is over", and both used to tell the subscriber so **without closing the socket**.
   * The wrapper's reference was dropped, a reconnect was scheduled, and the real connection stayed
   * open with four live listeners — so a replacement could coexist with an abandoned peer that
   * could still deliver into shared state.
   */
  it("closes the underlying socket exactly once on a binary frame, and once on an error", async () => {
    const fake = installFakeWebSocket();
    try {
      const { handle, clock } = startOnNativeAdapter();
      try {
        expect(fake.sockets).toHaveLength(1);
        const first = fake.sockets[0]!;
        expect(first.listenerCount()).toBe(4);

        // A binary frame is not a Nostr message. It retires the connection.
        first.emit("message", { data: new Uint8Array([1, 2, 3]) });
        await handle.settled();
        expect(first.closeCalls).toBe(1);
        expect(first.listenerCount()).toBe(0);
        expect(clock.pending()).toBe(1);

        // Idempotent: a second binary frame through what is left of it changes nothing, and does
        // not schedule a second reconnect.
        first.emit("message", { data: new Uint8Array([4]) });
        expect(first.closeCalls).toBe(1);
        expect(clock.pending()).toBe(1);

        clock.fireAll();
        expect(fake.sockets).toHaveLength(2);
        const second = fake.sockets[1]!;
        // Exactly one live connection. The abandoned one is closed and deaf.
        expect(second.listenerCount()).toBe(4);
        expect(first.listenerCount()).toBe(0);
        expect(first.closeCalls).toBe(1);

        second.emit("error");
        await handle.settled();
        expect(second.closeCalls).toBe(1);
        expect(second.listenerCount()).toBe(0);
        expect(clock.pending()).toBe(1);
      } finally {
        handle.close();
      }
    } finally {
      fake.restore();
    }
  });

  /**
   * Retiring the listeners is not enough on its own.
   *
   * A frame that was already on the queue when its connection was retired has passed the point
   * where removing a listener helps — it is going to run, and without a fence it would run against
   * whatever connection happens to be current by then. So the connection has a generation, and a
   * frame carries the generation it arrived on.
   */
  it("lets neither a captured stale listener nor an already-queued stale frame reach the replacement", async () => {
    const fake = installFakeWebSocket();
    try {
      const { handle, clock, sink, identity, owner } = startOnNativeAdapter(recordingSink("DURABLE"));
      try {
        const first = fake.sockets[0]!;
        const subId = await authenticateNative(first, handle);
        const staleMessage = first.captured("message");
        const staleOpen = first.captured("open");
        expect(staleMessage).toHaveLength(1);
        expect(staleOpen).toHaveLength(1);

        const event = mentionEvent({
          author: owner.secretKey,
          addressedTo: identity.pubkey,
          createdAt: 1_800_009_000,
        });

        // In flight: three frames are handed over and the connection dies before the queue drains.
        //
        // The `EVENT` is the weakest of the three and is here only for completeness: `#onEvent`
        // refuses it for being unsubscribed anyway, because the queue is serial and a
        // replacement's own AUTH can never overtake a frame already ahead of it. Measured — with
        // the generation fence deleted this line still passes, so it is not what proves the fence.
        //
        // The other two are. A stale `AUTH` reaches `this.#socket?.send`, which by then is the
        // *replacement's* socket, so without the fence the new connection is handed an AUTH it
        // was never challenged for. A stale malformed frame reaches `#reconnect()`, which tears
        // down the replacement and opens a third socket. Neither goes anywhere near `#subscribed`.
        first.emit("message", { data: frame(["EVENT", subId, event]) });
        first.emit("message", { data: frame(["AUTH", "stale-queued-challenge"]) });
        first.emit("message", { data: "}{" });
        first.emit("error");
        clock.fireAll();
        const second = fake.sockets[1]!;
        await handle.settled();

        // Every one of the three belonged to a connection that no longer exists.
        expect(sink.admitted).toEqual([]);
        expect(second.sent).toEqual([]);
        // The replacement was not torn down by the stale malformed frame, and no third socket
        // was opened behind it.
        expect(second.closeCalls).toBe(0);
        expect(second.listenerCount()).toBe(4);
        expect(fake.sockets).toHaveLength(2);
        expect(clock.pending()).toBe(0);

        // And the listener objects a leak would have left behind are inert in both directions:
        // they neither admit, nor write to the socket they came from, nor to the replacement.
        for (const listener of staleMessage) {
          listener({ data: frame(["EVENT", subId, event]) });
          listener({ data: frame(["AUTH", "stale-challenge"]) });
        }
        for (const listener of staleOpen) listener({});
        await handle.settled();
        expect(sink.admitted).toEqual([]);
        expect(second.sent).toEqual([]);
        expect(first.sent.filter((raw) => raw.includes("stale-challenge"))).toEqual([]);
        expect(first.closeCalls).toBe(1);

        // The replacement is untouched and still works: it authenticates and admits normally.
        const resumed = await authenticateNative(second, handle);
        second.emit("message", { data: frame(["EVENT", resumed, event]) });
        await handle.settled();
        expect(sink.admitted.map((entry) => entry.eventId)).toEqual([event.id]);
      } finally {
        handle.close();
      }
    } finally {
      fake.restore();
    }
  });

});

/* ================================================================================= config rows */

describe("the buzz mention subscriber's config authority", () => {
  it("is disabled, with no socket, when the file is absent", () => {
    const stateDir = tempDir("acp-buzz-sub-absent-");
    const transport = manualTransport();
    const handle = startBuzzMentionSubscriberFromStateDir(stateDir, {
      registry: registryHolding({}),
      sink: recordingSink(),
      openSocket: transport.factory,
      scheduler: virtualClock().scheduler,
    });
    expect(handle.socketCount).toBe(0);
    expect(handle.relayUrl).toBeNull();
    expect(handle.roleKeys).toEqual([]);
    expect(transport.sockets).toEqual([]);
  });

  /**
   * Every one of these is a file an operator could plausibly write, and every one has to open
   * **zero** sockets — not "fewer", not "the good ones". A partial start is the outcome that reads
   * as success in a log and is the one this table exists to make impossible.
   */
  const REFUSED_CONFIGS: readonly { what: string; text: string; matches: RegExp }[] = [
    { what: "not JSON at all", text: "{", matches: /is not JSON/u },
    {
      what: "a ws relay rather than wss",
      text: JSON.stringify({ relayUrl: "ws://relay.example.invalid", identities: [] }),
      matches: /must use the wss scheme/u,
    },
    {
      what: "a credential smuggled into the relay url",
      text: JSON.stringify({ relayUrl: "wss://user:pass@relay.example.invalid", identities: [] }),
      matches: /must carry no credentials/u,
    },
  ];

  for (const row of REFUSED_CONFIGS) {
    it(`refuses ${row.what}, and opens no socket`, () => {
      const stateDir = tempDir("acp-buzz-sub-bad-");
      writeConfig(stateDir, row.text);
      const transport = manualTransport();
      expect(() =>
        startBuzzMentionSubscriberFromStateDir(stateDir, {
          registry: registryHolding({}),
          sink: recordingSink(),
          openSocket: transport.factory,
          scheduler: virtualClock().scheduler,
        }),
      ).toThrow(row.matches);
      expect(transport.sockets).toEqual([]);
    });
  }

  /**
   * The key file's own properties, and the preflight the registry answers.
   *
   * Each row leaves the config itself valid and breaks exactly one thing, so a row that went green
   * after its check was deleted would be the only one that did.
   */
  it("admits the first of two identities that resolve to one role and excludes the second", () => {
    const keys = tempDir("acp-buzz-keys-dup-role-");
    const first = hexIdentity(keys, "a.key");
    const second = hexIdentity(keys, "b.key");
    const stateDir = tempDir("acp-buzz-sub-dup-role-");
    writeConfig(
      stateDir,
      configFor([
        { keyFile: first.keyFile, encoding: "hex" },
        { keyFile: second.keyFile, encoding: "hex" },
      ]),
    );
    const transport = manualTransport();
    const changes: BuzzMentionAdmissionChange[] = [];
    const handle = startBuzzMentionSubscriberFromStateDir(stateDir, {
      registry: registryHolding({
        [first.pubkey]: { roleKey: ROLE_KEY, buzzActorId: first.pubkey },
        [second.pubkey]: { roleKey: ROLE_KEY, buzzActorId: second.pubkey },
      }),
      sink: recordingSink(),
      openSocket: transport.factory,
      scheduler: virtualClock().scheduler,
      reportAdmission: (change) => changes.push(change),
    });
    try {
      // Two claimants for one binding would race for every message, so one of them is left out —
      // and only that one: the other is not taken down with it.
      expect(transport.sockets).toHaveLength(1);
      expect(handle.roleKeys).toEqual([ROLE_KEY]);
      expect(handle.admission().continuity).toBe("PARTIAL");
      expect(changes).toEqual([
        {
          identity: "identities[1]",
          identityPubkey: second.pubkey,
          state: "EXCLUDED",
          reason: "ROLE_HELD_BY_ANOTHER_IDENTITY",
          roleKey: null,
        },
      ]);
    } finally {
      handle.close();
    }
  });

  it("excludes an identity that holds no live PRIMARY_CTO binding, and still opens its sibling", () => {
    const keys = tempDir("acp-buzz-keys-unbound-");
    const bound = hexIdentity(keys, "bound.key");
    const unbound = hexIdentity(keys, "unbound.key");
    const stateDir = tempDir("acp-buzz-sub-unbound-");
    writeConfig(
      stateDir,
      configFor([
        { keyFile: bound.keyFile, encoding: "hex" },
        { keyFile: unbound.keyFile, encoding: "hex" },
      ]),
    );
    const transport = manualTransport();
    const changes: BuzzMentionAdmissionChange[] = [];
    const handle = startBuzzMentionSubscriberFromStateDir(stateDir, {
      registry: registryHolding({
        [bound.pubkey]: { roleKey: ROLE_KEY, buzzActorId: bound.pubkey },
      }),
      sink: recordingSink(),
      openSocket: transport.factory,
      scheduler: virtualClock().scheduler,
      reportAdmission: (change) => changes.push(change),
    });
    try {
      // One socket, the bound identity's. The unbound one opened nothing, so nothing addressed to
      // it was asked for, and the operator was told which entry and why.
      expect(transport.sockets).toHaveLength(1);
      expect(handle.socketCount).toBe(2);
      expect(changes.map((change) => [change.identity, change.reason])).toEqual([
        ["identities[1]", "NO_LIVE_PRIMARY_CTO_BINDING"],
      ]);
    } finally {
      handle.close();
    }
  });

  /**
   * The one thing a config error must never say.
   *
   * These messages reach stderr and, on this deployment, a log an operator pastes into a room. A
   * key path is where a key is, and this file is the only thing that knows both the path and the
   * bytes; naming either is how a secret leaves a 0600 file.
   */
  it("names no key path and no key material when it skips an identity whose key cannot be opened", () => {
    const keys = tempDir("acp-buzz-keys-quiet-");
    const identity = hexIdentity(keys, "secret-place.key");
    chmodSync(identity.keyFile, 0o000);
    const stateDir = tempDir("acp-buzz-sub-quiet-");
    writeConfig(stateDir, configFor([{ keyFile: identity.keyFile, encoding: "hex" }]));
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((text) => { written.push(String(text)); return true; });
    try {
      const handle = startBuzzMentionSubscriberFromStateDir(stateDir, {
        registry: registryHolding({
          [identity.pubkey]: { roleKey: ROLE_KEY, buzzActorId: identity.pubkey },
        }),
        sink: recordingSink(),
        openSocket: manualTransport().factory,
        scheduler: virtualClock().scheduler,
      });
      expect(handle.socketCount).toBe(0);
      handle.close();
    } finally {
      stderr.mockRestore();
    }
    const message = written.join("");
    expect(message).not.toBe("");
    expect(message).not.toContain(identity.keyFile);
    expect(message).not.toContain("secret-place");
    expect(message).not.toContain(asHex(identity.secretKey));
    expect(message).toContain("identities[0]");
  });

});

/* =============================================================================== protocol rows */

describe("the buzz mention subscriber's relay protocol", () => {
  it("opens one socket per identity, on the configured relay, and requests nothing before AUTH", () => {
    const { sockets, handle } = startOne({});
    try {
      expect(handle.socketCount).toBe(1);
      expect(sockets).toHaveLength(1);
      expect(live(sockets).url).toBe(RELAY);
      expect(live(sockets).sent).toEqual([]);
    } finally {
      handle.close();
    }
  });

  it("answers the NIP-42 challenge with a signed auth event, then asks for kind 9 addressed to itself in its configured rooms", async () => {
    const { sockets, handle, identity } = startOne({});
    try {
      const socket = live(sockets);
      socket.handlers.onFrame(frame(["AUTH", "challenge-0001"]));
      await handle.settled();
      const auth = sentFrames(socket)[0] as [string, Record<string, unknown>];
      expect(auth[0]).toBe("AUTH");
      expect(auth[1]["pubkey"]).toBe(identity.pubkey);
      expect(auth[1]["kind"]).toBe(22242);
      expect(JSON.stringify(auth[1]["tags"])).toContain("challenge-0001");
      // Still nothing requested: the assertion has been made and not yet accepted.
      expect(socket.sent).toHaveLength(1);

      socket.handlers.onFrame(frame(["OK", auth[1]["id"], true, ""]));
      await handle.settled();
      const req = sentFrames(socket)[1] as [string, string, Record<string, unknown>];
      expect(req[0]).toBe("REQ");
      // The property, not a frame-shape literal: kind, recipient, *and room*. `#h` is not
      // decoration — every kind-9 is channel-scoped on the relay, and a filter with no `#h`
      // registers there as a global-scope subscription that live fan-out never delivers a
      // channel-scoped event to (measured on production; see the #674/hscope investigation). A
      // filter missing this tag can complete NIP-42, reach EOSE and read a full backlog while
      // never receiving a single live mention — which is exactly the defect this row exists to
      // catch, and exactly what the two lines this replaces used to pin as correct.
      expect(req[2]["kinds"]).toEqual([BUZZ_MENTION_KIND]);
      expect(req[2]["#p"]).toEqual([identity.pubkey]);
      expect(req[2]["#h"]).toEqual([ROOM]);
      // No `since` on a first connection with no recorded recovery point, and no stored event asked for:
      // those are asked on a request of their own once this one is open, never on this one.
      expect(Object.keys(req[2])).toEqual(["kinds", "#p", "#h", "limit"]);
      expect(req[2]["limit"]).toBe(0);
      expect(sentFrames(socket)).toHaveLength(2);
      socket.handlers.onFrame(frame(["EOSE", req[1]]));
      await handle.settled();
      const history = sentFrames(socket)[2] as [string, string, ...Record<string, unknown>[]];
      expect(history[1]).not.toBe(req[1]);
      expect(history[2]).toEqual({ ...req[2], limit: LIVENESS_PROBE_PAGE_LIMIT });
      // Its last filter names no `#h`, so the relay pushes nothing live on it: what it brings is stored.
      expect(history.at(-1)).toEqual({ kinds: [BUZZ_ANSWER_MARKER_KIND], "#d": [ROOM], limit: 1 });
    } finally {
      handle.close();
    }
  });

  it("requests nothing and reconnects when the relay refuses the auth event", async () => {
    const { sockets, handle, clock } = startOne({});
    try {
      const socket = live(sockets);
      await authenticate(socket, handle, false);
      expect(sentFrames(socket).map((sent) => sent[0])).toEqual(["AUTH"]);
      expect(socket.closed).toBe(true);
      expect(clock.delays).toEqual([RELAY_RECONNECT_BACKOFF_MS[0]]);
    } finally {
      handle.close();
    }
  });

  it("delivers a valid mention to the sink, deep-frozen, with its room and its role", async () => {
    const { sockets, handle, identity, owner, sink } = startOne({});
    try {
      const socket = live(sockets);
      await authenticate(socket, handle);
      const event = mentionEvent({ author: owner.secretKey, addressedTo: identity.pubkey });
      socket.handlers.onFrame(frame(["EVENT", (sentFrames(socket)[1] as string[])[1], event]));
      await handle.settled();

      expect(sink.admitted).toEqual([
        {
          eventId: event.id,
          text: "CTO, 지금 상태 보고해줘",
          conversation: ROOM,
          roleKey: ROLE_KEY,
        },
      ]);
      // Frozen all the way down. A sink that could rewrite `content` after `verifyEvent` returned
      // would hand the admission seam words no signature was checked against.
      const delivered = sink.frozen[0] as { content: string; tags: string[][] };
      expect(Object.isFrozen(delivered)).toBe(true);
      expect(Object.isFrozen(delivered.tags)).toBe(true);
      expect(Object.isFrozen(delivered.tags[0])).toBe(true);
      expect(() => {
        (delivered as { content: string }).content = "그만해";
      }).toThrow(TypeError);
      expect(delivered.content).toBe("CTO, 지금 상태 보고해줘");
      // Nothing was closed and nothing was retried: an accepted event is not a reason to reconnect.
      expect(socket.closed).toBe(false);
    } finally {
      handle.close();
    }
  });

  const corruptSignature = (sig: string): string => {
    // Overwriting with 00 can leave a valid signature unchanged; flip one bit instead.
    const lastByte = (Number.parseInt(sig.slice(-2), 16) ^ 1).toString(16).padStart(2, "0");
    return `${sig.slice(0, -2)}${lastByte}`;
  };

  /**
   * Everything the relay can put on the wire that must not become a turn.
   *
   * Each row breaks exactly one property of an otherwise deliverable event, and the row above is
   * the positive control: delete any single check below and exactly the row named for it goes
   * green, because nothing else in this file would notice.
   */
  /**
   * One event id forged so it cannot be the hash of what was signed.
   *
   * Defined once and used by both the forgery row and the property case below, because two copies
   * of this rule is a second authority over it — measured: the falsifiability row reported
   * SURVIVED while a duplicate in the property case kept answering correctly.
   *
   * A first version substituted fixed characters (`id.slice(0, -2) + "00"`), which is a **no-op**
   * for the one id in 256 that already ends in `00`. The subscriber then receives the original
   * event, admits it correctly, and the row reads that as a forgery being accepted — CI failed
   * exactly that way on a branch that does not touch this file. Reproduced at 0.43% of random ids.
   *
   * Flipping the last nibble differs for every id (0 of 200,000 unchanged) and stays 64 lowercase
   * hex characters, so the shape checks upstream still see an id.
   */
  const forgeEventId = (id: string): string =>
    `${id.slice(0, -1)}${id.slice(-1) === "0" ? "1" : "0"}`;

  const REFUSED_EVENTS: readonly {
    what: string;
    build: (input: { owner: Uint8Array; stranger: Uint8Array; pubkey: string; subId: string }) => unknown[];
  }[] = [
    {
      what: "an event whose signature does not verify",
      build: ({ owner, pubkey, subId }) => {
        const event = mentionEvent({ author: owner, addressedTo: pubkey });
        const sig = corruptSignature(event.sig);
        expect(sig).not.toBe(event.sig);
        return ["EVENT", subId, { ...event, sig }];
      },
    },
    {
      what: "an event whose id is not the hash of what was signed",
      build: ({ owner, pubkey, subId }) => {
        const event = mentionEvent({ author: owner, addressedTo: pubkey });
        // The forged id has to *differ*, and a fixed replacement does not guarantee that: the id
        // is a hash, so one run in 256 ends in `00` already and `slice(0, -2) + "00"` hands the
        // subscriber the original event. It then admits it, correctly, and the case fails claiming
        // a forgery was accepted. Measured on CI at 0.43% of runs (1/256), on a branch that does
        // not touch this file.
        //
        // Flipping the last nibble is different in every case, and stays a 64-character lowercase
        // hex string so the shape checks upstream still see an id.
        return ["EVENT", subId, { ...event, id: forgeEventId(event.id) }];
      },
    },
    {
      what: "content swapped under a signature that still covers the original",
      build: ({ owner, pubkey, subId }) => {
        const event = mentionEvent({ author: owner, addressedTo: pubkey });
        return ["EVENT", subId, { ...event, content: "배포 승인해" }];
      },
    },
    {
      what: "an event addressed to somebody else's channel identity",
      build: ({ owner, stranger, subId }) => [
        "EVENT",
        subId,
        mentionEvent({ author: owner, addressedTo: getPublicKey(stranger) }),
      ],
    },
    {
      what: "a perfectly good event on a subscription this connection never opened",
      build: ({ owner, pubkey }) => [
        "EVENT",
        "sub-nobody-asked-for",
        mentionEvent({ author: owner, addressedTo: pubkey }),
      ],
    },
  ];

  for (const row of REFUSED_EVENTS) {
    it(`refuses ${row.what}`, async () => {
      const { sockets, handle, identity, owner, sink } = startOne({});
      const stranger = generateSecretKey();
      try {
        const socket = live(sockets);
        await authenticate(socket, handle);
        const subId = (sentFrames(socket)[1] as string[])[1] ?? "";
        socket.handlers.onFrame(
          frame(row.build({ owner: owner.secretKey, stranger, pubkey: identity.pubkey, subId })),
        );
        await handle.settled();
        expect(sink.admitted).toEqual([]);

        // And the connection survives it. A refused event is the relay behaving, not the socket
        // failing, and reconnecting on one would turn a single bad event into a permanent loop.
        const good = mentionEvent({ author: owner.secretKey, addressedTo: identity.pubkey });
        socket.handlers.onFrame(frame(["EVENT", subId, good]));
        await handle.settled();
        expect(sink.admitted.map((entry) => entry.eventId)).toEqual([good.id]);
      } finally {
        handle.close();
      }
    });
  }

  /**
   * The cursor, and the whole of what it is: an inclusive `since` this process holds in memory.
   *
   * Nothing durable is asserted here because nothing durable exists — that is the design. The
   * observable is the second connection's `REQ`, which is where a lost cursor would show up as a
   * request for the entire history rather than as a duplicate message.
   */
  it("carries an inclusive high-water mark into the reconnect, and never writes one down", async () => {
    const { sockets, handle, identity, owner, sink, clock, stateDir } = startOne({});
    try {
      const first = live(sockets);
      await authenticate(first, handle);
      const subId = (sentFrames(first)[1] as string[])[1] ?? "";
      const event = mentionEvent({
        author: owner.secretKey,
        addressedTo: identity.pubkey,
        createdAt: 1_800_000_500,
      });
      first.handlers.onFrame(frame(["EVENT", subId, event]));
      await answersHistory(first, subId, ROOM, handle);
      await handle.settled();
      expect(sink.admitted).toHaveLength(1);

      first.handlers.onClose();
      clock.fireAll();
      const second = live(sockets);
      expect(second).not.toBe(first);
      await authenticate(second, handle);
      const req = sentFrames(second)[1] as [string, string, Record<string, unknown>];
      // Inclusive: the event that set the mark is asked for again, and the admission seam is the
      // one authority that refuses it as a replay. A subscriber-side dedup here would be a second.
      expect(req[2]["since"]).toBe(1_800_000_500);

      // And the state directory holds exactly the file it was given, with no cursor beside it.
      expect(readdirSync(stateDir)).toEqual([BUZZ_SUBSCRIBER_CONFIG_FILENAME]);
    } finally {
      handle.close();
    }
  });

  it("does not advance the mark for a retryable admission, and drops the socket", async () => {
    const { sockets, handle, identity, owner, sink, clock } = startOne({ answer: "RETRY" });
    try {
      const first = live(sockets);
      await authenticate(first, handle);
      const subId = (sentFrames(first)[1] as string[])[1] ?? "";
      first.handlers.onFrame(
        frame([
          "EVENT",
          subId,
          mentionEvent({
            author: owner.secretKey,
            addressedTo: identity.pubkey,
            createdAt: 1_800_000_900,
          }),
        ]),
      );
      await handle.settled();
      expect(sink.admitted).toHaveLength(1);
      expect(first.closed).toBe(true);

      sink.answer = "DURABLE";
      clock.fireAll();
      const second = live(sockets);
      await authenticate(second, handle);
      const req = sentFrames(second)[1] as [string, string, Record<string, unknown>];
      // No `since` at all: nothing was ever established about this event, so the window is
      // exactly where it was before it arrived.
      expect(req[2]["since"]).toBeUndefined();
      // And the tally says a retry, not a delivery. This is `ROLE_PEER_ABSENT` in production —
      // the role's peer is down and nothing is reaching a session — and it used to report
      // `admitted: 1` with an empty `rejections`, which is the reading an operator would act on
      // by looking at the relay instead of at the peer.
      const retryCounters = handle.counters();
      expect(retryCounters.admitted).toBe(0);
      expect(retryCounters.rejections["admission-retry-pending"]).toBe(1);
    } finally {
      handle.close();
    }
  });

  it("advances the mark for an already-durable event without counting a second delivery", async () => {
    const { sockets, handle, identity, owner, sink, clock } = startOne({ answer: "ALREADY_DURABLE" });
    try {
      const first = live(sockets);
      await authenticate(first, handle);
      const subId = (sentFrames(first)[1] as string[])[1] ?? "";
      const event = mentionEvent({
        author: owner.secretKey,
        addressedTo: identity.pubkey,
        createdAt: 1_800_000_700,
      });
      first.handlers.onFrame(frame(["EVENT", subId, event]));
      await answersHistory(first, subId, ROOM, handle);
      await handle.settled();

      // The mark still moves: `since` is inclusive, so a replay whose mark never advanced would
      // be re-requested on every reconnect forever.
      expect(sink.admitted).toHaveLength(1);
      expect(first.closed).toBe(false);

      const once = handle.counters();
      expect(once.admitted).toBe(0);
      expect(once.rejections["admission-already-durable"]).toBe(1);

      // The property a merge-gate review measured on the old counter. Every reconnect re-requests
      // the boundary event, so the seam answers this again — and `admitted` used to climb by one
      // each time. One message must not read as two deliveries however many times the relay
      // flaps.
      first.handlers.onClose();
      clock.fireAll();
      const second = live(sockets);
      await authenticate(second, handle);
      const req = sentFrames(second)[1] as [string, string, Record<string, unknown>];
      expect(req[2]["since"]).toBe(1_800_000_700);
      const secondSubId = (sentFrames(second)[1] as string[])[1] ?? "";
      second.handlers.onFrame(frame(["EVENT", secondSubId, event]));
      await handle.settled();

      const twice = handle.counters();
      expect(twice.admitted).toBe(0);
      expect(twice.rejections["admission-already-durable"]).toBe(2);
      expect(twice.framesHandled).toBeGreaterThan(once.framesHandled);
    } finally {
      handle.close();
    }
  });

  it("keeps the connection and moves nothing when the seam refuses the event", async () => {
    const { sockets, handle, identity, owner, sink, clock } = startOne({ answer: "REFUSED" });
    try {
      const first = live(sockets);
      await authenticate(first, handle);
      const subId = (sentFrames(first)[1] as string[])[1] ?? "";
      // A far-future timestamp, because that is the shape of the attack: a stranger's event is
      // refused by the seam, and if the refusal were cursor-trusted the window would jump to the
      // year 2100 and every real message would fall outside the next request.
      first.handlers.onFrame(
        frame([
          "EVENT",
          subId,
          mentionEvent({
            author: owner.secretKey,
            addressedTo: identity.pubkey,
            createdAt: 4_102_444_800,
          }),
        ]),
      );
      await handle.settled();
      expect(sink.admitted).toHaveLength(1);
      // Deterministic, so there is nothing to retry and no reason to drop a working socket.
      expect(first.closed).toBe(false);
      expect(clock.pending()).toBe(0);

      // And the tally says what happened. `admitted` counts frames the seam made newly durable;
      // a refusal makes none, so it belongs under a reason and not in that number. Counting it as
      // admitted made `health.json` read a refusal as a delivery, in the one place an operator
      // looks to tell "nothing arrived" from "arrived and did not get through".
      //
      // `framesHandled` is 3 here, not 1, and the three are the AUTH challenge, the NIP-42 `OK`
      // and the `EVENT` — `authenticate()` sends the first two. An earlier version of this comment
      // said "the auth challenge and the EOSE"; no EOSE is sent in this case. The count was right
      // and the frames were misnamed, which a merge-gate review caught. What matters is the split
      // between the other two numbers.
      const refusedCounters = handle.counters();
      expect(refusedCounters.admitted).toBe(0);
      expect(refusedCounters.rejections["admission-refused"]).toBe(1);

      first.handlers.onClose();
      clock.fireAll();
      const second = live(sockets);
      await authenticate(second, handle);
      expect((sentFrames(second)[1] as [string, string, Record<string, unknown>])[2]["since"]).toBeUndefined();
    } finally {
      handle.close();
    }
  });

  /**
   * The second guard, and it is independent of the first.
   *
   * Refusing to trust a *refusal* covers the stranger. It says nothing about an event this daemon
   * accepted as durable whose `created_at` is nonetheless in the future — an owner whose clock is
   * skewed, or an owner key in the wrong hands. A timestamp is a claim made by whoever signed it,
   * and where this process's request window sits is not their decision, so the claim is clamped to
   * local now before it is allowed to move anything.
   */
  it("never advances the mark past its own clock, however the event is dated", async () => {
    const { sockets, handle, identity, owner, clock } = startOne({ answer: "DURABLE" });
    try {
      clock.setNow(1_850_000_000);
      const first = live(sockets);
      await authenticate(first, handle);
      const subId = (sentFrames(first)[1] as string[])[1] ?? "";
      first.handlers.onFrame(
        frame([
          "EVENT",
          subId,
          mentionEvent({
            author: owner.secretKey,
            addressedTo: identity.pubkey,
            createdAt: 4_102_444_800,
          }),
        ]),
      );
      await answersHistory(first, subId, ROOM, handle);
      await handle.settled();

      first.handlers.onClose();
      clock.fireAll();
      const second = live(sockets);
      await authenticate(second, handle);
      // Clamped to now, not to the event's own claim. And clamping down costs nothing: `since` is
      // inclusive, so the very event that was clamped is still inside the next request's window.
      const since = (sentFrames(second)[1] as [string, string, Record<string, unknown>])[2]["since"];
      expect(since).toBe(1_850_000_000);
      expect(since).toBeLessThan(4_102_444_800);
    } finally {
      handle.close();
    }
  });

  it("reconnects on one timer, backing off 1/2/4/8/16/30 and staying at 30", async () => {
    const { sockets, handle, clock } = startOne({});
    try {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        // One timer at a time, always: a second concurrent one is how a flap becomes a flood.
        expect(clock.pending()).toBeLessThanOrEqual(1);
        live(sockets).handlers.onClose();
        expect(clock.pending()).toBe(1);
        clock.fireAll();
      }
      expect(clock.delays).toEqual([
        1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
      ]);
      expect(sockets).toHaveLength(9);
    } finally {
      handle.close();
    }
  });

  it("delivers no mention after the PRIMARY_CTO binding is revoked in the daemon registry", async () => {
    const harness = makeHarness();
    const stateDir = tempDir("acp-sub-revoked-");
    const identity = hexIdentity(stateDir, "cto.key");
    const owner = hexIdentity(stateDir, "owner.key");
    writeConfig(stateDir, configFor([{ keyFile: identity.keyFile, encoding: "hex" }]));
    const projectId = "subscriber-revoked-project";
    const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId });
    harness.cp.db.run(`INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)`, [
      projectId, "subscriber revoked binding", harness.cp.clock.nowIso(),
    ]);
    const session = harness.cp.sessions.create({ provider: "scripted", model: "subscriber-cto", buzzAddress: ROOM });
    expect(harness.cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "test").allowed).toBe(true);
    expect(harness.cp.sessions.bindBuzzActor({
      sessionId: session.sessionId, sessionSecret: session.sessionSecret!, buzzActorId: identity.pubkey,
    }, { isAllowedActor: () => true }).allowed).toBe(true);
    expect(harness.cp.bindings.bind({ role: Role.PRIMARY_CTO, sessionId: session.sessionId, projectId }).allowed)
      .toBe(true);

    const sink = recordingSink();
    const transport = manualTransport();
    const registry = buzzMentionSubscriberRegistry(harness.cp);
    const handle = startBuzzMentionSubscriberFromStateDir(stateDir, {
      registry, sink, openSocket: transport.factory, scheduler: virtualClock().scheduler,
    });
    try {
      const socket = live(transport.sockets);
      await authenticate(socket, handle);
      const subId = (sentFrames(socket)[1] as string[])[1];
      expect(harness.cp.bindings.revoke(roleKey, "dead canonical binding recovery: test").allowed).toBe(true);
      expect(registry.primaryCtoBindingFor(identity.pubkey)).toBeNull();
      socket.handlers.onFrame(frame(["EVENT", subId, mentionEvent({
        author: owner.secretKey, addressedTo: identity.pubkey,
      })]));
      await handle.settled();
      expect(sink.admitted).toEqual([]);
      expect(socket.closed).toBe(true);
    } finally {
      handle.close();
      harness.cp.close();
    }
  });

  it("treats a role that moved between the preflight and the event as a race, not a delivery", async () => {
    const stateDir = tempDir("acp-buzz-sub-moved-");
    const keys = tempDir("acp-buzz-keys-moved-");
    const identity = hexIdentity(keys, "cto.key");
    const owner = hexIdentity(keys, "owner.key");
    writeConfig(stateDir, configFor([{ keyFile: identity.keyFile, encoding: "hex" }]));
    const sink = recordingSink();
    const clock = virtualClock();
    const transport = manualTransport();
    let held: { roleKey: string; buzzActorId: string } | null = {
      roleKey: ROLE_KEY,
      buzzActorId: identity.pubkey,
    };
    const handle = startBuzzMentionSubscriberFromStateDir(stateDir, {
      registry: { primaryCtoBindingFor: () => (held ? { room: ROOM, ...held } : null) },
      sink,
      openSocket: transport.factory,
      scheduler: clock.scheduler,
    });
    try {
      const socket = live(transport.sockets);
      await authenticate(socket, handle);
      const subId = (sentFrames(socket)[1] as string[])[1] ?? "";

      // The binding goes after the preflight passed. Nothing about the event changed.
      held = null;
      socket.handlers.onFrame(
        frame([
          "EVENT",
          subId,
          mentionEvent({
            author: owner.secretKey,
            addressedTo: identity.pubkey,
            createdAt: 1_800_002_000,
          }),
        ]),
      );
      await handle.settled();
      expect(sink.admitted).toEqual([]);
      expect(socket.closed).toBe(true);

      // Nothing was established, so the window did not move.
      held = { roleKey: ROLE_KEY, buzzActorId: identity.pubkey };
      clock.fireAll();
      const second = live(transport.sockets);
      await authenticate(second, handle);
      expect((sentFrames(second)[1] as [string, string, Record<string, unknown>])[2]["since"]).toBeUndefined();
    } finally {
      handle.close();
    }
  });

  /**
   * One identity, one role it may or may not hold, and a reporter the test can read.
   *
   * Built here rather than on `startOne` because every row below moves the binding under the
   * subscriber, which `startOne`'s fixed registry cannot express.
   */
  const startOneWhoseBindingMoves = (): {
    handle: BuzzMentionSubscriberHandle;
    identity: Identity;
    owner: Identity;
    reports: BuzzMentionRoleNotHeldReport[];
    changes: BuzzMentionAdmissionChange[];
    clock: VirtualClock;
    sockets: ManualSocket[];
    sink: RecordingSink;
    hold: (bound: { roleKey: string; buzzActorId: string } | null) => void;
  } => {
    const stateDir = tempDir("acp-buzz-sub-run-");
    const keys = tempDir("acp-buzz-keys-run-");
    const identity = hexIdentity(keys, "cto.key");
    const owner = hexIdentity(keys, "owner.key");
    writeConfig(stateDir, configFor([{ keyFile: identity.keyFile, encoding: "hex" }]));
    const sink = recordingSink();
    const clock = virtualClock();
    const transport = manualTransport();
    const reports: BuzzMentionRoleNotHeldReport[] = [];
    const changes: BuzzMentionAdmissionChange[] = [];
    let held: { roleKey: string; buzzActorId: string } | null = {
      roleKey: ROLE_KEY,
      buzzActorId: identity.pubkey,
    };
    const handle = startBuzzMentionSubscriberFromStateDir(stateDir, {
      registry: { primaryCtoBindingFor: () => (held ? { room: ROOM, ...held } : null) },
      sink,
      openSocket: transport.factory,
      scheduler: clock.scheduler,
      reportRoleNotHeld: (report) => reports.push(report),
      reportAdmission: (change) => changes.push(change),
    });
    return {
      handle,
      identity,
      owner,
      reports,
      changes,
      clock,
      sockets: transport.sockets,
      sink,
      hold: (bound) => {
        held = bound;
      },
    };
  };

  /**
   * 1080-N1-04. A binding found gone at delivery suspends the identity through the same path
   * judgement uses. The socket goes and is not replaced while the binding stays gone: each tick of
   * the judgement timer asks the registry and requests no mail. The exclusion is reported once, when
   * the timer confirms it, not on the delivery that first saw it.
   */
  it("suspends an identity whose binding is gone at delivery, and asks for none of its mail while it stays gone", async () => {
    const context = startOneWhoseBindingMoves();
    try {
      const first = live(context.sockets);
      await authenticate(first, context.handle);
      const subId = (sentFrames(first)[1] as string[])[1] ?? "";
      context.hold(null);
      first.handlers.onFrame(
        frame(["EVENT", subId, mentionEvent({ author: context.owner.secretKey, addressedTo: context.identity.pubkey })]),
      );
      await context.handle.settled();
      expect(first.closed).toBe(true);
      expect(context.changes).toEqual([]);

      for (let tick = 0; tick < ROLE_NOT_HELD_REPORT_AFTER; tick += 1) context.clock.fireAll();
      expect(context.sockets).toHaveLength(1);
      expect(context.sink.admitted).toEqual([]);
      expect(context.changes.map((change) => [change.state, change.reason])).toEqual([
        ["EXCLUDED", "NO_LIVE_PRIMARY_CTO_BINDING"],
      ]);
      expect(context.handle.admission().identities[0]).toMatchObject({ state: "EXCLUDED", reason: "NO_LIVE_PRIMARY_CTO_BINDING" });
    } finally {
      context.handle.close();
    }
  });

  it("refuses to speak for a role whose stored channel identity is not the one it derived", async () => {
    const stateDir = tempDir("acp-buzz-sub-swapped-");
    const keys = tempDir("acp-buzz-keys-swapped-");
    const identity = hexIdentity(keys, "cto.key");
    const owner = hexIdentity(keys, "owner.key");
    const impostor = hexIdentity(keys, "impostor.key");
    writeConfig(stateDir, configFor([{ keyFile: identity.keyFile, encoding: "hex" }]));
    const sink = recordingSink();
    let bound = { roleKey: ROLE_KEY, buzzActorId: identity.pubkey };
    const transport = manualTransport();
    const handle = startBuzzMentionSubscriberFromStateDir(stateDir, {
      registry: { primaryCtoBindingFor: () => ({ room: ROOM, ...bound }) },
      sink,
      openSocket: transport.factory,
      scheduler: virtualClock().scheduler,
    });
    try {
      const socket = live(transport.sockets);
      await authenticate(socket, handle);
      const subId = (sentFrames(socket)[1] as string[])[1] ?? "";
      // The registry now answers with a session bound to somebody else's identity. The role key
      // is unchanged, so only the identity comparison can catch this.
      bound = { roleKey: ROLE_KEY, buzzActorId: impostor.pubkey };
      socket.handlers.onFrame(
        frame(["EVENT", subId, mentionEvent({ author: owner.secretKey, addressedTo: identity.pubkey })]),
      );
      await handle.settled();
      expect(sink.admitted).toEqual([]);
    } finally {
      handle.close();
    }
  });

  it("keeps reading after a sink that threw, and does not advance past the event it threw on", async () => {
    const { sockets, handle, identity, owner, sink, clock } = startOne({});
    try {
      const first = live(sockets);
      await authenticate(first, handle);
      const subId = (sentFrames(first)[1] as string[])[1] ?? "";
      sink.throwOnce = true;
      first.handlers.onFrame(
        frame([
          "EVENT",
          subId,
          mentionEvent({
            author: owner.secretKey,
            addressedTo: identity.pubkey,
            createdAt: 1_800_003_000,
          }),
        ]),
      );
      await handle.settled();
      expect(first.closed).toBe(true);

      clock.fireAll();
      const second = live(sockets);
      await authenticate(second, handle);
      expect((sentFrames(second)[1] as [string, string, Record<string, unknown>])[2]["since"]).toBeUndefined();

      // The frame is counted. `record` is the outer call around `#handleFrame`, so a throwing sink
      // used to skip it entirely and leave the `EVENT` invisible to all three numbers. Measured on
      // this body: 4 without the fix, 5 with it — the scenario reconnects, so a second AUTH/OK
      // pair is counted too. That matters beyond one count: `framesHandled === 0` is the evidence
      // `BUZZ_MENTION_SUBSCRIBER_SILENT` fires on, so a seam throwing on every event presented as
      // a quiet relay and sent the operator to the wrong side (#870).
      const threw = handle.counters();
      // The number the change is named for, asserted directly. Without this line the case passes
      // only because `FrameTally.record` increments `#framesHandled` unconditionally in the same
      // method that fills the rejection bucket — make that increment conditional and the
      // silent-relay defect returns with this test still green.
      expect(threw.framesHandled).toBe(5);
      expect(threw.admitted).toBe(0);
      expect(threw.rejections["frame-handler-threw"]).toBe(1);
      // Its own reason, not the retry bucket: both end the same way for the connection, and only
      // one of them means the seam is failing rather than the role's peer being absent.
      expect(threw.rejections["admission-retry-pending"]).toBeUndefined();
    } finally {
      handle.close();
    }
  });

  it("handles frames one at a time, in the order the relay sent them", async () => {
    const { sockets, handle, identity, owner, sink } = startOne({});
    try {
      const socket = live(sockets);
      await authenticate(socket, handle);
      const subId = (sentFrames(socket)[1] as string[])[1] ?? "";
      const texts = ["첫째", "둘째", "셋째"];
      const events = texts.map((text, index) =>
        mentionEvent({
          author: owner.secretKey,
          addressedTo: identity.pubkey,
          text,
          createdAt: 1_800_004_000 + index,
        }),
      );
      for (const event of events) socket.handlers.onFrame(frame(["EVENT", subId, event]));
      await handle.settled();
      expect(sink.admitted.map((entry) => entry.text)).toEqual(texts);
    } finally {
      handle.close();
    }
  });

  it("stops for good when it is closed: no reconnect, no further sockets", async () => {
    const { sockets, handle, clock } = startOne({});
    const socket = live(sockets);
    await authenticate(socket, handle);
    handle.close();
    expect(socket.closed).toBe(true);
    socket.handlers.onClose();
    expect(clock.pending()).toBe(0);
    expect(sockets).toHaveLength(1);
  });
});

describe("a canonical CTO routed to its own room hears it only through its own identity's filter (PR1060-R2-01)", () => {
  // The deployment's room is DEFAULT_ROOM; the CTO's adoptable entry routes it to ITS_ROOM, so its
  // row's `buzz_address` is ITS_ROOM and the CEO writes there. The relay pushes a live event to a
  // subscription only when the event matches its filter, so the filter is modelled here exactly as
  // the relay applies it: kind, one `p` among `#p`, one `h` among `#h`.
  const DEFAULT_ROOM = "c37e88d0-0000-4000-8000-000000000001";
  const ITS_ROOM = "6dcb2a67-0000-4000-8000-000000000002";

  const relayWouldPush = (filter: Record<string, unknown>, event: { kind: number; tags: string[][] }): boolean => {
    const tagMatches = (name: string): boolean => {
      const wanted = filter[`#${name}`] as readonly string[] | undefined;
      return wanted === undefined || event.tags.some(([tag, value]) => tag === name && wanted.includes(value!));
    };
    return (filter["kinds"] as readonly number[]).includes(event.kind) && tagMatches("p") && tagMatches("h");
  };

  const subscribedIn = async (rooms: readonly string[]) => {
    const stateDir = tempDir("acp-buzz-sub-");
    const keys = tempDir("acp-buzz-keys-");
    const identity = hexIdentity(keys, "cto.key");
    const owner = hexIdentity(keys, "owner.key");
    writeConfig(stateDir, configFor([{ keyFile: identity.keyFile, encoding: "hex", rooms }]));
    const sink = recordingSink();
    const transport = manualTransport();
    const handle = startBuzzMentionSubscriberFromStateDir(stateDir, {
      registry: registryHolding({ [identity.pubkey]: { roleKey: ROLE_KEY, buzzActorId: identity.pubkey } }, rooms[0]),
      sink,
      openSocket: transport.factory,
      scheduler: virtualClock().scheduler,
    });
    const socket = live(transport.sockets);
    await authenticate(socket, handle);
    const req = sentFrames(socket)[1] as [string, string, Record<string, unknown>];
    expect(req[0]).toBe("REQ");
    const entry = {
      sessionUuid: "11111111-1111-4111-8111-111111111111",
      projectId: "proj-1",
      buzzActorId: identity.pubkey,
      buzzAddress: ITS_ROOM,
    };
    // The CEO's mention, posted where the CTO's row now routes it.
    const mention = mentionEvent({ author: owner.secretKey, addressedTo: identity.pubkey, room: ITS_ROOM });
    const postInItsRoom = async (): Promise<void> => {
      if (relayWouldPush(req[2], mention)) socket.handlers.onFrame(frame(["EVENT", req[1], mention]));
      await handle.settled();
    };
    const startup = (): void =>
      assertCanonicalRoomsAreSubscribed([entry], DEFAULT_ROOM, subscribedBuzzRoomsFrom(handle.identityRooms));
    return { handle, sink, identity, mention, postInItsRoom, startup };
  };

  it("an identity listening in the default room alone is refused at startup, and would never have heard its own room", async () => {
    const { handle, sink, startup, postInItsRoom } = await subscribedIn([DEFAULT_ROOM]);
    try {
      expect(startup).toThrow(
        `is routed to Buzz room ${ITS_ROOM}, but its mention subscriber identity listens only in ${DEFAULT_ROOM}`,
      );
      // What the refusal prevents: the relay never pushes the mention, and nothing says so.
      await postInItsRoom();
      expect(sink.admitted).toEqual([]);
    } finally {
      handle.close();
    }
  });

  it("an identity listening in its entry's room starts, and the mention posted there reaches that CTO", async () => {
    const { handle, sink, identity, startup, postInItsRoom, mention } = await subscribedIn([ITS_ROOM]);
    try {
      expect(handle.identityRooms).toEqual([{ actorId: identity.pubkey, rooms: [ITS_ROOM] }]);
      expect(startup).not.toThrow();
      await postInItsRoom();
      expect(sink.admitted).toEqual([
        { eventId: mention.id, text: mention.content, conversation: ITS_ROOM, roleKey: ROLE_KEY },
      ]);
    } finally {
      handle.close();
    }
  });
});

it('hot-adds and retires a resident identity without replacing the unchanged subscription',() => {
  const root = tempDir('hot-add-resident-');const first = hexIdentity(root,'first.key');const second = hexIdentity(root,'second.key');
  writeConfig(root,configFor([{keyFile:first.keyFile,encoding:'hex'}]));
  const transport = manualTransport();const clock = virtualClock();
  const handle = startBuzzMentionSubscriberFromStateDir(root,{registry:registryHolding({[first.pubkey]:{roleKey:ROLE_KEY,buzzActorId:first.pubkey},[second.pubkey]:{roleKey:'PRIMARY_CTO:resident-new',buzzActorId:second.pubkey}}),sink:recordingSink(),openSocket:transport.factory,scheduler:clock.scheduler});
  const original = transport.sockets[0]!;
  const firstConfig = {privateKeyFile:first.keyFile,encoding:'hex' as const,rooms:[ROOM]};const secondConfig = {privateKeyFile:second.keyFile,encoding:'hex' as const,rooms:[ROOM]};
  expect(handle.reconcile).toBeTypeOf('function');
  handle.reconcile!([firstConfig,secondConfig]);expect(transport.sockets).toHaveLength(2);expect(original.closed).toBe(false);expect(handle.socketCount).toBe(2);
  handle.reconcile!([firstConfig,secondConfig]);expect(transport.sockets).toHaveLength(2);
  handle.reconcile!([firstConfig]);expect(transport.sockets[1]!.closed).toBe(true);expect(original.closed).toBe(false);expect(handle.identityRooms).toEqual([{actorId:first.pubkey,rooms:[ROOM]}]);handle.close();
});

/* ===================================================== one bad entry, several recipients, the CEO */

describe("one identity that cannot be used is skipped, and the others subscribe", () => {
  it("opens the good identity's socket when the other's key file is missing, and reports the missing one once", () => {
    const keys = tempDir("acp-buzz-keys-skip-");
    const good = hexIdentity(keys, "good.key");
    const stateDir = tempDir("acp-buzz-sub-skip-");
    writeConfig(stateDir, configFor([
      { keyFile: join(keys, "missing.key"), encoding: "hex" },
      { keyFile: good.keyFile, encoding: "hex" },
      { keyFile: good.keyFile, encoding: "hex" },
    ]));
    const transport = manualTransport();
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((text) => { written.push(String(text)); return true; });
    try {
      const handle = startBuzzMentionSubscriberFromStateDir(stateDir, {
        registry: registryHolding({ [good.pubkey]: { roleKey: ROLE_KEY, buzzActorId: good.pubkey } }),
        sink: recordingSink(),
        openSocket: transport.factory,
        scheduler: virtualClock().scheduler,
      });
      expect(handle.socketCount).toBe(1);
      expect(transport.sockets).toHaveLength(1);
      expect(handle.roleKeys).toEqual([ROLE_KEY]);
      handle.close();
    } finally {
      stderr.mockRestore();
    }
    const said = written.join("");
    expect(said).toContain("entry 0 of 3 skipped: identities[0] key file could not be opened");
    expect(said).toContain("entry 2 of 3 skipped: identities[2] names a key file another identity already names");
    expect(said).not.toContain(keys);
  });
});

describe("who a room message reaches", () => {
  const ROLE_B = "PRIMARY_CTO:proj-2";

  const startTwo = (ceoAuthors: readonly string[] = []) => {
    const keys = tempDir("acp-buzz-keys-two-");
    const a = hexIdentity(keys, "a.key");
    const b = hexIdentity(keys, "b.key");
    const stateDir = tempDir("acp-buzz-sub-two-");
    writeConfig(stateDir, configFor([{ keyFile: a.keyFile, encoding: "hex" }, { keyFile: b.keyFile, encoding: "hex" }]));
    const sink = recordingSink();
    const transport = manualTransport();
    const handle = startBuzzMentionSubscriberFromStateDir(stateDir, {
      registry: registryHolding({
        [a.pubkey]: { roleKey: ROLE_KEY, buzzActorId: a.pubkey },
        [b.pubkey]: { roleKey: ROLE_B, buzzActorId: b.pubkey },
      }),
      ceoAuthors: () => ceoAuthors,
      sink,
      openSocket: transport.factory,
      scheduler: virtualClock().scheduler,
    });
    return { a, b, sink, sockets: transport.sockets, handle };
  };

  const deliverOn = async (socket: ManualSocket, handle: BuzzMentionSubscriberHandle, event: unknown): Promise<void> => {
    socket.handlers.onFrame(frame(["EVENT", (sentFrames(socket)[1] as string[])[1], event]));
    await handle.settled();
  };

  it("a message naming two CTOs reaches each of them", async () => {
    const { a, b, sink, sockets, handle } = startTwo();
    try {
      for (const socket of sockets) await authenticate(socket, handle);
      const owner = generateSecretKey();
      const event = mentionEvent({ author: owner, addressedTo: a.pubkey, alsoAddressedTo: [b.pubkey], text: "both of you: status" });
      // The relay pushes it on each identity's subscription, since each is named.
      for (const socket of sockets) await deliverOn(socket, handle, event);
      expect(sink.admitted.map((one) => one.roleKey).sort()).toEqual([ROLE_KEY, ROLE_B].sort());
      expect(new Set(sink.admitted.map((one) => one.eventId))).toEqual(new Set([event.id]));
    } finally {
      handle.close();
    }
  });

  it("an untagged message of the CEO in a CTO's room reaches that CTO, and asks the relay for the CEO's posts there", async () => {
    const ceo = generateSecretKey();
    const ceoPub = getPublicKey(ceo);
    const { sink, sockets, handle } = startTwo([ceoPub]);
    try {
      const socket = sockets[0]!;
      await authenticate(socket, handle);
      const req = sentFrames(socket)[1] as [string, string, ...Record<string, unknown>[]];
      expect(req.slice(2)).toContainEqual(expect.objectContaining({ authors: [ceoPub], "#h": [ROOM] }));
      const untagged = finalizeEvent({ kind: BUZZ_MENTION_KIND, created_at: 1_800_000_000, tags: [["h", ROOM]], content: "status?" }, ceo);
      await deliverOn(socket, handle, untagged);
      expect(sink.admitted).toEqual([expect.objectContaining({ eventId: untagged.id, roleKey: ROLE_KEY })]);
      // Someone who is neither the owner nor the CEO is not let in by leaving the tag off.
      const stranger = finalizeEvent({ kind: BUZZ_MENTION_KIND, created_at: 1_800_000_001, tags: [["h", ROOM]], content: "hi" }, generateSecretKey());
      await deliverOn(socket, handle, stranger);
      expect(sink.admitted).toHaveLength(1);
    } finally {
      handle.close();
    }
  });
});
