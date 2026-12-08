/**
 * A Buzz relay for the channel properties: it stores what is published, answers a subscription by its filters the way a
 * relay does (stored matches in an order the test's generator picks, then EOSE), answers one-shot questions (a thread, a
 * parent, a keepalive probe) from the same store, accepts the channel's AUTH and its publishes, and can drop a connection.
 * Time is a fake scheduler the test moves.
 */
import type { ChannelScheduler } from "../../src/buzz/buzz-channel.ts";
import type { BuzzRelaySocketFactory, BuzzRelaySocketHandlers } from "../../src/buzz/buzz-mention-subscriber.ts";
import type { Random } from "./random.ts";

export interface RelayEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

type Filter = Record<string, unknown>;

interface Connection {
  open: boolean;
  handlers: BuzzRelaySocketHandlers;
  /** The channel's live subscription on this connection, once it asked for one. */
  subscription: { id: string; filters: Filter[] } | null;
}

export const matches = (event: RelayEvent, filter: Filter): boolean => {
  const tagged = (name: string) => event.tags.filter((tag) => tag[0] === name).map((tag) => tag[1]);
  const list = (key: string) => filter[key] as readonly unknown[] | undefined;
  if (list("kinds") && !list("kinds")!.includes(event.kind)) return false;
  if (list("ids") && !list("ids")!.includes(event.id)) return false;
  if (list("authors") && !list("authors")!.includes(event.pubkey)) return false;
  for (const name of ["p", "h", "e"]) {
    const wanted = list(`#${name}`);
    if (wanted && !tagged(name).some((value) => wanted.includes(value))) return false;
  }
  if (typeof filter["since"] === "number" && event.created_at < filter["since"]) return false;
  if (typeof filter["until"] === "number" && event.created_at > filter["until"]) return false;
  return true;
};

export interface FakeScheduler extends ChannelScheduler {
  /** Moves time forward by `ms`, firing every timer that falls due on the way, in order. */
  advance(ms: number): void;
}

export const fakeScheduler = (startSeconds: number): FakeScheduler => {
  let ms = startSeconds * 1000;
  let next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout: (fn, delay) => {
      const id = next++;
      timers.set(id, { at: ms + delay, fn });
      return id;
    },
    clearTimeout: (handle) => void timers.delete(handle as number),
    nowSeconds: () => Math.floor(ms / 1000),
    advance(by) {
      const target = ms + by;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        ms = Math.max(ms, due[1].at);
        due[1].fn();
      }
      ms = target;
    },
  };
};

export class FakeBuzzRelay {
  readonly stored: RelayEvent[] = [];
  readonly #connections: Connection[] = [];
  readonly #rng: Random;
  /** How the relay answers the channel's own publishes: accepted (stored and echoed), or never answered. */
  publishAnswer: "accept" | "silent" = "accept";
  /** Publishes the relay accepted from the channel, in order. */
  readonly accepted: RelayEvent[] = [];

  constructor(rng: Random) {
    this.#rng = rng;
  }

  readonly openSocket: BuzzRelaySocketFactory = (_url, handlers) => {
    const connection: Connection = { open: true, handlers, subscription: null };
    this.#connections.push(connection);
    const push = (frame: unknown[]): void => {
      if (connection.open) handlers.onFrame(JSON.stringify(frame));
    };
    queueMicrotask(() => push(["AUTH", `challenge-${this.#connections.length}`]));
    return {
      send: (raw) => {
        if (!connection.open) return;
        const frame = JSON.parse(raw) as unknown[];
        if (frame[0] === "AUTH") push(["OK", (frame[1] as RelayEvent).id, true, ""]);
        else if (frame[0] === "REQ") this.#request(connection, push, frame[1] as string, frame.slice(2) as Filter[]);
        else if (frame[0] === "EVENT") this.#published(push, frame[1] as RelayEvent);
      },
      close: () => void (connection.open = false),
    };
  };

  #request(connection: Connection, push: (frame: unknown[]) => void, id: string, filters: Filter[]): void {
    const live = !id.includes("-at-") && filters.every((filter) => filter["limit"] === undefined);
    if (live) connection.subscription = { id, filters };
    const found = this.stored.filter((event) => filters.some((filter) => matches(event, filter)));
    for (const event of this.#rng.shuffle(found)) push(["EVENT", id, event]);
    push(["EOSE", id]);
  }

  #published(push: (frame: unknown[]) => void, event: RelayEvent): void {
    if (this.publishAnswer === "silent") return;
    this.publish(event);
    this.accepted.push(event);
    push(["OK", event.id, true, ""]);
  }

  /** The newest connection, while it is open and subscribed. */
  get live(): Connection | null {
    const last = this.#connections.at(-1);
    return last?.open && last.subscription ? last : null;
  }

  get connections(): number {
    return this.#connections.length;
  }

  /**
   * Stores `event` and hands it to every open subscription it matches, as a relay does for a new event; with `live` false it
   * is only stored, as an event published while nobody here listened.
   */
  publish(event: RelayEvent, live = true): void {
    if (!this.stored.some((known) => known.id === event.id)) this.stored.push(event);
    if (!live) return;
    for (const connection of this.#connections) {
      const sub = connection.subscription;
      if (connection.open && sub && sub.filters.some((filter) => matches(event, { ...filter, since: undefined }))) {
        connection.handlers.onFrame(JSON.stringify(["EVENT", sub.id, event]));
      }
    }
  }

  /** Hands `event` to the live subscription again when it still matches it: a relay repeating itself. */
  repeat(event: RelayEvent): void {
    const sub = this.live?.subscription;
    if (sub && sub.filters.some((filter) => matches(event, filter))) this.live!.handlers.onFrame(JSON.stringify(["EVENT", sub.id, event]));
  }

  /** Hands `event` to the live subscription whatever its filters say: a relay that does not keep to them. */
  inject(event: RelayEvent): void {
    const sub = this.live?.subscription;
    if (sub) this.live!.handlers.onFrame(JSON.stringify(["EVENT", sub.id, event]));
  }

  /** The relay closes the newest connection. */
  drop(): void {
    const last = this.#connections.at(-1);
    if (last?.open) {
      last.open = false;
      last.handlers.onClose();
    }
  }
}
