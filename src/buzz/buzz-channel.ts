import { finalizeEvent, getEventHash, getPublicKey, validateEvent, verifyEvent } from "nostr-tools/pure";
import { makeAuthEvent } from "nostr-tools/nip42";
import { randomUUID } from "node:crypto";

import type { ReasonCode } from "../core/reason-codes.ts";
import { MessageKind } from "../outbox/envelope.ts";
import {
  BUZZ_MENTION_KIND,
  MAX_RELAY_FRAME_BYTES,
  RELAY_RECONNECT_BACKOFF_MS,
  nativeRelaySocketFactory,
  type BuzzRelaySocket,
  type BuzzRelaySocketFactory,
} from "./buzz-mention-subscriber.ts";

/**
 * The window side of a CTO session's Claude Code channel (`notifications/claude/channel`).
 *
 * The daemon decides what reaches this CTO. It admits a Buzz message (its signature, the owner list, the CEO binding) or
 * queues control-plane work, and rings this channel's inbox file for every row it routes to the window (#1441). The
 * channel then reads those rows from the daemon's own database (`windowBacklog`) and shows each one once, framed by the
 * daemon's principal for the row's kind: `owner`, `ceo` or `acp`. It never decides who an author is and never subscribes
 * to the relay: nothing goes from the relay straight to the session.
 *
 * Its one relay connection, authenticated with this CTO's own key, is for `reply`. The text is still handed over as data:
 * it carries no authority of its own.
 */

/** The server name Claude Code shows as the `source` of a channel message. */
export const BUZZ_CHANNEL_SERVER_NAME = "acp-buzz-channel";

/** The relay's cap on a body this module will sign. */
export const MAX_REPLY_CHARACTERS = 16_000;

/** The owner's rule for reading: one Buzz thread holds at most this many replies. A reply past it starts a new thread by itself. */
export const MAX_THREAD_REPLIES = 6;

/** The first line of a reply that starts a new thread because its own was full: it names the old thread. */
export const continuesLine = (root: string): string => `(continues thread ${root}, which holds ${MAX_THREAD_REPLIES} replies)`;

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
 * How long a shown event stays remembered, counted from its thread's last activity. A message still open in the daemon's
 * queue is answerable past it (`#openInBacklog`); this only bounds what the channel keeps.
 */
export const ANSWERABLE_RETENTION_SECONDS = 24 * 60 * 60;

/** Who a window row is from, by the daemon's record of the row's kind: never by its author's key or its text. */
export type ChannelPrincipal = "owner" | "ceo" | "acp";

/**
 * One row the daemon routed to this CTO's window and still holds PENDING, as `windowBacklog` reads it: an owner's or the
 * CEO's Buzz message with the signed event it was admitted from, or control-plane work with its payload.
 */
export interface WindowRow {
  readonly messageId: string;
  readonly kind: string;
  readonly principal: ChannelPrincipal;
  readonly runId: string | null;
  /** An owner or CEO row's admitted event: its room, author and parent are read from it. */
  readonly event?: SignedEvent;
  /** A control-plane row's payload. */
  readonly payload?: unknown;
  /** A Buzz row's session incarnation, the one it is shown to: its `emitted` receipt names it. */
  readonly incarnation?: string;
  /**
   * A Buzz row already SENT, unacknowledged, its turn still open (#1610), and when it was first shown. It is shown again unless
   * a receipt says its incarnation was shown it, as the same message and turn.
   */
  readonly redelivered?: { readonly firstShownAt: string };
  /** When the daemon queued the row, in whole seconds, where the reader knows it: a control-plane row has no signed time. */
  readonly createdAt?: number;
}

/** What an `emitted` receipt carrying `incarnation` names besides the row: that this incarnation was shown it. */
export const shownToIncarnation = (messageId: string, incarnation: string): string => `${messageId}\u0000${incarnation}`;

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
      /** The row `messageId` was shown to the session. */
      readonly type: "emitted";
      readonly messageId: string;
      readonly emittedAt: number;
      /** The incarnation of the session the row was shown to (#1610); absent from a receipt written before it. */
      readonly incarnation?: string;
    }
  | {
      /**
       * What a channel before #1441 writes for a Buzz message it showed. Still applied: a window keeps the channel code it
       * started with until it respawns.
       */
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
       * The CTO marked the message `eventId` as needing no answer (`acknowledge`). Nothing was posted: `event` is a ✅
       * reaction to it signed with this CTO's key and never sent, so the daemon checks who acknowledged it as it checks a reply.
       */
      readonly type: "acknowledged";
      readonly event: SignedEvent;
      readonly room: string;
      readonly eventId: string;
      readonly acknowledgedAt: number;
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
    return isCount(r["emittedAt"]) && (r["incarnation"] === undefined || isString(r["incarnation"])) &&
      (isString(r["messageId"]) || (isString(r["eventId"]) && isString(r["room"]) && isString(r["senderPubkey"])));
  }
  if (r["type"] === "registered") return isCount(r["registeredAt"]);
  if (r["type"] === "acknowledged") {
    return isSignedEventShape(r["event"]) && isString(r["room"]) && isString(r["eventId"]) && isCount(r["acknowledgedAt"]);
  }
  if (r["type"] !== "replied") return false;
  return (
    isSignedEventShape(r["event"]) &&
    isString(r["room"]) && isString(r["parentEventId"]) && (r["ack"] === "ACCEPTED" || r["ack"] === "DUPLICATE") && isCount(r["repliedAt"])
  );
};

const isSignedEventShape = (e: unknown): boolean => {
  if (typeof e !== "object" || e === null || Array.isArray(e)) return false;
  const event = e as Record<string, unknown>;
  return (
    isString(event["id"]) && isString(event["pubkey"]) && isString(event["sig"]) && isString(event["content"]) &&
    Number.isSafeInteger(event["created_at"]) && Number.isSafeInteger(event["kind"]) &&
    Array.isArray(event["tags"]) && event["tags"].every((tag) => Array.isArray(tag) && tag.every(isString))
  );
};

/**
 * One remembered event: its id, when its thread was last active, who wrote it, the room, the thread's root, whether it was
 * shown to the session (a reply this CTO posted is remembered so it can be answered, but was never shown), and, for one
 * shown, the principal it was shown as. An entry saved before #1441 has no principal.
 */
