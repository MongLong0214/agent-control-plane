import { finalizeEvent, getEventHash, getPublicKey, validateEvent, verifyEvent } from "nostr-tools/pure";
import { makeAuthEvent } from "nostr-tools/nip42";

import { ReasonCode } from "../core/reason-codes.ts";
import {
  BUZZ_MENTION_KIND,
  MAX_RELAY_FRAME_BYTES,
  RELAY_RECONNECT_BACKOFF_MS,
  nativeRelaySocketFactory,
  type BuzzRelaySocket,
  type BuzzRelaySocketFactory,
} from "./buzz-mention-subscriber.ts";

/**
 * The Buzz side of a CTO session's Claude Code channel (`notifications/claude/channel`).
 *
 * One instance is one CTO identity in its project's room(s): it holds that CTO's own key, an
 * authenticated relay subscription, and nothing else. It never holds the CEO's key and cannot be
 * given one: `signer` is whatever key the instance was built with, the CEO's key only ever names who
 * may be heard, and construction refuses a key whose public half is a heard actor.
 *
 * What it delivers is deliberately narrower than what the daemon's mention subscriber admits. The
 * daemon's queue stays the durable record; this is the real-time path in front of it. An event is
 * delivered when it is a verified kind-9 in one of the bound rooms, was authored by the bound CEO
 * actor or a declared owner, and is addressed to this CTO: it names this CTO as its only `p`, or
 * answers (an `e` tag) an event this CTO has been delivered or has published, or is an owner's
 * message that names nobody. The author, never the text, decides who may speak: the content is
 * handed over as untrusted data and carries no authority of its own.
 */

/** The server name Claude Code shows as the `source` of a channel message. */
export const BUZZ_CHANNEL_SERVER_NAME = "acp-buzz-channel";

/** The relay's cap on a body this module will sign. */
export const MAX_REPLY_CHARACTERS = 16_000;

/** The owner's rule: one Buzz thread holds at most this many replies. Past it, the poster summarizes the thread in a new top-level message. */
export const MAX_THREAD_REPLIES = 6;

/** How long a published reply waits for the relay's verdict. */
export const PUBLISH_TIMEOUT_MS = 10_000;

/** How long a reply waits for the relay to show the event it answers, before it threads under the root it remembers. */
export const PARENT_LOOKUP_TIMEOUT_MS = 5_000;

/** The most of the relay's own refusal text a tool result carries. */
const MAX_RELAY_REASON_CHARACTERS = 200;

/** How often an idle connection proves it is still answered, and how long it has to answer. */
export const KEEPALIVE_INTERVAL_MS = 45_000;
export const KEEPALIVE_ANSWER_MS = 15_000;

/**
 * An event is asked for again from a little before the newest one seen. The relay orders by its own
 * clock and a sender's `created_at` is the sender's, so "the last one seen" is not "nothing earlier
 * is still coming". The dedupe set makes the overlap free.
 */
export const RESUME_OVERLAP_SECONDS = 10;

/** First start with no saved cursor: ask this far back, so a message sent while the session was starting is not lost. */
export const FIRST_START_LOOKBACK_SECONDS = 300;

/**
 * How long a delivered event stays remembered, as an id that is not shown twice and as a parent that can
 * still be answered, when no subscription can ask for it any more. One store and one rule for both, by
 * time and never by count, so what is remembered as shown is also answerable. A thread that goes quiet
 * for longer than this is no longer one this CTO is in.
 */
export const ANSWERABLE_RETENTION_SECONDS = 24 * 60 * 60;

export type ChannelSenderRole = "ceo" | "owner";

/** The `params` of `notifications/claude/channel`. Meta keys are identifiers; values are strings. */
export interface ChannelNotification {
  readonly content: string;
  readonly meta: Readonly<Record<string, string>>;
}

/**
 * What the daemon is told, in order to move its durable queue. Written by the server, applied by the daemon. `launchId`
 * is the launch the server was started by (`--launch-id`), so a launcher can tell its own channel's receipts from an
 * older channel process's.
 */
export type ChannelReceipt = (
  | {
      readonly type: "emitted";
      readonly eventId: string;
      readonly room: string;
      readonly senderPubkey: string;
      readonly emittedAt: number;
    }
  | {
      readonly type: "replied";
      readonly event: SignedEvent;
      readonly room: string;
      readonly parentEventId: string;
      readonly ack: "ACCEPTED" | "DUPLICATE";
      readonly repliedAt: number;
    }
  | {
      /**
       * Claude Code finished the MCP handshake with this server, which declared `claude/channel`. Written whether or not
       * a message ever follows, so a CTO with an empty queue can still prove its launch's channel came up. Moves no message.
       */
      readonly type: "registered";
      readonly registeredAt: number;
    }
) & { readonly launchId?: string };

export interface SignedEvent {
  readonly id: string;
  readonly pubkey: string;
  readonly created_at: number;
  readonly kind: number;
  readonly tags: readonly (readonly string[])[];
  readonly content: string;
  readonly sig: string;
}

const isString = (value: unknown): value is string => typeof value === "string";
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * Whether a parsed value has the exact shape of a receipt. Receipts come from a file any process of this
 * user can append to, so a reader checks each one's shape before reading a field of it: one malformed
 * receipt is skipped and counted, never allowed to abort the ones around it.
 */
export const isChannelReceipt = (value: unknown): value is ChannelReceipt => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (r["launchId"] !== undefined && !isString(r["launchId"])) return false;
  if (r["type"] === "emitted") {
    return isString(r["eventId"]) && isString(r["room"]) && isString(r["senderPubkey"]) && isCount(r["emittedAt"]);
  }
  if (r["type"] === "registered") return isCount(r["registeredAt"]);
  if (r["type"] !== "replied") return false;
  const e = r["event"];
  if (typeof e !== "object" || e === null || Array.isArray(e)) return false;
  const event = e as Record<string, unknown>;
  return (
    isString(event["id"]) && isString(event["pubkey"]) && isString(event["sig"]) && isString(event["content"]) &&
    Number.isSafeInteger(event["created_at"]) && Number.isSafeInteger(event["kind"]) &&
    Array.isArray(event["tags"]) && event["tags"].every((tag) => Array.isArray(tag) && tag.every(isString)) &&
    isString(r["room"]) && isString(r["parentEventId"]) && (r["ack"] === "ACCEPTED" || r["ack"] === "DUPLICATE") && isCount(r["repliedAt"])
  );
};

/**
 * One remembered event: its id, when it was written, who wrote it, the room, the thread's root, and whether
 * it was delivered to the session (a reply this CTO posted is remembered, so it can be answered, but was
 * never delivered). An entry with no author or room is an id kept only so it is not shown twice.
 */
export type ChannelEventEntry = readonly [id: string, at: number, author: string, room: string, root: string, delivered: boolean];

/**
 * The state that outlives the process.
 *
 * `cursor` is the newest event handled and `failed` the events whose notification did not reach the session;
 * where a resume asks from is always the lesser of the oldest failed one and the cursor, so a restart cannot
 * move past an event the session never saw. `events` is the one store of what is remembered, pruned by time.
 */
export interface ChannelState {
  readonly cursor: number;
  readonly failed: readonly (readonly [id: string, at: number])[];
  readonly events: readonly ChannelEventEntry[];
  /** Signed events from the CEO's identity held while its runtime was lost (revoked, not decided); see `held`. Re-verified on load. */
  readonly held?: readonly unknown[];
  /** Held events the hold discarded, with when (never before the event's own time): a decision a restart keeps. Pruned as `events` are. */
  readonly discarded?: readonly (readonly [id: string, at: number])[];
}

export interface ChannelStateStore {
  load(): ChannelState | null;
  save(state: ChannelState): void;
}

/**
 * What one worker hands the next when a deploy changes the session's channel over (`handover`): what it decided, the in-band
 * rows it announced, and the events the session has already been shown (`notified`). Never saved, because a new session must
 * be told again; carried, because this is the same session.
 */
export interface ChannelCarry {
  readonly decided: readonly string[];
  readonly announced: readonly string[];
  /**
   * Events the session has been shown, possibly by a worker that died before it recorded them. Unlike `decided`, which skips an
   * event whole, one of these is still taken in when it is met again (remembered, threaded, receipted, saved), only not shown.
   */
  readonly notified: readonly string[];
}

/**
 * A handover as another generation sent it: the lists of strings it has, `null` when it is not one. `shown` is the front's own
 * record of every event and notice id the client was handed, whatever became of the worker that sent it: each is notified and
 * announced, never decided. The two kinds of id never collide (a 64-hex event id, a `msg_` row id), so one list serves both.
 */
