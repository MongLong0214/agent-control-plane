import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";

import type { BuzzMentionEvent } from "../../src/buzz/buzz-mention-subscriber.ts";
import { answeredEose, markerRoom, pushedLive } from "./buzz-mention-relay.ts";

/**
 * A relay on a real loopback TCP socket (#1283), speaking just enough RFC 6455, NIP-01 and NIP-42
 * for the daemon's own `nativeRelaySocketFactory` and Node's `WebSocket`: a challenge on connect,
 * `OK` for any `AUTH`, stored events then `EOSE` for a `REQ`, live pushes to open subscriptions,
 * and `CLOSE`. Nothing here is the live relay; it runs inside the test process only.
 *
 * Its point is the two ways a connection can go quiet while TCP stays ESTABLISHED, set per
 * connection: `silent` answers and delivers nothing at all, and `noLivePush` still answers every
 * request but stops pushing newly published events to the subscriptions already open on it. A
 * subscription limit and a store-only publish cover the review's other cases: a relay that refuses
 * every probe, and one event the live push skipped while later ones arrived. `withholdEose` answers
 * a request's stored events and keeps its `EOSE` until a test releases it: a probe answered late, or
 * never. `until` and `limit` are honoured, so a probe that pages is answered page by page.
 */
export interface LocalRelayConnection {
  readonly socket: Socket;
  /** Whether the TCP connection is still open on the relay's side. */
  open: boolean;
  authenticatedAs: string | null;
  silent: boolean;
  noLivePush: boolean;
  readonly subscriptions: Map<string, readonly Record<string, unknown>[]>;
  /** Every `REQ` this connection received while answering, in order. */
  readonly requests: { readonly id: string; readonly filters: readonly Record<string, unknown>[] }[];
  /** Every `CLOSE` this connection received while answering, by subscription id. */
  readonly closes: string[];
  /** Every `REQ` the relay ended with `CLOSED` for the subscription limit, by subscription id. */
  readonly refused: string[];
  /** How many of the next `REQ`s get their stored events but not their `EOSE`, which waits in `withheld`. */
  withholdEose: number;
  /** The `REQ`s whose `EOSE` is withheld, by subscription id, oldest first. */
  readonly withheld: string[];
  /** Sends the `EOSE` withheld from `id`. */
  release(id: string): void;
}

export interface LocalWebSocketRelay {
  /** `ws://127.0.0.1:<port>` (`wss://` when started with `tls`): the address a test's socket factory dials. */
  readonly url: string;
  readonly connections: LocalRelayConnection[];
  /** Connections opened from now on start silent; existing ones are unchanged. */
  silentForNewConnections: boolean;
  /**
   * How many subscriptions one connection may hold open, on every connection; `null` for no limit.
   * A `REQ` past it is ended with `CLOSED` and `restricted: too many subscriptions`, as a relay does.
   */
  maxSubscriptionsPerConnection: number | null;
  /**
   * How many of the next history `REQ`s (those that ask the answer marker) fail as the live relay fails a query:
   * `EOSE` at once, no answer marker.
   * With `failAfterFirstFilter`, the first filter's events are sent before that `EOSE`.
   */
  failQueries: number;
  failAfterFirstFilter: boolean;
  /** A room event pushed live while a failing `REQ`'s queries run: on that request too, before its `EOSE`, if it is one the relay pushes on. */
  liveWhileFailing: BuzzMentionEvent | null;
  /** Frames one `REQ`'s stored events may fill before it stops with no `EOSE`, newest first; `null` (the default) for no bound. */
  sendBuffer: number | null;
  /** How the relay answers an `EVENT` a client publishes, with its `OK`, now or once a promise settles; `null` (the default) answers nothing. */
  onEvent:
    | ((
        event: BuzzMentionEvent,
        connection: LocalRelayConnection,
      ) => { readonly ok: boolean; readonly message: string } | Promise<{ readonly ok: boolean; readonly message: string }>)
    | null;
  /**
   * Stores an event and pushes it to every matching subscription on an answering connection.
   * `push: false` stores it only: a request finds it, and no open subscription is told.
   */
  publish(event: BuzzMentionEvent, options?: { readonly push?: boolean }): void;
  close(): Promise<void>;
}

const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OPCODE_TEXT = 0x1;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;

const frameOf = (opcode: number, payload: Buffer): Buffer => {
  const length = payload.length;
  if (length < 126) return Buffer.concat([Buffer.from([0x80 | opcode, length]), payload]);
  if (length < 65_536) return Buffer.concat([Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff]), payload]);
  const header = Buffer.alloc(10);
  header[0] = 0x80 | opcode;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(length), 2);
  return Buffer.concat([header, payload]);
};