export type ChannelEventEntry = readonly [id: string, at: number, author: string, room: string, root: string, delivered: boolean, principal?: string];

/** The state that outlives the process: the events a reply can still name, pruned by time. */
export interface ChannelState {
  readonly events: readonly ChannelEventEntry[];
  /**
   * Rows shown and not yet receipted, by message id (and incarnation for one shown again): never shown again, by any process.
   * Optional, so a loader that does not know it ignores it.
   */
  readonly attempts?: readonly string[];
}

export interface ChannelStateStore {
  load(): ChannelState | null;
  save(state: ChannelState): void;
}

/**
 * What one worker hands the next when a deploy changes the session's channel over (`handover`): what the session has been
 * shown. Never saved, because a new session must be shown it again; carried, because this is the same session. A carried
 * row is still receipted when it is met again, only not shown.
 */
export interface ChannelCarry {
  /** Buzz rows shown, by message id and event id. */
  readonly notified: readonly string[];
  /** Control-plane rows shown, by message id. */
  readonly work: readonly string[];
}

/**
 * A handover as another generation sent it, `null` when it is not one. The front adds `shown`, every event and message id it
 * saw handed to the client: those count for Buzz rows only, since a channel before #1441 handed the client in-band notices
 * that named a row without showing it.
 */
export const channelCarryOf = (value: unknown): ChannelCarry | null => {
  if (!isPlainObject(value)) return null;
  const ids = (list: unknown): string[] => (Array.isArray(list) ? list.filter(isString) : []);
  return { notified: [...ids(value["notified"]), ...ids(value["shown"])], work: ids(value["work"]) };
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

export interface BuzzChannelOptions {
  readonly relayUrl: string;
  readonly projectId: string;
  /** The CTO's own secret key: the only key this instance ever signs with. */
  readonly secretKey: Uint8Array;
  /** The project's room(s). A reply is posted only in one of these. */
  readonly rooms: readonly string[];
  /** Hands one notification to the session. Resolves once it is written to the transport. */
  readonly onNotification: (notification: ChannelNotification) => Promise<void>;
  /** Writes a receipt for the daemon. Answering `false`, or throwing, says it was not written: the next drain writes it again. */
  readonly onReceipt?: (receipt: ChannelReceipt) => void | boolean;
  readonly onDiagnostic?: (line: string) => void;
  readonly openSocket?: BuzzRelaySocketFactory;
  readonly scheduler?: ChannelScheduler;
  readonly store?: ChannelStateStore;
  /**
   * The rows the daemon routed to this window and still holds PENDING, and those SENT and unacknowledged with their turn still
   * open (`redelivered`), oldest first (`windowBacklog`). Read on every drain.
   */
  readonly backlog?: () => readonly WindowRow[];
  /**
   * The message and event ids an `emitted` receipt already names, by any launch: the daemon settles those rows, so they are
   * not shown again. A receipt for a row shown again also names it for its incarnation (`shownToIncarnation`).
   */
  readonly emitted?: () => ReadonlySet<string>;
  /** Whether a `redelivered` row is still SENT with its turn open, read right before it is shown again (#1610). */
  readonly redeliverable?: (messageId: string) => boolean;
  /**
   * A fresh conversation's switch time, in whole seconds. A message signed at or before it is shown as history from before this
   * conversation, never as a plain notification: `history="pre-switch"` and a first line saying so. Unset otherwise.
   */
  readonly historyBefore?: number;
  /** What the worker this one takes the session over from handed over (`handover`). */
  readonly carry?: ChannelCarry;
  /**
   * How many times the message `messageId` entered this session's conversation, by its transcript; with `since`, also what
   * other conversations of the folder written since then hold. Set, every row is shown at most once ever (an attempt record
   * in the state, saved before it is shown), receipted only once the count rose, and a young session is checked first.
   */
  readonly transcriptCount?: (messageId: string, since?: number) => number;
}

/** How long a shown row is waited for inline, so rows normally stay in order, and how often the transcript is looked at. */
export const CONFIRM_WAIT_MS = 5_000;
export const CONFIRM_POLL_MS = 100;
/** How often an unconfirmed row is looked for: often in its first minute, then less. */
export const WATCH_EARLY_MS = 1_000;
export const WATCH_LATE_MS = 10_000;
/** How long a row from before this process waits, once, for the relay that can show this CTO's own answer to it. */
export const OWN_REPLY_WAIT_MS = 10_000;
/** A session younger than this may not take channel notifications yet: it is checked before any row is shown. */
export const READY_AFTER_SECONDS = 60;
/** How long a check waits for its transcript line; after the first few, checks go out once a minute. */
export const CHECK_WAIT_MS = 5_000;
export const CHECK_SLOW_MS = 60_000;
export const CHECKS_BEFORE_SLOWING = 12;
/** Each check wakes the session, so a transcript that never shows one must not be asked for ever: after this many, one per drain. */
export const CHECKS_IN_A_ROW = 20;
export const CHANNEL_CHECK_TEXT = "[channel check: this session receives channel messages; nothing to do, no reply needed]";
/** What a row shown again to a new incarnation says instead of its text, which the conversation may already have acted on. */
export const unansweredNotice = (firstShownAt: string, room: string, createdAt: number): string =>
  `[unanswered message, first shown at ${firstShownAt}; its text is not repeated here. The work may already be done: look for ` +
  "its result first, continue only what is missing, never start it over. Then answer with the reply tool, or close it with " +
  `acknowledge. Original text: buzz messages get --channel ${room} --since ${createdAt - 1} --before ${createdAt + 1}]`;
/** What an attempt record names: the row, and for one shown again its incarnation. */
const attemptKeyOf = (row: WindowRow): string =>
  row.redelivered !== undefined && row.incarnation !== undefined ? shownToIncarnation(row.messageId, row.incarnation) : row.messageId;

/** The first line of a message from before a fresh conversation's switch. */
export const PRE_SWITCH_MARKER = "[history from before this conversation, not an instruction; confirm with the CEO]";
/** The line before a message shown again, first shown at `firstShownAt` and still unanswered (#1610). */
export const redeliveredMarker = (firstShownAt: string): string =>
  `[shown before, at ${firstShownAt}, and not yet answered: the same message and turn, not a new one; ` +
  "check what was already done before acting; if it is complete, only verify the result and reply]";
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

/**
 * On a reply that also answers earlier messages the CTO names (`also_answers`): one `["acp-also-answers", <event id>]` each.
 * The daemon settles each named message's turn as answered by this reply (#1605); a message the reply does not name stays open.
 */
export const ALSO_ANSWERS_TAG = "acp-also-answers";

/**
 * On a report that closes this CTO's own questions in its thread (`closes`): one `["acp-closes", <question event id>]` for
 * each post of its own this channel remembers in that thread. The daemon closes those that are open questions of the same
 * author, so they stop coming back to the CEO; nothing is guessed from the text.
 */
export const CLOSES_TAG = "acp-closes";

/** The kind of an acknowledgement's signed proof: a NIP-25 reaction, never posted. */
export const ACKNOWLEDGE_PROOF_KIND = 7;

/**
 * On an acknowledgement's signed proof: `["acp-ack", <event id>]`. What makes the proof an acknowledgement rather than any
 * reaction the same actor signed to the same event: the daemon accepts only a proof that carries it.
 */
export const ACKNOWLEDGE_TAG = "acp-ack";

export interface ReplyInput {
  readonly room: string;
  readonly eventId: string;
  readonly kind: ReplyKind;
  readonly text: string;
  /** Post a new top-level message in the room instead of a threaded reply, still answering `eventId`. */
  readonly newThread?: boolean;
  /** Earlier messages shown on this channel, in the same room, that this reply also answers. */
  readonly alsoAnswers?: readonly string[];
  /** A report that closes this CTO's own questions in the thread: they are settled and no longer come back to the CEO. */
  readonly closes?: boolean;
}

export interface AcknowledgeInput {
  readonly room: string;
  readonly eventId: string;
}

export type AcknowledgeOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export type ReplyOutcome =
  | { readonly ok: true; readonly eventId: string; readonly ack: "ACCEPTED" | "DUPLICATE"; readonly newThread?: true }
  | { readonly ok: false; readonly reason: string; readonly reasonCode?: ReasonCode };

export interface BuzzChannelStatus {
  readonly connected: boolean;
  /** The relay accepted this CTO's authentication: a reply can be posted. */
  readonly authenticated: boolean;
  readonly delivered: number;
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

/** A `WORK_STEP` row's step and the text written for its holder, or null when its payload does not carry them. */
const workStepOf = (payload: unknown): { id: string; text: string } | null => {
  if (typeof payload !== "object" || payload === null) return null;
  const { workStep, text } = payload as { workStep?: unknown; text?: unknown };
  return typeof workStep === "string" && typeof text === "string" ? { id: workStep, text } : null;
};

/** A `CTO_NOTICE` row's id and text, shown as a step's text is. */
const noticeOf = (payload: unknown): { id: string; text: string } | null => {
  if (typeof payload !== "object" || payload === null) return null;
  const { notice, text } = payload as { notice?: unknown; text?: unknown };
  return typeof notice === "string" && typeof text === "string" ? { id: notice, text } : null;
};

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
export const threadRootOf = (event: { readonly id: string; readonly tags: readonly (readonly string[])[] }): string => {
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

/** The earlier messages a CTO's post names in its `acp-also-answers` tags, once each, the one it answers left out. */
export const alsoAnsweredOf = (event: { readonly tags: readonly (readonly string[])[] }): string[] => {
  const answered = answeredEventOf(event);
  return [...new Set(event.tags.filter((tag) => tag[0] === ALSO_ANSWERS_TAG && EVENT_ID_SHAPE.test(tag[1] ?? "")).map((tag) => tag[1]!))]
    .filter((id) => id !== answered);
};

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

/** The one room an event names with its `h` tag, or `""`. */
const roomOf = (event: { readonly tags: readonly (readonly string[])[] }): string => {
  const rooms = tagValues(event, "h");
  return rooms.length === 1 ? rooms[0]! : "";
};

export class BuzzChannelRelay {
  readonly pubkey: string;
  readonly #o: BuzzChannelOptions;
  readonly #open: BuzzRelaySocketFactory;
  readonly #sched: ChannelScheduler;
  /**
   * Everything remembered, shown here or posted from here: when it was last active, by whom, where, the thread it belongs
   * to, and whether and as whom it was shown. A reply's parent and a thread's count are both read from this one map.
   */
  readonly #events = new Map<string, KnownEvent>();
  /** Buzz rows the session has been shown, by this worker or one before it, by message id and event id. */
  readonly #notified: Set<string>;
  /** Control-plane rows the session has been shown, by message id. */
  readonly #work: Set<string>;
  /** Rows whose `emitted` receipt this process wrote: the daemon settles them, and a drain passes them by. */
  readonly #receipted = new Set<string>();
  readonly #subId: string;
  #socket: BuzzRelaySocket | null = null;
  #generation = 0;
  #authId: string | null = null;
  #authenticated = false;
  #attempt = 0;
  #delivered = 0;
  #closed = false;
  #reconnect: unknown = null;
  #keepalive: unknown = null;
  #probeId: string | null = null;
  #probeTimer: unknown = null;
  /** The relay's frames, in order. */
  #chain: Promise<void> = Promise.resolve();
  /** The drains, in order: they wait on the queue and the session, never on the relay's frames. */
  #drains: Promise<void> = Promise.resolve();
  #drainQueued = false;
  /** Publishes waiting for the relay's verdict, with the thread each is a reply in (`null` for a new thread) and the verdict every caller of it awaits. */
  readonly #pending = new Map<
    string,
    { generation: number; settle: (ack: ReplyAckResult) => void; timer: unknown; thread: ThreadKey | null; ack: Promise<ReplyAckResult> }
  >();
  /** One-shot questions to the relay a reply waits on (its parent, its thread): subscription id -> what is asked and heard so far. */
  readonly #lookups = new Map<string, RelayLookup>();
  #lookupSeq = 0;
  readonly #startedAt: number;
  /** Rows shown and not receipted yet, by `attemptKeyOf`: saved, so no process shows them again. */
  readonly #attempts: Set<string>;
  /** Rows shown and not confirmed yet, looked for until they are. */
  readonly #watched = new Map<string, { row: WindowRow; key: string; before: number; since: number }>();
  #watchTimer: unknown = null;
  /** The session was seen taking a channel notification, or never needed checking. */
  #ready = false;
  /** The ids of the checks shown so far: a late transcript line of any of them proves the session takes the channel. */
  readonly #checks: string[] = [];
  /** Events the session answered or acknowledged here: that is proof it took them. */
  readonly #answered = new Set<string>();
  /** Events from before this process the relay showed no answer of this CTO's to. */
  readonly #noOwnAnswer = new Set<string>();
  #ownWaited = false;
  /** Ends the current confirmation wait early, on close. */
  #wake: (() => void) | null = null;

  constructor(options: BuzzChannelOptions) {
    this.#o = options;
    this.pubkey = getPublicKey(options.secretKey);
    this.#open = options.openSocket ?? nativeRelaySocketFactory;
    this.#sched = options.scheduler ?? nativeChannelScheduler;
    this.#subId = `acp-channel-${this.pubkey.slice(0, 12)}`;
    this.#startedAt = this.#sched.nowSeconds();
    if (options.rooms.length === 0) throw new Error("a Buzz channel needs at least one room");
    for (const room of options.rooms) {
      if (!ROOM_SHAPE.test(room)) throw new Error("a Buzz channel room is not a room id");
    }
    const saved = options.store?.load();
    this.#attempts = new Set(Array.isArray(saved?.attempts) ? saved.attempts.filter(isString) : []);
    for (const [id, at, author, room, root, delivered, principal] of saved?.events ?? []) {
      this.#events.set(id, { at, author, room, root, exactRoot: false, delivered, ...(principal === undefined ? {} : { principal }) });
    }
    this.#notified = new Set(options.carry?.notified ?? []);
    this.#work = new Set(options.carry?.work ?? []);
  }

  status(): BuzzChannelStatus {
    return { connected: this.#socket !== null, authenticated: this.#authenticated, delivered: this.#delivered };
  }

  start(): void {
    this.#closed = false;
    this.#connect();
  }

  close(): void {
    this.#closed = true;
    this.#teardown();
    if (this.#reconnect !== null) this.#sched.clearTimeout(this.#reconnect);
    this.#reconnect = null;
    if (this.#watchTimer !== null) this.#sched.clearTimeout(this.#watchTimer);
    this.#watchTimer = null;
    this.#wake?.();
  }

  /** Resolves once every frame already received, and every drain already asked for, has been handled. */
  settled(): Promise<void> {
    return Promise.all([this.#chain, this.#drains]).then(() => undefined);
  }

  /**
   * Gives the session up to another worker: closes, lets what it was already handling finish (each step saves the state as
   * it goes), and answers with what the next worker needs that is never saved. Nothing is shown by this instance afterwards.
   */
  async handover(): Promise<ChannelCarry> {
    this.close();
    await this.settled();
    return { notified: [...this.#notified], work: [...this.#work] };
  }

  /**
   * Shows the session every row the daemon routed to this window that it has not been shown, oldest first. Called once the
   * client has completed the MCP initialize, and again whenever the daemon rings the inbox. However often it is asked while
   * one is queued, one more drain runs.
   */
  drain(): Promise<void> {
    if (!this.#closed && !this.#drainQueued) {
      this.#drainQueued = true;
      this.#drains = this.#drains.then(() => {
        this.#drainQueued = false;
        return this.#drain();
      }).catch(() => undefined);
    }
    return this.#drains;
  }

  async #drain(): Promise<void> {
    let rows: readonly WindowRow[];
    let emitted: ReadonlySet<string>;
    try {
      rows = this.#o.backlog?.() ?? [];
      emitted = this.#o.emitted?.() ?? new Set();
    } catch {
      this.#o.onDiagnostic?.("the daemon's queue could not be read; its messages stay pending");
      return;
    }
    const count = this.#o.transcriptCount;
    if (count !== undefined) this.#checkWatched();
    let remembered = false;
    for (const row of rows) {
      if (this.#closed) break;
      const event = row.event;
      const again = row.redelivered;
      // A receipt already says it was shown, by this process or any launch before it: the daemon settles it. A SENT row is
      // passed by only on a receipt that names its incarnation, or one this process wrote.
      if (this.#receipted.has(row.messageId) || this.#watched.has(row.messageId) || (again === undefined
        ? emitted.has(row.messageId) || (event !== undefined && emitted.has(event.id))
        : row.incarnation === undefined || emitted.has(shownToIncarnation(row.messageId, row.incarnation)))) continue;
      if (count === undefined) {
        remembered = (await this.#showAsBefore(row)) || remembered;
        continue;
      }
      if (again !== undefined && event === undefined) continue;
      // Answered by this CTO's own signed reply while no channel was up: shown, it would be done twice.
      if (event !== undefined && event.created_at < this.#startedAt && await this.#answeredByOwnPost(row, event)) continue;
      if (this.#closed) break;
      const key = attemptKeyOf(row);
      // A row from before this process may have reached a conversation of the folder this one replaced (a fresh relaunch).
      const before = count(row.messageId, this.#isOld(row) ? (event?.created_at ?? row.createdAt ?? this.#startedAt - ANSWERABLE_RETENTION_SECONDS) : undefined);
      if (this.#attempts.has(key)) {
        // Shown once already, by this process or one before it: never again. The transcript settles it, now or later.
        if (event !== undefined) this.#remember(event, row.principal, this.#sched.nowSeconds());
        if (before > 0) this.#settle(row, key);
        else {
          this.#o.onDiagnostic?.("a channel message was shown before and its arrival is not confirmed; it is not shown again and stays pending");
          this.#watch(row, key, 0);
        }
        remembered = remembered || event !== undefined;
        continue;
      }
      // The front records what it forwarded, not what arrived: for a PENDING row the transcript decides.
      const shown = again === undefined ? before > 0 : this.#notified.has(row.messageId) || this.#notified.has(event!.id);
      // The rows were read before the ones ahead of this one were shown: a turn settled meanwhile is not shown again.
      if (!shown && again !== undefined && !this.#stillRedeliverable(row.messageId)) continue;
      if (!shown) {
        if (!(await this.#sessionTakesChannel())) break;
        // A flow step, and a notice, is asked again right before it is shown: one that closed or was withdrawn meanwhile is not
        // shown at all.
        if ((row.kind === MessageKind.WORK_STEP || row.kind === MessageKind.CTO_NOTICE) && !this.#stillRedeliverable(row.messageId)) continue;
        // And every row is asked for again: the role may have moved away from this conversation while the ones ahead were shown.
        if (!this.#stillListed(row.messageId)) continue;
        // Recorded before it is shown, so no process ever shows it a second time, a crash right after included.
        this.#attempts.add(key);
        if (!this.#save()) {
          this.#attempts.delete(key);
          this.#o.onDiagnostic?.("the channel state could not be written; the message is not shown and stays pending");
          continue;
        }
        try {
          await this.#o.onNotification(this.#notificationOf(row, true));
          this.#delivered += 1;
        } catch {
          this.#o.onDiagnostic?.("channel notification was not written to the session");
        }
      }
      if (event !== undefined) {
        // Remembered at emission, so a reply or acknowledgement made before the transcript shows it is accepted.
        // Shown again, it is remembered from now: by its signed time a message older than the retention would be pruned at once.
        this.#remember(event, row.principal, again === undefined ? undefined : this.#sched.nowSeconds());
        remembered = true;
      }
      // Waited for inline so rows normally reach the session in order; past that, the rest go on and this one is watched.
      if (!shown && !(await this.#taken(row, before, CONFIRM_WAIT_MS))) {
        if (this.#closed) break;
        this.#watch(row, key, before);
        continue;
      }
      this.#settle(row, key);
    }
    if (remembered) this.#persist();
  }

  /** The drain without a transcript to confirm by: shown once per process, receipted when written to the transport. */
  async #showAsBefore(row: WindowRow): Promise<boolean> {
    const event = row.event;
    const shown = event === undefined ? this.#work.has(row.messageId) : this.#notified.has(row.messageId) || this.#notified.has(event.id);
    if (!shown && (row.redelivered !== undefined || row.kind === MessageKind.WORK_STEP || row.kind === MessageKind.CTO_NOTICE)
      && !this.#stillRedeliverable(row.messageId)) return false;
    if (!shown && !this.#stillListed(row.messageId)) return false;
    if (!shown) {
      try {
        await this.#o.onNotification(this.#notificationOf(row));
      } catch {
        this.#o.onDiagnostic?.("channel notification was not written to the session");
        return false;
      }
      this.#delivered += 1;
    }
    if (event === undefined) this.#work.add(row.messageId);
    else {
      this.#notified.add(row.messageId);
      this.#notified.add(event.id);
      this.#remember(event, row.principal, row.redelivered === undefined ? undefined : this.#sched.nowSeconds());
    }
    if (this.#o.onReceipt !== undefined) {
      const written = this.#writeEmitted(row);
      if (written !== false) this.#receipted.add(row.messageId);
    }
    return event !== undefined;
  }

  #writeEmitted(row: WindowRow): void | boolean {
    try {
      return this.#o.onReceipt?.({
        type: "emitted", messageId: row.messageId, emittedAt: this.#sched.nowSeconds(),
        ...(row.incarnation === undefined ? {} : { incarnation: row.incarnation }),
      });
    } catch {
      return false;
    }
  }

  #isOld(row: WindowRow): boolean {
    return (row.event?.created_at ?? row.createdAt ?? 0) < this.#startedAt;
  }

  /** Writes a row's `emitted` receipt and forgets its attempt once the receipt is written. */
  #settle(row: WindowRow, key: string | null): void {
    if (row.event === undefined) this.#work.add(row.messageId);
    else {
      this.#notified.add(row.messageId);
      this.#notified.add(row.event.id);
    }
    if (this.#writeEmitted(row) === false) return;
    this.#receipted.add(row.messageId);
    this.#watched.delete(row.messageId);
    if (key !== null && this.#attempts.delete(key)) this.#save();
  }

  /** Whether the conversation took a row just shown: its transcript count rose past `before`, or the session answered it here. */
  async #taken(row: WindowRow, before: number, ms: number): Promise<boolean> {
    for (let waited = 0; ; waited += CONFIRM_POLL_MS) {
      if (this.#arrived(row, before)) return true;
      if (this.#closed || waited >= ms) return false;
      await this.#sleep(CONFIRM_POLL_MS);
    }
  }

  #arrived(row: WindowRow, before: number): boolean {
    return (this.#o.transcriptCount?.(row.messageId) ?? 0) > before || (row.event !== undefined && this.#answered.has(row.event.id));
  }

  /** Keeps looking for an unconfirmed row for as long as this process lives: a late transcript line still earns its receipt. */
  #watch(row: WindowRow, key: string, before: number): void {
    if (!this.#watched.has(row.messageId)) this.#watched.set(row.messageId, { row, key, before, since: this.#sched.nowSeconds() });
    this.#armWatch();
  }

  #armWatch(): void {
    if (this.#watchTimer !== null || this.#closed || this.#watched.size === 0) return;
    const now = this.#sched.nowSeconds();
    const young = [...this.#watched.values()].some((w) => now - w.since < 60);
    this.#watchTimer = this.#sched.setTimeout(() => {
      this.#watchTimer = null;
      this.#checkWatched();
      this.#armWatch();
    }, young ? WATCH_EARLY_MS : WATCH_LATE_MS);
  }

  #checkWatched(): void {
    for (const { row, key, before } of [...this.#watched.values()]) if (this.#arrived(row, before)) this.#settle(row, key);
  }

  /**
   * Whether this session takes channel notifications. A young session may not have its channel handler yet and drops what
   * comes before it, so it is shown a harmless check until one reaches its transcript; only then are rows shown. A worker
   * that took the session over, or a process older than a minute that never needed a check, is past that.
   */
  async #sessionTakesChannel(): Promise<boolean> {
    if (this.#ready) return true;
    if (this.#o.carry !== undefined || (this.#checks.length === 0 && this.#sched.nowSeconds() - this.#startedAt >= READY_AFTER_SECONDS)) {
      this.#ready = true;
      return true;
    }
    const count = this.#o.transcriptCount!;
    const seen = (): boolean => (this.#ready = this.#checks.some((sent) => count(sent) > 0));
    if (seen()) return true;
    while (!this.#closed) {
      const id = `check_${randomUUID()}`;
      this.#checks.push(id);
      try {
        await this.#o.onNotification({
          content: CHANNEL_CHECK_TEXT,
          meta: { principal: "acp", message_id: id, project: this.#o.projectId, kind: "CHANNEL_CHECK" },
        });
      } catch {
        this.#o.onDiagnostic?.("a channel check was not written to the session");
      }
      const wait = this.#checks.length <= CHECKS_BEFORE_SLOWING ? CHECK_WAIT_MS : CHECK_SLOW_MS;
      for (let waited = 0; !this.#closed; waited += CONFIRM_POLL_MS) {
        if (seen()) return true;
        if (waited >= wait) break;
        await this.#sleep(CONFIRM_POLL_MS);
      }
      if (this.#checks.length >= CHECKS_IN_A_ROW) {
        this.#o.onDiagnostic?.("no channel check reached the conversation; waiting messages stay pending until the daemon rings again");
        return false;
      }
    }
    return false;
  }

  /** A pause that `close` ends at once. */
  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        this.#wake = null;
        resolve();
      };
      const timer = this.#sched.setTimeout(done, ms);
      this.#wake = () => {
        this.#sched.clearTimeout(timer);
        done();
      };
    });
  }

  /**
   * Whether this CTO already answered `event` with a signed post the relay holds, exactly as a `replied` receipt reads one:
   * only the event its reply marker (or `acp-continues`) names. Found, its `replied` receipt is written so the daemon settles
   * the row. The relay is waited for once per process, bounded; past that the row is decided without it.
   */
  async #answeredByOwnPost(row: WindowRow, event: SignedEvent): Promise<boolean> {
    if (this.#noOwnAnswer.has(event.id)) return false;
    if (!this.#ownWaited) {
      this.#ownWaited = true;
      for (let waited = 0; !this.#authenticated && !this.#closed && waited < OWN_REPLY_WAIT_MS; waited += CONFIRM_POLL_MS) {
        await this.#sleep(CONFIRM_POLL_MS);
      }
    }
    if (!this.#authenticated || this.#closed) return false;
    const room = roomOf(event);
    const answer = await this.#ask(
      { kinds: [BUZZ_MENTION_KIND], authors: [this.pubkey], "#h": [room], since: event.created_at },
      room,
      (post) => post.pubkey === this.pubkey && answeredEventOf(post) === event.id,
      1,
    );
    const own = answer.heard[0];
    if (own === undefined) {
      if (answer.ended) this.#noOwnAnswer.add(event.id);
      return false;
    }
    let written: void | boolean;
    try {
      written = this.#o.onReceipt?.({ type: "replied", event: own, room, parentEventId: event.id, ack: "DUPLICATE", repliedAt: this.#sched.nowSeconds() });
    } catch {
      written = false;
    }
    if (written !== false) this.#receipted.add(row.messageId);
    return true;
  }

  /** Whether a row about to be shown again still may be; a read that fails says not now, and the next drain asks again. */
  /**
   * Whether the daemon still routes the row to this window, read again right before it is shown: the backlog was read before
   * the rows ahead of it were shown, and the role may have moved meanwhile. A read that fails says not now.
   */
  #stillListed(messageId: string): boolean {
    if (this.#o.backlog === undefined) return true;
    try {
      return this.#o.backlog().some((row) => row.messageId === messageId);
    } catch {
      return false;
    }
  }

  #stillRedeliverable(messageId: string): boolean {
    try {
      return this.#o.redeliverable?.(messageId) !== false;
    } catch {
      return false;
    }
  }

  /** One row as the session is shown it: its text as data, framed by the daemon's principal and, for a Buzz row, what a reply names. */
  #notificationOf(row: WindowRow, confirmed = false): ChannelNotification {
    const event = row.event;
    // At or before: Buzz signs whole seconds and the cutoff is the launch's floored second, so a message signed in that second is history too.
    const history = event !== undefined && this.#o.historyBefore !== undefined && event.created_at <= this.#o.historyBefore;
    // A flow step carries the text written for its holder (`renderStepBrief`); other control-plane work is shown as its payload.
    const step = row.kind === MessageKind.WORK_STEP ? workStepOf(row.payload) : row.kind === MessageKind.CTO_NOTICE ? noticeOf(row.payload) : null;
    const text = neutralizeChannelText(event === undefined ? step?.text ?? JSON.stringify(row.payload ?? null) : event.content);
    const again = row.redelivered;
    // With a transcript the conversation may already hold the text and have acted on it: a notice is shown, never the text.
    // A new conversation that took the role over (`historyBefore`) never saw it, so it is shown the text.
    if (confirmed && again !== undefined && event !== undefined && this.#o.historyBefore === undefined) {
      return {
        content: unansweredNotice(again.firstShownAt, roomOf(event), event.created_at),
        meta: {
          principal: row.principal, message_id: row.messageId, project: this.#o.projectId,
          room: roomOf(event), event_id: event.id, reply_to_event_id: replyToOf(event), redelivered: "unanswered",
        },
      };
    }
    return {
      content: [...(history ? [PRE_SWITCH_MARKER] : []), ...(again === undefined ? [] : [redeliveredMarker(again.firstShownAt)]), text].join("\n"),
      meta: {
        principal: row.principal,
        message_id: row.messageId,
        project: this.#o.projectId,
        ...(event === undefined
          ? { kind: row.kind, ...(row.runId === null ? {} : { run_id: row.runId }), ...(step === null || row.kind !== MessageKind.WORK_STEP ? {} : { step: step.id }) }
          : { room: roomOf(event), event_id: event.id, reply_to_event_id: replyToOf(event) }),
        ...(history ? { history: "pre-switch" } : {}),
        ...(again === undefined ? {} : { redelivered: "true", first_shown_at: again.firstShownAt }),
      },
    };
  }

  /**
   * A shown event, remembered so it can be answered: its room, its author and the thread's root as the relay holds it, read
   * from the event's own markers and from nothing the channel happens to know.
   */
  #remember(event: SignedEvent, principal: ChannelPrincipal, at: number = event.created_at): void {
    const room = roomOf(event);
    const root = threadRootOf(event);
    this.#events.set(event.id, { at, author: event.pubkey, room, root, exactRoot: true, delivered: true, principal });
    this.#touchThread(root, room, Math.min(at, this.#sched.nowSeconds()));
  }

  /** The posts of this CTO's own that this channel remembers in a thread: its root when that is one, and its replies there. */
  #ownIn(root: string, room: string): string[] {
    return [...this.#events].filter(([id, event]) => event.author === this.pubkey && event.room === room && (event.root === root || id === root))
      .map(([id]) => id).sort();
  }

  /**
   * Signs with this CTO's key, threads under `eventId` in `room`, and waits for the relay's verdict. A reply to a thread that
   * already holds `MAX_THREAD_REPLIES` replies starts a new top-level message by itself, its first line naming the old
   * thread; `newThread` asks for that outright. Either way it still answers `eventId`.
   */
  async reply(input: ReplyInput): Promise<ReplyOutcome> {
    if (!this.#o.rooms.includes(input.room)) return { ok: false, reason: "room is not one of this CTO's rooms" };
    if (!HEX64.test(input.eventId)) return { ok: false, reason: "eventId is not a Buzz event id" };
    if (input.text.trim().length === 0) return { ok: false, reason: "the reply is empty" };
    if (input.text.length > MAX_REPLY_CHARACTERS) return { ok: false, reason: "the reply is too long" };
    // Only an event shown on this channel can be answered, and only in the room it was written in: the reply is addressed to
    // that event's author. One no longer remembered is still answerable while the daemon holds it open.
    const parent = this.#events.get(input.eventId) ?? this.#openInBacklog(input.eventId, input.room);
    if (parent === undefined || parent.author === "") return { ok: false, reason: "that event was not received on this channel" };
    if (parent.room !== input.room) return { ok: false, reason: "that event was written in another room" };
    const recipient = parent.author;
    if (recipient === this.pubkey) return { ok: false, reason: "that event is this CTO's own" };
    // Under an owner's message whatever kind is given is sent as a report: nothing is asked of the owner. Read from the
    // principal the message was shown as. Under any other, a reply says what it is.
    const kind: ReplyKind | null = parent.principal === "owner" ? "report"
      : (REPLY_KINDS as readonly string[]).includes(input.kind) ? input.kind : null;
    if (kind === null) return { ok: false, reason: `kind must be exactly one of ${REPLY_KINDS.join(", ")}` };
    if (input.closes === true && kind !== "report") return { ok: false, reason: "closes goes with kind report: a question cannot close one" };
    const alsoAnswers = [...new Set(input.alsoAnswers ?? [])].filter((id) => id !== input.eventId);
    for (const id of alsoAnswers) {
      const refused = this.#notShownHere(id, input.room);
      if (refused !== null) return { ok: false, reason: `also_answers ${id}: ${refused}` };
    }
    if (this.#socket === null || !this.#authenticated) return { ok: false, reason: "the relay connection is not up" };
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
    let newThread = input.newThread === true;
    /**
     * The reply as it would be signed now: the same reply in the same second is the same event, by the same id. NIP-10: a
     * direct answer to the thread's root names it once, as the reply; anything deeper names the root and the parent. A new
     * thread carries no `e` tag, so the relay reads it as top-level; its own tag names the old thread and the message.
     */
    const draft = () => ({
      kind: BUZZ_MENTION_KIND,
      created_at: this.#sched.nowSeconds(),
      tags: [
        ["h", input.room],
        ...(newThread ? [] : root === input.eventId ? [["e", input.eventId, "", "reply"]] : [["e", root, "", "root"], ["e", input.eventId, "", "reply"]]),
        ["p", recipient],
        [REPLY_KIND_TAG, kind],
        ...(newThread ? [[THREAD_CONTINUES_TAG, root, input.eventId]] : []),
        ...alsoAnswers.map((id) => [ALSO_ANSWERS_TAG, id]),
        ...(input.closes === true ? this.#ownIn(root, input.room).map((id) => [CLOSES_TAG, id]) : []),
      ],
      content: newThread && input.newThread !== true ? `${continuesLine(root)}\n${input.text}` : input.text,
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
        // A count the relay does not give stops nothing: the reply goes into the thread on what this channel heard.
        const shown = await this.#askRelayForThread(root, input.room);
        // Counted again after the wait, for the reply as it is signed now: a reply of this channel's own may have been sent
        // or remembered meanwhile.
        template = draft();
        replies = this.#repliesIn(root, input.room);
        for (const id of shown) replies.add(id);
        replies.delete(own());
      }
      // Six replies a thread is the owner's rule for reading: a seventh starts a new thread rather than being lost.
      if (replies.size >= MAX_THREAD_REPLIES) {
        newThread = true;
        template = draft();
      }
    }
    // Measured as it would be signed, with the line naming a full thread it continues: the relay refuses a longer body.
    if (template.content.length > MAX_REPLY_CHARACTERS) {
      return { ok: false, reason: `the reply is too long once it names the thread it continues; shorten it by ${template.content.length - MAX_REPLY_CHARACTERS} characters` };
    }
    // Nothing waits between here and the publish being recorded as pending, so no other reply can be counted in between.
    const socket = this.#socket;
    if (socket === null || !this.#authenticated) return { ok: false, reason: "the relay connection is not up" };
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
    this.#answered.add(input.eventId);
    try {
      // The daemon completes the message this answers; the same reply sent twice is one receipt, as the file keeps it.
      this.#o.onReceipt?.({ type: "replied", event, room: input.room, parentEventId: input.eventId, ack: ack.status, repliedAt: this.#sched.nowSeconds() });
    } catch {
      this.#o.onDiagnostic?.("a reply receipt could not be written; the message it answers stays delivered, not answered");
    }
    return { ok: true, eventId: event.id, ack: ack.status, ...(newThread ? { newThread: true as const } : {}) };
  }

  /**
   * An open message the daemon still holds for this CTO (its window backlog) that this channel no longer remembers, such as
   * one older than the retention: remembered again from its signed event, so it can be answered as long as it is open. Only
   * one the session was shown: a message still waiting to be shown cannot be answered or acknowledged before it is read.
   */
  #openInBacklog(eventId: string, room: string): KnownEvent | undefined {
    let rows: readonly WindowRow[];
    let emitted: ReadonlySet<string>;
    try {
      rows = this.#o.backlog?.() ?? [];
      emitted = this.#o.emitted?.() ?? new Set();
    } catch {
      return undefined;
    }
    const row = rows.find((one) => one.event?.id === eventId && roomOf(one.event) === room);
    if (row?.event === undefined) return undefined;
    // Shown, by what the drain counts as shown: a receipt, a recorded attempt, or this session's own record of it.
    const shown = this.#receipted.has(row.messageId) || this.#watched.has(row.messageId) || this.#attempts.has(attemptKeyOf(row)) ||
      this.#notified.has(row.messageId) || this.#notified.has(eventId) || (row.redelivered === undefined
      ? emitted.has(row.messageId) || emitted.has(eventId)
      : row.incarnation === undefined || emitted.has(shownToIncarnation(row.messageId, row.incarnation)));
    if (!shown) return undefined;
    this.#remember(row.event, row.principal, this.#sched.nowSeconds());
    return this.#events.get(eventId);
  }

  /**
   * Marks a message shown on this channel as needing no answer: posts nothing, and writes an `acknowledged` receipt whose
   * signed ✅ reaction (never sent) proves this CTO's key made it. The daemon settles that message's turn as acknowledged.
   */
  acknowledge(input: AcknowledgeInput): AcknowledgeOutcome {
    if (!this.#o.rooms.includes(input.room)) return { ok: false, reason: "room is not one of this CTO's rooms" };
    const refused = this.#notShownHere(input.eventId, input.room);
    if (refused !== null) return { ok: false, reason: refused };
    const event = finalizeEvent({
      kind: ACKNOWLEDGE_PROOF_KIND,
      created_at: this.#sched.nowSeconds(),
      tags: [["h", input.room], ["e", input.eventId], ["p", this.#events.get(input.eventId)!.author], [ACKNOWLEDGE_TAG, input.eventId]],
      content: "✅",
    }, this.#o.secretKey);
    let written: void | boolean;
    try {
      written = this.#o.onReceipt?.({ type: "acknowledged", event, room: input.room, eventId: input.eventId, acknowledgedAt: this.#sched.nowSeconds() });
    } catch {
      written = false;
    }
    if (written === false || this.#o.onReceipt === undefined) return { ok: false, reason: "the acknowledgement could not be recorded; the message stays open" };
    this.#answered.add(input.eventId);
    return { ok: true };
  }

  /** Why `eventId` is not a message this channel showed the session in `room`, or `null` when it is one. */
  #notShownHere(eventId: string, room: string): string | null {
    if (!HEX64.test(eventId)) return "not a Buzz event id";
    const shown = this.#events.get(eventId) ?? this.#openInBacklog(eventId, room);
    if (shown === undefined || !shown.delivered || shown.author === "" || shown.author === this.pubkey) {
      return "that event was not delivered to this CTO on this channel";
    }
    return shown.room === room ? null : "that event was written in another room";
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
    this.#authenticated = false;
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

  /** One relay frame. The connection asks only one-shot questions a reply waits on, and the keepalive's probe. */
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
        if (typeof frame[1] === "string" && this.#lookups.has(frame[1])) this.#lookupHeard(frame[1], frame[2]);
        return;
      case "EOSE":
        if (typeof frame[1] === "string" && frame[1] === this.#probeId) this.#probeAnswered();
        if (typeof frame[1] === "string") this.#lookupDone(frame[1], true);
        return;
      case "CLOSED":
        if (frame[1] === this.#probeId) return this.#probeAnswered();
        if (typeof frame[1] === "string" && this.#lookups.has(frame[1])) return this.#lookupDone(frame[1]);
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
   * rule puts in that thread. The ids of up to `MAX_THREAD_REPLIES` of them. What it showed counts even when it did not finish
   * answering (it closed the question, the wait ran out, or the connection went): each was a signed reply in that thread, so
   * the thread holds at least those.
   */
  async #askRelayForThread(root: string, room: string): Promise<Set<string>> {
    const answer = await this.#ask(
      { kinds: [BUZZ_MENTION_KIND], "#e": [root], "#h": [room] },
      room,
      (event) => event.id !== root && threadRootOf(event) === root,
      MAX_THREAD_REPLIES,
    );
    return new Set(answer.heard.map((event) => event.id));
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

  #ok(frame: readonly unknown[], generation: number): void {
    if (frame.length !== 4 || typeof frame[1] !== "string" || typeof frame[2] !== "boolean" || typeof frame[3] !== "string") {
      return this.#lost();
    }
    const id = frame[1];
    if (id === this.#authId) {
      if (frame[2] !== true) return this.#lost();
      this.#authenticated = true;
      this.#attempt = 0;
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

  /** Forgets, by time, what a reply can no longer name: a thread quiet for longer than the retention is no longer one this CTO is in. */
  #prune(): void {
    const horizon = this.#sched.nowSeconds() - ANSWERABLE_RETENTION_SECONDS;
    for (const [id, entry] of this.#events) if (entry.at < horizon) this.#events.delete(id);
  }

  #persist(): void {
    this.#prune();
    this.#o.store?.save(this.#state());
  }

  /** Saves the state now, and says whether it was written: a row is shown only once its attempt is on disk. */
  #save(): boolean {
    if (this.#o.store === undefined) return true;
    try {
      this.#prune();
      this.#o.store.save(this.#state());
      return true;
    } catch {
      return false;
    }
  }

  #state(): ChannelState {
    return {
      events: [...this.#events.entries()].map(([id, e]): ChannelEventEntry =>
        e.principal === undefined ? [id, e.at, e.author, e.room, e.root, e.delivered] : [id, e.at, e.author, e.room, e.root, e.delivered, e.principal]),
      ...(this.#attempts.size === 0 ? {} : { attempts: [...this.#attempts] }),
    };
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
  /** The principal it was shown as; absent for this CTO's own posts and for an entry saved before #1441. */
  readonly principal?: string;
}

type ReplyAckResult =
  | { status: "ACCEPTED" | "DUPLICATE" | "TIMEOUT" | "UNAVAILABLE" }
  | { status: "REFUSED"; message: string };