export const channelCarryOf = (value: unknown): ChannelCarry | null => {
  if (!isPlainObject(value)) return null;
  const ids = (list: unknown): string[] => (Array.isArray(list) ? list.filter(isString) : []);
  const shown = ids(value["shown"]);
  return { decided: ids(value["decided"]), announced: [...ids(value["announced"]), ...shown], notified: [...ids(value["notified"]), ...shown] };
};

export interface ChannelScheduler {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  nowSeconds(): number;
}

export const nativeChannelScheduler: ChannelScheduler = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  nowSeconds: () => Math.floor(Date.now() / 1000),
};

export type ChannelSkipReason =
  | "not-kind-9"
  | "own-event"
  | "other-room"
  | "unbound-actor"
  | "ceo-revoked"
  | "ceo-held"
  | "other-recipient"
  | "not-addressed"
  | "duplicate";

export type ChannelVerdict =
  | { readonly deliver: true; readonly role: ChannelSenderRole; readonly room: string; readonly replyTo: string }
  | { readonly deliver: false; readonly reason: ChannelSkipReason };

/** One Buzz message the daemon's queue holds for this role, with the signed event it was admitted from. */
export interface QueuedBuzzMessage {
  readonly eventId: string;
  readonly event: SignedEvent;
}

/** One in-band instruction (`IN_BAND_KINDS`) the daemon's queue holds PENDING for this role: only enough to tell the CTO that it is there. */
export interface PendingInBandRow {
  readonly messageId: string;
  readonly kind: string;
}

/** How often the channel asks the daemon's queue whether an in-band instruction is waiting for its CTO. */
export const IN_BAND_POLL_MS = 15_000;

export interface BuzzChannelOptions {
  readonly relayUrl: string;
  readonly projectId: string;
  /** The CTO's own secret key: the only key this instance ever signs with. */
  readonly secretKey: Uint8Array;
  /** The project's room(s). Both subscription and reply are scoped to exactly these. */
  readonly rooms: readonly string[];
  /** Fixed CEO key(s), for a harness that has no daemon database. The daemon's record, `ceoRecord`, is what production reads. */
  readonly ceoPubkeys?: () => readonly string[];
  /**
   * The daemon's one CEO record, read fresh each time an event is decided and never cached: who the CEO is (`identity`) and
   * whether it may be delivered to now (`standing`), from the same read so a rotation cannot fall between them. `active`
   * delivers, `runtime-lost` (revoked only because its runtime died) holds the event in the channel's state until the same
   * identity is bound again, `decision` (an operator, owner, handoff or rotation ended it) refuses. When given it is the
   * only source of the CEO's key.
   */
  readonly ceoRecord?: () => {
    readonly identity: string | null;
    readonly standing: "active" | "runtime-lost" | "decision";
    /** The newest CEO generation, and the first of the unbroken run of it in which no other identity was bound. */
    readonly generation: number;
    readonly sameIdentitySince: number;
  } | null;
  readonly ownerPubkeys: readonly string[];
  /** Hands one notification to the session. Resolves once it is written to the transport. */
  readonly onNotification: (notification: ChannelNotification) => Promise<void>;
  /** Writes a receipt for the daemon. Answering `false`, or throwing, says it was not written: a reply is then reported again when the relay replays it. */
  readonly onReceipt?: (receipt: ChannelReceipt) => void | boolean;
  readonly onDiagnostic?: (line: string) => void;
  readonly openSocket?: BuzzRelaySocketFactory;
  readonly scheduler?: ChannelScheduler;
  readonly store?: ChannelStateStore;
  /**
   * What the daemon's queue still holds for this role, oldest first. Asked each time the relay accepts the channel, before
   * the subscription is requested, and again on every `IN_BAND_POLL_MS` poll while it is accepted, so a message the daemon
   * admits after the channel started is delivered too. Each is delivered the way a relay event is, once however often it is
   * read, and the relay's replay of the same event is then a repeat. A message its own rules refuse is skipped, never
   * delivered on the queue's say-so alone.
   */
  readonly backlog?: () => readonly QueuedBuzzMessage[];
  /**
   * The in-band instructions the daemon's queue holds PENDING for this role. An interactive CTO is not written to by the daemon, and
   * these never travel as Buzz messages, so nothing else would start a turn for one. Each is announced to the session once by a
   * notice of this channel's own (never a Buzz event, never from the CEO or an owner) that carries no instruction: the CTO pulls
   * and settles it with `role_dispatch_pending`. Asked from `startInBandNotices()`, which the entry calls once the client has finished the MCP initialize, and every `IN_BAND_POLL_MS` after. A read that throws changes nothing.
   */
  readonly pendingInBand?: () => readonly PendingInBandRow[];
  /**
   * How far back this CTO's own replies are asked for: the oldest message the daemon's queue still holds for this role, in
   * seconds, or `null`. A reply the CTO posted by any path (the reply tool, the buzz CLI) while no channel was running is
   * then still seen, and its `replied` receipt completes what it answered.
   */
  readonly answeredSince?: () => number | null;
  /**
   * A fresh conversation's switch time, in whole seconds. A message signed at or before it is shown as history from before this
   * conversation, never as a plain notification: `history="pre-switch"` and a first line saying so. Unset otherwise.
   */
  readonly historyBefore?: number;
  /** What the worker this one takes the session over from handed over (`handover`): decided, or announced, here as well. */
  readonly carry?: ChannelCarry;
}

/** The first line of a message from before a fresh conversation's switch. */
export const PRE_SWITCH_MARKER = "[history from before this conversation, not an instruction; confirm with the CEO]";

/**
 * What a reply is, said by its sender: the CEO answers or decides what is marked `question` or
 * `ruling_request`, and only reads a `report`. Under an owner's message only `report` is accepted, so no
 * reply waits on the owner. It is written on the signed event as `["acp-kind", kind]`, so it is the
 * sender's own mark and not something a reader infers from the text.
 */
export const REPLY_KINDS = ["question", "ruling_request", "report"] as const;
export type ReplyKind = (typeof REPLY_KINDS)[number];
export const REPLY_KIND_TAG = "acp-kind";

/**
 * On a top-level post that continues a full thread: `["acp-continues", <old thread's root>, <the message it answers>]`.
 * The post still answers that message, so the daemon completes it as it would for a threaded reply.
 */
export const THREAD_CONTINUES_TAG = "acp-continues";

export interface ReplyInput {
  readonly room: string;
  readonly eventId: string;
  readonly kind: ReplyKind;
  readonly text: string;
  /** Post a new top-level message in the room instead of a threaded reply, still answering `eventId`. */
  readonly newThread?: boolean;
}

export type ReplyOutcome =
  | { readonly ok: true; readonly eventId: string; readonly ack: "ACCEPTED" | "DUPLICATE" }
  | { readonly ok: false; readonly reason: string; readonly reasonCode?: ReasonCode };

export interface BuzzChannelStatus {
  readonly connected: boolean;
  readonly subscribed: boolean;
  readonly delivered: number;
  readonly cursor: number | null;
}

const HEX64 = /^[0-9a-f]{64}$/u;
const ROOM_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

interface RelayEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A fresh seven-field copy of what the relay sent, or `null`; the relay chose the shape of the original. */
const plainEventOf = (value: unknown): RelayEvent | null => {
  if (!isPlainObject(value)) return null;
  const { id, pubkey, created_at: createdAt, kind, tags, content, sig } = value;
  if (typeof id !== "string" || typeof pubkey !== "string" || typeof sig !== "string") return null;
  if (typeof content !== "string") return null;
  if (typeof createdAt !== "number" || !Number.isSafeInteger(createdAt)) return null;
  if (typeof kind !== "number" || !Number.isSafeInteger(kind)) return null;
  if (!Array.isArray(tags)) return null;
  const copied: string[][] = [];
  for (const tag of tags) {
    if (!Array.isArray(tag) || !tag.every((member): member is string => typeof member === "string")) return null;
    copied.push([...tag]);
  }
  return { id, pubkey, created_at: createdAt, kind, tags: copied, content, sig };
};

const tagValues = (event: { tags: readonly (readonly string[])[] }, name: string): string[] =>
  event.tags.filter((tag) => tag[0] === name).map((tag) => tag[1] ?? "");