/** Reads whole client frames off `state.buffer`; a partial frame stays for the next chunk. */
const readFrames = (state: { buffer: Buffer }): { opcode: number; payload: Buffer }[] => {
  const frames: { opcode: number; payload: Buffer }[] = [];
  for (;;) {
    const buffer = state.buffer;
    if (buffer.length < 2) return frames;
    const opcode = buffer[0]! & 0x0f;
    const masked = (buffer[1]! & 0x80) !== 0;
    let length = buffer[1]! & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buffer.length < 4) return frames;
      length = buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buffer.length < 10) return frames;
      length = Number(buffer.readBigUInt64BE(2));
      offset = 10;
    }
    const maskAt = offset;
    if (masked) offset += 4;
    if (buffer.length < offset + length) return frames;
    const payload = Buffer.from(buffer.subarray(offset, offset + length));
    if (masked) for (let i = 0; i < payload.length; i += 1) payload[i] = payload[i]! ^ buffer[maskAt + (i % 4)]!;
    frames.push({ opcode, payload });
    state.buffer = buffer.subarray(offset + length);
  }
};

const tagValues = (event: BuzzMentionEvent, name: string): string[] =>
  event.tags.filter((tag) => tag[0] === name).map((tag) => tag[1] ?? "");

const matches = (filter: Record<string, unknown>, event: BuzzMentionEvent): boolean => {
  const kinds = filter["kinds"] as readonly number[] | undefined;
  if (kinds && !kinds.includes(event.kind)) return false;
  const authors = filter["authors"] as readonly string[] | undefined;
  if (authors && !authors.includes(event.pubkey)) return false;
  for (const name of ["p", "h", "e"]) {
    const wanted = filter[`#${name}`] as readonly string[] | undefined;
    if (wanted && !tagValues(event, name).some((value) => wanted.includes(value))) return false;
  }
  const since = filter["since"];
  const until = filter["until"];
  return (typeof since !== "number" || event.created_at >= since) && (typeof until !== "number" || event.created_at <= until);
};

/** `tls`: a key and certificate to serve `wss://` with, for a client that dials the relay by URL as a channel process does. */
export const startLocalWebSocketRelay = async (
  options: { readonly tls?: { readonly key: string | Buffer; readonly cert: string | Buffer } } = {},
): Promise<LocalWebSocketRelay> => {
  const stored: BuzzMentionEvent[] = [];
  const connections: LocalRelayConnection[] = [];
  const refuse = (_request: unknown, response: { writeHead(status: number): { end(): void } }): void => {
    response.writeHead(426).end();
  };
  const server = options.tls === undefined ? createServer(refuse) : createTlsServer(options.tls, refuse);

  /**
   * The stored events a `REQ` is answered with. A filter's `limit` keeps its newest that many, as a
   * relay does; with no limit anywhere, every match in the order stored, as before.
   */
  const answer = (filters: readonly Record<string, unknown>[]): BuzzMentionEvent[] => {
    if (!filters.some((filter) => typeof filter["limit"] === "number")) {
      return stored.filter((one) => filters.some((filter) => matches(filter, one)));
    }
    const picked = new Map<string, BuzzMentionEvent>();
    for (const filter of filters) {
      const limit = filter["limit"];
      const found = stored.filter((one) => matches(filter, one));
      const kept = typeof limit === "number" ? [...found].sort((a, b) => b.created_at - a.created_at).slice(0, limit) : found;
      for (const one of kept) picked.set(one.id, one);
    }
    return [...picked.values()];
  };

  const say = (connection: LocalRelayConnection, message: unknown[]): void => {
    if (connection.silent || !connection.open) return;
    connection.socket.write(frameOf(OPCODE_TEXT, Buffer.from(JSON.stringify(message), "utf8")));
  };

  const onText = (connection: LocalRelayConnection, text: string): void => {
    const message = JSON.parse(text) as unknown[];
    if (message[0] === "AUTH") {
      const auth = message[1] as { id: string; pubkey: string };
      connection.authenticatedAs = auth.pubkey;
      say(connection, ["OK", auth.id, true, ""]);
    } else if (message[0] === "REQ") {
      const id = message[1] as string;
      const filters = message.slice(2) as Record<string, unknown>[];
      const limit = relay.maxSubscriptionsPerConnection;
      if (limit !== null && !connection.subscriptions.has(id) && connection.subscriptions.size >= limit) {
        connection.refused.push(id);
        say(connection, ["CLOSED", id, "restricted: too many subscriptions"]);
        return;
      }
      connection.requests.push({ id, filters });
      connection.subscriptions.set(id, filters);
      if (relay.failQueries > 0 && markerRoom(filters) !== null) {
        relay.failQueries -= 1;
        if (relay.failAfterFirstFilter) for (const event of answer(filters.slice(0, 1))) say(connection, ["EVENT", id, event]);
        if (relay.liveWhileFailing !== null && pushedLive(filters)) say(connection, ["EVENT", id, relay.liveWhileFailing]);
        say(connection, ["EOSE", id]);
        return;
      }
      // The answer marker comes last, after every filter's results, as on the live relay.
      const ends = answeredEose(id, markerRoom(filters));
      const bound = relay.sendBuffer;
      if (bound !== null) {
        // As the live relay: stored events newest first into a bounded send buffer, and at the bound
        // the request stops there, with no `EOSE`.
        const newest = answer(filters).sort((a, b) => b.created_at - a.created_at);
        for (const event of newest.slice(0, bound)) say(connection, ["EVENT", id, event]);
        if (newest.length + ends.length - 1 >= bound) return;
      } else {
        for (const event of answer(filters)) say(connection, ["EVENT", id, event]);
      }
      for (const end of ends.slice(0, -1)) say(connection, end);
      if (connection.withholdEose > 0) {
        connection.withholdEose -= 1;
        connection.withheld.push(id);
      } else {
        say(connection, ["EOSE", id]);
      }
    } else if (message[0] === "EVENT" && relay.onEvent !== null) {
      const event = message[1] as BuzzMentionEvent;
      const answer = relay.onEvent(event, connection);
      if (answer instanceof Promise) void answer.then(({ ok, message: said }) => say(connection, ["OK", event.id, ok, said]));
      else say(connection, ["OK", event.id, answer.ok, answer.message]);
    } else if (message[0] === "CLOSE") {
      connection.closes.push(message[1] as string);
      connection.subscriptions.delete(message[1] as string);
    }
  };

  server.on("upgrade", (request, socket: Socket, head: Buffer) => {
    const key = request.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(`${key}${WEBSOCKET_GUID}`).digest("base64");
    socket.write(
      ["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"),
    );
    const connection: LocalRelayConnection = {
      socket,
      open: true,
      authenticatedAs: null,
      silent: relay.silentForNewConnections,
      noLivePush: false,
      subscriptions: new Map(),
      requests: [],
      closes: [],
      refused: [],
      withholdEose: 0,
      withheld: [],
      release: (id) => say(connection, ["EOSE", id]),
    };
    connections.push(connection);
    const state = { buffer: Buffer.alloc(0) };
    const onData = (chunk: Buffer): void => {
      state.buffer = Buffer.concat([state.buffer, chunk]);
      for (const frame of readFrames(state)) {
        // A silent relay end reads nothing, closing handshakes included: the TCP stays open.
        if (connection.silent) continue;
        if (frame.opcode === OPCODE_TEXT) onText(connection, frame.payload.toString("utf8"));
        else if (frame.opcode === OPCODE_PING) socket.write(frameOf(0xa, frame.payload));
        else if (frame.opcode === OPCODE_CLOSE) {
          socket.write(frameOf(OPCODE_CLOSE, Buffer.alloc(0)));
          socket.end();
        }
      }
    };
    socket.on("data", onData);
    socket.on("close", () => {
      connection.open = false;
    });
    socket.on("error", () => {
      connection.open = false;
    });
    if (head.length > 0) onData(head);
    say(connection, ["AUTH", `challenge-${connections.length}`]);
  });

  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const { port } = server.address() as AddressInfo;

  const relay: LocalWebSocketRelay = {
    url: `${options.tls === undefined ? "ws" : "wss"}://127.0.0.1:${port}`,
    connections,
    silentForNewConnections: false,
    maxSubscriptionsPerConnection: null,
    sendBuffer: null,
    failQueries: 0,
    failAfterFirstFilter: false,
    liveWhileFailing: null,
    onEvent: null,
    publish: (event, options) => {
      stored.push(event);
      if (options?.push === false) return;
      for (const connection of connections) {
        if (connection.noLivePush) continue;
        for (const [id, filters] of connection.subscriptions) {
          if (pushedLive(filters) && filters.some((filter) => matches(filter, event))) say(connection, ["EVENT", id, event]);
        }
      }
    },
    close: async () => {
      for (const connection of connections) connection.socket.destroy();
      await new Promise<void>((closed) => server.close(() => closed()));
    },
  };
  return relay;
};