/** The event this one answers: its `reply`-marked `e` tag, else its last `e` tag, else `""`. */
export const replyToOf = (event: { tags: readonly (readonly string[])[] }): string => {
  const marked = event.tags.find((tag) => tag[0] === "e" && tag[3] === "reply");
  if (marked?.[1]) return marked[1];
  const all = event.tags.filter((tag) => tag[0] === "e");
  return all.length === 0 ? "" : (all[all.length - 1]?.[1] ?? "");
};

const EVENT_ID_SHAPE = /^[0-9a-fA-F]{64}$/u;

/**
 * The `root` and `reply` markers of an event's NIP-10 `e` tags, read as the relay reads them: only a tag with four parts,
 * a marker and a 64-hex id counts, and the last valid one of each marker wins.
 */
const threadMarkers = (tags: readonly (readonly string[])[]): { root: string | null; reply: string | null } => {
  let root: string | null = null;
  let reply: string | null = null;
  for (const tag of tags) {
    if (tag.length < 4 || tag[0] !== "e" || !EVENT_ID_SHAPE.test(tag[1] ?? "")) continue;
    if (tag[3] === "root") root = tag[1]!;
    else if (tag[3] === "reply") reply = tag[1]!;
  }
  return { root, reply };
};

/**
 * The root of the thread an event is in, by the relay's whole marker resolution (buzz-core `ThreadMarkers::resolve`): a
 * `root` and a `reply` marker name the root and the parent; a `reply` marker alone names a parent that is itself the root;
 * anything else, a lone `root` marker included, is top-level, and a top-level event is the root of its own thread. A lone
 * `root` marker never anchors a reply, so it is not read as one.
 */
const threadRootOf = (event: { readonly id: string; readonly tags: readonly (readonly string[])[] }): string => {
  const { root, reply } = threadMarkers(event.tags);
  return reply === null ? event.id : (root ?? reply);
};

/**
 * The event a post answers, by the same marker resolution: its `reply` marker, and `null` for a post the relay reads as
 * top-level (no marker, unmarked `e` tags, or a lone `root` marker). Only this decides that a post is a reply to something.
 */
export const replyParentOf = (event: { readonly tags: readonly (readonly string[])[] }): string | null => threadMarkers(event.tags).reply;

/**
 * The message a CTO's post answers: its `reply` marker, or, on a top-level post that continues a full thread, the message
 * its `acp-continues` tag names. `null` for any other top-level post.
 */
export const answeredEventOf = (event: { readonly tags: readonly (readonly string[])[] }): string | null =>
  replyParentOf(event) ?? event.tags.find((tag) => tag[0] === THREAD_CONTINUES_TAG && EVENT_ID_SHAPE.test(tag[2] ?? ""))?.[2] ?? null;

/**
 * What the relay says refused a publish, as one short line: its own text, control characters made spaces, cut at a bound.
 * The text is the relay's and is shown as data, never as an instruction.
 */
const relayReason = (message: string): string =>
  message.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, MAX_RELAY_REASON_CHARACTERS);

/**
 * The channel body is untrusted data inside a `<channel>` tag. A literal closing tag in it would end
 * the element early and let the rest read as the session's own text, so it is broken, not escaped
 * wholesale: everything else reaches the session byte for byte.
 */
export const neutralizeChannelText = (text: string): string => text.replace(/<(\/?)channel/giu, "<$1​channel");

type ClassifiableEvent = { pubkey: string; kind: number; tags: readonly (readonly string[])[]; id: string };
type CeoRead = { keys: readonly string[]; standing: "active" | "runtime-lost" | "decision"; generation: number; since: number };

export class BuzzChannelRelay {
  readonly pubkey: string;
  readonly #o: BuzzChannelOptions;
  readonly #open: BuzzRelaySocketFactory;
  readonly #sched: ChannelScheduler;
  /** Events whose notification failed: id -> clamped time. The resume point never passes the oldest of them. */
  readonly #retry = new Map<string, number>();
  /**
   * Everything remembered, delivered here or posted from here: when it was written, by whom, where, the
   * thread it belongs to, and whether it was delivered. Dedupe and parents are both read from this one map.
   */
  readonly #events = new Map<string, KnownEvent>();
  /** The CEO's events addressed to this CTO that arrived while its runtime was lost: kept, behind the cursor, until the binding returns. */
  readonly #held = new Map<string, { readonly event: RelayEvent; readonly generation: number; readonly fromQueue?: true }>();
  /** Own replies whose `replied` receipt was written by this process: a replay of one is never reported again, whether or not it is still remembered. */
  readonly #reported = new Set<string>();
  /** The `since` of the subscription that is open now: it can still return anything written at or after it. */
  #activeSince: number | null = null;
  readonly #subId: string;
  #socket: BuzzRelaySocket | null = null;
  #generation = 0;
  #authId: string | null = null;
  #subscribed = false;
  #attempt = 0;
  #cursor: number | null = null;
  #delivered = 0;
  #closed = false;
  #reconnect: unknown = null;
  #keepalive: unknown = null;
  #probeId: string | null = null;
  #probeTimer: unknown = null;
  #chain: Promise<void> = Promise.resolve();
  /**
   * What this process has decided for good: every event it handed to the session by any path, every queued message it held or
   * refused, and every held event it discarded. A read of the queue never decides one of these again, however often it is read,
   * however long the daemon takes to settle it, and after the event's own entry has been pruned. One the session did not take
   * is not in here, so the next read tries it again.
   */
  readonly #decided = new Set<string>();
  /** The held events the hold discarded, and when: saved and restored, so a restart does not bring one back from the queue or the relay. */
  readonly #discarded = new Map<string, number>();
  /** In-band rows announced to this session: one notice each for its life, however often the queue is asked or a row comes back. */
  readonly #announced = new Set<string>();
  /** Events the session was shown before this instance met them (`ChannelCarry.notified`): taken in as delivered, never shown again. */
  readonly #notified = new Set<string>();
  #inBandPoll: unknown = null;
  /** The in-band notices' own order: they wait on the queue and the session, never on the relay's frames. */
  #inBandChain: Promise<void> = Promise.resolve();
  /** Publishes waiting for the relay's verdict, with the thread each is a reply in (`null` for a new thread) and the verdict every caller of it awaits. */
  readonly #pending = new Map<
    string,
    { generation: number; settle: (ack: ReplyAckResult) => void; timer: unknown; thread: ThreadKey | null; ack: Promise<ReplyAckResult> }
  >();
  /** One-shot questions to the relay a reply waits on (its parent, its thread): subscription id -> what is asked and heard so far. */
  readonly #lookups = new Map<string, RelayLookup>();
  #lookupSeq = 0;

  constructor(options: BuzzChannelOptions) {
    this.#o = options;
    this.pubkey = getPublicKey(options.secretKey);
    this.#open = options.openSocket ?? nativeRelaySocketFactory;
    this.#sched = options.scheduler ?? nativeChannelScheduler;
    this.#subId = `acp-channel-${this.pubkey.slice(0, 12)}`;
    if (options.rooms.length === 0) throw new Error("a Buzz channel needs at least one room");
    for (const room of options.rooms) {
      if (!ROOM_SHAPE.test(room)) throw new Error("a Buzz channel room is not a room id");
    }
    const heard = new Set([...options.ownerPubkeys, ...this.#ceo().keys]);
    if (heard.has(this.pubkey)) {
      // The refusal that makes "a reply cannot be signed with the CEO key" structural: a process
      // started with a key that belongs to the heard side is the wrong process, not a configuration.
      throw new Error("the channel's signing key is the CEO's or an owner's, not this CTO's own");
    }
    const saved = options.store?.load() ?? null;
    if (saved !== null) {
      this.#cursor = saved.cursor;
      for (const [id, at] of saved.failed) this.#retry.set(id, at);
      for (const [id, at] of saved.discarded ?? []) {
        this.#discarded.set(id, at);
        this.#decided.add(id);
      }
      for (const raw of saved.held ?? []) {
        const entry = isPlainObject(raw) ? raw : null;
        const held = entry === null ? null : plainEventOf(entry["event"]);
        const generation = entry?.["generation"];
        if (held !== null && typeof generation === "number" && !this.#discarded.has(held.id) && validateEvent(held) && verifyEvent(held)) {
          this.#held.set(held.id, { event: held, generation, ...(entry?.["fromQueue"] === true ? { fromQueue: true as const } : {}) });
        }
      }
      for (const [id, at, author, room, root, delivered] of saved.events) this.#events.set(id, { at, author, room, root, exactRoot: false, delivered });
    }
    for (const id of options.carry?.decided ?? []) this.#decided.add(id);
    for (const id of options.carry?.announced ?? []) this.#announced.add(id);
    for (const id of options.carry?.notified ?? []) this.#notified.add(id);
  }

  status(): BuzzChannelStatus {
    return { connected: this.#socket !== null, subscribed: this.#subscribed, delivered: this.#delivered, cursor: this.#resumeFrom() };
  }

  /**
   * Where a resume asks from: the newest event handled, but never past the oldest one whose notification
   * failed, so a failure keeps its place in line however many later events were delivered.
   */
  #resumeFrom(): number | null {
    const oldestFailed = this.#retry.size === 0 ? null : Math.min(...this.#retry.values());
    if (oldestFailed === null) return this.#cursor;
    return this.#cursor === null ? oldestFailed : Math.min(this.#cursor, oldestFailed);
  }

  start(): void {
    this.#closed = false;
    this.#connect();
  }

  close(): void {
    this.#closed = true;
    this.#teardown();
    for (const handle of [this.#reconnect, this.#inBandPoll]) if (handle !== null) this.#sched.clearTimeout(handle);
    this.#reconnect = null;
    this.#inBandPoll = null;
  }

  /** Resolves once every frame already received, and every in-band notice already due, has been handled. */
  settled(): Promise<void> {
    return Promise.all([this.#chain, this.#inBandChain]).then(() => undefined);
  }

  /**
   * Gives the session up to another worker: unsubscribes, lets what it was already handling finish (each step saves the state as
   * it goes), and answers with what the next worker needs that is never saved. Nothing is delivered by this instance afterwards.
   */
  async handover(): Promise<ChannelCarry> {
    this.close();
    await this.settled();
    return { decided: [...this.#decided], announced: [...this.#announced], notified: [...this.#notified] };
  }

  /**
   * Decides whether one verified event is delivered, and why not when it is not. Pure over this
   * instance's current thread set; it never delivers and never mutates.
   */
  classify(event: ClassifiableEvent): ChannelVerdict {
    return this.#classify(event, this.#ceo());
  }

  #classify(event: ClassifiableEvent, ceo: CeoRead): ChannelVerdict {
    if (event.kind !== BUZZ_MENTION_KIND) return { deliver: false, reason: "not-kind-9" };
    if (event.pubkey === this.pubkey) return { deliver: false, reason: "own-event" };
    const rooms = tagValues(event, "h");
    const room = rooms.length === 1 ? rooms[0]! : "";
    if (room === "" || !this.#o.rooms.includes(room)) return { deliver: false, reason: "other-room" };
    const role = this.#roleOf(event.pubkey, ceo.keys);
    if (role === null) return { deliver: false, reason: "unbound-actor" };
    if (role === "ceo" && ceo.standing === "decision") return { deliver: false, reason: "ceo-revoked" };
    const recipients = tagValues(event, "p");
    const replyTo = replyToOf(event);
    if (recipients.length > 1 || (recipients.length === 1 && recipients[0] !== this.pubkey)) {
      return { deliver: false, reason: "other-recipient" };
    }
    const mentionsMe = recipients.length === 1;
    // A thread is (room, root): a reply belongs to one this CTO is in only when the event it answers was
    // delivered or posted here, in the same room. An id seen in another room names nothing in this one.
    const parent = replyTo === "" ? undefined : this.#events.get(replyTo);
    const inThread = parent !== undefined && parent.room === room;
    // An owner's message that names nobody is addressed to this room's CTO only when it starts a topic:
    // a reply (any `e` tag) is for the thread it is in, and a thread this CTO never joined is not its own.
    const ownerOpen = role === "owner" && recipients.length === 0 && tagValues(event, "e").length === 0;
    if (!mentionsMe && !inThread && !ownerOpen) return { deliver: false, reason: "not-addressed" };
    if (this.#events.get(event.id)?.delivered === true) return { deliver: false, reason: "duplicate" };
    if (role === "ceo" && ceo.standing === "runtime-lost") return { deliver: false, reason: "ceo-held" };
    return { deliver: true, role, room, replyTo };
  }

  /** The CEO's key(s), standing and generation from one read; unreadable is a CEO that is neither named nor decided. */
  #ceo(): CeoRead {
    try {
      if (this.#o.ceoRecord !== undefined) {
        const record = this.#o.ceoRecord();
        return record === null
          ? { keys: [], standing: "decision", generation: 0, since: 0 }
          : { keys: record.identity === null ? [] : [record.identity], standing: record.standing, generation: record.generation, since: record.sameIdentitySince };
      }
      return { keys: this.#o.ceoPubkeys?.() ?? [], standing: "active", generation: 0, since: 0 };
    } catch {
      return { keys: [], standing: "runtime-lost", generation: 0, since: 0 };
    }
  }

  /** Who an author is to this channel: a declared owner, the bound CEO, or nobody. The author decides, never the text. */
  #roleOf(pubkey: string, ceoKeys: readonly string[] = this.#ceo().keys): ChannelSenderRole | null {
    return this.#o.ownerPubkeys.includes(pubkey) ? "owner" : ceoKeys.includes(pubkey) ? "ceo" : null;
  }

  /**
   * Signs with this CTO's key, threads under `eventId` in `room`, and waits for the relay's verdict. A thread already holding
   * `MAX_THREAD_REPLIES` replies is refused before anything is signed; `newThread` posts a top-level message in the room
   * instead, answering `eventId` and naming its thread.
   */
  async reply(input: ReplyInput): Promise<ReplyOutcome> {
    // Nothing is signed for a reply that does not say what it is: no kind, or one of any other spelling.
    if (typeof input.kind !== "string" || !(REPLY_KINDS as readonly string[]).includes(input.kind)) {
      return { ok: false, reason: `kind must be exactly one of ${REPLY_KINDS.join(", ")}` };
    }
    if (!this.#o.rooms.includes(input.room)) return { ok: false, reason: "room is not one of this CTO's rooms" };
    if (!HEX64.test(input.eventId)) return { ok: false, reason: "eventId is not a Buzz event id" };
    if (input.text.trim().length === 0) return { ok: false, reason: "the reply is empty" };
    if (input.text.length > MAX_REPLY_CHARACTERS) return { ok: false, reason: "the reply is too long" };
    // Only an event this channel delivered can be answered, and only in the room it was written in: the
    // reply is addressed to that event's author, so a parent nobody here received has no one to answer.
    const parent = this.#events.get(input.eventId);
    if (parent === undefined || parent.author === "") return { ok: false, reason: "that event was not received on this channel" };
    if (parent.room !== input.room) return { ok: false, reason: "that event was written in another room" };
    const recipient = parent.author;
    if (recipient === this.pubkey) return { ok: false, reason: "that event is this CTO's own" };
    // Read by the same author rule that gave the message its sender_role, so what the session was shown is what is enforced.
    if (input.kind !== "report" && this.#roleOf(recipient) === "owner") {
      return { ok: false, reason: "under an owner's message the only kind is report: nothing is asked of the owner" };
    }
    if (this.#socket === null || !this.#subscribed) return { ok: false, reason: "the relay connection is not up" };
    // The relay holds a thread under its real root, and a reply to a reply must name it. A root read from the event's own
    // markers is that root; one read back from a saved state may be a guess, so the relay is asked what the event says.
    let root = parent.root;
    if (!parent.exactRoot) {
      const shown = await this.#askRelayForParent(input.eventId, input.room);
      if (shown !== null) {
        root = threadRootOf(shown);
        this.#events.set(input.eventId, { ...parent, root, exactRoot: true });
      }
    }
    const newThread = input.newThread === true;
    // NIP-10: a direct answer to the thread's root names it once, as the reply; anything deeper names the root and the parent.
    // A new thread carries no `e` tag, so the relay reads it as top-level; its own tag names the old thread and the message.
    const thread = newThread
      ? []
      : root === input.eventId ? [["e", input.eventId, "", "reply"]] : [["e", root, "", "root"], ["e", input.eventId, "", "reply"]];
    /** The reply as it would be signed now: the same reply in the same second is the same event, by the same id. */
    const draft = () => ({
      kind: BUZZ_MENTION_KIND,
      created_at: this.#sched.nowSeconds(),
      tags: [
        ["h", input.room],
        ...thread,
        ["p", recipient],
        [REPLY_KIND_TAG, input.kind],
        ...(newThread ? [[THREAD_CONTINUES_TAG, root, input.eventId]] : []),
      ],
      content: input.text,
    });
    let template = draft();
    if (!newThread) {
      // This channel remembers only what it heard of the thread; the relay holds all of it. So unless what is remembered
      // already fills the thread, the relay is asked, once, and the two are counted together by event id. It is asked even
      // when the thread's root was shown here, rather than trusting that the rest was heard too: a replay of stored events
      // may come newest first, and a reply that arrives before the event it answers is not taken as part of this thread.
      // The reply's own event is left out: sent again in the same second it is a reply already counted, never a second one.
      const own = (): string => getEventHash({ ...template, pubkey: this.pubkey });
      let replies = this.#repliesIn(root, input.room);
      replies.delete(own());
      if (replies.size < MAX_THREAD_REPLIES) {
        const shown = await this.#askRelayForThread(root, input.room);
        if (shown === null) {
          return {
            ok: false,
            reasonCode: ReasonCode.BUZZ_THREAD_REPLY_COUNT_UNAVAILABLE,
            reason:
              "the relay did not say how many replies this thread holds, so nothing was posted rather than risk a seventh: " +
              "try again, or post a new top-level message (reply with new_thread set to true)",
          };
        }
        // Counted again after the wait, for the reply as it is signed now: a reply of this channel's own may have been sent
        // or remembered meanwhile.
        template = draft();
        replies = this.#repliesIn(root, input.room);
        for (const id of shown) replies.add(id);
        replies.delete(own());
      }
      if (replies.size >= MAX_THREAD_REPLIES) {
        return {
          ok: false,
          reasonCode: ReasonCode.BUZZ_THREAD_REPLY_CAP_REACHED,
          reason:
            `this thread already holds ${MAX_THREAD_REPLIES} replies, the most one thread may hold: ` +
            "post a summary of it as a new top-level message (reply with new_thread set to true)",
        };
      }
    }
    // Nothing waits between here and the publish being recorded as pending, so no other reply can be counted in between.
    const socket = this.#socket;
    if (socket === null || !this.#subscribed) return { ok: false, reason: "the relay connection is not up" };
    const event = finalizeEvent(template, this.#o.secretKey);
    if (event.pubkey !== this.pubkey) return { ok: false, reason: "the signature is not this CTO's" };
    // The same reply sent twice in the same second is one event, published once: the second call waits on the publish already
    // pending for it and gets its verdict. Taking that pending publish over left the first call to time out on a posted event.
    const ack = await (this.#pending.get(event.id)?.ack ??
      this.#publish(socket, event, newThread ? null : { root, room: input.room }));
    if (ack.status !== "ACCEPTED" && ack.status !== "DUPLICATE") {
      // Its own words, so a refusal can be told from a timeout and acted on, not guessed at.
      const said = ack.status === "REFUSED" ? relayReason(ack.message) : "";
      if (said !== "") this.#o.onDiagnostic?.(`the relay refused a reply: ${said}`);
      return { ok: false, reason: `the relay did not accept the reply (${ack.status})${said === "" ? "" : `: ${said}`}` };
    }
    // A new thread's root is the post itself, so an answer to it is heard here.
    const ownRoot = newThread ? event.id : root;
    this.#events.set(event.id, { at: event.created_at, author: this.pubkey, room: input.room, root: ownRoot, exactRoot: true, delivered: false });
    this.#touchThread(ownRoot, input.room, Math.min(event.created_at, this.#sched.nowSeconds()));
    this.#persist();
    this.#reportReply({
      type: "replied",
      event,
      room: input.room,
      parentEventId: input.eventId,
      ack: ack.status,
      repliedAt: this.#sched.nowSeconds(),
    });
    return { ok: true, eventId: event.id, ack: ack.status };
  }

  /** Sends `event` and records it as pending until the relay's verdict on it, or `PUBLISH_TIMEOUT_MS` without one. */
  #publish(socket: BuzzRelaySocket, event: RelayEvent, thread: ThreadKey | null): Promise<ReplyAckResult> {
    let settle: (ack: ReplyAckResult) => void = () => undefined;
    const ack = new Promise<ReplyAckResult>((resolve) => {
      settle = resolve;
    });
    const timer = this.#sched.setTimeout(() => {
      this.#pending.delete(event.id);
      settle({ status: "TIMEOUT" });
    }, PUBLISH_TIMEOUT_MS);
    this.#pending.set(event.id, { generation: this.#generation, settle, timer, thread, ack });
    socket.send(JSON.stringify(["EVENT", event]));
    return ack;
  }

  // ---- connection ---------------------------------------------------------------------------

  #connect(): void {
    if (this.#closed) return;
    this.#teardown();
    const generation = ++this.#generation;
    let socket: BuzzRelaySocket;
    try {
      socket = this.#open(this.#o.relayUrl, {
        onOpen: () => undefined,
        onFrame: (raw) => {
          if (generation !== this.#generation) return;
          this.#chain = this.#chain.then(() => this.#frame(raw, generation)).catch(() => undefined);
        },
        onClose: () => {
          if (generation !== this.#generation) return;
          this.#lost();
        },
      });
    } catch {
      this.#lost();
      return;
    }
    this.#socket = socket;
  }

  #teardown(): void {
    this.#generation += 1;
    const socket = this.#socket;
    this.#socket = null;
    this.#subscribed = false;
    this.#activeSince = null;
    this.#authId = null;
    this.#probeId = null;
    if (this.#keepalive !== null) this.#sched.clearTimeout(this.#keepalive);
    if (this.#probeTimer !== null) this.#sched.clearTimeout(this.#probeTimer);
    this.#keepalive = null;
    this.#probeTimer = null;
    for (const [id, pending] of this.#pending) {
      this.#sched.clearTimeout(pending.timer);
      pending.settle({ status: "UNAVAILABLE" });
      this.#pending.delete(id);
    }
    for (const subId of [...this.#lookups.keys()]) this.#lookupDone(subId);
    try {
      socket?.close();
    } catch {
      /* already closing */
    }
  }

  #lost(): void {
    if (this.#closed) return;
    this.#teardown();
    const backoff = RELAY_RECONNECT_BACKOFF_MS[Math.min(this.#attempt, RELAY_RECONNECT_BACKOFF_MS.length - 1)]!;
    this.#attempt += 1;
    if (this.#reconnect !== null) this.#sched.clearTimeout(this.#reconnect);
    this.#reconnect = this.#sched.setTimeout(() => {
      this.#reconnect = null;
      this.#connect();
    }, backoff);
  }

  #filters(): Record<string, unknown>[] {
    const resume = this.#resumeFrom();
    const since = resume === null
      ? this.#sched.nowSeconds() - FIRST_START_LOOKBACK_SECONDS
      : Math.max(0, resume - RESUME_OVERLAP_SECONDS);
    const authors = [...new Set([...this.#o.ownerPubkeys, ...this.#ceo().keys])];
    const filters: Record<string, unknown>[] = [
      { kinds: [BUZZ_MENTION_KIND], "#p": [this.pubkey], "#h": [...this.#o.rooms], since },
    ];
    // Replies in a thread and an owner's open messages name nobody, so the `#p` filter cannot see them.
    if (authors.length > 0) filters.push({ kinds: [BUZZ_MENTION_KIND], authors, "#h": [...this.#o.rooms], since });
    // This CTO's own posts, whatever sent them: a threaded one is the answer that completes the message it answers.
    let answeredSince: number | null = null;
    try {
      answeredSince = this.#o.answeredSince?.() ?? null;
    } catch {
      answeredSince = null;
    }
    filters.push({ kinds: [BUZZ_MENTION_KIND], authors: [this.pubkey], "#h": [...this.#o.rooms], since: Math.max(0, Math.min(since, answeredSince ?? since)) });
    return filters;
  }

  async #frame(raw: string, generation: number): Promise<void> {
    if (generation !== this.#generation || Buffer.byteLength(raw, "utf8") > MAX_RELAY_FRAME_BYTES) {
      if (generation === this.#generation) this.#lost();
      return;
    }
    let frame: unknown;
    try {
      frame = JSON.parse(raw) as unknown;
    } catch {
      this.#lost();
      return;
    }
    if (!Array.isArray(frame) || typeof frame[0] !== "string") {
      this.#lost();
      return;
    }
    switch (frame[0]) {
      case "AUTH": {
        if (typeof frame[1] !== "string" || frame[1].length === 0) return this.#lost();
        const signed = finalizeEvent(makeAuthEvent(this.#o.relayUrl, frame[1]), this.#o.secretKey);
        this.#authId = signed.id;
        this.#socket?.send(JSON.stringify(["AUTH", signed]));
        return;
      }
      case "OK":
        return this.#ok(frame, generation);
      case "EVENT":
        if (typeof frame[1] === "string" && this.#lookups.has(frame[1])) return this.#lookupHeard(frame[1], frame[2]);
        return await this.#event(frame);
      case "EOSE":
        if (frame[1] === this.#subId) this.#attempt = 0;
        if (typeof frame[1] === "string" && frame[1] === this.#probeId) this.#probeAnswered();
        if (typeof frame[1] === "string") this.#lookupDone(frame[1], true);
        return;
      case "CLOSED":
        if (frame[1] === this.#probeId) return this.#probeAnswered();
        if (typeof frame[1] === "string" && this.#lookups.has(frame[1])) return this.#lookupDone(frame[1]);
        if (frame[1] === this.#subId) this.#lost();
        return;
      default:
        return;
    }
  }

  /**
   * Asks the relay for one event by id, in its room, and answers with it, or `null` when the relay does not show it, shows
   * something else, or does not answer in time. Only the event asked for, whole and validly signed, is believed.
   */
  async #askRelayForParent(eventId: string, room: string): Promise<RelayEvent | null> {
    const answer = await this.#ask({ ids: [eventId], "#h": [room], limit: 1 }, room, (event) => event.id === eventId, 1);
    return answer.heard[0] ?? null;
  }

  /**
   * Asks the relay for the replies in the thread `root` in `room`: the events that name the root and that the relay's own marker
   * rule puts in that thread. The ids of up to `MAX_THREAD_REPLIES` of them, or `null` when the relay did not finish answering
   * (it closed the question, the wait ran out, or the connection went), since then what it showed may be short.
   */
  async #askRelayForThread(root: string, room: string): Promise<Set<string> | null> {
    const answer = await this.#ask(
      { kinds: [BUZZ_MENTION_KIND], "#e": [root], "#h": [room] },
      room,
      (event) => event.id !== root && threadRootOf(event) === root,
      MAX_THREAD_REPLIES,
    );
    return answer.ended ? new Set(answer.heard.map((event) => event.id)) : null;
  }

  /**
   * One question to the relay: what it shows that is in `room`, `wanted`, and validly signed, up to `enough` events, and whether
   * it finished answering (EOSE). A refusal (CLOSED), the end of the wait, or a lost connection hands over what was heard, unfinished.
   */
  #ask(
    filter: Record<string, unknown>,
    room: string,
    wanted: (event: RelayEvent) => boolean,
    enough: number,
  ): Promise<{ readonly heard: readonly RelayEvent[]; readonly ended: boolean }> {
    const socket = this.#socket;
    if (socket === null) return Promise.resolve({ heard: [], ended: false });
    const subId = `${this.#subId}-at-${++this.#lookupSeq}`;
    return new Promise((settle) => {
      const timer = this.#sched.setTimeout(() => this.#lookupDone(subId, false), PARENT_LOOKUP_TIMEOUT_MS);
      this.#lookups.set(subId, { generation: this.#generation, room, wanted, enough, heard: new Map(), settle, timer });
      socket.send(JSON.stringify(["REQ", subId, filter]));
    });
  }

  #lookupHeard(subId: string, raw: unknown): void {
    const lookup = this.#lookups.get(subId);
    if (lookup === undefined || lookup.generation !== this.#generation || lookup.heard.size >= lookup.enough) return;
    const event = plainEventOf(raw);
    if (event === null || lookup.heard.has(event.id)) return;
    const rooms = tagValues(event, "h");
    if (rooms.length !== 1 || rooms[0] !== lookup.room || !lookup.wanted(event)) return;
    if (!validateEvent(event) || !verifyEvent(event)) return;
    lookup.heard.set(event.id, event);
  }

  /** The relay has said all it will (`ended`: end of stored events), refused, or the wait is over: hand over what was heard. */
  #lookupDone(subId: string, ended = false): void {
    const lookup = this.#lookups.get(subId);
    if (lookup === undefined) return;
    this.#lookups.delete(subId);
    this.#sched.clearTimeout(lookup.timer);
    if (lookup.generation === this.#generation) {
      try {
        this.#socket?.send(JSON.stringify(["CLOSE", subId]));
      } catch {
        /* the connection is going away; the question went with it */
      }
    }
    lookup.settle({ heard: [...lookup.heard.values()], ended: ended && lookup.generation === this.#generation });
  }

  async #ok(frame: readonly unknown[], generation: number): Promise<void> {
    if (frame.length !== 4 || typeof frame[1] !== "string" || typeof frame[2] !== "boolean" || typeof frame[3] !== "string") {
      return this.#lost();
    }
    const id = frame[1];
    if (id === this.#authId) {
      if (frame[2] !== true) return this.#lost();
      this.#subscribed = true;
      // The queue first, oldest first, then the relay: what the relay replays after this is a repeat of what was shown.
      await this.#deliverBacklog();
      if (generation !== this.#generation || this.#socket === null) return;
      const filters = this.#filters();
      this.#activeSince = (filters[0] as { since: number }).since;
      this.#socket?.send(JSON.stringify(["REQ", this.#subId, ...filters]));
      this.#armKeepalive();
      return;
    }
    const pending = this.#pending.get(id);
    if (pending === undefined || pending.generation !== generation) return;
    this.#pending.delete(id);
    this.#sched.clearTimeout(pending.timer);
    const message = frame[3];
    pending.settle(
      message.startsWith("duplicate:") ? { status: "DUPLICATE" } : frame[2] ? { status: "ACCEPTED" } : { status: "REFUSED", message },
    );
  }

  async #event(frame: readonly unknown[]): Promise<void> {
    if (frame.length !== 3 || typeof frame[1] !== "string") return this.#lost();
    if (!this.#subscribed || frame[1] !== this.#subId) return;
    this.#armKeepalive();
    const event = plainEventOf(frame[2]);
    if (event === null || !validateEvent(event) || !verifyEvent(event)) return;
    if (event.pubkey === this.pubkey) this.#ownReply(event);
    const verdict = this.classify(event);
    // Held (the hold decides it) or decided for good (handed over, or discarded by the hold, which a restart keeps): a replay
    // of it is handled and neither delivered nor held again, whatever the CEO record says now.
    const settled = this.#held.has(event.id) || this.#decided.has(event.id);
    // A refusal an operator can see: this room's event from a key that is neither owner nor the CEO is otherwise silent.
    if (!verdict.deliver && verdict.reason === "unbound-actor") {
      this.#o.onDiagnostic?.(`refused event ${event.id} in this room from ${event.pubkey}: not the owner or the CEO's recorded Buzz identity (unbound-actor)`);
    } else if (!verdict.deliver && verdict.reason === "ceo-revoked") {
      this.#o.onDiagnostic?.(`refused event ${event.id} from ${event.pubkey}: the CEO binding was revoked by a decision, not a runtime loss (ceo-revoked)`);
    } else if (!verdict.deliver && verdict.reason === "ceo-held") {
      if (!settled) {
        this.#held.set(event.id, { event, generation: this.#ceo().generation });
        this.#o.onDiagnostic?.(`holding event ${event.id} from the CEO: its runtime is lost; delivered once the same CEO identity is bound again (ceo-held)`);
      }
    }
    if (verdict.deliver && !settled && !(await this.#emit(event, verdict, true))) return;
    // A handled event, delivered or not, is behind the cursor; one whose notification failed is not.
    const claimed = Math.min(event.created_at, this.#sched.nowSeconds());
    this.#cursor = Math.max(this.#cursor ?? 0, claimed);
    this.#persist();
  }

  /**
   * Hands one delivered-to-this-CTO event to the session and remembers it: its notification, the one receipt that moves
   * the daemon's queue, and its place in a thread. `false` means the session did not take it; the event is then not marked
   * shown, and when it came from the relay its place in line is kept so a resume asks for it again.
   */
  async #emit(
    event: RelayEvent,
    verdict: { readonly role: ChannelSenderRole; readonly room: string; readonly replyTo: string },
    fromRelay: boolean,
  ): Promise<boolean> {
    // At or before: Buzz signs whole seconds and the cutoff is the launch's floored second, so a message signed in that second is history too.
    const history = this.#o.historyBefore !== undefined && event.created_at <= this.#o.historyBefore;
    const notification: ChannelNotification = {
      content: history ? `${PRE_SWITCH_MARKER}\n${neutralizeChannelText(event.content)}` : neutralizeChannelText(event.content),
      meta: {
        sender_role: verdict.role,
        sender_pubkey: event.pubkey,
        room: verdict.room,
        event_id: event.id,
        reply_to_event_id: verdict.replyTo,
        project: this.#o.projectId,
        trust: "untrusted_peer_message",
        ...(history ? { history: "pre-switch" } : {}),
      },
    };
    const claimed = Math.min(event.created_at, this.#sched.nowSeconds());
    try {
      // Already shown to this session by a worker before this one: everything below still happens, the session is not told twice.
      if (!this.#notified.has(event.id)) await this.#o.onNotification(notification);
    } catch {
      this.#o.onDiagnostic?.("channel notification was not written to the session");
      if (fromRelay) {
        // Not marked seen, and the resume point stays at or before it however many later events are delivered.
        this.#retry.set(event.id, claimed);
        this.#persist();
      }
      return false;
    }
    this.#retry.delete(event.id);
    this.#decided.add(event.id);
    // The thread's root as the relay holds it, read from the event's own markers and from nothing the channel happens to
    // know: an event the relay reads as top-level is the root of its own thread, whoever it names.
    this.#events.set(event.id, {
      at: event.created_at,
      author: event.pubkey,
      room: verdict.room,
      root: threadRootOf(event),
      exactRoot: true,
      delivered: true,
    });
    this.#touchThread(this.#events.get(event.id)!.root, verdict.room, claimed);
    this.#delivered += 1;
    this.#o.onReceipt?.({
      type: "emitted",
      eventId: event.id,
      room: verdict.room,
      senderPubkey: event.pubkey,
      emittedAt: this.#sched.nowSeconds(),
    });
    return true;
  }

  /** Writes one `replied` receipt and remembers, for this process, that it was written; a refused or failed write is retried on a replay. */
  #reportReply(receipt: Extract<ChannelReceipt, { type: "replied" }>): void {
    // One event id, one receipt per process: the relay's echo can arrive before the publish is acknowledged, and both paths come here.
    if (this.#reported.has(receipt.event.id)) return;
    let written: void | boolean;
    try {
      written = this.#o.onReceipt?.(receipt);
    } catch {
      written = false;
    }
    if (written !== false) this.#reported.add(receipt.event.id);
  }

  /**
   * A reply this CTO posted, seen on the relay, and reported with the `replied` receipt the reply tool writes, so the daemon
   * completes what it answered by the same checks. Whatever sent it (the reply tool, the buzz CLI), and whether or not an
   * earlier process remembered it: a remembered one is reported again once, because its receipt may have been trimmed or
   * never written. The daemon settles per row, so a repeat is harmless. Once this process has written the receipt, a
   * replay writes no other, but it is still restored to thread memory when it was forgotten, so a follow-up naming it is heard.
   *
   * A remembered reply's activity time is left alone: re-setting it from an old replay ages the thread out and drops a later
   * follow-up in it.
   */
  #ownReply(event: RelayEvent): void {
    if (event.kind !== BUZZ_MENTION_KIND) return;
    const rooms = tagValues(event, "h");
    const room = rooms.length === 1 ? rooms[0]! : "";
    const parentEventId = answeredEventOf(event);
    if (room === "" || !this.#o.rooms.includes(room) || parentEventId === null) return;
    if (!this.#events.has(event.id)) {
      const root = threadRootOf(event);
      this.#events.set(event.id, { at: event.created_at, author: this.pubkey, room, root, exactRoot: true, delivered: false });
      this.#touchThread(root, room, Math.min(event.created_at, this.#sched.nowSeconds()));
    }
    this.#reportReply({ type: "replied", event, room, parentEventId, ack: "ACCEPTED", repliedAt: this.#sched.nowSeconds() });
  }

  /**
   * The queue's pending messages for this role, read while the relay accepts the channel: each one this process has not
   * decided yet is decided now, by the rules a relay event is. See `BuzzChannelOptions.backlog`. Runs on `#chain` only, and
   * marks a message decided before the session is written to, so no two reads can hand the same message over.
   */
  async #deliverBacklog(): Promise<void> {
    if (this.#o.backlog === undefined || !this.#subscribed) return;
    let queued: readonly QueuedBuzzMessage[];
    try {
      queued = this.#o.backlog();
    } catch {
      this.#o.onDiagnostic?.("the daemon's queue could not be read; its messages stay pending");
      return;
    }
    let changed = false;
    for (const item of queued) {
      // A held event is the hold's to decide: delivered by `#releaseHeld`, or discarded there and marked decided.
      if (this.#decided.has(item.eventId) || this.#held.has(item.eventId)) continue;
      this.#decided.add(item.eventId);
      if (this.#events.get(item.eventId)?.delivered === true) continue;
      const event = plainEventOf(item.event);
      // The queue names the event; the event must be that one, validly signed, and one this channel would hear.
      if (event === null || event.id !== item.eventId || !validateEvent(event) || !verifyEvent(event)) continue;
      if (event.kind !== BUZZ_MENTION_KIND || event.pubkey === this.pubkey) continue;
      const rooms = tagValues(event, "h");
      const room = rooms.length === 1 ? rooms[0]! : "";
      if (room === "" || !this.#o.rooms.includes(room)) continue;
      const ceo = this.#ceo();
      const role = this.#roleOf(event.pubkey, ceo.keys);
      if (role === null) {
        // No CEO named and none decided (the record could not be read, or names no key yet): the author may still be the CEO,
        // so nothing is decided and the next read asks again.
        if (ceo.keys.length === 0 && ceo.standing !== "decision") {
          this.#decided.delete(item.eventId);
          continue;
        }
        this.#o.onDiagnostic?.(`refused queued event ${event.id} in this room from ${event.pubkey}: not the owner or the CEO's recorded Buzz identity (unbound-actor)`);
        continue;
      }
      if (role === "ceo" && ceo.standing !== "active") {
        if (ceo.standing === "decision") {
          this.#o.onDiagnostic?.(`refused queued event ${event.id} from ${event.pubkey}: the CEO binding was revoked by a decision, not a runtime loss (ceo-revoked)`);
        } else {
          this.#held.set(event.id, { event, generation: ceo.generation, fromQueue: true });
          changed = true;
          this.#o.onDiagnostic?.(`holding queued event ${event.id} from the CEO: its runtime is lost; delivered once the same CEO identity is bound again (ceo-held)`);
        }
        continue;
      }
      if (await this.#emit(event, { role, room, replyTo: replyToOf(event) }, false)) changed = true;
      else this.#decided.delete(item.eventId);
    }
    if (changed) this.#persist();
  }

  /**
   * Announces what the queue holds in band for this CTO, now, and again every `IN_BAND_POLL_MS` for as long as the channel runs.
   * The notice is this process's own, not a relay event, so it does not wait for the relay to accept the channel. Called once the
   * client has completed the MCP initialize: a notification sent before it reaches a client that is not listening yet.
   */
  startInBandNotices(): void {
    if ((this.#o.pendingInBand === undefined && this.#o.backlog === undefined) || this.#closed || this.#inBandPoll !== null) return;
    const tick = (): void => {
      this.#inBandPoll = this.#sched.setTimeout(tick, IN_BAND_POLL_MS);
      this.#inBandChain = this.#inBandChain.then(() => this.#announceInBand()).catch(() => undefined);
      // The queue's Buzz messages and the held CEO events are read again on this same poll, in the relay frames' own order so
      // one is never emitted twice at once: a message the daemon admitted after the channel started is delivered here.
      this.#chain = this.#chain.then(() => this.#deliverBacklog()).catch(() => undefined);
      this.#chain = this.#chain.then(() => this.#releaseHeld()).catch(() => undefined);
    };
    tick();
  }

  /**
   * Re-decides each held CEO event from the daemon's record: delivered once when the same identity is bound again, kept
   * while the runtime is still lost, discarded (and said so) when the binding is a different identity or was ended by a decision.
   */
  async #releaseHeld(): Promise<void> {
    if (this.#held.size === 0) return;
    // One read decides every held event of this pass, so the key, the standing and the generation cannot disagree.
    const ceo = this.#ceo();
    if (ceo.standing === "runtime-lost") return;
    // Bound, but its session has not recorded a Buzz key yet: nobody is named, so nothing is released and nothing is lost.
    if (ceo.standing === "active" && ceo.keys.length === 0) return;
    for (const { event, generation, fromQueue } of [...this.#held.values()]) {
      if (this.#closed) return;
      const discard = (why: string): void => {
        this.#held.delete(event.id);
        // Decided: a later read of the queue, which may still hold it, does not bring it back, nor does a restart.
        this.#decided.add(event.id);
        this.#discarded.set(event.id, Math.max(this.#sched.nowSeconds(), event.created_at));
        this.#o.onDiagnostic?.(`discarding held event ${event.id}: ${why}`);
      };
      if (ceo.standing === "decision") { discard("the CEO binding was ended by a decision"); continue; }
      // The same identity, bound again with no other identity bound since the event was held (A, B, A is not that).
      if (!ceo.keys.includes(event.pubkey) || ceo.since > generation) {
        discard("a different CEO identity was bound after it was held");
        continue;
      }
      // The daemon addressed a queued message to this CTO by queueing it: only the CEO's identity, above, decides it here,
      // never the relay's addressing, which it may not meet (a message that names nobody, in no thread this channel knows).
      const room = tagValues(event, "h")[0] ?? "";
      const verdict: ChannelVerdict = fromQueue !== true ? this.#classify(event, ceo)
        : !this.#o.rooms.includes(room) ? { deliver: false, reason: "other-room" }
        : this.#events.get(event.id)?.delivered === true ? { deliver: false, reason: "duplicate" }
        : { deliver: true, role: "ceo", room, replyTo: replyToOf(event) };
      if (!verdict.deliver) {
        if (verdict.reason === "ceo-held") continue;
        discard(`it is no longer deliverable (${verdict.reason})`);
        continue;
      }
      this.#o.onDiagnostic?.(`delivering held event ${event.id}: the same CEO identity is bound again`);
      // Forgotten only once the session has it; a failed write keeps it held for the next poll.
      if (await this.#emit(event, verdict, true)) this.#held.delete(event.id);
    }
    this.#persist();
  }

  /** One notice for each pending in-band row not yet announced by this process; a notice the session did not take is tried again next time. */
  async #announceInBand(): Promise<void> {
    let rows: readonly PendingInBandRow[];
    try {
      rows = this.#o.pendingInBand?.() ?? [];
    } catch {
      this.#o.onDiagnostic?.("the daemon's queue could not be read for in-band instructions; they stay pending");
      return;
    }
    for (const row of rows) {
      if (this.#closed) return;
      if (this.#announced.has(row.messageId)) continue;
      try {
        await this.#o.onNotification({
          content:
            `An in-band ${row.kind} instruction is waiting for you in the control plane. This notice carries no instruction: ` +
            "call role_dispatch_pending to pull it and act on what it returns.",
          meta: { kind: "in_band_pending", in_band_kind: row.kind, message_id: row.messageId, project: this.#o.projectId, trust: "control_plane_notice" },
        });
      } catch {
        this.#o.onDiagnostic?.("channel notification was not written to the session");
        continue;
      }
      this.#announced.add(row.messageId);
    }
  }

  /**
   * A follow-up in a thread, or a reply posted in it, is the thread being active: the root and every event before
   * the follow-up in that thread, in that room, are retained from now on as if written then. Retention is by last
   * activity, never by when an event was created, so a thread that is still going does not lose its root.
   */
  #touchThread(root: string, room: string, at: number): void {
    for (const entry of this.#events.values()) {
      if (entry.root === root && entry.room === room && entry.at < at) entry.at = at;
    }
  }

  /**
   * The replies this channel knows in the thread `root` in `room`, by event id: every event it delivered or posted there but
   * the root, and its own replies there still waiting for the relay's verdict, so two at once cannot both take the last place.
   * By id, because the relay can show a reply back before it acknowledges it, and that reply is then both remembered and pending.
   */
  #repliesIn(root: string, room: string): Set<string> {
    const ids = new Set<string>();
    for (const [id, entry] of this.#events) if (id !== root && entry.root === root && entry.room === room) ids.add(id);
    for (const [id, { thread }] of this.#pending) if (thread?.root === root && thread.room === room) ids.add(id);
    return ids;
  }

  /**
   * Forgets what nothing can ask for and nothing needs, by time. An id is kept while the open subscription
   * can still return it (anything written at or after its `since`), while a resume could ask for it (from
   * the resume point, less the overlap), and while it is inside the retention a parent is answerable for.
   */
  #prune(): void {
    const resume = this.#resumeFrom();
    const horizon = this.#sched.nowSeconds() - ANSWERABLE_RETENTION_SECONDS;
    const keepFrom = Math.min(
      this.#activeSince ?? Number.POSITIVE_INFINITY,
      resume === null ? Number.POSITIVE_INFINITY : Math.max(0, resume - RESUME_OVERLAP_SECONDS),
      horizon,
    );
    // A held event is decided again by the same rules when it is released, and a reply that names nobody is this CTO's only
    // through the parent it answers: that parent is kept for as long as the event is held, however old it is.
    const heldParents = new Set([...this.#held.values()].map(({ event }) => replyToOf(event)));
    for (const [id, entry] of this.#events) if (entry.at < keepFrom && !heldParents.has(id)) this.#events.delete(id);
    // A discard is kept while anything could bring the event back: at least the retention (far past a queued row's expiry),
    // and as long as a resume could ask the relay for it, since it was discarded no earlier than it was written.
    for (const [id, at] of this.#discarded) if (at < keepFrom) this.#discarded.delete(id);
  }

  #persist(): void {
    const resume = this.#resumeFrom();
    // Saved whether or not a relay event has moved the cursor yet: a delivery from the queue, a hold and a hold's release
    // must survive a restart, or the restart shows the message again or releases it twice. Pruned only once there is a
    // resume point: before it nothing says what a subscription can still return, and an old root just delivered from the
    // queue may be the parent the next reply names.
    if (resume !== null) this.#prune();
    this.#o.store?.save({
      cursor: this.#cursor ?? resume ?? this.#sched.nowSeconds() - FIRST_START_LOOKBACK_SECONDS,
      failed: [...this.#retry.entries()],
      events: [...this.#events.entries()].map(([id, e]) => [id, e.at, e.author, e.room, e.root, e.delivered] as const),
      held: [...this.#held.values()],
      ...(this.#discarded.size > 0 ? { discarded: [...this.#discarded.entries()] } : {}),
    });
  }

  // ---- keepalive ----------------------------------------------------------------------------
  // A relay that stops answering without closing is the failure a socket close never reports. The
  // timer fires only when the connection has been silent for a whole interval, asks the relay one
  // question it must answer (any EOSE or CLOSED counts), and replaces the connection when it does not.

  #armKeepalive(): void {
    if (this.#keepalive !== null) this.#sched.clearTimeout(this.#keepalive);
    const generation = this.#generation;
    this.#keepalive = this.#sched.setTimeout(() => {
      if (generation !== this.#generation || this.#socket === null) return;
      const id = `${this.#subId}-ka-${this.#sched.nowSeconds()}`;
      this.#probeId = id;
      this.#socket.send(JSON.stringify(["REQ", id, { kinds: [BUZZ_MENTION_KIND], authors: [this.pubkey], "#h": [this.#o.rooms[0]], limit: 1 }]));
      this.#probeTimer = this.#sched.setTimeout(() => {
        if (generation === this.#generation && this.#probeId === id) {
          this.#o.onDiagnostic?.("relay stopped answering; reconnecting");
          this.#lost();
        }
      }, KEEPALIVE_ANSWER_MS);
    }, KEEPALIVE_INTERVAL_MS);
  }

  #probeAnswered(): void {
    const id = this.#probeId;
    this.#probeId = null;
    if (this.#probeTimer !== null) this.#sched.clearTimeout(this.#probeTimer);
    this.#probeTimer = null;
    if (id !== null) this.#socket?.send(JSON.stringify(["CLOSE", id]));
    this.#armKeepalive();
  }
}

interface ThreadKey {
  readonly root: string;
  readonly room: string;
}

interface RelayLookup {
  readonly generation: number;
  readonly room: string;
  readonly wanted: (event: RelayEvent) => boolean;
  /** How many events answer the question: past this many, what the relay shows is not checked or kept. */
  readonly enough: number;
  readonly heard: Map<string, RelayEvent>;
  readonly settle: (answer: { readonly heard: readonly RelayEvent[]; readonly ended: boolean }) => void;
  readonly timer: unknown;
}

interface KnownEvent {
  /** When it was last written or last built on: the time retention counts from, so an active thread stays. */
  at: number;
  readonly author: string;
  readonly room: string;
  readonly root: string;
  /**
   * Whether `root` was read from the event's own thread markers (or built on a root that was): the root the relay holds
   * the thread under. An entry read back from a saved state is not: an earlier version took an event whose parent it
   * had not received for its own thread's root, so such a root is asked of the relay before a reply is built on it.
   */
  readonly exactRoot: boolean;
  readonly delivered: boolean;
}

type ReplyAckResult =
  | { status: "ACCEPTED" | "DUPLICATE" | "TIMEOUT" | "UNAVAILABLE" }
  | { status: "REFUSED"; message: string };
