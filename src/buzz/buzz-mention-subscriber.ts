import { randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";

import { decode } from "nostr-tools/nip19";
import { makeAuthEvent } from "nostr-tools/nip42";
import { finalizeEvent, getPublicKey, validateEvent, verifyEvent } from "nostr-tools/pure";

import type { BuzzPeerBinding } from "../ingress/buzz-message.ts";
import { reportSkippedConfigEntries } from "./config-entries.ts";

/**
 * The daemon's own front door on the relay (#760, Part C).
 *
 * Everything downstream of this file already exists: a role-addressed envelope is admitted by
 * `BuzzMessageIngress`, enqueued as one non-retargetable `OWNER_MESSAGE` pointing at the single
 * durable copy in `inbound_messages.payload_json`, and taken by the role's holder over its own
 * authenticated connection. What did not exist was anything inside the daemon that *listens*: the
 * messages arrived because a person ran a CLI, which is what `#627` measured.
 *
 * So this module is deliberately only a front door. It owns the socket, NIP-42, the frame grammar
 * and the signature check, and it owns **no** durable state at all — no cursor file, no seen-set,
 * no dedup. Replay refusal already has exactly one authority (`IngressGuard.admit` over the
 * `(channel, nonce)` slot), and a second one here would be a second answer to the same question:
 * the two would disagree the first time a database was restored, or a process restarted, or a
 * relay resent stored history, and the disagreement would be silent in both directions — a message
 * dropped because this file thought it had seen it, or admitted twice because it had not.
 *
 * The high-water mark below is therefore a *volatile* optimisation and nothing else. Losing it
 * costs a redelivery the admission seam refuses; it can never cost a message.
 *
 * The same holds for liveness (#1283): the ids of events the subscription delivered are kept only so
 * a probe can tell whether it delivered what the relay stored. Nothing about admission reads them.
 * They are not the evidence of delivery either: a probe asks the seam's own durable record
 * (`BuzzMentionSink.held`) about every stored event they do not name, and an event neither names is
 * a missed one. Losing one therefore costs a spurious reconnect, never a mention.
 */

/** The one file this subscriber reads, directly beneath the daemon's own state directory. */
export const BUZZ_SUBSCRIBER_CONFIG_FILENAME = "buzz-nostr-subscriber.json";

/** Buzz carries a chat message as a NIP-C7 `kind 9`. Nothing else is subscribed to. */
export const BUZZ_MENTION_KIND = 9;
/**
 * A room's metadata kind, asked as the last filter of every history request (`limit: 1`). The relay runs
 * a request's filters one after another and, when one fails, sends `EOSE` at once and skips the rest:
 * only this event arriving before `EOSE` shows every filter was answered. It is asked by `#d`, with no
 * `#h`, and that is what makes it proof: a request with a filter naming no channel is one the relay never
 * pushes a channel's event on, so whatever arrives on it is a stored result. Asked with `#h`, metadata
 * signed as the room changed could be pushed on a request whose queries then failed, and pass for it.
 */
export const BUZZ_ANSWER_MARKER_KIND = 39000;

/** How far back an identity's own posts are asked for (#1608): a direct reply older than this closes nothing on a start. */
export const OWN_POST_WINDOW_SECONDS = 30 * 24 * 60 * 60;

/**
 * What a subscriber-sourced envelope declares as its recipient class.
 *
 * `BuzzMessageIngress` reads `"CEO"` as the owner's own conversation. These events address a
 * subscribed role identity instead, through either a `p` tag or an un-mentioned owner's message
 * in its bound room. The address resolver turns that identity into the current role key.
 */
export const BUZZ_MENTION_ADDRESSED_TO = "ROLE";

/**
 * The largest relay frame this subscriber will even parse.
 *
 * A bound before `JSON.parse` rather than after: a relay is an untrusted peer over a socket the
 * daemon opened, and "parse it and then see how big it was" hands that peer the allocation.
 */
export const MAX_RELAY_FRAME_BYTES = 256 * 1024;

/** How long frames may be handled, in ms, before the event loop is given a turn (`frameSlice`). */
const FRAME_SLICE_MS = 50;

/** Frames handled since the event loop's last turn, and the time their handling took. */
interface FrameRun {
  busyMs: number;
}
let frameRun: FrameRun | null = null;

/**
 * Taken before a queued frame is handled: a turn of the event loop once frames have been handled for `FRAME_SLICE_MS`
 * since its last one, and nothing otherwise. Only the frames' own handling counts (`frameSpent`), never their callers'.
 *
 * A mention's admission is synchronous database work (the ingress seam's reads and writes), and a connection that asks
 * with no `since`, as every one does after a daemon start, is handed every stored mention at once. Chained on promises
 * alone, that backlog ran as one unbroken run of microtasks: no socket was read, no timer fired and no HTTP answer was
 * taken until it ended. On 2026-12-01 that kept the adopted CEO's tool door silent for six minutes after a deploy's
 * start, and the daemon's own 30 s tick found a 90 s relay stall at 282 s. A frame or a short burst is still handled in
 * the turn it arrived in, as before; frames keep their order either way.
 */
const frameSlice = async (): Promise<FrameRun> => {
  // The spent run's end-of-turn callback was queued before this one, so it has closed the run when this resumes.
  if (frameRun !== null && frameRun.busyMs >= FRAME_SLICE_MS) await new Promise<void>((resolve) => setImmediate(resolve));
  if (frameRun === null) {
    const opened: FrameRun = { busyMs: 0 };
    frameRun = opened;
    setImmediate(() => {
      if (frameRun === opened) frameRun = null;
    });
  }
  return frameRun;
};

/** Counts a frame's handling against its run, unless the event loop turned while it was handled. */
const frameSpent = (run: FrameRun, began: number): void => {
  if (frameRun === run) run.busyMs += performance.now() - began;
};

/**
 * One reconnect timer, backing off and capping.
 *
 * It caps rather than growing, because the failure this schedule is for is a relay that is down
 * and will come back, and a subscriber that has backed off to an hour is one an operator has to
 * remember to restart.
 */
export const RELAY_RECONNECT_BACKOFF_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];

/**
 * How many consecutive `role-not-held` rejections for one identity stop being a race.
 *
 * The rejection itself is benign once and catastrophic when it persists, and the two are the same
 * code path — so the only thing that tells them apart is how many times in a row it ran. A single
 * one is the registry settling between a preflight and an event, which is ordinary operation and
 * is deliberately silent; a run of them is a binding that is simply gone, and the loop below will
 * then repeat every thirty seconds for as long as the daemon is up, saying nothing. That ran for
 * 23 hours once (#811) while an operator relayed every message by hand.
 *
 * Five, because a race cannot reach it. Each rejection is an *independent* re-read of the
 * registry, taken on its own connection, and the registry answers from one committed SQLite
 * transaction — so five of them is not one glance repeated but five settled answers. They are also
 * spread across four reconnect cycles: the socket is dropped before `EOSE` can reset `#attempt`,
 * so the schedule grows, and the fifth rejection is about fifteen seconds after the first (1+2+4+8)
 * — four seconds even at the backoff floor. No binding handoff spans either.
 *
 * It is not smaller because the report must never be the ordinary case: an operator who is told
 * about every race learns to skip the line, and the one that matters is the same line.
 */
export const ROLE_NOT_HELD_REPORT_AFTER = 5;

/**
 * How many events refused as preceding their role's binding one identity remembers.
 *
 * A remembered event is not submitted to the seam again when the inclusive window hands it back,
 * so the seam is asked about it once rather than once per reconnect; and its id and reason stay
 * readable in health. Bounded because a first subscription can be handed a room's whole history:
 * the oldest record goes first, and an evicted event that comes back is asked about once more.
 */
export const PRECEDES_BINDING_RECORD_LIMIT = 64;

/**
 * How long an admitted identity's connection may go without the relay answering it before the
 * subscription is treated as stalled and replaced (#1283).
 *
 * The live daemon held an ESTABLISHED connection per identity to a healthy relay, with a clean
 * doctor, for three days while no mention arrived; a restart replayed the two that had been sent.
 * None of those three facts is read here. What is read is an answer on this connection: the
 * subscription's own `EOSE` and events, and the `EOSE` of a probe `REQ` sent on the daemon's
 * health tick (`checkLiveness`, every 30 seconds). A probe the relay ends with `CLOSED` (its
 * subscription limit, say) is not one: it says nothing about delivery. It is retired, as is a probe
 * still unanswered at the next tick (`LIVENESS_PROBE_RETRY_SECONDS`), and the next tick asks again,
 * so one refused or lost probe is not a stall. The bound counts from the relay's last answer, not
 * from any probe: three ticks are three chances, and a connection the relay has stopped answering
 * is replaced at the same bound however many probes it was sent. An identity that stays unanswered
 * past it is `STALE` in health and doctor.
 */
export const SUBSCRIPTION_LIVENESS_BOUND_SECONDS = 90;

/**
 * How long a connection that still delivers live mentions may go with no stored query answered before
 * that is reported (`HISTORY_FAILING`): five ticks' queries in a row. Longer than the stall bound,
 * because nothing is lost meanwhile, and a relay that is only briefly failing answers one of them.
 */
export const HISTORY_FAILING_BOUND_SECONDS = 180;

/**
 * How long a probe may go unanswered before the next tick retires it and asks again: less than the
 * tick, so a probe sent just after one tick (a sweep page follows its head check at once) is retired
 * at the next one. A retired probe whose `EOSE` still comes answers its page if that page is still
 * the one being asked, and its copies are closed; otherwise it answers nothing.
 */
export const LIVENESS_PROBE_RETRY_SECONDS = 20;

/** The most of a relay's `CLOSED` reason a probe refusal report carries. */
const PROBE_REFUSAL_REASON_MAX = 200;

/**
 * How recently a stored event may have been signed and still not count against the subscription
 * when a probe returns it: the relay may hand it to the probe before the subscription's own push
 * of it has arrived. Older than this and not delivered, it is a mention the subscription missed.
 */
export const LIVENESS_PROBE_GRACE_SECONDS = 10;

/**
 * The most stored events one probe page asks the relay for, per filter: the bound on what one probe
 * page costs the relay. Each health tick asks, one page after the other, the head, the events since
 * the last head check, paged back with `until` until a page comes back short (one page, unless more
 * than this many arrived since), and then one page of the historical sweep, which pages back the same
 * way from the newest to its floor, at least a day back, one page per tick. A relay whose own cap is
 * lower than this would make a capped page look short, so this stays below the common caps.
 */
export const LIVENESS_PROBE_PAGE_LIMIT = 200;

/**
 * How long, by the events' own `created_at`, a mention may have been signed before it was published
 * and still be found (#1283): a day, the lifetime of the seam's replay slot. The CEO may change it.
 *
 * A relay filters by `created_at` only, so a mention signed long before it is published is found
 * only by asking back that far. The durable floor alone is not enough: admitting a newer mention
 * says nothing about whether an older one has reached the relay yet. Nor is now less a day, because
 * a probe reaches a publication some time after it: the probe's latency. So a sweep asks from
 * whichever is older, the durable floor or a day before the last clean sweep began: a day plus the
 * probe's latency, measured rather than assumed. A mention published before the last clean sweep
 * began was that sweep's, or an earlier one's, to find. One published since was signed at most a
 * day before its publication, so no earlier than a day before that sweep began, which is where this
 * sweep asks from. On a connection that keeps answering the latency is the previous sweep's length,
 * 30 s for each of its pages (one per `LIVENESS_PROBE_PAGE_LIMIT` events in its window, and a last
 * one that comes back short). Through an outage, or while an identity is excluded, no sweep comes
 * back clean and the window keeps reaching back, so a mention published then is still asked for.
 *
 * Everything signed within a day of its publication is found. A mention published more than a day
 * after it was signed, while the live push was down, is outside the guarantee: a sweep may still
 * reach it while the window holds it, and claims nothing once it does not.
 */
export const LIVENESS_PROBE_LOOKBACK_GUARANTEE_SECONDS = 24 * 60 * 60;

/**
 * Where a probe sweep goes after a page, given the `created_at` of every distinct event the page
 * returned and the page's `until`: `DONE` when the page came back short, `SATURATED` when it was full
 * and cannot move, otherwise the next page's `until`.
 *
 * A page holds at most the limit per filter, so the limit-th newest event it returned is no newer
 * than the oldest event of any filter that filled its page: everything newer was seen. `until` is
 * inclusive, so the next page asks that second again, and what the sweep already judged in it is not
 * judged twice. A full page whose limit-th newest is in its own `until` second cannot move: asked
 * again, the relay returns the same page, and it may hold more in that second than a page shows. That
 * second cannot be shown delivered, so the sweep cannot be certified; it goes on below that second, so
 * what is older is still judged, and ends uncertified.
 */
const nextProbePage = (returned: readonly number[], until: number | null): { readonly until: number } | "DONE" | "SATURATED" => {
  if (returned.length < LIVENESS_PROBE_PAGE_LIMIT) return "DONE";
  const next = [...returned].sort((a, b) => b - a)[LIVENESS_PROBE_PAGE_LIMIT - 1]!;
  return until !== null && next >= until ? "SATURATED" : { until: next };
};

/** How an identity's secret key is written in its file. Declared, never sniffed. */
export type BuzzSubscriberKeyEncoding = "hex" | "nsec";

/** One channel identity this daemon subscribes as. */
export interface BuzzSubscriberIdentityConfig {
  /** An absolute, already-normalized path. Never logged. */
  readonly privateKeyFile: string;
  readonly encoding: BuzzSubscriberKeyEncoding;
  /**
   * The rooms this identity's `REQ` is scoped to (`#h`, one entry per Buzz room). Required, not
   * optional: every kind-9 mention is channel-scoped on the relay, and a `REQ` with no `#h`
   * registers as a *global*-scope subscription there — which live fan-out never delivers a
   * channel-scoped event to. An identity with an empty or absent room list would connect,
   * authenticate, reach EOSE and then never wake for anything published afterward, which is
   * indistinguishable from a healthy subscriber until the first live mention is lost. Fail-closed
   * on this field for the same reason every other field here is exact rather than defaulted.
   */
  readonly rooms: readonly string[];
}

/** The whole of what `buzz-nostr-subscriber.json` may say. */
export interface BuzzSubscriberConfig {
  readonly relayUrl: string;
  readonly identities: readonly BuzzSubscriberIdentityConfig[];
}

/** Exactly the keys the file may carry, at each of its two levels. */
const CONFIG_FIELDS: readonly string[] = ["relayUrl", "identities"];
const IDENTITY_FIELDS: readonly string[] = ["privateKeyFile", "encoding", "rooms"];
const KEY_ENCODINGS: readonly string[] = ["hex", "nsec"];
/** The relay refuses a `REQ` naming more explicit channels than this; checked at load rather than
 * left for the relay to refuse at connect time, so a misconfiguration is an operator-legible
 * startup error instead of a subscription the relay silently never opens. */
const MAX_REQ_ROOMS = 128;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Unknown fields fail closed.
 *
 * Ignoring one is how a `relayURL` beside a `relayUrl`, or a `privatekeyFile` beside a
 * `privateKeyFile`, becomes a subscriber running on a default nobody wrote down. There is no
 * default to fall back to here — that is the point of the config authority — so the only safe
 * reading of a key this file does not recognise is that the operator meant something this build
 * cannot do.
 */
const requireExactFields = (value: Record<string, unknown>, allowed: readonly string[], what: string): void => {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new Error(`${what} carries unknown field(s): ${unknown.sort().join(", ")}`);
  }
  const missing = allowed.filter((key) => !(key in value));
  if (missing.length > 0) {
    throw new Error(`${what} is missing required field(s): ${missing.sort().join(", ")}`);
  }
};

/**
 * The relay address, and the four things it may not be.
 *
 * `wss` only — a `ws` relay would carry the owner's words and this daemon's NIP-42 assertion in
 * clear text on the way to it. No userinfo and no fragment, because both are places a credential
 * gets written by someone who has one and no other field to put it in, and this file is read by a
 * daemon that logs its own configuration errors.
 */
const requireRelayUrl = (value: unknown): string => {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error("relayUrl must be a non-empty string");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("relayUrl must be an absolute URL");
  }
  if (url.protocol !== "wss:") throw new Error("relayUrl must use the wss scheme");
  if (url.username.length > 0 || url.password.length > 0) {
    throw new Error("relayUrl must carry no credentials");
  }
  if (url.hash.length > 0) throw new Error("relayUrl must carry no fragment");
  return value;
};

/**
 * A key path this daemon will open, stated in full by whoever configured it.
 *
 * Normalized *and* absolute, checked as a string rather than repaired: `resolve()`-ing a relative
 * path here would make the key that gets opened depend on the daemon's working directory, and a
 * path carrying `..` would let a directory this file did check stand in for one it did not.
 */
const requirePrivateKeyFile = (value: unknown, what: string): string => {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${what}.privateKeyFile must be a non-empty string`);
  }
  if (!isAbsolute(value) || normalize(value) !== value) {
    throw new Error(`${what}.privateKeyFile must be an absolute normalized path`);
  }
  return value;
};

/**
 * The rooms one identity's `REQ` is scoped to. Required and non-empty, not repaired: a blank or
 * whitespace-padded room is checked as a string exactly as it was written, the same way
 * `privateKeyFile` is, rather than trimmed into something the operator did not type. Duplicates are
 * refused because a `REQ` naming the same channel twice reports zero true information at the
 * relay and hides an operator error, and the count is capped at what this relay accepts per `REQ`
 * so a misconfiguration is a startup error here rather than a subscription the relay silently
 * never opens.
 */
const requireRooms = (value: unknown, what: string): readonly string[] => {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${what}.rooms must be a non-empty array`);
  }
  if (value.length > MAX_REQ_ROOMS) {
    throw new Error(`${what}.rooms carries ${value.length} room(s), more than the relay accepts per REQ (${MAX_REQ_ROOMS})`);
  }
  const rooms = value.map((room, roomIndex) => {
    if (typeof room !== "string" || room.length === 0) {
      throw new Error(`${what}.rooms[${roomIndex}] must be a non-empty string`);
    }
    if (room.trim() !== room) {
      throw new Error(`${what}.rooms[${roomIndex}] must carry no leading or trailing whitespace`);
    }
    return room;
  });
  const distinct = new Set(rooms);
  if (distinct.size !== rooms.length) {
    throw new Error(`${what}.rooms carries a duplicate room`);
  }
  return rooms;
};

/**
 * Parses the config text. A file that is not this object throws; one identity entry that is wrong is skipped and reported
 * once, and the rest are used (a bad entry never stops the daemon).
 */
export const parseBuzzSubscriberConfig = (text: string): BuzzSubscriberConfig => {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${BUZZ_SUBSCRIBER_CONFIG_FILENAME} is not JSON`);
  }
  if (!isPlainObject(value)) throw new Error(`${BUZZ_SUBSCRIBER_CONFIG_FILENAME} must be a JSON object`);
  requireExactFields(value, CONFIG_FIELDS, BUZZ_SUBSCRIBER_CONFIG_FILENAME);

  const relayUrl = requireRelayUrl(value["relayUrl"]);
  const declared = value["identities"];
  if (!Array.isArray(declared) || declared.length === 0) {
    throw new Error("identities must be a non-empty array");
  }
  const identities = declared.flatMap((entry, index): BuzzSubscriberIdentityConfig[] => {
    const what = `identities[${index}]`;
    try {
      if (!isPlainObject(entry)) throw new Error(`${what} must be a JSON object`);
      requireExactFields(entry, IDENTITY_FIELDS, what);
      const encoding = entry["encoding"];
      if (typeof encoding !== "string" || !KEY_ENCODINGS.includes(encoding)) {
        throw new Error(`${what}.encoding must be one of: ${KEY_ENCODINGS.join(", ")}`);
      }
      const identity: BuzzSubscriberIdentityConfig = {
        privateKeyFile: requirePrivateKeyFile(entry["privateKeyFile"], what),
        encoding: encoding as BuzzSubscriberKeyEncoding,
        rooms: requireRooms(entry["rooms"], what),
      };
      declaredAt.set(identity, { index, count: declared.length });
      return [identity];
    } catch (err) {
      skipIdentity(index, declared.length, err);
      return [];
    }
  });
  return { relayUrl, identities };
};

/**
 * Where each parsed identity stands in the file as written, so an entry skipped later is named by that place and not by its
 * place in the list left once earlier entries were skipped. An identity built elsewhere has none and keeps its list's.
 */
const declaredAt = new WeakMap<BuzzSubscriberIdentityConfig, { readonly index: number; readonly count: number }>();
const placeOf = (
  identity: BuzzSubscriberIdentityConfig, index: number, list: readonly BuzzSubscriberIdentityConfig[],
): { index: number; count: number } => {
  const declared = declaredAt.get(identity);
  if (declared !== undefined) return declared;
  // One not from the file (a resident allocation, after the file's own in the list) is numbered after every entry the file
  // holds, so no two subscriptions name one place.
  const file = list.map((one) => declaredAt.get(one)).find((place) => place !== undefined);
  const skipped = file === undefined ? 0 : file.count - list.filter((one) => declaredAt.has(one)).length;
  return { index: index + skipped, count: list.length + skipped };
};

/** One identity entry left out, reported once per process; never its key path or bytes. */
const skipIdentity = (index: number, count: number, err: unknown): void =>
  reportSkippedConfigEntries([{ variable: BUZZ_SUBSCRIBER_CONFIG_FILENAME, index, count,
    reason: err instanceof Error ? err.message : String(err) }]);

/**
 * The config as it sits beside the daemon's other state, or `null` for "this daemon does not
 * subscribe".
 *
 * Absent is the only silent outcome. A file that exists and cannot be read, or reads and does not
 * parse, throws — an operator who wrote the file meant the subscriber to run, and starting anyway
 * with zero sockets and no error is how a deployment comes to believe it is listening.
 */
export const readBuzzSubscriberConfig = (stateDir: string): BuzzSubscriberConfig | null => {
  const path = join(stateDir, BUZZ_SUBSCRIBER_CONFIG_FILENAME);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`${BUZZ_SUBSCRIBER_CONFIG_FILENAME} could not be read`);
  }
  return parseBuzzSubscriberConfig(text);
};

/** One identity's key material, and the file identity that proves two entries are two files. */
export interface BuzzSubscriberKeyMaterial {
  readonly secretKey: Uint8Array;
  readonly pubkey: string;
  /** `dev:ino`, so two paths naming one file through a hard link are one identity. */
  readonly fileIdentity: string;
}

const decodeSecretKey = (raw: string, encoding: BuzzSubscriberKeyEncoding, what: string): Uint8Array => {
  const text = raw.trim();
  if (encoding === "hex") {
    if (!/^[0-9a-f]{64}$/u.test(text)) {
      throw new Error(`${what} declares hex encoding and its key file is not 32 hex-encoded bytes`);
    }
    return Uint8Array.from(Buffer.from(text, "hex"));
  }
  let decoded: ReturnType<typeof decode>;
  try {
    decoded = decode(text);
  } catch {
    throw new Error(`${what} declares nsec encoding and its key file is not a decodable bech32 string`);
  }
  if (decoded.type !== "nsec") {
    throw new Error(`${what} declares nsec encoding and its key file decodes to something else`);
  }
  return decoded.data;
};

/**
 * Opens one key file and derives its pubkey.
 *
 * Nothing here — not a thrown message, not a field of one — carries the path or any byte of the
 * key. `what` is the identity's ordinal, which is enough to say which entry is wrong and says
 * nothing about where a key lives to whoever reads the daemon's stderr.
 */
export const loadBuzzSubscriberKey = (
  identity: BuzzSubscriberIdentityConfig,
  what: string,
): BuzzSubscriberKeyMaterial => {
  let fd: number;
  try {
    fd = openSync(identity.privateKeyFile, fsConstants.O_RDONLY);
  } catch {
    throw new Error(`${what} key file could not be opened`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${what} key file is not a regular file`);
    const secretKey = decodeSecretKey(readFileSync(fd, "utf8"), identity.encoding, what);
    return {
      secretKey,
      pubkey: getPublicKey(secretKey),
      fileIdentity: `${stat.dev}:${stat.ino}`,
    };
  } finally {
    closeSync(fd);
  }
};

/** The live PRIMARY_CTO binding one channel identity holds, as the daemon's registries hold it. */
export interface BuzzMentionRoleBinding {
  readonly roleKey: string;
  /** `sessions.buzz_actor_id` as stored, so this module can compare it rather than trust a lookup. */
  readonly buzzActorId: string;
  /**
   * The binding's generation and the session serving it, when the registry reports them. The
   * subscriber pins what it was admitted under, re-reads both immediately before every delivery,
   * and hands the sink the pair it read, so a sink can refuse a binding that moved after that read.
   */
  readonly bindingGeneration?: number;
  readonly sessionId?: string;
  /** The project the role belongs to, when reported. The role key must name exactly this project. */
  readonly projectId?: string;
  /**
   * The room the bound session answers in (`sessions.buzz_address`), as stored. Required: it must
   * be a usable room and one of the rooms this identity subscribes in. A CTO routed to a room its
   * own identity does not listen in would be admitted and never hear a mention, and a session with
   * no recorded room cannot be shown to answer where its mentions arrive, so `null` excludes.
   */
  readonly room: string | null;
}

/**
 * One identity's admission, as the registry judges it.
 *
 * `EXCLUDED` carries a fixed reason code, never a value read from a request, so it can be written to
 * health and to the daemon's log as it is.
 */
export type BuzzMentionIdentityJudgement =
  | { readonly verdict: "ADMITTED"; readonly binding: BuzzMentionRoleBinding }
  | { readonly verdict: "EXCLUDED"; readonly reason: string };

/**
 * Why a configured identity is not delivering, when this module rather than the registry decided
 * it. A registry that judges (`judgeIdentity`) supplies its own codes; these are the subscriber's.
 */
export const BuzzMentionExclusion = {
  /** The registry answered `null`: no live PRIMARY_CTO binding carries this identity. */
  NO_LIVE_PRIMARY_CTO_BINDING: "NO_LIVE_PRIMARY_CTO_BINDING",
  /** The registry threw, or answered in a shape this module cannot read. */
  BINDING_UNVERIFIABLE: "BINDING_UNVERIFIABLE",
  /** The binding's stored channel identity is not the one this identity's key derives. */
  ACTOR_MISMATCH: "ACTOR_MISMATCH",
  /** The binding names a project its role key does not. */
  PROJECT_MISMATCH: "PROJECT_MISMATCH",
  /** The bound session answers in a room this identity does not subscribe in. */
  ROOM_NOT_SUBSCRIBED: "ROOM_NOT_SUBSCRIBED",
  /** The bound session has no usable recorded room: absent, empty, or not exactly as written. */
  ROOM_MISSING: "ROOM_MISSING",
  /** Another configured identity already holds this role. */
  ROLE_HELD_BY_ANOTHER_IDENTITY: "ROLE_HELD_BY_ANOTHER_IDENTITY",
  /** A live connection found its pinned role no longer held, or held as a different role. */
  ROLE_NOT_HELD: "ROLE_NOT_HELD",
  /** The subscriber was closed; nothing is delivering. */
  SUBSCRIBER_CLOSED: "SUBSCRIBER_CLOSED",
} as const;

/**
 * The registry question this subscriber asks, supplied rather than reached for.
 *
 * Same contract as `BuzzMentionRouter`'s, and for the same reason: routing and addressing
 * questions belong to the daemon's registries, and a transport module that acquired database
 * authority to answer one would be two authorities for the same fact.
 *
 * The implementation must answer only for a **live** (`READY`/`DRAINING`) session holding exactly
 * one `PRIMARY_CTO` role under a current binding, and `null` for everything else.
 */
export interface BuzzMentionRegistry {
  primaryCtoBindingFor(pubkey: string): BuzzMentionRoleBinding | null;
  /**
   * The same question with its answer's reason, and without diagnostics of its own: the subscriber
   * asks it at startup, on every re-judgement and before every delivery, and records the reason in
   * health. Absent, `primaryCtoBindingFor` is asked and a `null` is `NO_LIVE_PRIMARY_CTO_BINDING`.
   */
  judgeIdentity?(pubkey: string): BuzzMentionIdentityJudgement;
  /**
   * The CEO binding and this role's binding as they stand right now — read when a frame *arrives*,
   * before it waits behind another frame's admission (#1044). Reads only. Absent, or answering
   * null, gives the frame no receipt, and the seam refuses a peer envelope that has none.
   */
  peerReceiptFor?(roleKey: string): BuzzPeerBinding | null;
}

/**
 * A string comparison whose duration says nothing about how far the two matched.
 *
 * The value compared is a public key, so this is not defence of a secret. It is defence of the
 * *binding*: the answer decides whether this daemon speaks for a role, and an attacker who can
 * make the relay echo candidate pubkeys back should not be able to walk one out of the timing.
 */
const constantTimeEquals = (a: string, b: string): boolean => {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
};

/**
 * One verified relay event, exactly as its signature covers it.
 *
 * Deep-frozen before anything downstream sees it. A sink that could rewrite `content` after
 * `verifyEvent` returned would be handing the admission seam words no signature was ever checked
 * against, and the seam has no way to notice — it is given a payload, not an event.
 */
export interface BuzzMentionEvent {
  readonly id: string;
  readonly pubkey: string;
  readonly created_at: number;
  readonly kind: number;
  readonly tags: readonly (readonly string[])[];
  readonly content: string;
  readonly sig: string;
}

/**
 * What the admission seam did with one envelope, in the only five answers this subscriber can act
 * on differently.
 *
 * Only the two **durable** answers are cursor-trusted, and the split between `REFUSED` and the
 * rest is a security boundary rather than a taxonomy.
 *
 * The relay's `p` filter authorizes nobody: anyone who can sign a kind-9 event can address one to
 * this subscriber's pubkey. Such an event is refused by the seam — it is not from a declared owner
 * — but a refusal that was allowed to advance the cursor would let that stranger choose the
 * window. One event dated in the far future, refused, and the next `REQ` asks for everything
 * `since` the year 2100: every real message the owner has sent is outside it. The refusal would
 * have become a denial of delivery, mounted by someone with no authority at all.
 *
 * So a refusal is a statement about **one event** and never about where the window should be. It
 * is still deterministic — asking again produces the same refusal — which is why it does not
 * reconnect either; it simply costs nothing and changes nothing.
 *
 * `PRECEDES_BINDING` is the one refusal that is cursor-trusted: the event was signed before the
 * addressed role's current binding generation was created, so it was never this binding's, and
 * the window it moves to is earlier than anything this binding can be handed. Without the advance,
 * a subscriber whose window was never set — a new identity, a new room — would ask for the room's
 * whole history again on every reconnect.
 */
export type BuzzMentionAdmission =
  | "DURABLE"
  | "ALREADY_DURABLE"
  | "REFUSED"
  | "RETRY"
  | "PRECEDES_BINDING";

/** One verified event, addressed, on its way to the admission seam. */
export interface BuzzMentionAdmissionRequest {
  /** The subscribed identity's role, re-checked immediately before this call. */
  readonly roleKey: string;
  /** The subscribed recipient, named by `p` or selected for an un-mentioned owner message. */
  readonly identityPubkey: string;
  /** The Buzz room the event arrived on — its single `h` tag. */
  readonly conversation: string;
  readonly event: BuzzMentionEvent;
  /**
   * The CEO generation and receiving CTO session current **when this frame arrived** (#1044), or
   * null. Taken before the frame was queued, so a frame that waited across a rotation carries the
   * generation it arrived under rather than the one it was processed under.
   */
  readonly receipt: BuzzPeerBinding | null;
  /**
   * The binding generation and serving session the registry answered **immediately before this
   * call**, when it reports them. The subscriber has already refused a binding that was not held; a
   * sink that re-reads the binding when it writes can refuse one that moved since, so a binding that
   * moved between the two reads gets no admission. Absent on an envelope built outside the
   * subscriber.
   */
  readonly binding?: BuzzMentionDeliveryBinding;
}

/** What a delivery was judged against: the pinned binding's generation and serving session. */
export interface BuzzMentionDeliveryBinding {
  readonly bindingGeneration: number | null;
  readonly sessionId: string | null;
}

/** Where a verified event goes. The daemon's composition is the only production implementation. */
export interface BuzzMentionSink {
  admit(request: BuzzMentionAdmissionRequest): Promise<BuzzMentionAdmission | BuzzMentionVerdict>;
  /**
   * Whether the seam's durable record already holds this event for `roleKey`: the record that
   * refuses its re-admission (#1283). Read-only. The liveness probe asks it about every stored
   * event the subscription is not known to have delivered; `false`, a throw, or a sink without it
   * all leave that event counted as missed, never as delivered.
   */
  held?(request: { readonly roleKey: string; readonly eventId: string }): boolean;
  /**
   * A verified post this identity signed itself, seen on its own subscription (#1608). Never a mention: the sink may
   * close the one turn its `reply` marker names. Its failure is its own and never stops the subscription.
   */
  ownPost?(request: { readonly roleKey: string; readonly event: BuzzMentionEvent }): void;
  /** Every verified post of someone else in this identity's rooms, addressed to it or not: it may answer a question asked there. */
  roomPost?(event: BuzzMentionEvent): void;
  /**
   * The local time through which this identity's history, for this role and these rooms, was last
   * recovered in full, or `null` for none. A start asks from a lookback before it instead of from the
   * beginning. A throw or anything but a whole non-negative number is read as no record.
   */
  recoveredThrough?(scope: BuzzMentionRecoveryScope): number | null;
  /** Records that a first recovery in this process completed; `through` is when its first request was sent. */
  recordRecoveredThrough?(scope: BuzzMentionRecoveryScope & { readonly through: number }): void;
}

/** Whose history a recovery point is about: another role or room set has none. */
export interface BuzzMentionRecoveryScope {
  readonly identityPubkey: string;
  readonly roleKey: string;
  readonly rooms: readonly string[];
}

/**
 * An admission answer that also says which refusal it was (#1038).
 *
 * A bare `REFUSED` is still accepted, and counts under the bare bucket. The daemon's sink answers
 * with this so health can tell "a non-owner wrote" from "the CEO wrote on the wrong channel" — 710
 * of 721 live refusals were one reason, and the count alone could not say which.
 */
export interface BuzzMentionVerdict {
  readonly admission: BuzzMentionAdmission;
  /** The seam's reason code. Read only when `admission` is `REFUSED`. */
  readonly reasonCode?: string;
}

/** A reason code is a fixed catalogue string; anything else stays out of the health key space. */
const REASON_CODE_SHAPE = /^[A-Z][A-Z0-9_]{0,63}$/;

const excluded = (reason: string): BuzzMentionIdentityJudgement => ({ verdict: "EXCLUDED", reason });

/**
 * One identity's admission: the registry's answer, and then this module's own checks on it.
 *
 * Each identity is judged alone. A paused, revoked or unverifiable identity is excluded with its
 * reason and nothing else is: the other identities' admission does not read this answer.
 *
 * The checks after the registry's answer are the ones this module can make without database
 * authority: the stored channel identity is the one this key derives, the role key names the
 * project the binding reports, and the room the bound session answers in is one this identity
 * subscribes in. Whether the assignment is ACTIVE and the session live is the registry's answer;
 * neither alone is enough, and the registry is the one place that reads both.
 */
const judgeIdentity = (
  registry: BuzzMentionRegistry,
  pubkey: string,
  rooms: readonly string[],
): BuzzMentionIdentityJudgement => {
  let answer: BuzzMentionIdentityJudgement | null | undefined;
  try {
    if (registry.judgeIdentity) {
      answer = registry.judgeIdentity(pubkey);
    } else {
      const bound = registry.primaryCtoBindingFor(pubkey);
      answer = bound ? { verdict: "ADMITTED", binding: bound } : excluded(BuzzMentionExclusion.NO_LIVE_PRIMARY_CTO_BINDING);
    }
  } catch {
    return excluded(BuzzMentionExclusion.BINDING_UNVERIFIABLE);
  }
  // A registry is supplied, not trusted to be well-formed: an answer this module cannot read is an
  // identity it cannot verify, and that is an exclusion rather than a throw that takes the others.
  if (typeof answer !== "object" || answer === null) return excluded(BuzzMentionExclusion.BINDING_UNVERIFIABLE);
  if (answer.verdict === "EXCLUDED") {
    return excluded(
      typeof answer.reason === "string" && REASON_CODE_SHAPE.test(answer.reason)
        ? answer.reason
        : BuzzMentionExclusion.BINDING_UNVERIFIABLE,
    );
  }
  const binding = answer.verdict === "ADMITTED" ? answer.binding : null;
  if (!isPlainObject(binding) || typeof binding.roleKey !== "string" || typeof binding.buzzActorId !== "string") {
    return excluded(BuzzMentionExclusion.BINDING_UNVERIFIABLE);
  }
  return checkedBinding(binding, pubkey, rooms);
};

/** This module's own checks on a binding the registry answered with. */
const checkedBinding = (
  binding: BuzzMentionRoleBinding,
  pubkey: string,
  rooms: readonly string[],
): BuzzMentionIdentityJudgement => {
  if (!constantTimeEquals(binding.buzzActorId, pubkey)) return excluded(BuzzMentionExclusion.ACTOR_MISMATCH);
  if (binding.projectId !== undefined && binding.roleKey !== `PRIMARY_CTO:${binding.projectId}`) {
    return excluded(BuzzMentionExclusion.PROJECT_MISMATCH);
  }
  // A room that cannot be read is not a room that matches: absence excludes rather than passes.
  if (typeof binding.room !== "string" || binding.room.length === 0 || binding.room.trim() !== binding.room) {
    return excluded(BuzzMentionExclusion.ROOM_MISSING);
  }
  if (!rooms.includes(binding.room)) return excluded(BuzzMentionExclusion.ROOM_NOT_SUBSCRIBED);
  return { verdict: "ADMITTED", binding: Object.freeze({ ...binding }) };
};

/** Whether two answers name one binding: the same role, generation and serving session. */
const sameBinding = (a: BuzzMentionRoleBinding, b: BuzzMentionRoleBinding): boolean =>
  a.roleKey === b.roleKey && a.bindingGeneration === b.bindingGeneration && a.sessionId === b.sessionId;

/** The half of a socket this module drives. */
export interface BuzzRelaySocket {
  send(frame: string): void;
  close(): void;
}

/** The half of a socket this module is driven by. */
export interface BuzzRelaySocketHandlers {
  onOpen(): void;
  /** One text frame. A binary frame is not a Nostr message and must arrive as `onClose`. */
  onFrame(raw: string): void;
  onClose(): void;
}

export type BuzzRelaySocketFactory = (
  url: string,
  handlers: BuzzRelaySocketHandlers,
) => BuzzRelaySocket;

/** One identity's `role-not-held` run, at the moment it stopped being explicable as a race. */
export interface BuzzMentionRoleNotHeldReport {
  /** The channel identity this subscriber speaks as. Public material: it is the `p` tag on the wire. */
  readonly identityPubkey: string;
  /** The role this subscriber was started for and is still trying to hold. */
  readonly roleKey: string;
  /** How many consecutive rejections produced this report. Equal to `ROLE_NOT_HELD_REPORT_AFTER`. */
  readonly consecutive: number;
}

/**
 * Where a persistent `role-not-held` condition is reported.
 *
 * Injected like every other collaborator here, so a test asserts on a value rather than on a file
 * descriptor, and defaulted so a caller cannot obtain the silence this seam exists to end.
 *
 * This is not a rejection reason and does not widen `BuzzMentionRejection`'s rule that none of
 * them is ever spoken: nothing is told this but the operator's own log, it names no event and no
 * check, and the two fields it carries are a public key and a role key — neither derived from a
 * key file's secret half.
 */
export type BuzzMentionRoleNotHeldReporter = (report: BuzzMentionRoleNotHeldReport) => void;

/**
 * One identity leaving or rejoining the admitted set, as judgement decided it.
 *
 * Reported on a change only: an identity excluded for the same reason at every re-judgement is
 * reported once, and an identity admitted at startup is not reported at all.
 */
export interface BuzzMentionAdmissionChange {
  /** The identity's ordinal in the config, `identities[<n>]`. Never its key path. */
  readonly identity: string;
  /** The channel identity. Public material: it is the `p` tag on the wire. */
  readonly identityPubkey: string;
  readonly state: "EXCLUDED" | "ADMITTED";
  /** The exclusion's reason code; `null` for an admission. */
  readonly reason: string | null;
  /** The role an admission pinned; `null` for an exclusion. */
  readonly roleKey: string | null;
}

export type BuzzMentionAdmissionReporter = (change: BuzzMentionAdmissionChange) => void;

/**
 * Why a subscription was judged stalled: the relay answered nothing on its connection within the
 * bound, it answered a probe with stored events the subscription itself never delivered, or a probe
 * sweep met a second holding more than a full page, so delivery there cannot be shown.
 */
export type BuzzMentionStallCause = "UNANSWERED" | "MISSED_EVENTS" | "UNCERTIFIED";

/**
 * One identity's subscription found stalled and replaced (#1283), the first of an outage only; or, as
 * `HISTORY_FAILING`, one that still delivers live while no query for stored mentions has been answered
 * for `HISTORY_FAILING_BOUND_SECONDS`: not replaced, and reported once until one is answered.
 */
export interface BuzzMentionStallReport {
  /** The identity's ordinal in the config, `identities[<n>]`. Never its key path. */
  readonly identity: string;
  /** The channel identity. Public material: it is the `p` tag on the wire. */
  readonly identityPubkey: string;
  readonly roleKey: string | null;
  readonly cause: BuzzMentionStallCause | "HISTORY_FAILING";
  /** Seconds the connection (for `HISTORY_FAILING`, its stored queries) had gone without an answer when this was found. */
  readonly quietSeconds: number;
  readonly boundSeconds: number;
  /** Local seconds this was found: the episode's identity, until a clean probe sweep (or an answered query) ends it. */
  readonly outageSinceSeconds: number;
  /**
   * For `UNANSWERED`: the newest probe still waiting for its answer on the connection, its age and how
   * many frames the relay sent on that connection after it was sent; `null` when none was waiting.
   */
  readonly probe: BuzzMentionProbeState | null;
}

/** One liveness probe as a report names it: never its filters. */
export interface BuzzMentionProbeState {
  readonly kind: "HEAD" | "SWEEP";
  readonly ageSeconds: number;
  readonly framesSince: number;
}

export type BuzzMentionStallReporter = (report: BuzzMentionStallReport) => void;

/** A probe the relay ended with `CLOSED`, and the reason it gave, bounded and with control characters replaced. */
export interface BuzzMentionProbeRefusal {
  readonly identity: string;
  readonly kind: "HEAD" | "SWEEP" | "RECOVERY";
  readonly ageSeconds: number;
  readonly reason: string;
}

export type BuzzMentionProbeRefusalReporter = (refusal: BuzzMentionProbeRefusal) => void;

/**
 * Where an outage is routed as an incident (#1283). The route keeps what it owes, durably: a notice
 * it could not deliver (no CEO bound, say) is owed through recovery, a restart and any length of
 * downtime, until it is taken, and is taken once.
 */
export interface BuzzMentionStallRouter {
  /** The outage's first report, once per outage: recorded as owed, and delivered now if it can be. */
  offer(report: BuzzMentionStallReport): void;
  /** Every notice still owed, offered again from the route's own record: once per liveness step. */
  retry(): void;
}

/** One configured identity's liveness, as health and doctor read it (#1283). */
export interface BuzzMentionIdentityLiveness {
  readonly identity: string;
  readonly identityPubkey: string;
  readonly roleKey: string | null;
  /**
   * The three cases a `PARTIAL` admission must not blur. `LIVE`: admitted, answered within the
   * bound (or admitted less than the bound ago), and not in an outage. `STALE`: admitted, and
   * either the relay has not answered it for at least the bound, on this connection or any
   * replacement, or a stall was found and no probe sweep has come back clean since (`outageSinceSeconds`):
   * the #1283 defect. A replacement's own `EOSE` does not end an outage; it proves the stored query
   * answers, not that delivery does. `EXCLUDED`: not connected on purpose, for `exclusionReason`
   * (a CTO with no live session, say).
   */
  readonly state: "LIVE" | "STALE" | "EXCLUDED";
  /** Why it is not connected, as `admission` reports it; `null` unless `EXCLUDED`. */
  readonly exclusionReason: string | null;
  /** Local wall-clock seconds of the relay's last answer for this identity; `null` if never. */
  readonly answeredAtSeconds: number | null;
  /** Seconds since that answer, or since admission if that is later; `null` while not admitted. */
  readonly unansweredForSeconds: number | null;
  /** Stalls found and replaced since this process started. */
  readonly stalls: number;
  readonly lastStall: { readonly atSeconds: number; readonly cause: BuzzMentionStallCause } | null;
  /** Local seconds the current outage was found; `null` once a probe sweep came back clean. */
  readonly outageSinceSeconds: number | null;
  /** Local seconds its stored queries were found failing while live mentions still arrive; `null` once one is answered. */
  readonly historyFailingSinceSeconds: number | null;
}

export interface BuzzMentionLivenessSnapshot {
  readonly boundSeconds: number;
  readonly staleIdentities: number;
  readonly identities: readonly BuzzMentionIdentityLiveness[];
}

/** One configured identity's admission, as health shows it. */
export interface BuzzMentionIdentityAdmission {
  readonly identity: string;
  readonly identityPubkey: string;
  readonly state: "ADMITTED" | "EXCLUDED";
  /** Why it is not delivering; `null` while admitted. */
  readonly reason: string | null;
  /** The role it is pinned to, or `null` if it has never been admitted. */
  readonly roleKey: string | null;
  readonly bindingGeneration: number | null;
  /** Local wall-clock seconds at which the current exclusion began; `null` while admitted. */
  readonly excludedSinceSeconds: number | null;
  /** Events this identity was handed and the seam refused as preceding the role's binding, newest last. */
  readonly notDelivered: readonly BuzzMentionNotDelivered[];
}

/**
 * One event the seam refused because it was signed before the addressed role's binding generation
 * was created — typically a mention sent while its CTO was excluded, handed back after a re-claim.
 *
 * It was not delivered and is not processed: the seam wrote nothing for it, and nothing here
 * promotes it into work for the binding that refused it. The record keeps only the event id and
 * the refusal, never the words; the relay keeps the room's history.
 */
export interface BuzzMentionNotDelivered {
  readonly eventId: string;
  readonly roleKey: string;
  /** The binding generation the refusal was made against. A later one is created later, so it refuses too. */
  readonly bindingGeneration: number | null;
  readonly conversation: string;
  /** The event's own signed `created_at`. */
  readonly signedAtSeconds: number;
  readonly outcome: "NOT_DELIVERED";
  readonly reason: "PRECEDES_BINDING";
  /** How many times the seam was asked about it: one while the record is held. */
  readonly seamRefusals: number;
  /** How many later redeliveries were recognised and not submitted again. */
  readonly redeliveriesNotResubmitted: number;
  readonly firstRefusedAtSeconds: number;
}

/**
 * Whether the configured identities are all delivering, and which are not and why.
 *
 * `continuity` is the one word an operator should read before any count: `PARTIAL` means at least
 * one configured identity is excluded, however many sockets are open. `socketCount` and
 * `configuredIdentities` count configuration, and neither says the subscriber is whole.
 */
export interface BuzzMentionAdmissionSnapshot {
  readonly continuity: "FULL" | "PARTIAL" | "NONE";
  readonly configuredIdentities: number;
  readonly admittedIdentities: number;
  readonly identities: readonly BuzzMentionIdentityAdmission[];
}

/**
 * The timer seam. Injected so the reconnect schedule is a thing a test can *step*, rather than a
 * thing a test has to outlast: a table that proved the 30s cap by sleeping 61 seconds would be a
 * table nobody runs.
 */
export interface BuzzSubscriberScheduler {
  setTimer(ms: number, fire: () => void): number;
  clearTimer(handle: number): void;
  /**
   * Local wall-clock seconds, in the unit a Nostr `created_at` is in.
   *
   * On the scheduler rather than beside it, because it is the same kind of thing — the module's
   * one source of time — and a second, un-injected one is how `Date.now()` gets into a test's
   * expectations without anyone deciding that it should.
   */
  nowSeconds(): number;
}

/** One listener as this adapter registers it, named so it can be taken off again. */
type RelaySocketListener = (event: { data?: unknown }) => void;

/** The minimum of `WebSocket` this module uses, so nothing here depends on a DOM lib. */
interface MinimalWebSocket {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: RelaySocketListener): void;
  /**
   * Optional only so a runtime without it cannot crash the daemon at construction. Node 22's
   * `WebSocket` is an `EventTarget` and has it; the retirement flag below is what makes a
   * listener inert whether or not this call is available.
   */
  removeEventListener?(type: string, listener: RelaySocketListener): void;
}
type MinimalWebSocketConstructor = new (url: string) => MinimalWebSocket;

/**
 * Node 22's own `globalThis.WebSocket`, and no library.
 *
 * `nostr-tools` ships `Relay`/`SimplePool`, which would bring their own socket, their own
 * reconnect policy and their own subscription bookkeeping — three behaviours this daemon has
 * opinions about and would then be unable to state. What is imported from that package is only
 * the pure functions: the signature scheme, and nothing that opens anything.
 *
 * **Every path out of this connection goes through `retire`, and `retire` runs once.**
 *
 * The first version of this adapter answered a binary frame and an `error` by calling
 * `handlers.onClose()` and nothing else. That tells the subscriber the connection is over — it
 * drops its reference and schedules a reconnect — while the underlying socket is still open with
 * four anonymous listeners on it, unremovable because nothing kept a reference to them. The
 * replacement then coexists with an abandoned peer that is still being delivered to, and a late
 * frame from the dead connection reaches shared state through a wrapper nobody is holding.
 *
 * So the three things that end a connection — a binary frame, an error, a remote close — and the
 * one that ends it deliberately all converge here, and the guard makes the convergence safe:
 * listeners come off, the socket is closed exactly once, and the subscriber is told at most once.
 * An explicit `close()` from the wrapper is the one caller that does **not** want the notification:
 * it is already the subscriber's own doing, and notifying would schedule a reconnect for a
 * connection the subscriber deliberately ended.
 */
export const nativeRelaySocketFactory: BuzzRelaySocketFactory = (url, handlers) => {
  const ctor = (globalThis as { WebSocket?: MinimalWebSocketConstructor }).WebSocket;
  if (typeof ctor !== "function") {
    throw new Error("this runtime has no global WebSocket; the buzz subscriber requires Node 22 or newer");
  }
  const socket = new ctor(url);
  let retired = false;

  // Named, and captured in one list, because "remove every listener" has to be a thing this
  // function can actually do. An anonymous listener is registered and then unreachable for ever.
  const onOpen: RelaySocketListener = () => {
    if (retired) return;
    handlers.onOpen();
  };
  const onMessage: RelaySocketListener = (event) => {
    if (retired) return;
    if (typeof event.data === "string") {
      handlers.onFrame(event.data);
      return;
    }
    // A binary frame is not a Nostr message and this connection is not one this daemon can read.
    retire(true);
  };
  const onRemoteClose: RelaySocketListener = () => retire(true);
  const onError: RelaySocketListener = () => retire(true);

  const listeners: readonly (readonly [string, RelaySocketListener])[] = [
    ["open", onOpen],
    ["message", onMessage],
    ["close", onRemoteClose],
    ["error", onError],
  ];

  function retire(notify: boolean): void {
    if (retired) return;
    retired = true;
    for (const [type, listener] of listeners) socket.removeEventListener?.(type, listener);
    try {
      socket.close();
    } catch {
      /* a socket already closing by the runtime's own hand is retired either way */
    }
    if (notify) handlers.onClose();
  }

  for (const [type, listener] of listeners) socket.addEventListener(type, listener);

  return {
    // A send after retirement is a send on a connection this adapter has closed. Dropping it is
    // the point: the caller holding this wrapper may be a stale one.
    send: (frame) => {
      if (retired) return;
      socket.send(frame);
    },
    close: () => retire(false),
  };
};

/**
 * `process.stderr`, which is what the daemon already reports an unbound role on.
 *
 * The same subject reaches an operator by the same route whether its identity was excluded by
 * judgement (`nativeAdmissionReporter`) or its binding went away under a live connection, and
 * launchd captures that stream for both. A queryable `daemon.status` field was the alternative
 * and is not this change: it would make the subscriber a second authority on its own health,
 * reachable only by someone who already suspected something, and the defect was that nobody did.
 */
const nativeRoleNotHeldReporter: BuzzMentionRoleNotHeldReporter = (report) => {
  process.stderr.write(
    `Buzz mention subscriber: ${report.identityPubkey} has not held ${report.roleKey} for ` +
      `${report.consecutive} consecutive relay events; mentions for that role are not being ` +
      "delivered. The subscriber keeps reconnecting; a fresh role claim is what ends this.\n",
  );
};

/**
 * `process.stderr`, beside the role-not-held report. The exclusion line keeps the words the
 * all-or-none refusal used for the same condition, so a search an operator already runs still
 * finds it, and adds what changed: the other identities are still subscribing.
 */
const nativeAdmissionReporter: BuzzMentionAdmissionReporter = (change) => {
  process.stderr.write(
    change.state === "EXCLUDED"
      ? `Buzz mention subscriber excluded ${change.identity} (${change.reason ?? "UNKNOWN"}): ` +
          `${change.identity} does not currently hold a live PRIMARY_CTO binding; continuing without Buzz ` +
          "mention subscriber delivery for that identity. The other configured identities keep subscribing, " +
          "and it is re-judged on the next role claim, revoke or session change.\n"
      : `Buzz mention subscriber admitted ${change.identity} for ${change.roleKey ?? "UNKNOWN"}; ` +
          "its mentions are delivered again from its preserved window.\n",
  );
};

/**
 * `process.stderr`, beside the other two reports. Once per outage: a relay that keeps accepting
 * connections and answering nothing is replaced on every bound, and a line per replacement is the
 * silence this report exists to end, spelled differently. Health and doctor carry the rest.
 */
export const nativeStallReporter: BuzzMentionStallReporter = (report) => {
  if (report.cause === "HISTORY_FAILING") {
    process.stderr.write(
      `${new Date().toISOString()} Buzz mention subscriber: ${report.identity} (${report.identityPubkey}) ` +
        `still delivers live mentions, but no query for stored ones was answered for ${report.quietSeconds}s ` +
        `(bound ${report.boundSeconds}s); each tick asks again.\n`,
    );
    return;
  }
  const probe = report.probe === null
    ? "no probe was waiting for an answer"
    : `its ${report.probe.kind} probe had waited ${report.probe.ageSeconds}s, ` +
      `and ${report.probe.framesSince} frame(s) arrived on the connection after it was sent`;
  process.stderr.write(
    `${new Date().toISOString()} Buzz mention subscriber: ${report.identity} (${report.identityPubkey}) ` +
      (report.cause === "UNANSWERED"
        ? `had no answer from the relay for ${report.quietSeconds}s on an open connection; ${probe}`
        : "was not delivered stored mentions a liveness probe found on the relay") +
      ` (bound ${report.boundSeconds}s); reconnecting from its preserved window so missed mentions ` +
      "are asked for again.\n",
  );
};

/** `process.stderr`: why the relay refused a probe, which nothing else records. */
export const nativeProbeRefusalReporter: BuzzMentionProbeRefusalReporter = (refusal) => {
  process.stderr.write(
    `${new Date().toISOString()} Buzz mention subscriber: ${refusal.identity}'s ${refusal.kind} request was ` +
      `refused by the relay after ${refusal.ageSeconds}s: ${JSON.stringify(refusal.reason)}; ` +
      "the next tick asks again.\n",
  );
};

/** `setTimeout` behind the seam. Unreferenced, so a subscriber never holds the process open. */
export const nativeSubscriberScheduler = (): BuzzSubscriberScheduler => {
  const live = new Map<number, NodeJS.Timeout>();
  let next = 1;
  return {
    setTimer: (ms, fire) => {
      const handle = next++;
      const timer = setTimeout(() => {
        live.delete(handle);
        fire();
      }, ms);
      timer.unref();
      live.set(handle, timer);
      return handle;
    },
    clearTimer: (handle) => {
      const timer = live.get(handle);
      if (timer) {
        clearTimeout(timer);
        live.delete(handle);
      }
    },
    nowSeconds: () => Math.floor(Date.now() / 1000),
  };
};

/** Recursively freezes the verified event so nothing downstream can rewrite what was checked. */
const deepFreeze = <T>(value: T): T => {
  if (typeof value !== "object" || value === null) return value;
  for (const key of Reflect.ownKeys(value)) {
    deepFreeze((value as Record<string | symbol, unknown>)[key]);
  }
  return Object.freeze(value);
};

/**
 * The mutable working shape the signature is checked over.
 *
 * `verifyEvent` writes its own verification marker onto the object it is given, so the freeze has
 * to come after it — which is exactly the order the sink needs anyway: verified first, then
 * immutable, then handed on.
 */
interface RelayEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

/**
 * A fresh plain copy of exactly the seven fields a Nostr event has, or `null`.
 *
 * Fresh, because what arrives from `JSON.parse` is an object an untrusted peer chose the shape of:
 * an eighth field rides through `verifyEvent` untouched, and a `__proto__` key is a shape this
 * process should not be carrying around at all. Rebuilding it field by field means the object the
 * signature is checked over is the object the sink receives, with nothing else on it.
 */
const plainEventOf = (value: unknown): RelayEvent | null => {
  if (!isPlainObject(value)) return null;
  const { id, pubkey, created_at: createdAt, kind, tags, content, sig } = value;
  if (typeof id !== "string" || typeof pubkey !== "string" || typeof sig !== "string") return null;
  if (typeof content !== "string") return null;
  if (typeof createdAt !== "number" || !Number.isSafeInteger(createdAt)) return null;
  if (typeof kind !== "number" || !Number.isSafeInteger(kind)) return null;
  if (!Array.isArray(tags)) return null;
  const copiedTags: string[][] = [];
  for (const tag of tags) {
    if (!Array.isArray(tag)) return null;
    if (!tag.every((member): member is string => typeof member === "string")) return null;
    copiedTags.push([...tag]);
  }
  return { id, pubkey, created_at: createdAt, kind, tags: copiedTags, content, sig };
};

/** Every value of one tag name, in order. */
const tagValues = (event: RelayEvent, name: string): string[] =>
  event.tags.filter((tag) => tag[0] === name).map((tag) => tag[1] ?? "");

/**
 * Why one frame or one event was not acted on.
 *
 * Internal, and stays internal: nothing is told this. The relay is never answered with a reason —
 * a subscriber that reported which check refused an event would be telling an unauthenticated peer
 * how to build one that passes — and no reason reaches a log, because two of them are derived from
 * a key file's contents.
 */
type BuzzMentionRejection =
  /**
   * The sink answered `REFUSED`. Not a frame this subscriber found fault with — it verified,
   * addressed and resolved a role for it, and the admission seam turned it down. Counted as
   * `admission-refused:<reasonCode>` when the sink names the reason (`BuzzMentionVerdict`).
   */
  | "admission-refused"
  /**
   * The sink answered `RETRY`: the addressed role is between holders, nothing was spent, and the
   * event will be asked for again. In production this is `ROLE_PEER_ABSENT` — the role's peer is
   * down and *no* message is reaching a session — so it is the reading an operator most needs
   * separated from a delivery, and from "the relay went quiet", which is what `framesHandled`
   * answers.
   */
  | "admission-retry-pending"
  /**
   * Handling the frame threw rather than answering it. Behaviourally the `RETRY` shape — nothing
   * was established, the cursor stays, the socket goes — but a different cause, and the one an
   * operator has to tell apart. Counted separately from `admission-retry-pending` so "the role's
   * peer is down" and "handling is failing" are not one number.
   *
   * **This bucket is now read, and the sentence that used to be here was stale.** It said a
   * handler throwing on every event "leaves the subscriber looking *silent*, which is what
   * `BUZZ_MENTION_SUBSCRIBER_SILENT` fires on". That stopped being true the moment #870 counted
   * the frame: `framesHandled > 0` suppresses the silent finding, so the state had no finding at
   * all until `BUZZ_MENTION_SUBSCRIBER_HANDLING_FAILING` (`src/daemon/daemon.ts`) was given this
   * count to read. A comment describing the diagnosis a bucket produces goes stale when the
   * diagnosis moves, and this one outlived its own repair by two merges.
   *
   * **Named for what the catch can establish, which is not the sink.** It was `seam-threw` until a
   * merge-gate review named three other throws the same catch collects: `finalizeEvent` in
   * `#onAuthChallenge`, `this.#socket?.send(frame)`, and the live
   * `registry.primaryCtoBindingFor(...)` read inside `#onEvent`. The sink is the dominant source
   * and the one this reason was added for, but a registry or transport failure filed as a *seam*
   * failure sends the operator to the wrong side on evidence about something else — the same
   * misdirection this reason exists to repair, one bucket over.
   *
   * Narrowing the guarded region to the `sink.admit` call would have made the old name true, and
   * was not taken: a throw there deliberately drops the socket, and returning a rejection from
   * `#onEvent` instead would leave the connection up. That is a behaviour change, not a naming
   * one.
   */
  | "frame-handler-threw"
  /**
   * The sink answered `ALREADY_DURABLE`: a durable copy of this event exists already. It has its
   * own reason because `since` is inclusive, so every reconnect re-requests the boundary event and
   * the seam answers this — counting it as an admission made the number climb with reconnect count
   * instead of with delivery count.
   *
   * **Not uniformly benign, and the name understates it.** `SUBSCRIBER_ALREADY_DURABLE_CODES`
   * (src/daemon/agentcpd.ts) folds in `INGRESS_TURN_OUTCOME_UNKNOWN` — a turn that was claimed and
   * whose outcome nobody recorded — beside the ordinary replay. So a count here means "a durable
   * copy exists", not "this was answered": one of its causes is precisely the state the reason
   * codes exist to keep separate from a replay. Measured by a merge-gate review; splitting the
   * bucket needs the seam to pass its code through, which this surface does not receive.
   */
  | "admission-already-durable"
  /**
   * The sink answered `PRECEDES_BINDING`: the event was signed before the addressed role's binding
   * generation was created. The one count for that refusal — nothing writes an audit row per event,
   * because a first subscription can be handed a room's whole history.
   */
  | "admission-precedes-binding"
  /**
   * An event the seam already refused as preceding the binding, handed back by the inclusive window
   * on a reconnect and recognised from its record: not submitted again. Counted apart from
   * `admission-precedes-binding`, which counts the seam's own refusals, so the two say how often
   * the seam was asked and how often it was spared.
   */
  | "precedes-binding-not-resubmitted"
  | "frame-too-large"
  | "frame-not-json"
  | "frame-not-a-message"
  | "auth-refused"
  | "unknown-subscription"
  | "event-malformed"
  | "event-signature-invalid"
  | "event-wrong-kind"
  | "event-not-addressed"
  | "event-conversation-unusable"
  /**
   * The event's single room is not the room the bound session answers in, as the registry stores
   * it (`sessions.buzz_address`). Checked here rather than trusted to the relay's `#h` filter, the
   * same way the `p` tag is: a relay that widened the filter would otherwise hand this identity a
   * mention from a room its CTO does not answer in. Deterministic, so it neither reconnects nor
   * moves the window, and nothing is consumed on anyone's behalf.
   */
  | "event-room-not-bound"
  | "role-not-held"
  /** A post this identity signed itself (#1608): handed to `BuzzMentionSink.ownPost`, never admitted. */
  | "own-post"
;

/** A rejection as the tally keys it: one of the fixed reasons, or a refusal with its reason code. */
type BuzzMentionRejectionKey = BuzzMentionRejection | `admission-refused:${string}`;

/**
 * Which bucket a `REFUSED` answer is counted in (#1038). A verdict naming a catalogue-shaped
 * reason code gets its own; a bare answer, or a code of any other shape, keeps the bare bucket.
 */
const refusalKey = (answer: BuzzMentionAdmission | BuzzMentionVerdict): BuzzMentionRejectionKey => {
  const code = typeof answer === "string" ? undefined : answer.reasonCode;
  return code !== undefined && REASON_CODE_SHAPE.test(code)
    ? `admission-refused:${code}`
    : "admission-refused";
};

/**
 * What this subscriber has actually seen, as opposed to what it was configured to see.
 *
 * The only operator-visible signal for this path was `socketCount`, which is the number of
 * configured identities captured once at startup — not a connection, not a subscription, and
 * certainly not a frame. A subscriber that authenticates, reaches EOSE and never wakes again is
 * indistinguishable from a healthy one under that number, and this file's own comment says so
 * (`BuzzSubscriberIdentity.rooms`). #841.
 *
 * `framesHandled` is the fact that was missing: zero means nothing arrived, and that is a
 * different repair from "arrived and was refused". The rejection tally separates the second case
 * into its reasons, because "the relay stopped attaching `p` tags" and "this runtime is the CTO of
 * two projects" are different problems that a bare refusal count cannot tell apart.
 */
export interface BuzzMentionCounters {
  /** Frames that reached `#handleFrame`, whatever became of them. */
  readonly framesHandled: number;
  /**
   * Frames the seam made newly durable — `DURABLE`, and nothing else.
   *
   * Narrowed from "produced an admission attempt", which was true of all four answers and so
   * could not tell a delivery from a refusal. The other four each carry their own reason below,
   * because every one of them is a frame that arrived and did not newly reach a session, and they
   * call for different repairs: a refusal is about authority, a retry is about the role's peer
   * being down, an already-durable is about a reconnect asking for the boundary event again, and a
   * precedes-binding is history from before the role's binding generation.
   */
  readonly admitted: number;
  /**
   * One entry per reason a frame did not newly reach a session; absent reasons are absent, never
   * zero rows.
   *
   * Wider than "rejection": `admission-already-durable` is not a rejection, and it is here for the
   * accounting rather than as a complaint. The identity is
   *
   *     framesHandled = admitted
   *                   + Σrejections
   *                   + protocol frames that carry no verdict
   *                   + frames whose connection was replaced mid-answer
   *
   * The third term is the one an earlier version of this comment omitted, and a merge-gate review
   * measured the difference on a healthy run: `ACCEPTED` is returned for the AUTH challenge, the
   * NIP-42 `OK`, `EOSE` and `NOTICE`, so those frames are in `framesHandled` and in neither of the
   * other two. A reader subtracting without that term concludes the subscriber lost events. The
   * fourth term is the stale tail, deliberately unattributed; see the branch in `#admitEvent`.
   */
  readonly rejections: Readonly<Record<string, number>>;
  /**
   * Which configured identities are delivering, and why the others are not. On the handle's
   * counters only, because that is the object the daemon writes into `health.json`: receipt beside
   * admission, so "nothing arrived" is never read off an identity that was never admitted.
   */
  readonly admission?: BuzzMentionAdmissionSnapshot;
  /**
   * Whether each admitted identity's subscription is still being answered (#1283). Beside the
   * counts because none of them can say it: `framesHandled` is cumulative, so a subscription that
   * answered once and then went silent on an open connection looks exactly like a healthy one.
   */
  readonly liveness?: BuzzMentionLivenessSnapshot;
}

/** Accumulates one subscription's outcomes. Plain counters: no sampling, no decay, no reset. */
class FrameTally {
  #framesHandled = 0;
  #admitted = 0;
  readonly #rejections = new Map<BuzzMentionRejectionKey, number>();

  record(outcome: BuzzMentionFrameOutcome): void {
    this.#framesHandled += 1;
    // `DURABLE` and nothing else. Four of the five answers are not deliveries, and an earlier
    // version of this line excluded only `REFUSED` — which left `RETRY` reporting a delivery while
    // the role's peer was down, and `ALREADY_DURABLE` incrementing once per reconnect for one
    // message. A merge-gate review measured both. `health.json` is the one place an operator looks
    // to tell "nothing arrived" from "arrived and did not get through", so the number that names
    // deliveries counts deliveries.
    if (outcome.admission === "DURABLE") this.#admitted += 1;
    if (outcome.rejected !== null) {
      this.#rejections.set(outcome.rejected, (this.#rejections.get(outcome.rejected) ?? 0) + 1);
    }
  }

  snapshot(): BuzzMentionCounters {
    return {
      framesHandled: this.#framesHandled,
      admitted: this.#admitted,
      rejections: Object.fromEntries(this.#rejections),
    };
  }
}

/** What one identity's connection did with one frame. */
interface BuzzMentionFrameOutcome {
  readonly rejected: BuzzMentionRejectionKey | null;
  readonly admission: BuzzMentionAdmission | null;
}

const ACCEPTED: BuzzMentionFrameOutcome = { rejected: null, admission: null };
const rejected = (why: BuzzMentionRejection): BuzzMentionFrameOutcome => ({
  rejected: why,
  admission: null,
});

/** Metadata only: the daemon can journal a verified event refused before reaching its sink. */
export type BuzzEventRefusalReporter = (refusal: {
  author: string;
  eventId: string;
  reasonCode: string;
}) => void;

/** What a page of a head check or sweep has judged, shared by every probe that asks it. */
interface ProbeCycle {
  readonly judged: Set<string>;
  missedFrom: number | null;
}

/** One liveness probe `REQ` on one connection (`BuzzMentionSubscription.#probe`). */
interface LivenessProbe {
  readonly id: string;
  readonly kind: "HEAD" | "SWEEP";
  readonly cycle: ProbeCycle;
  readonly until: number | null;
  readonly sentAt: number;
  readonly framesAtSend: number;
  readonly returned: Map<string, number>;
  /** Whether the answer marker arrived on it: an `EOSE` without it is a failed query, not an answer. */
  marked?: boolean;
}

/** What a request's `EOSE` without the answer marker is reported as. */
const QUERY_FAILED = "EOSE without the answer marker: a filter's query failed";

interface SubscriptionDeps {
  readonly reportEventRefusal?: BuzzEventRefusalReporter;
  readonly ownerAuthors: ReadonlySet<string>;
  /** The current CEO's channel identity, read when asked: its untagged message in a CTO's room reaches that CTO. */
  readonly ceoAuthors: () => readonly string[];
  readonly relayUrl: string;
  readonly sink: BuzzMentionSink;
  readonly registry: BuzzMentionRegistry;
  readonly openSocket: BuzzRelaySocketFactory;
  readonly scheduler: BuzzSubscriberScheduler;
  readonly reportRoleNotHeld: BuzzMentionRoleNotHeldReporter;
  readonly reportStall: BuzzMentionStallReporter;
  readonly reportProbeRefusal: BuzzMentionProbeRefusalReporter;
  readonly routeStall: BuzzMentionStallRouter | null;
  /** Re-judges one excluded identity against the registry and its siblings; the judgement timer's work. */
  readonly rejudge: (subscription: BuzzMentionSubscription) => void;

}

/**
 * One identity, one socket, one subscription.
 *
 * A socket per identity rather than one multiplexed socket, because NIP-42 authenticates a
 * *connection* as one pubkey. Two identities on one socket would mean the relay knows one of them
 * and the second is asserting a role over a connection that authenticated as someone else.
 */
class BuzzMentionSubscription {
  readonly #deps: SubscriptionDeps;
  /** `identities[<n>]`: how this identity is named in health and in the log. Never its key path. Named again on a reload. */
  #ordinal: string;
  readonly #pubkey: string;
  readonly #secretKey: Uint8Array;
  readonly #rooms: readonly string[];
  readonly #subscriptionId = randomUUID().replace(/-/gu, "");

  /**
   * The binding this identity was last admitted under, or `null` if it never has been.
   *
   * Kept through an exclusion, so health can say which role an excluded identity last held, and
   * replaced only by a later admission. A connection opens only once this is set.
   */
  #binding: BuzzMentionRoleBinding | null = null;
  /** Why this identity is not delivering, and since when; `null` while it is. */
  #exclusion: { readonly reason: string; readonly sinceSeconds: number } | null = null;
  /**
   * Excluded by judgement, with no connection and the judgement timer in place of the reconnect
   * one. Distinct from `#stopped`: a suspended identity is re-judged and comes back, with `#since`
   * where it was, which is the whole of "preserve the cursor across a reconfiguration".
   */
  #suspended = false;
  /** The last exclusion reason the operator was told, so one reason is reported once. */
  #reportedReason: string | null = null;
  /**
   * Events the seam refused as preceding their role's binding, by event id, oldest first. Volatile
   * and bounded (`PRECEDES_BINDING_RECORD_LIMIT`). Not a replay authority: nothing admitted is ever
   * recorded here, and the seam stays the one place that decides what is durable.
   */
  readonly #notDelivered = new Map<string, { -readonly [K in keyof BuzzMentionNotDelivered]: BuzzMentionNotDelivered[K] }>();

  #socket: BuzzRelaySocket | null = null;
  /**
   * Which connection is current, and the fence a queued frame is checked against.
   *
   * `0` means there is no live connection. Every other value names exactly one, and a callback
   * captures the value it was created under.
   *
   * Retiring listeners cannot cover this on its own. A frame handed to `onFrame` is put on a
   * promise queue and runs later; by then its connection may have been retired and replaced, and
   * removing a listener does nothing about a callback that is already scheduled. Without the
   * fence such a frame would be parsed, admitted and — on a refusal — would reconnect *the
   * replacement*, all on behalf of a connection that no longer exists.
   */
  #generation = 0;
  #connections = 0;
  #authEventId: string | null = null;
  #subscribed = false;
  /** The volatile high-water mark. Inclusive: `since` is `>=` on the wire. */
  #since: number | null = null;
  #attempt = 0;
  /**
   * Consecutive `role-not-held` rejections, reset by the first one that holds.
   *
   * Per subscription, which is per identity: one socket asserts one pubkey, so this counts a run
   * for exactly the identity the report names and cannot be advanced by another one's trouble.
   */
  #roleNotHeldRun = 0;
  #timer: number | null = null;
  #stopped = false;
  /** Frames are handled one at a time; a second must not overtake the first's admission. */
  #queue: Promise<void> = Promise.resolve();
  readonly #tally = new FrameTally();
  /** Replies sent on this identity's connection and not yet answered, by event id (#1036). */

  /*
   * Liveness (#1283). Every field below is volatile and per process, like the window: it decides
   * when a connection is replaced and what health says, and nothing about admission reads it.
   */
  /** Local seconds the current connection opened or the relay last answered on it: the stall anchor. */
  #heardAt = 0;
  /** Local seconds of the relay's last answer for this identity, on any connection. */
  #answeredAt: number | null = null;
  /** Local seconds this identity last became admitted: the health anchor before any answer. */
  #admittedAt: number | null = null;
  /**
   * The probe the current connection is asking now, if any, one at a time: a page of the tick's head
   * check (`HEAD`) or of the historical sweep that follows it (`SWEEP`). `cycle` is the head check or
   * sweep it asks a page of and `until` that page's: two probes with both equal ask the same page.
   * `returned` holds every returned event's `created_at` by id, for paging. `framesAtSend` is how many
   * frames the connection had carried when it was sent.
   */
  #probe: LivenessProbe | null = null;
  /**
   * Probes on the current connection the tick retired unanswered after `LIVENESS_PROBE_RETRY_SECONDS`,
   * for at most the bound. One may still be answered: its events are judged into its own cycle, and
   * its `EOSE` answers its page while that page is still the one asked. A page's go when it is answered.
   */
  readonly #retired = new Map<string, LivenessProbe>();
  /** Frames the current connection has carried, for what a stall report says about its probe. */
  #frames = 0;
  #probes = 0;
  /**
   * A probe's subscription id is this, then `h` (a head check) or `s` (a sweep page) and its number; it
   * can never equal `#subscriptionId`.
   */
  readonly #probePrefix = `live-${this.#subscriptionId}-`;
  /**
   * The durable floor, by the events' own `created_at`: the oldest point the seam's durable record
   * has not yet certified. Per identity, not per connection. Set to the window (`#since`) when the
   * identity's first recovery completes, and moved on only by a sweep that came back clean,
   * and then only to the window as it stood when that sweep began: a point durable admissions reached
   * and the sweep found nothing undelivered behind. Never by local time. A sweep asks from this or
   * from `LIVENESS_PROBE_LOOKBACK_GUARANTEE_SECONDS` before `#lookbackFrom`, whichever is older.
   */
  #probeFloor: number | null = null;
  /**
   * Local seconds the last sweep that came back clean began, or, before any has, the identity's first
   * connection opened: every mention published before it was in reach of that sweep or of that
   * connection's own request. Per identity, and moved only by a clean sweep: an outage, a replacement
   * or an exclusion leaves it, so the window reaches back through them.
   */
  #lookbackFrom: number | null = null;
  /**
   * Where the next head check asks from: a grace before the last clean one was sent, so what it left
   * to the grace is judged by the next. Starts at the durable floor; per identity.
   */
  #headSince: number | null = null;
  /**
   * The head check in progress, paged like a sweep when its interval holds more than a page: the
   * `since` every page asks from, the `until` of its next page (`null`: the newest), when its first
   * page was sent, the events already judged, and the first second it met holding more than a page.
   * Its interval is checked, for liveness and for `#headSince`, only once a page comes back short.
   */
  #head: {
    readonly since: number;
    until: number | null;
    readonly sentAt: number;
    readonly judged: Set<string>;
    uncertified: number | null;
    /** The oldest stored event a probe of its current page found undelivered (`#onProbeEvent`). */
    missedFrom: number | null;
  } | null = null;
  /**
   * The sweep in progress: the `since` every page of it asks from, the `until` of its next page
   * (`null`: the newest stored events), the point a clean finish moves the floor to, when it began, the
   * events it has already judged, so the inclusive `until` second asked again is not judged twice, and
   * the first second it met holding more than a page (`null`: none), which leaves it uncertified.
   */
  #sweep: {
    until: number | null;
    readonly since: number;
    readonly certifies: number;
    readonly startedAt: number;
    readonly judged: Set<string>;
    uncertified: number | null;
    /** The oldest stored event a probe of its current page found undelivered (`#onProbeEvent`). */
    missedFrom: number | null;
  } | null = null;
  /** Whether the current connection has nothing left to recover; a probe waits for it. */
  #caughtUp = false;
  /*
   * Backlog recovery. The live subscription asks for no stored event, and its `EOSE` says only that it is
   * open: what was stored before then is asked on requests of their own, which the relay pushes nothing
   * live on (`#historyFilters`), so their answer is never mistaken for a push. A page at a time
   * (`LIVENESS_PROBE_PAGE_LIMIT` per filter), because a relay that answers more than its send buffer
   * holds stops without `EOSE`. Per identity, not per connection: a replacement resumes at the page it
   * was on, and live admissions never move it.
   */
  /** Whether the relay ended the current connection's live subscription with `EOSE`: it is registered, so history asked from now on leaves no gap before it. */
  #liveOpen = false;
  /** The authors (owners and the CEO) the current connection's live subscription asked for, and the `since` it asked from. */
  #live: { readonly authors: string; readonly since: number | null } | null = null;
  /** The unfinished recovery: what every page asks from, the next page's `until`, a full second asked alone, and when its first page was due. */
  #recovery: { since: number | null; until: number; second: number | null; readonly startedAt: number } | null = null;
  /**
   * What the current connection's first page asks from, and when the live subscription was requested;
   * `null` once that page is answered. Kept when the page fails or the connection drops: a page comes
   * newest first, and what it did deliver has moved `#since` past what it did not.
   */
  #asked: { readonly since: number | null; readonly sentAt: number } | null = null;
  /** The history page the current connection is asking, if any; none while a failed one waits for the next tick. */
  #page: {
    readonly id: string; readonly until: number | null; readonly second: boolean; readonly sentAt: number;
    readonly returned: Map<string, number>; marked: boolean;
  } | null = null;
  #pages = 0;
  readonly #pagePrefix = `back-${this.#subscriptionId}-`;
  /** Whether a recovery has completed in this process: only the first one is recorded. */
  #recovered = false;
  /** Where the first request starts after a restart, read once; `undefined` until read. */
  #startFrom: number | null | undefined = undefined;
  /** The role `#startFrom` was read for: a recovery finished under another role says nothing about that one's history. */
  #startRole: string | undefined = undefined;
  /**
   * Event ids the subscription itself delivered, with their `created_at`; read only by the probe,
   * and only for what the durable record cannot say (a refused event leaves no admission). Never
   * evicted by count: an id goes only once it is below where every later probe asks from.
   */
  readonly #heard = new Map<string, number>();
  #stalls = 0;
  #lastStall: { readonly atSeconds: number; readonly cause: BuzzMentionStallCause } | null = null;
  /**
   * The outage in progress: found at the first stall, reported once, and ended only by a sweep that
   * comes back clean. A replacement connection's `EOSE` is an answer, not the end of an outage. Its
   * notice is the incident route's to keep owing (`BuzzMentionStallRouter`), not this field's.
   */
  #outageSince: number | null = null;
  /** Local seconds the current connection opened or a stored query was last answered whole. Live mentions never move it. */
  #historyAt = 0;
  /** Since when stored queries are reported failing while live mentions arrive; ended by the next answered one, on any connection. */
  #historyFailingSince: number | null = null;

  constructor(
    deps: SubscriptionDeps,
    identity: { ordinal: string; pubkey: string; secretKey: Uint8Array; rooms: readonly string[] },
  ) {
    this.#deps = deps;
    this.#ordinal = identity.ordinal;
    this.#pubkey = identity.pubkey;
    this.#secretKey = identity.secretKey;
    this.#rooms = identity.rooms;
  }

  get ordinal(): string {
    return this.#ordinal;
  }

  set ordinal(ordinal: string) {
    this.#ordinal = ordinal;
  }

  /** The role this identity is pinned to, or `null` if it has never been admitted. */
  get roleKey(): string | null {
    return this.#binding?.roleKey ?? null;
  }

  /** Admitted and delivering: pinned, and neither excluded by judgement nor in a role-not-held run. */
  get admitted(): boolean {
    return this.#binding !== null && this.#exclusion === null && !this.#stopped;
  }

  admission(): BuzzMentionIdentityAdmission {
    const admitted = this.admitted;
    return {
      identity: this.#ordinal,
      identityPubkey: this.#pubkey,
      state: admitted ? "ADMITTED" : "EXCLUDED",
      reason: admitted ? null : (this.#exclusion?.reason ?? BuzzMentionExclusion.SUBSCRIBER_CLOSED),
      roleKey: this.#binding?.roleKey ?? null,
      bindingGeneration: this.#binding?.bindingGeneration ?? null,
      excludedSinceSeconds: this.#exclusion?.sinceSeconds ?? null,
      notDelivered: [...this.#notDelivered.values()].map((record) => ({ ...record })),
    };
  }

  /** Records the seam's precedes-binding refusal of one event, evicting the oldest past the limit. */
  #recordNotDelivered(event: RelayEvent, conversation: string, bound: BuzzMentionRoleBinding): void {
    const known = this.#notDelivered.get(event.id);
    if (known !== undefined && known.roleKey === bound.roleKey) {
      known.seamRefusals += 1;
      return;
    }
    this.#notDelivered.delete(event.id);
    this.#notDelivered.set(event.id, {
      eventId: event.id,
      roleKey: bound.roleKey,
      bindingGeneration: bound.bindingGeneration ?? null,
      conversation,
      signedAtSeconds: event.created_at,
      outcome: "NOT_DELIVERED",
      reason: "PRECEDES_BINDING",
      seamRefusals: 1,
      redeliveriesNotResubmitted: 0,
      firstRefusedAtSeconds: this.#deps.scheduler.nowSeconds(),
    });
    while (this.#notDelivered.size > PRECEDES_BINDING_RECORD_LIMIT) {
      const oldest = this.#notDelivered.keys().next().value;
      if (oldest === undefined) break;
      this.#notDelivered.delete(oldest);
    }
  }

  /**
   * Admits this identity under `binding`, and reconnects it if judgement had suspended it.
   *
   * Returns whether it was excluded before, which is when an admission is worth reporting. The
   * window (`#since`) is not touched: a suspended identity resumes asking from where it stopped,
   * and one never admitted before asks from where a previous process recorded its history
   * recovered, or from the beginning, a page at a time.
   */
  admit(binding: BuzzMentionRoleBinding): boolean {
    const wasReported = this.#reportedReason !== null;
    this.pin(binding);
    if (this.#suspended) {
      this.#suspended = false;
      this.#clearTimer();
      this.#attempt = 0;
    }
    // Opened only after this judgement, never on a timer's say-so alone: a reconnect asks the
    // registry first (`#onClose`), and lands here only when the answer admits.
    if (this.#socket === null && this.#timer === null) this.open();
    return wasReported;
  }

  /** Pins `binding` without opening anything: startup opens every admitted identity in one guarded pass. */
  pin(binding: BuzzMentionRoleBinding): void {
    // Only on becoming admitted: the daemon re-judges every admitted identity on its tick, and an
    // anchor moved by each of those would hide an identity the relay never answers.
    if (!this.admitted) this.#admittedAt = this.#deps.scheduler.nowSeconds();
    this.#binding = binding;
    this.#exclusion = null;
    this.#reportedReason = null;
  }

  /**
   * Excludes this identity: its connection goes, nothing of its is asked for or consumed, and the
   * judgement timer asks the registry again on the reconnect schedule.
   *
   * Returns whether the reason is one the operator has not been told yet. `report: false` is the
   * delivery-time path: a single failed answer there may be a registry mid-settle, so it is told
   * only once the judgement timer finds the same exclusion again.
   */
  exclude(reason: string, report = true): boolean {
    this.#noteExclusion(reason);
    if (!this.#suspended) {
      this.#suspended = true;
      this.#clearTimer();
      this.#drop();
    }
    this.#scheduleJudgement();
    if (!report || this.#reportedReason === reason) return false;
    this.#reportedReason = reason;
    return true;
  }

  /** Records an exclusion, keeping the time the current one began. */
  #noteExclusion(reason: string): void {
    if (this.#exclusion?.reason === reason) return;
    this.#exclusion = {
      reason,
      sinceSeconds: this.#exclusion?.sinceSeconds ?? this.#deps.scheduler.nowSeconds(),
    };
  }

  #clearTimer(): void {
    if (this.#timer === null) return;
    this.#deps.scheduler.clearTimer(this.#timer);
    this.#timer = null;
  }

  /**
   * The judgement timer: an excluded identity is asked about again on the same capped schedule a
   * dropped connection is reconnected on, and with no socket open while it waits.
   *
   * The daemon also re-judges on every committed binding switch; this timer is what still notices
   * a change no switch announces, such as a session taking its channel identity after its binding.
   */
  #scheduleJudgement(): void {
    if (this.#stopped || this.#timer !== null) return;
    const step = Math.min(this.#attempt, RELAY_RECONNECT_BACKOFF_MS.length - 1);
    const delay = RELAY_RECONNECT_BACKOFF_MS[step] ?? 30_000;
    this.#attempt += 1;
    this.#timer = this.#deps.scheduler.setTimer(delay, () => {
      this.#timer = null;
      if (this.#stopped || !this.#suspended) return;
      this.#deps.rejudge(this);
    });
  }

  /** The judgement this identity would get right now, before any sibling is consulted. */
  judge(): BuzzMentionIdentityJudgement {
    return judgeIdentity(this.#deps.registry, this.#pubkey, this.#rooms);
  }

  /** The volatile high-water mark, for the rows that assert a redelivery window rather than a file. */
  get since(): number | null {
    return this.#since;
  }

  get pubkey(): string {
    return this.#pubkey;
  }

  get rooms(): readonly string[] {
    return this.#rooms;
  }

  /** Authenticated and subscribed on a live connection: the state in which the relay takes an EVENT. */
  get ready(): boolean {
    return this.#isCurrent(this.#generation) && this.#subscribed;
  }

  open(): void {
    // An identity is never connected without a binding it was admitted under, and never while
    // judgement has it excluded: a connection asks the relay for its mail, and an excluded
    // identity's mail stays with the relay until it is admitted again.
    if (this.#stopped || this.#socket !== null || this.#suspended || this.#binding === null) return;
    this.#authEventId = null;
    this.#subscribed = false;
    // A new connection gets the whole bound to authenticate and reach EOSE, counted from now; a
    // handshake the relay never answers is a stall like any other.
    this.#heardAt = this.#deps.scheduler.nowSeconds();
    this.#historyAt = this.#heardAt;
    // The first connection's own request reaches everything published before it: the first sweep
    // looks back from here.
    this.#lookbackFrom ??= this.#heardAt;
    this.#caughtUp = false;
    // A sweep or a head check runs on one connection: the replacement's starts again from the newest
    // page.
    this.#probe = null;
    this.#retired.clear();
    this.#page = null;
    this.#frames = 0;
    this.#sweep = null;
    this.#head = null;
    // Claimed before the socket exists, so every callback the factory registers is already fenced
    // by the time it can fire.
    const generation = ++this.#connections;
    this.#generation = generation;
    this.#socket = this.#deps.openSocket(this.#deps.relayUrl, {
      onOpen: () => {
        /* NIP-42 first: nothing is requested until the relay has challenged and accepted us. */
      },
      onFrame: (raw) => {
        // Before the queue, and that is the point (#1044): the frame may wait behind another
        // frame's admission, and whatever the registry says when it reaches the front describes
        // processing, not arrival.
        const receipt = this.#peerReceipt();
        this.#queue = this.#queue.then(async () => {
          const run = await frameSlice();
          // Checked here, and then again everywhere below. Reaching the front of the queue is the
          // *first* moment "is this still the connection I arrived on" has a truthful answer; it
          // is not the last, because `#handleFrame` suspends on the sink.
          if (!this.#isCurrent(generation)) return;
          const began = performance.now();
          try {
            // The outcome was discarded here, which is why "connected and silent" and "receiving
            // and refusing" looked the same from outside (#841).
            //
            // `record` is the *outer* call, so it runs only if `#handleFrame` resolves. An earlier
            // version of this comment claimed the frame was "counted before anything can throw
            // past it"; a merge-gate review measured the opposite — a sink that threw left the
            // `EVENT` frame invisible to all three counters (`framesHandled: 2`). The catch counts
            // it now, which is why that claim is gone from here (#870).
            this.#tally.record(await this.#handleFrame(raw, generation, receipt));
          } catch {
            // A sink that threw established nothing about the message, so this is the `RETRY`
            // shape and is treated as one: the cursor stays where it is and the socket goes.
            // Letting it reject would take the queue's chain with it, and every later frame on
            // this connection would then be dropped silently.
            //
            // Conditional on the generation, and that is the whole of the second defect: a
            // rejection arriving after this connection was replaced used to reach an
            // unconditional `#reconnect()` and drop *the replacement's* socket.
            //
            // Recorded before the reconnect, and unconditionally: the frame arrived whatever the
            // generation says about where its answer belongs, and `framesHandled === 0` is the
            // evidence `BUZZ_MENTION_SUBSCRIBER_SILENT` fires on. A handler throwing on every
            // event would otherwise present as a quiet relay.
            //
            // Unconditional is the documented exception to the stale-tail policy stated at
            // `#onEvent` and carried in `BuzzMentionCounters`: a stale answer normally lands in
            // `framesHandled` alone, unattributed, because the answer belongs to a connection that
            // no longer exists. A *throw* is different — it is evidence about this runtime's
            // handler rather than about where the answer belongs, and suppressing it when the
            // socket happened to be replaced mid-flight would hide exactly the persistent failure
            // this reason was added to surface.
            this.#tally.record({ rejected: "frame-handler-threw", admission: null });
            this.#reconnect(generation);
          }
          frameSpent(run, began);
        });
      },
      onClose: () => {
        if (generation !== this.#generation) return;
        this.#onClose();
      },
    });
  }

  close(): void {
    this.#stopped = true;
    if (this.#timer !== null) {
      this.#deps.scheduler.clearTimer(this.#timer);
      this.#timer = null;
    }
    this.#drop();
  }

  /** Settles once every frame delivered so far has been handled. Tests await this; nothing else. */
  async settled(): Promise<void> {
    await this.#queue;
  }

  #drop(): void {
    const socket = this.#socket;
    this.#socket = null;
    // No live connection from here until `open` claims the next generation. Anything still on the
    // queue from the one just dropped now fails the fence.
    this.#generation = 0;
    this.#subscribed = false;
    this.#caughtUp = false;
    this.#authEventId = null;
    this.#probe = null;
    this.#retired.clear();
    this.#page = null;
    // The adapter's own retire path: listeners off, socket closed once, and deliberately no
    // notification back — this drop *is* the subscriber's decision, and being told about it would
    // schedule a reconnect for a connection the subscriber itself just ended.
    if (socket) socket.close();
  }

  /**
   * A dropped socket is reconnected on **one** timer.
   *
   * One, because the failure mode of "a timer per event that went wrong" is a relay that flapped
   * once and is then reconnected to forty times a second by a daemon that thinks it is being
   * patient.
   */
  #onClose(): void {
    this.#socket = null;
    this.#generation = 0;
    this.#subscribed = false;
    this.#caughtUp = false;
    this.#authEventId = null;
    this.#probe = null;
    this.#retired.clear();
    this.#page = null;
    if (this.#stopped || this.#timer !== null) return;
    const step = Math.min(this.#attempt, RELAY_RECONNECT_BACKOFF_MS.length - 1);
    const delay = RELAY_RECONNECT_BACKOFF_MS[step] ?? 30_000;
    this.#attempt += 1;
    this.#timer = this.#deps.scheduler.setTimer(delay, () => {
      this.#timer = null;
      // Judged before the reconnect asks the relay for anything: a binding that went away while
      // the connection was down suspends the identity here instead of requesting its mail again.
      this.#deps.rejudge(this);
    });
  }

  /**
   * Is `generation` still the connection this subscriber is running?
   *
   * The one question every suspended continuation has to ask again. A check that ran before an
   * `await` is not a check on what happens after it: the connection can be retired, its
   * replacement opened, and the tail of the old frame is still holding a reference to a
   * subscriber whose state has entirely moved on.
   */
  /**
   * The registry's receipt for this role, or null. A registry that throws gives no receipt rather
   * than taking the socket's frame handler with it: no receipt is a refusal at the seam, never an
   * admission (#1044).
   */
  #peerReceipt(): BuzzPeerBinding | null {
    const roleKey = this.#binding?.roleKey;
    if (roleKey === undefined) return null;
    try {
      return this.#deps.registry.peerReceiptFor?.(roleKey) ?? null;
    } catch {
      return null;
    }
  }

  #isCurrent(generation: number): boolean {
    return !this.#stopped && generation !== 0 && generation === this.#generation;
  }

  /** A write, refused unless the connection that asked for it is still the connection. */
  #send(generation: number, frame: string): void {
    if (!this.#isCurrent(generation)) return;
    this.#socket?.send(frame);
  }

  /**
   * Drops the socket without waiting for the relay to notice, and schedules the reconnect.
   *
   * Takes the generation it means to drop, and drops nothing otherwise. Reconnecting is the most
   * destructive thing a frame handler can do — it closes a live socket — so it is the last place
   * that should be willing to act on behalf of a connection that has already gone.
   */
  /**
   * The run, and the one report it produces.
   *
   * Reported at exactly the threshold rather than on every rejection past it. A condition that
   * repeats every thirty seconds would otherwise write two thousand identical lines a day, and a
   * line an operator scrolls past is the silence this change is for, spelled differently.
   */
  #noteRoleNotHeld(): void {
    this.#roleNotHeldRun += 1;
    if (this.#roleNotHeldRun !== ROLE_NOT_HELD_REPORT_AFTER) return;
    this.#deps.reportRoleNotHeld({
      identityPubkey: this.#pubkey,
      roleKey: this.#binding?.roleKey ?? "",
      consecutive: this.#roleNotHeldRun,
    });
  }

  #reconnect(generation: number): void {
    if (!this.#isCurrent(generation)) return;
    this.#drop();
    this.#onClose();
  }

  counters(): BuzzMentionCounters {
    return this.#tally.snapshot();
  }

  /**
   * One liveness step, run on the daemon's health tick (#1283).
   *
   * Before this, nothing in this class ran after `EOSE` unless the relay spoke first: the daemon
   * sends nothing on an idle subscription, Node's `WebSocket` sends no ping, and every way out of a
   * connection (`close`, `error`, `CLOSED`) is the relay's. A connection whose relay end stopped
   * answering, with TCP still ESTABLISHED, therefore produced no event at all and no reconnect.
   *
   * So the relay is now asked something it must answer: a probe `REQ` on this connection, with
   * the subscription's own filters, which it closes with `EOSE`. A connection the relay has not
   * answered for the bound is replaced through the ordinary reconnect, which asks from the preserved
   * window (`#since`), so what it missed is delivered and the seam refuses what was already admitted.
   * A probe that returns a stored event the subscription is not known to have delivered is the other
   * stall: the relay answers requests while this subscription's live push has stopped.
   *
   * Each step asks two things, one after the other, at most `LIVENESS_PROBE_PAGE_LIMIT` events per
   * filter a page. First the head: the events since the last head check, paged back on this step until
   * a page comes back short, so a full page never stands for the whole interval. Its answer is the one a
   * probe gives liveness, and what it finds missed is a stall within a tick or two of the mention, so
   * the bound holds however much history there is. Then, once the head is checked, one page of the
   * historical sweep, which pages back with `until` from the newest to the sweep's floor, a day or more
   * back, on its own cursor, one page per step. Its answers are not liveness: a connection answering
   * pages of old history is not thereby delivering what is new. A second holding more than a page
   * cannot be shown delivered; the head check or the sweep goes on below it and ends uncertified, the
   * third stall.
   */
  checkLiveness(): void {
    const generation = this.#generation;
    if (!this.admitted || this.#socket === null || !this.#isCurrent(generation)) return;
    const now = this.#deps.scheduler.nowSeconds();
    const quiet = now - this.#heardAt;
    if (quiet >= SUBSCRIPTION_LIVENESS_BOUND_SECONDS) {
      // Probes that returned missed events and were then never ended still name them.
      const missed = [this.#head?.missedFrom, this.#sweep?.missedFrom].filter((one): one is number => typeof one === "number");
      const waiting = [this.#probe, ...this.#retired.values()].filter((one): one is LivenessProbe => one !== null)
        .sort((a, b) => b.sentAt - a.sentAt)[0];
      this.#stalled(generation, "UNANSWERED", quiet, missed.length === 0 ? null : Math.min(...missed),
        waiting === undefined ? null : { kind: waiting.kind, ageSeconds: now - waiting.sentAt, framesSince: this.#frames - waiting.framesAtSend });
      return;
    }
    // Live mentions answer the bound above, so stored queries that all fail under them are found here.
    // The connection stays, since it delivers. An open outage already says more than this would.
    if (this.#outageSince === null && this.#historyFailingSince === null && now - this.#historyAt >= HISTORY_FAILING_BOUND_SECONDS) {
      this.#historyFailingSince = now;
      this.#reportIncident("HISTORY_FAILING", now - this.#historyAt, now, null);
    }
    // One probe asked at a time. One unanswered since before this tick is retired, and this tick asks
    // again: the head check's page it was on, or, after a sweep page, a new head check, which sends
    // that sweep page again once it comes back clean. One the relay refused was dropped when it was.
    // Neither moves the stall anchor, so the bound above still finds a relay that answers nothing. A
    // retired probe is closed once it is older than the bound, so a relay that ignores probes while
    // it pushes events is not left holding one more open request every tick.
    const asked = this.#probe;
    if (asked !== null && now - asked.sentAt >= LIVENESS_PROBE_RETRY_SECONDS) {
      this.#retired.set(asked.id, asked);
      this.#probe = null;
    }
    for (const old of [...this.#retired.values()].filter((one) => now - one.sentAt >= SUBSCRIPTION_LIVENESS_BOUND_SECONDS)) {
      this.#retired.delete(old.id);
      try {
        this.#send(generation, JSON.stringify(["CLOSE", old.id]));
      } catch {
        // A socket that refuses the write is not a connection anything arrives on.
        this.#reconnect(generation);
        return;
      }
    }
    // A history page the relay failed or refused is asked again here, once a tick.
    if (this.#subscribed && this.#liveOpen && this.#page === null && (this.#asked !== null || this.#recovery !== null)) {
      this.#askPage(generation);
      return;
    }
    // Before the backlog is recovered there is nothing to compare a probe with; the bound above still
    // covers a handshake or a recovery the relay never finishes.
    if (!this.#caughtUp || this.#probe !== null || this.#probeFloor === null) return;
    this.#sendProbe(generation, "HEAD", now);
  }

  /**
   * Sends the head check's next page, or the sweep's, starting either if none is in progress.
   *
   * A sweep asks from the durable floor or a day before the last clean sweep began, whichever is
   * older (`LIVENESS_PROBE_LOOKBACK_GUARANTEE_SECONDS`), so a mention signed before a newer admission
   * and published after it, up to a day after it was signed, is still asked for. One that comes back
   * clean certifies the window as it stands when the sweep begins: the point durable admissions have
   * reached, never past what the grace leaves unjudged.
   */
  #sendProbe(generation: number, kind: "HEAD" | "SWEEP", now: number): void {
    const floor = this.#probeFloor;
    if (floor === null) return;
    let since: number;
    let until: number | null = null;
    let cycle: ProbeCycle;
    if (kind === "HEAD") {
      this.#head ??= { since: this.#headSince ?? floor, until: null, sentAt: now, judged: new Set(), uncertified: null, missedFrom: null };
      since = this.#head.since;
      until = this.#head.until;
      cycle = this.#head;
    } else {
      if (this.#sweep === null) {
        const from = this.#lookbackFrom ?? now;
        this.#sweep = {
          until: null,
          since: Math.max(0, Math.min(floor, from - LIVENESS_PROBE_LOOKBACK_GUARANTEE_SECONDS)),
          certifies: Math.min(this.#since ?? floor, now - LIVENESS_PROBE_GRACE_SECONDS),
          startedAt: now,
          judged: new Set(),
          uncertified: null,
          missedFrom: null,
        };
      }
      since = this.#sweep.since;
      until = this.#sweep.until;
      cycle = this.#sweep;
    }
    // One asked at a time: one still being asked when the next is sent is retired, never dropped.
    if (this.#probe !== null) this.#retired.set(this.#probe.id, this.#probe);
    this.#probes += 1;
    const id = `${this.#probePrefix}${kind === "HEAD" ? "h" : "s"}${this.#probes}`;
    this.#probe = { id, kind, cycle, until, sentAt: now, framesAtSend: this.#frames, returned: new Map() };
    try {
      this.#send(generation, JSON.stringify(["REQ", id, ...this.#historyFilters(since, { limit: LIVENESS_PROBE_PAGE_LIMIT, until })]));
    } catch {
      // A socket that refuses the write is not a connection anything arrives on.
      this.#reconnect(generation);
    }
  }

  /** This identity's liveness at this moment, for health and doctor. */
  liveness(): BuzzMentionIdentityLiveness {
    const admitted = this.admitted;
    const now = this.#deps.scheduler.nowSeconds();
    const anchor = Math.max(this.#answeredAt ?? Number.NEGATIVE_INFINITY, this.#admittedAt ?? Number.NEGATIVE_INFINITY);
    const unanswered = admitted && Number.isFinite(anchor) ? Math.max(0, now - anchor) : null;
    const stale = (unanswered !== null && unanswered >= SUBSCRIPTION_LIVENESS_BOUND_SECONDS) || this.#outageSince !== null;
    return {
      identity: this.#ordinal,
      identityPubkey: this.#pubkey,
      roleKey: this.#binding?.roleKey ?? null,
      state: !admitted ? "EXCLUDED" : stale ? "STALE" : "LIVE",
      exclusionReason: admitted ? null : (this.#exclusion?.reason ?? BuzzMentionExclusion.SUBSCRIBER_CLOSED),
      answeredAtSeconds: this.#answeredAt,
      unansweredForSeconds: unanswered,
      stalls: this.#stalls,
      lastStall: this.#lastStall,
      outageSinceSeconds: this.#outageSince,
      historyFailingSinceSeconds: admitted ? this.#historyFailingSince : null,
    };
  }

  /** The relay answered this connection: the stall anchor moves. Not, by itself, the end of an outage. */
  #answered(): void {
    const now = this.#deps.scheduler.nowSeconds();
    this.#heardAt = now;
    this.#answeredAt = now;
  }

  /** A stored query was answered whole: whatever was reported about them failing is over. */
  #historyAnswered(): void {
    this.#historyAt = this.#deps.scheduler.nowSeconds();
    this.#historyFailingSince = null;
  }

  /** Records an event the subscription delivered, for the probe; dropped only below every later sweep. */
  #hear(event: { readonly id: string; readonly created_at: number }): void {
    this.#heard.set(event.id, event.created_at);
  }

  /**
   * Whether the subscription is known to have delivered `event`: this process's subscription handed
   * it on (the only trace a refusal leaves), or the seam's durable record holds it. Anything else is
   * missed, a sink that cannot answer or throws included: not knowing is never delivery.
   */
  #delivered(event: { readonly id: string }): boolean {
    if (this.#heard.has(event.id)) return true;
    const roleKey = this.#binding?.roleKey;
    if (roleKey === undefined || this.#deps.sink.held === undefined) return false;
    try {
      return this.#deps.sink.held({ roleKey, eventId: event.id }) === true;
    } catch {
      return false;
    }
  }

  /**
   * Counts a stall, reports the first of an outage and offers it to the incident route, and replaces
   * the connection through the ordinary reconnect.
   *
   * `missedFrom` is the oldest stored event a probe found undelivered, or the floor of a sweep that
   * could not be certified. The preserved window is
   * moved back to it, because the window is the newest *admitted* event's second: a newer mention
   * delivered after the missed one would otherwise put the missed one behind the replacement's
   * request, and it would never be asked for again. Moving back loses nothing and duplicates
   * nothing: everything between is asked again and the seam refuses what it already holds, as it
   * does for the inclusive boundary event on every reconnect. Moved here, after the old connection
   * is fenced and before the replacement asks, so no admission on either can raise it in between.
   */
  #stalled(
    generation: number,
    cause: BuzzMentionStallCause,
    quietSeconds: number,
    missedFrom: number | null,
    probe: BuzzMentionProbeState | null = null,
  ): void {
    const now = this.#deps.scheduler.nowSeconds();
    this.#stalls += 1;
    this.#lastStall = { atSeconds: now, cause };
    this.#reconnect(generation);
    if (missedFrom !== null && this.#since !== null) this.#since = Math.min(this.#since, missedFrom);
    if (this.#outageSince === null) {
      this.#outageSince = now;
      this.#reportIncident(cause, quietSeconds, now, probe);
    }
  }

  /** Reports an outage or a failing history, found `since`, and offers it to the incident route. */
  #reportIncident(cause: BuzzMentionStallReport["cause"], quietSeconds: number, since: number, probe: BuzzMentionProbeState | null): void {
    const report: BuzzMentionStallReport = {
      identity: this.#ordinal,
      identityPubkey: this.#pubkey,
      roleKey: this.#binding?.roleKey ?? null,
      cause,
      quietSeconds,
      boundSeconds: cause === "HISTORY_FAILING" ? HISTORY_FAILING_BOUND_SECONDS : SUBSCRIPTION_LIVENESS_BOUND_SECONDS,
      outageSinceSeconds: since,
      probe,
    };
    this.#deps.reportStall(report);
    // Offered once: the route records it as owed and keeps offering it, from its own durable
    // record, until it is taken. Its failure is its own, and never stops this subscription.
    try {
      this.#deps.routeStall?.offer(report);
    } catch {
      /* the route reports its own refusals */
    }
  }

  /** Whether `id` names one of this connection's probes, current or already ended. */
  #isProbe(id: string): boolean {
    return id.startsWith(this.#probePrefix);
  }

  /** The probe `id` names while its answer still counts: the one being asked, or one retired. */
  #outstanding(id: string): LivenessProbe | null {
    return this.#probe?.id === id ? this.#probe : this.#retired.get(id) ?? null;
  }

  /**
   * A stored event the probe returned. Not admitted from here: the subscription is the one path to
   * the seam, and the probe only asks whether the subscription delivered it. One signed long
   * enough ago that its push should have arrived first, and that neither the subscription's own
   * record nor the seam's durable one shows delivered, is a mention the subscription missed.
   */
  #onProbeEvent(id: string, raw: unknown): BuzzMentionFrameOutcome {
    const probe = this.#outstanding(id);
    if (probe === null) return ACCEPTED;
    const event = plainEventOf(raw);
    if (event === null || !validateEvent(event)) return ACCEPTED;
    // Every well-formed event counts toward the relay's page limit, whoever signed it.
    probe.returned.set(event.id, event.created_at);
    // Checked as the subscription checks it, so an event the subscription would have refused before
    // hearing it (not signed by its author) is not counted against it either.
    if (!verifyEvent(event)) return ACCEPTED;
    if (event.created_at > probe.sentAt - LIVENESS_PROBE_GRACE_SECONDS) return ACCEPTED;
    // The inclusive `until` hands a sweep's or a head check's last page's oldest second back; what it
    // judged there is not judged again. Judged against the probe's own head check or sweep, so a
    // retired probe answering late never judges against a later one's window.
    const judged = probe.cycle.judged;
    if (judged.has(event.id)) return ACCEPTED;
    judged.add(event.id);
    if (!this.#delivered(event)) probe.cycle.missedFrom = Math.min(probe.cycle.missedFrom ?? event.created_at, event.created_at);
    return ACCEPTED;
  }

  /**
   * The relay ended a probe with `EOSE`: the one answer that says what the subscription should have
   * delivered. With a missed event, head or sweep page, it is a stall whose replacement asks from that
   * event.
   *
   * A head check is paged like a sweep, and on this step: a full page leaves part of its interval
   * unchecked, so the next page asks from that page's oldest second down, and the interval counts as
   * checked only once a page comes back short. Until then nothing moves, so a head check that never
   * finishes still ages into a stall. A head check checked clean is the liveness a probe gives: the
   * stall anchor moves, the next head check asks from a grace before this one's first page, and the
   * sweep's next page follows on this step. One that met a second holding more than a page went on
   * below it and is uncertified: a stall whose replacement asks from where it asked, so that second is
   * delivered whole, and the next head check still asks from after it, so it does not meet it again.
   *
   * A sweep page is never liveness. Full, the sweep goes on to the next page at the next step; full and
   * unable to move past its `until` second, it goes on below that second, uncertified, because that
   * second cannot be shown delivered and what is older still can be judged. Short, the sweep reached its
   * floor. Uncertified, that is a stall whose replacement asks from the sweep's floor, so whatever the
   * relay holds in that second, or anywhere below it, is delivered. Clean, the outage, if any, is over
   * (its notice stays owed until taken), the floor moves to what the sweep certified, and the next sweep
   * looks back from when this one began.
   */
  #onProbeEnd(id: string, generation: number): BuzzMentionFrameOutcome {
    const probe = this.#outstanding(id);
    if (probe === null || !this.#isCurrent(generation)) return ACCEPTED;
    // A failed query says nothing about delivery: dropped as a refused probe is, and asked next tick.
    if (probe.marked !== true) {
      if (probe === this.#probe) this.#probe = null;
      else this.#retired.delete(probe.id);
      this.#send(generation, JSON.stringify(["CLOSE", probe.id]));
      this.#reportFailure(probe.kind, probe.sentAt, QUERY_FAILED);
      return ACCEPTED;
    }
    this.#historyAnswered();
    // Every probe asking this page, the one that ended included, is done with. What any of them found
    // missed is the page's (`cycle.missedFrom`), because the events they share are judged by whichever
    // saw them first.
    for (const copy of [this.#probe, ...this.#retired.values()]) {
      if (copy === null || copy.kind !== probe.kind || copy.cycle !== probe.cycle || copy.until !== probe.until) continue;
      if (copy === this.#probe) this.#probe = null;
      else this.#retired.delete(copy.id);
      this.#send(generation, JSON.stringify(["CLOSE", copy.id]));
    }
    // A page no longer asked (its head check or sweep is over) has nothing left to answer.
    const asking = probe.kind === "HEAD" ? this.#head : this.#sweep;
    if (asking === null || asking !== probe.cycle || asking.until !== probe.until) return ACCEPTED;
    const now = this.#deps.scheduler.nowSeconds();
    if (asking.missedFrom !== null) {
      const missedFrom = asking.missedFrom;
      this.#sweep = null;
      this.#head = null;
      this.#stalled(generation, "MISSED_EVENTS", now - this.#heardAt, missedFrom);
      return ACCEPTED;
    }
    if (probe.kind === "HEAD") {
      const head = this.#head;
      if (head === null) return ACCEPTED;
      const next = nextProbePage([...probe.returned.values()], head.until);
      if (next !== "DONE") {
        let until: number;
        if (next === "SATURATED") {
          // `nextProbePage` says SATURATED only for a page with an `until`.
          head.uncertified ??= head.until!;
          until = head.until! - 1;
        } else {
          until = next.until;
        }
        head.until = until;
        // Below its own `since` the interval is exhausted: nothing is left to ask for.
        if (until >= head.since) {
          this.#sendProbe(generation, "HEAD", now);
          return ACCEPTED;
        }
      }
      this.#head = null;
      this.#headSince = Math.max(this.#headSince ?? Number.NEGATIVE_INFINITY, head.sentAt - LIVENESS_PROBE_GRACE_SECONDS);
      if (head.uncertified !== null) {
        this.#stalled(generation, "UNCERTIFIED", now - this.#heardAt, head.since);
        return ACCEPTED;
      }
      this.#answered();
      this.#sendProbe(generation, "SWEEP", now);
      return ACCEPTED;
    }
    const sweep = this.#sweep;
    if (sweep === null) return ACCEPTED;
    const next = nextProbePage([...probe.returned.values()], sweep.until);
    if (next === "SATURATED") {
      // `nextProbePage` says SATURATED only for a page with an `until`.
      const saturated = sweep.until!;
      sweep.uncertified ??= saturated;
      sweep.until = saturated - 1;
      return ACCEPTED;
    }
    if (next !== "DONE") {
      sweep.until = next.until;
      return ACCEPTED;
    }
    this.#sweep = null;
    if (sweep.uncertified !== null) {
      this.#stalled(generation, "UNCERTIFIED", now - this.#heardAt, sweep.since);
      return ACCEPTED;
    }
    this.#outageSince = null;
    if (this.#probeFloor !== null && sweep.certifies > this.#probeFloor) this.#probeFloor = sweep.certifies;
    this.#lookbackFrom = sweep.startedAt;
    // Every later probe asks from at least this low: the floor only rises, the next sweep looks back
    // from this one's start, and the head check asks from well after both.
    const below = Math.min(this.#probeFloor ?? sweep.certifies, sweep.startedAt - LIVENESS_PROBE_LOOKBACK_GUARANTEE_SECONDS);
    for (const [eventId, createdAt] of this.#heard) {
      if (createdAt < below) this.#heard.delete(eventId);
    }
    return ACCEPTED;
  }

  /**
   * The filters from `since`: the mention filter and, with declared owners, theirs. The live
   * subscription asks them with `limit: 0`, for pushes only.
   */
  #filters(
    since: number | null,
    page: { readonly limit: number | null; readonly until: number | null },
    authors: readonly string[] = this.#authors(),
  ): Record<string, unknown>[] {
    const bounds: Record<string, unknown> = {};
    if (since !== null) bounds["since"] = since;
    if (page.until !== null) bounds["until"] = page.until;
    if (page.limit !== null) bounds["limit"] = page.limit;
    // `#h` is not an optimization: every kind-9 is channel-scoped on the relay, and a filter with
    // no channel constraint registers as a *global*-scope subscription there — one live fan-out
    // never delivers a channel-scoped event to. Without this, the historical branch below (EOSE,
    // `since`) still works, because backlog is a stored query rather than fan-out, and that is
    // exactly how this defect passed for as long as it did: everything but the one path #674 is
    // actually for.
    const filters: Record<string, unknown>[] = [{
      kinds: [BUZZ_MENTION_KIND],
      "#p": [this.#pubkey],
      "#h": this.#rooms,
      ...bounds,
    }];
    // The owners' and the CEO's posts in these rooms: an untagged one addresses the room's CTO.
    if (authors.length > 0) {
      filters.push({
        kinds: [BUZZ_MENTION_KIND],
        authors,
        "#h": this.#rooms,
        ...bounds,
      });
    }
    // This identity's own posts (#1608): a direct reply it sent outside its channel's reply tool closes the turn it names.
    // Bounded to a recent window, so a start does not replay every post it ever made.
    filters.push({
      kinds: [BUZZ_MENTION_KIND],
      authors: [this.#pubkey],
      "#h": this.#rooms,
      ...bounds,
      since: Math.max(since ?? 0, this.#deps.scheduler.nowSeconds() - OWN_POST_WINDOW_SECONDS),
    });
    return filters;
  }

  /**
   * The same question asked of the relay's stored events only, a page at a time: a first page from
   * `#since`, a recovery page from the recovery's `since` below its `until`, a head check from where the
   * last one left off, a sweep page from the sweep's floor (and `until` past its first page). A full
   * second is asked alone, with no `limit`. The last filter is answered only once every one before it
   * was, and names no `#h`, so nothing arrives on the request but stored results (`BUZZ_ANSWER_MARKER_KIND`).
   */
  #historyFilters(
    since: number | null,
    page: { readonly limit: number | null; readonly until: number | null },
  ): Record<string, unknown>[] {
    return [...this.#filters(since, page), { kinds: [BUZZ_ANSWER_MARKER_KIND], "#d": this.#rooms, limit: 1 }];
  }

  async #handleFrame(
    raw: string,
    generation: number,
    receipt: BuzzPeerBinding | null,
  ): Promise<BuzzMentionFrameOutcome> {
    if (this.#isCurrent(generation)) this.#frames += 1;
    if (Buffer.byteLength(raw, "utf8") > MAX_RELAY_FRAME_BYTES) {
      this.#reconnect(generation);
      return rejected("frame-too-large");
    }
    let frame: unknown;
    try {
      frame = JSON.parse(raw) as unknown;
    } catch {
      this.#reconnect(generation);
      return rejected("frame-not-json");
    }
    if (!Array.isArray(frame) || typeof frame[0] !== "string") {
      this.#reconnect(generation);
      return rejected("frame-not-a-message");
    }
    switch (frame[0]) {
      case "AUTH":
        return this.#onAuthChallenge(frame, generation);
      case "OK":
        return this.#onOk(frame, generation);
      case "EVENT":
        return await this.#onEvent(frame, generation, receipt);
      case "EOSE":
        return this.#onEose(frame, generation);
      case "CLOSED":
        return this.#onClosed(frame, generation);
      default:
        // `NOTICE` and anything else a relay chooses to say. Ignored rather than treated as a
        // protocol violation: a relay that adds a message type is not a relay this daemon should
        // stop reading, and nothing below acts on a frame it did not recognise.
        return ACCEPTED;
    }
  }

  #onAuthChallenge(frame: readonly unknown[], generation: number): BuzzMentionFrameOutcome {
    const challenge = frame[1];
    if (frame.length !== 2 || typeof challenge !== "string" || challenge.length === 0) {
      this.#reconnect(generation);
      return rejected("frame-not-a-message");
    }
    const signed = finalizeEvent(makeAuthEvent(this.#deps.relayUrl, challenge), this.#secretKey);
    // The auth state belongs to one connection, so it is written only while that connection is
    // the one running. A stale challenge that overwrote `#authEventId` would make the
    // replacement's own `OK` unrecognisable, and the subscription would never open.
    if (!this.#isCurrent(generation)) return rejected("unknown-subscription");
    this.#authEventId = signed.id;
    this.#send(generation, JSON.stringify(["AUTH", signed]));
    return ACCEPTED;
  }

  /**
   * The relay's verdict on our NIP-42 assertion, and the only thing that opens the subscription.
   *
   * A refusal reconnects rather than requesting anyway: an unauthenticated `REQ` on a relay that
   * demanded AUTH either returns nothing or returns a public subset, and the second is worse — the
   * subscriber would look healthy while missing exactly the messages the auth was for.
   */
  #onOk(frame: readonly unknown[], generation: number): BuzzMentionFrameOutcome {
    // NIP-20 exactly: `["OK", <id>, <accepted>, <message>]`. Checked whole, before element 2 is
    // read as a verdict — "it starts with OK so element 2 is the answer" is a guess, and the thing
    // being guessed at here is whether this connection is authenticated.
    if (
      frame.length !== 4 ||
      typeof frame[1] !== "string" ||
      typeof frame[2] !== "boolean" ||
      typeof frame[3] !== "string"
    ) {
      this.#reconnect(generation);
      return rejected("frame-not-a-message");
    }
    if (frame[1] !== this.#authEventId) return ACCEPTED;
    if (frame[2] !== true) {
      this.#reconnect(generation);
      return rejected("auth-refused");
    }
    // Subscription state, like auth state, is one connection's. A stale `OK` marking the
    // subscriber subscribed would let the *next* stale event past `#onEvent`'s own guard.
    if (!this.#isCurrent(generation)) return rejected("unknown-subscription");
    this.#subscribed = true;
    this.#liveOpen = false;
    const from = this.#since ?? this.#recordedStart();
    const since = this.#asked === null ? from : this.#asked.since === null || from === null ? null : Math.min(this.#asked.since, from);
    this.#asked = { since, sentAt: this.#deps.scheduler.nowSeconds() };
    this.#askLive(generation, since);
    return ACCEPTED;
  }

  /**
   * The live subscription, asked for pushes only (`limit: 0`), with the authors of one read: the same ones are asked for and
   * remembered, and only once the request is written.
   */
  #askLive(generation: number, since: number | null, authors: readonly string[] = this.#authors()): void {
    this.#send(generation, JSON.stringify(["REQ", this.#subscriptionId, ...this.#filters(since, { limit: 0, until: null }, authors)]));
    this.#live = { authors: [...authors].sort().join(","), since };
  }

  /** The owners and the CEO, as one read of the CEO finds them. */
  #authors(): string[] {
    return [...new Set([...this.#deps.ownerAuthors, ...this.#deps.ceoAuthors()])];
  }

  /**
   * The CEO changed, or was bound since the live subscription was asked: it is asked again under the same id, which the
   * relay takes as a replacement, so the new CEO's untagged posts are pushed live too. Nothing when the authors are the same.
   * A request that cannot be written leaves nothing remembered and throws nothing: the next pass asks again.
   */
  refreshLiveAuthors(): void {
    const live = this.#live;
    if (live === null || !this.#subscribed || !this.#isCurrent(this.#generation)) return;
    try {
      const authors = this.#authors();
      if (live.authors !== [...authors].sort().join(",")) this.#askLive(this.#generation, live.since, authors);
    } catch {
      /* the next pass asks again */
    }
  }

  /**
   * Where a first request starts when nothing has been admitted in this process: a lookback before
   * the point a previous process recorded its history recovered through, or the beginning. Read once.
   */
  #recordedStart(): number | null {
    if (this.#startFrom !== undefined) return this.#startFrom;
    let through: unknown = null;
    const roleKey = this.#binding?.roleKey;
    this.#startRole = roleKey;
    try {
      if (roleKey !== undefined) through = this.#deps.sink.recoveredThrough?.({ identityPubkey: this.#pubkey, roleKey, rooms: this.#rooms }) ?? null;
    } catch {
      through = null;
    }
    this.#startFrom = typeof through === "number" && Number.isSafeInteger(through) && through >= 0
      ? Math.max(0, through - LIVENESS_PROBE_LOOKBACK_GUARANTEE_SECONDS)
      : null;
    return this.#startFrom;
  }

  /** Asks the next history page: this connection's first, from the newest, or the recovery's, below its `until` or one full second alone. */
  #askPage(generation: number): void {
    const recovery = this.#asked === null ? this.#recovery : null;
    const from = this.#asked ?? recovery;
    if (from === null) return;
    this.#pages += 1;
    const second = recovery?.second ?? null;
    const until = second ?? recovery?.until ?? null;
    this.#page = { id: `${this.#pagePrefix}${this.#pages}`, until, second: second !== null, sentAt: this.#deps.scheduler.nowSeconds(), returned: new Map(), marked: false };
    const filters = second !== null
      ? this.#historyFilters(second, { limit: null, until: second })
      : this.#historyFilters(from.since, { limit: LIVENESS_PROBE_PAGE_LIMIT, until });
    try {
      this.#send(generation, JSON.stringify(["REQ", this.#page.id, ...filters]));
    } catch {
      this.#reconnect(generation);
    }
  }

  /**
   * Nothing is left to recover. Only now is the subscription caught up and the probe's floor set, so
   * the head check and the sweep never judge what recovery has not reached. The first recovery in this
   * process records its history recovered through when its live subscription was requested; a failed write
   * leaves the old record, and the next start asks from it again.
   */
  #recoveryDone(startedAt: number): void {
    this.#recovery = null;
    if (this.#since === null) this.#since = this.#startFrom ?? 0;
    if (this.#probeFloor === null) this.#probeFloor = this.#since;
    this.#caughtUp = true;
    if (this.#recovered) return;
    this.#recovered = true;
    const roleKey = this.#binding?.roleKey;
    try {
      if (roleKey !== undefined && roleKey === this.#startRole) this.#deps.sink.recordRecoveredThrough?.({ identityPubkey: this.#pubkey, roleKey, rooms: this.#rooms, through: startedAt });
    } catch {
      /* the next start asks from the old record */
    }
  }

  /**
   * End of stored events.
   *
   * The backoff resets, because a connection that reached EOSE is a connection that worked. The live
   * subscription's says it is open and nothing about history, so history is asked from here, on its own
   * requests.
   */
  #onEose(frame: readonly unknown[], generation: number): BuzzMentionFrameOutcome {
    if (frame.length !== 2 || typeof frame[1] !== "string") {
      this.#reconnect(generation);
      return rejected("frame-not-a-message");
    }
    if (this.#isProbe(frame[1])) return this.#onProbeEnd(frame[1], generation);
    if (frame[1].startsWith(this.#pagePrefix)) return this.#onPageEnd(frame[1], generation);
    if (frame[1] !== this.#subscriptionId) return rejected("unknown-subscription");
    // The attempt reset says "a connection reached the end of stored events and therefore
    // worked". A stale EOSE says that about a connection that is gone, and would hand the live
    // one a backoff schedule earned by a dead peer.
    if (!this.#isCurrent(generation)) return rejected("unknown-subscription");
    this.#attempt = 0;
    this.#answered();
    this.#liveOpen = true;
    if (this.#page === null) this.#askPage(generation);
    return ACCEPTED;
  }

  /** Widens the recovery (or starts it) to what `asked` asked, down from `until`. */
  #keepRecovery(asked: { readonly since: number | null; readonly sentAt: number }, until: number): void {
    const old = this.#recovery;
    this.#recovery = old === null
      ? { since: asked.since, until, second: null, startedAt: asked.sentAt }
      : {
          since: old.since === null || asked.since === null ? null : Math.min(old.since, asked.since),
          until: Math.max(old.until, until),
          second: null,
          startedAt: old.startedAt,
        };
  }

  /** Reports a request the relay failed or refused, once; nothing else records it. */
  #reportFailure(kind: BuzzMentionProbeRefusal["kind"], sentAt: number, reason: string): void {
    this.#deps.reportProbeRefusal({
      identity: this.#ordinal,
      kind,
      ageSeconds: this.#deps.scheduler.nowSeconds() - sentAt,
      reason: reason.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, PROBE_REFUSAL_REASON_MAX),
    });
  }

  /**
   * A history page the relay failed (an `EOSE` without the marker) or refused (`CLOSED`): dropped, the
   * recovery stays where it was and the next tick asks the same page again. The live subscription
   * stays; this is not an answer, so the stall bound still covers a relay that keeps failing.
   */
  #pageFailed(generation: number, reason: string, close: boolean): void {
    const page = this.#page;
    if (page === null) return;
    this.#page = null;
    if (close) this.#send(generation, JSON.stringify(["CLOSE", page.id]));
    this.#reportFailure("RECOVERY", page.sentAt, reason);
  }

  /**
   * The relay ended a history page. Its events were admitted before this (one queue). A connection's
   * first page, if full, starts a recovery below it, or widens the unfinished one to cover it (asking
   * again is fine, the seam refuses what it holds); an unfinished recovery then resumes at the page it
   * was on. A short recovery page finishes the recovery; a full one asks the next below the limit-th
   * newest second, or that second alone when it holds the whole page, and then goes on below it.
   */
  #onPageEnd(id: string, generation: number): BuzzMentionFrameOutcome {
    const page = this.#page;
    if (page === null || page.id !== id || !this.#isCurrent(generation)) return ACCEPTED;
    if (!page.marked) {
      this.#pageFailed(generation, QUERY_FAILED, true);
      return ACCEPTED;
    }
    this.#page = null;
    this.#answered();
    this.#historyAnswered();
    this.#send(generation, JSON.stringify(["CLOSE", id]));
    const asked = this.#asked;
    if (asked !== null) {
      this.#asked = null;
      const next = nextProbePage([...page.returned.values()], null);
      if (next !== "DONE" && next !== "SATURATED") this.#keepRecovery(asked, next.until);
      if (this.#recovery === null) this.#recoveryDone(asked.sentAt);
      else this.#askPage(generation);
      return ACCEPTED;
    }
    const recovery = this.#recovery;
    if (recovery === null) return ACCEPTED;
    if (page.second && page.until !== null) {
      recovery.second = null;
      recovery.until = page.until - 1;
    } else {
      const next = nextProbePage([...page.returned.values()], page.until);
      if (next === "DONE") {
        this.#recoveryDone(recovery.startedAt);
        return ACCEPTED;
      }
      if (next === "SATURATED") recovery.second = page.until;
      else recovery.until = next.until;
    }
    if (recovery.second === null && recovery.until < (recovery.since ?? 0)) {
      this.#recoveryDone(recovery.startedAt);
      return ACCEPTED;
    }
    this.#askPage(generation);
    return ACCEPTED;
  }

  /**
   * The relay ending one subscription.
   *
   * Reconnecting is reserved for a well-formed `CLOSED` naming **this** subscription, and that is
   * narrower than the other verbs on purpose. A reconnect closes a working socket, so it needs
   * positive evidence that this subscription is the one that ended — and a malformed frame carries
   * no such evidence: it does not say whose subscription it is, so it cannot be read as saying
   * ours. Attributing it to us anyway is how a relay's stray bytes become this daemon's reconnect
   * loop.
   */
  #onClosed(frame: readonly unknown[], generation: number): BuzzMentionFrameOutcome {
    if (frame.length !== 3 || typeof frame[1] !== "string" || typeof frame[2] !== "string") {
      return rejected("frame-not-a-message");
    }
    // A probe the relay refused (its subscription limit, say) does not end the subscription it asked
    // about, and is not an answer about it either: it says nothing about delivery, so the stall
    // anchor stays. It is dropped, what it found missed staying with its page, the next tick asks
    // again, and why the relay refused it is reported, since nothing else records it.
    if (this.#isProbe(frame[1])) {
      const probe = this.#outstanding(frame[1]);
      if (probe === null || !this.#isCurrent(generation)) return ACCEPTED;
      if (probe === this.#probe) this.#probe = null;
      else this.#retired.delete(probe.id);
      this.#reportFailure(probe.kind, probe.sentAt, frame[2]);
      return ACCEPTED;
    }
    // A refused history page is a failed query (a newer relay's answer to one): the live subscription
    // stays and the next tick asks the page again.
    if (frame[1] === this.#page?.id) {
      if (this.#isCurrent(generation)) this.#pageFailed(generation, frame[2], false);
      return ACCEPTED;
    }
    if (frame[1] !== this.#subscriptionId) return rejected("unknown-subscription");
    this.#reconnect(generation);
    return rejected("unknown-subscription");
  }

  /** A signed metadata event of one of this identity's rooms: the answer marker. */
  #isMarker(raw: unknown): boolean {
    if (typeof raw !== "object" || raw === null || (raw as { kind?: unknown }).kind !== BUZZ_ANSWER_MARKER_KIND) return false;
    const event = plainEventOf(raw);
    if (event === null || !validateEvent(event)) return false;
    const rooms = tagValues(event, "d");
    return rooms.length === 1 && this.#rooms.includes(rooms[0]!) && verifyEvent(event);
  }

  async #onEvent(
    frame: readonly unknown[],
    generation: number,
    receipt: BuzzPeerBinding | null,
  ): Promise<BuzzMentionFrameOutcome> {
    // `["EVENT", <subscription id>, <event>]`, exactly. A frame carrying a surplus element is not
    // this grammar, and reading elements 1 and 2 out of it anyway would be answering a message
    // nobody in this protocol sent.
    if (frame.length !== 3 || typeof frame[1] !== "string") {
      this.#reconnect(generation);
      return rejected("frame-not-a-message");
    }
    // The answer marker says its history request was answered whole. Anywhere else it says nothing.
    if (this.#isMarker(frame[2])) {
      const request = this.#page?.id === frame[1] ? this.#page : this.#outstanding(frame[1]);
      if (this.#subscribed && request !== null) request.marked = true;
      return ACCEPTED;
    }
    // A probe's events are evidence about the subscription, never deliveries (#1283).
    if (this.#subscribed && this.#isProbe(frame[1])) return this.#onProbeEvent(frame[1], frame[2]);
    // The subscription id next, before a byte of the event is looked at. A relay that answers a
    // subscription this connection never opened is answering someone else's question.
    // A history page's events are deliveries like the subscription's own.
    const page = this.#page?.id === frame[1] ? this.#page : null;
    if (!this.#subscribed || (frame[1] !== this.#subscriptionId && page === null)) return rejected("unknown-subscription");
    // The relay is delivering on this subscription, which is the liveness it can prove best.
    this.#answered();

    const event = plainEventOf(frame[2]);
    if (event === null) return rejected("event-malformed");
    // `validateEvent` is the structural check and `verifyEvent` is the cryptographic one: the id
    // must be the hash of the serialization, and the signature must be over that id. Both, on the
    // copy this module built, and before anything reads a field for meaning.
    if (!validateEvent(event)) return rejected("event-malformed");
    // Every well-formed event counts toward the relay's page limit, whatever is then made of it.
    page?.returned.set(event.id, event.created_at);
    if (!verifyEvent(event)) return rejected("event-signature-invalid");
    this.#hear(event);
    const refuseEvent = (reasonCode: BuzzMentionRejection): BuzzMentionFrameOutcome => {
      this.#deps.reportEventRefusal?.({ author: event.pubkey, eventId: event.id, reasonCode });
      return rejected(reasonCode);
    };
    if (event.kind !== BUZZ_MENTION_KIND) return refuseEvent("event-wrong-kind");
    // This identity's own post, whatever it p-tags: never admitted as a mention to itself (#1608).
    if (event.pubkey === this.#pubkey) return this.#ownPost(event);
    try {
      this.#deps.sink.roomPost?.(deepFreeze(event));
    } catch {
      /* the sink reports its own failures; admission goes on */
    }
    // With no `p` tag at all, a declared owner's or the current CEO's message addresses this room's CTO. With `p` tags, this
    // identity must be among them: the `p` filter is the relay's promise, and this is the daemon checking it.
    // A message naming several people reaches each of them: this identity is admitted when it is among the `p` tags, under a
    // replay key of its own role (`buzzMessageNonce`), so the others are not refused as its replay.
    const recipients = tagValues(event, "p");
    const unmentioned = recipients.length === 0 &&
      (this.#deps.ownerAuthors.has(event.pubkey) || this.#deps.ceoAuthors().includes(event.pubkey));
    if (!unmentioned && !recipients.includes(this.#pubkey)) {
      return refuseEvent("event-not-addressed");
    }
    // Exactly one `h`, non-empty. The `h` tag is the Buzz room, and the room is what the answer
    // goes back to: none means there is no thread to answer, and two means picking one — which is
    // answering in a room the sender did not write in.
    //
    // **Counted before anything is discarded.** Filtering the blanks out first and counting the
    // remainder answers a different question — "is there exactly one *usable* room" — and a signed
    // event carrying a real room beside a whitespace one reduces to exactly one under it. That is
    // the sender naming two rooms and this daemon quietly choosing, which is the thing the
    // paragraph above says it will not do. So: the raw cardinality decides, and the sole value is
    // then required to be usable rather than selected for being usable.
    const rooms = tagValues(event, "h");
    const conversation = rooms.length === 1 ? rooms[0] : undefined;
    if (conversation === undefined || conversation.trim().length === 0) {
      return refuseEvent("event-conversation-unusable");
    }

    // Re-judged here, immediately before delivery, not only at startup. The role can move between
    // the preflight and this event — that is ordinary operation — and a subscriber that spoke for a
    // role it no longer holds would be admitting an owner's message against a stale binding. The
    // judgement is the whole admission rule (actor, project, room, live binding), not a subset.
    const pinned = this.#binding;
    const fresh = this.judge();
    if (fresh.verdict !== "ADMITTED" || pinned === null || fresh.binding.roleKey !== pinned.roleKey) {
      // Not delivered and not consumed: the window stays where it was, so the event is asked for
      // again once the identity is admitted. The identity is suspended through the same path
      // judgement uses (1080-N1-04): its socket goes, no connection or mail request follows while
      // it stays excluded, and the judgement timer re-verifies the binding before any reconnect.
      // Quiet here, because one failed answer may be a registry mid-settle; the timer reports the
      // exclusion if it finds it again, and a race the next judgement answers is never reported.
      this.#noteRoleNotHeld();
      if (this.#isCurrent(generation)) {
        this.exclude(fresh.verdict === "EXCLUDED" ? fresh.reason : BuzzMentionExclusion.ROLE_NOT_HELD, false);
      }
      return refuseEvent("role-not-held");
    }
    // The run ends here and only here: the binding answered, so whatever it was, it was a race.
    this.#roleNotHeldRun = 0;
    this.#exclusion = null;
    // The same role under a later generation or another serving session is a re-claim or a session
    // change: the pin follows it, and this delivery names the binding just read, never the one the
    // connection was opened under. A sink that reads the registry again when it writes refuses a
    // binding that has moved since this line.
    if (!sameBinding(pinned, fresh.binding)) this.#binding = fresh.binding;
    const bound = fresh.binding;

    // Exactly the stored room, and one this identity subscribes in. The room tag's cardinality was
    // checked above (none and several are refused); this is its value, against the binding just
    // judged rather than against the relay's filter or the `p` tag.
    if (conversation !== bound.room || !this.#rooms.includes(conversation)) return refuseEvent("event-room-not-bound");

    // An event the seam already refused as preceding this role's binding is not submitted again.
    // The refusal is permanent for the role — a later binding generation is created later, so it
    // refuses the same event — and asking on every reconnect is a retry with no end. Keyed by role:
    // an identity re-pinned to another role's binding has another floor, and that one is asked.
    const refusedBefore = this.#notDelivered.get(event.id);
    if (refusedBefore !== undefined && refusedBefore.roleKey === bound.roleKey) {
      refusedBefore.redeliveriesNotResubmitted += 1;
      return refuseEvent("precedes-binding-not-resubmitted");
    }

    const frozen: BuzzMentionEvent = deepFreeze(event);
    const answer = await this.#deps.sink.admit({
      roleKey: bound.roleKey,
      identityPubkey: this.#pubkey,
      conversation,
      event: frozen,
      receipt,
      binding: { bindingGeneration: bound.bindingGeneration ?? null, sessionId: bound.sessionId ?? null },
    });
    const admission = typeof answer === "string" ? answer : answer.admission;
    // A fact about this event and this role, whichever connection asked: recorded before the
    // stale-tail check below, so a refusal answered after its connection went is still kept.
    if (admission === "PRECEDES_BINDING") this.#recordNotDelivered(event, conversation, bound);

    // **The suspension point.** Admission is the one genuinely slow thing this module does — it
    // reaches a database and a live peer — and it is therefore the window in which this
    // connection is most likely to have died and been replaced. Everything below acts on the
    // subscriber's shared state, so from here the continuation is entitled to nothing until it
    // has asked again.
    //
    // A stale tail is a complete no-op, whichever way the sink answered. Not because the answer
    // is uninteresting, but because neither thing it would do is meaningful any more: a `RETRY`
    // would close the *replacement's* socket to retry a request the replacement never made, and
    // an advance would move the live connection's request window on the strength of a dead
    // connection's answer. The message itself is not lost by either — the seam has it, or it does
    // not, and an unadvanced mark simply means the replacement asks for it again.
    // Unattributed on purpose. The answer belongs to a connection that no longer exists; filing it
    // under the live tally's reasons would credit or blame the replacement for something it never
    // asked, and the replacement will ask again.
    //
    // "Recorded in `framesHandled` and nowhere else" is how an earlier version of this comment put
    // it, and a merge-gate review caught the exception: the outcome carries `admission` through, so
    // a stale `DURABLE` still increments `admitted`. That is the one attribution a stale tail
    // makes, and it is the defensible one — the seam did make the event durable, whoever was
    // listening. Every other stale answer lands in `framesHandled` alone.
    if (!this.#isCurrent(generation)) return { rejected: null, admission };

    if (admission === "RETRY") {
      this.#reconnect(generation);
      return { rejected: "admission-retry-pending", admission };
    }
    // A refusal moves nothing. It is deterministic, so there is nothing to retry and no reason to
    // drop the connection — and it is reachable by anyone who can sign an event, so it must not be
    // allowed to choose where the window sits. See `BuzzMentionAdmission`.
    if (admission === "REFUSED") return { rejected: refusalKey(answer), admission };

    // The second guard, and it is independent of the first on purpose. Refusing to trust a
    // *refusal* covers the stranger; it does nothing about an event this daemon accepted as
    // durable whose `created_at` is nonetheless in the future — an owner with a skewed clock, or
    // an owner key in the wrong hands. Either way a timestamp is a claim made by whoever signed
    // it, and the window is this process's own business, so the claim is clamped to local now
    // before it is allowed to move anything.
    //
    // Clamping down never drops a message: `since` is inclusive, so a mark at or below an event's
    // own timestamp still asks for that event again, and the seam refuses the duplicate. Clamping
    // *up* is what the outer `Math.max` refuses — the mark only ever moves forward.
    const claimed = Math.min(event.created_at, this.#deps.scheduler.nowSeconds());
    this.#since = Math.max(this.#since ?? 0, claimed);
    // Every remaining answer advances the mark — a replay must not be re-requested forever, and an
    // event signed before the role's binding is refused again on every request — and only what they
    // are *called* differs. `DURABLE` is the delivery; `ALREADY_DURABLE` is the boundary event
    // arriving again because `since` is inclusive; `PRECEDES_BINDING` is history from before the
    // binding, whose refusal is terminal. It keeps the connection, like every deterministic answer.
    if (admission === "ALREADY_DURABLE") return { rejected: "admission-already-durable", admission };
    if (admission === "PRECEDES_BINDING") return { rejected: "admission-precedes-binding", admission };
    return { rejected: null, admission };
  }

  /** A verified post of this identity's own, for the role it holds; it moves no window and keeps the connection. */
  #ownPost(event: RelayEvent): BuzzMentionFrameOutcome {
    const roleKey = this.#binding?.roleKey;
    try {
      if (roleKey !== undefined) this.#deps.sink.ownPost?.({ roleKey, event: deepFreeze(event) });
    } catch {
      /* the sink reports its own failures; the turn stays as it was */
    }
    return rejected("own-post");
  }

}

/** The relay connections this daemon holds, by identity. */
export interface BuzzReplyPublisher {
  readonly relayUrl: string | null;
  /** The rooms an identity this daemon holds subscribes to, or `null` for one it does not hold. */
  roomsOf(pubkey: string): readonly string[] | null;
  /** Whether that identity's connection has authenticated, so the relay will take an event on it. */
  ready(pubkey: string): boolean;
}

const NO_REPLY_PUBLISHER: BuzzReplyPublisher = Object.freeze({
  relayUrl: null,
  roomsOf: () => null,
  ready: () => false,
});

/** What a started subscriber offers its caller, and what a disabled one offers instead. */
export interface BuzzMentionSubscriberHandle {
  /**
   * How many identities this daemon was *configured* to subscribe as, fixed at startup.
   *
   * Not a liveness signal, and it used to be documented as one ("how many relay connections this
   * daemon holds open"). It is the configured identity count, captured once; a socket that later
   * dropped, an authentication that never completed, a `REQ` the relay refused, an identity
   * excluded for want of a live binding — none of them move it. Read `counters()` for what this
   * subscriber has actually seen (#841), and `admission()` for which identities are delivering.
   */
  readonly socketCount: number;
  /**
   * Receipt, summed across every identity, with `admission` beside it. `framesHandled === 0` on a
   * subscriber that has been up for a while is the reading that separates "connected and receiving
   * nothing" from "receiving and refusing", which no number here could distinguish before.
   */
  counters(): BuzzMentionCounters;
  /** Which configured identities are delivering, and why each other one is not. */
  admission(): BuzzMentionAdmissionSnapshot;
  /**
   * Judges every configured identity again: an excluded one whose binding is now admissible is
   * connected from its preserved window, and an admitted one whose binding is gone is disconnected
   * with its window kept. The daemon calls this on every committed binding switch (bind, re-claim,
   * session change, revoke). Idempotent, and a no-op once closed.
   */
  reconcile?(identities: readonly BuzzSubscriberIdentityConfig[]): void;
  rejudge(): void;
  /**
   * One liveness step for every admitted identity (#1283): replaces a connection the relay has not
   * answered within `SUBSCRIPTION_LIVENESS_BOUND_SECONDS`, or whose probe found a mention the
   * subscription missed, and otherwise asks the relay a probe it must answer; and offers the incident
   * route every outage notice it still owes. The daemon calls this on its health tick; nothing inside
   * the subscriber schedules it. A no-op once closed.
   */
  checkLiveness(): void;
  /**
   * Whether the configured identity with channel key `actorId` may be woken for delivery to
   * `roleKey` right now, and the room its session answers in: judged afresh against the registry
   * and required admitted here too. Found by the key alone; no other identity's role pin stands in
   * for it. `null` when no configured identity has that key, or the subscriber is closed.
   */
  deliveryEligibility(holder: { readonly actorId: string; readonly roleKey: string }): BuzzMentionDeliveryEligibility | null;
  readonly relayUrl: string | null;
  /** The roles this daemon's admitted identities are pinned to right now, in config order. */
  readonly roleKeys: readonly string[];
  /**
   * Every room named across every configured identity, deduplicated. Empty exactly when
   * `socketCount` is zero. Exposed so a caller with its own notion of "the room this daemon
   * answers in" (`ACP_BUZZ_CHANNEL`) can check it is actually among these rather than assume it —
   * this module reads no environment variable itself, so that check belongs to the caller.
   */
  readonly rooms: readonly string[];
  /**
   * Each **configured** identity's channel identity (the public key its file derives) and the rooms
   * its own `REQ` is scoped to, in config order, whether or not it is admitted right now. `rooms`
   * above is their union, and a union cannot say which identity hears which room: a caller that
   * routes one identity's mentions to a room of its choosing (a canonical CTO's `buzzAddress`) has
   * to find that room in that identity's list.
   *
   * Configured, not admitted: this list is a room restriction for the paths that write a room (the
   * claim, the reattach correction, the startup cross-check), and an identity's restriction holds
   * while it is excluded too. An exclusion that removed it would turn "this identity listens only
   * in A" into "nothing is known", which those paths read as permission.
   */
  readonly identityRooms: readonly BuzzSubscriberIdentityRooms[];
  /** Settles once every frame delivered so far has been handled. For tests; production ignores it. */
  settled(): Promise<void>;
  /** The relay connections of the identities this subscriber holds. */
  readonly replies: BuzzReplyPublisher;

  close(): void;
}

/** One subscribed identity: who it listens as, and the rooms it listens in. */
export interface BuzzSubscriberIdentityRooms {
  /** The identity's public key, the value a session's `buzzActorId` is bound to. Not a secret. */
  readonly actorId: string;
  readonly rooms: readonly string[];
}

/** A holder's delivery eligibility, as the wake's final check reads it. */
export interface BuzzMentionDeliveryEligibility {
  readonly eligible: boolean;
  /** The room the holder's session answers in when eligible; `null` otherwise. */
  readonly room: string | null;
}

/** The disabled outcome, stated rather than implied by a null. */
const NO_ADMISSION: BuzzMentionAdmissionSnapshot = Object.freeze({
  continuity: "NONE",
  configuredIdentities: 0,
  admittedIdentities: 0,
  identities: Object.freeze([]),
});

const DISABLED: BuzzMentionSubscriberHandle = {
  socketCount: 0,
  counters: () => ({ framesHandled: 0, admitted: 0, rejections: {} }),
  admission: () => NO_ADMISSION,
  rejudge: () => {
    /* nothing is configured to judge */
  },
  checkLiveness: () => {
    /* nothing is connected */
  },
  deliveryEligibility: () => null,
  relayUrl: null,
  roleKeys: [],
  rooms: [],
  identityRooms: [],
  replies: NO_REPLY_PUBLISHER,
  settled: () => Promise.resolve(),
  close: () => {
    /* nothing was opened */
  },
};

export interface BuzzMentionSubscriberOptions {
  readonly reportEventRefusal?: BuzzEventRefusalReporter;
  /** The ingress's declared owners; only their messages with no `p` tag may address the room's CTO. */
  readonly ownerAuthors?: readonly string[];
  /** The current CEO's channel identity; its untagged message in a CTO's room reaches that CTO. */
  readonly ceoAuthors?: () => readonly string[];
  readonly config: BuzzSubscriberConfig;
  readonly registry: BuzzMentionRegistry;
  readonly sink: BuzzMentionSink;
  readonly openSocket?: BuzzRelaySocketFactory;
  readonly scheduler?: BuzzSubscriberScheduler;
  /** Defaulted, never absent: an omitted reporter would restore the silence, not opt out of it. */
  readonly reportRoleNotHeld?: BuzzMentionRoleNotHeldReporter;
  /** Defaulted for the same reason: an excluded identity the operator is not told of is a silent one. */
  readonly reportAdmission?: BuzzMentionAdmissionReporter;
  /** Defaulted for the same reason: a stalled subscription is the silence #1283 was. */
  readonly reportStall?: BuzzMentionStallReporter;
  /** Defaulted for the same reason: why the relay refused a probe is recorded nowhere else. */
  readonly reportProbeRefusal?: BuzzMentionProbeRefusalReporter;
  /** Where an outage is routed as an incident, and owed until it is taken (#1283). None when absent. */
  readonly routeStall?: BuzzMentionStallRouter;

}

/**
 * The configuration is all-or-none; binding admission is per identity.
 *
 * Two passes, both complete before the first socket opens. The **configuration** pass refuses the
 * whole start on any error — a key path named twice, one file under two names, a key that cannot be
 * opened safely — because an operator who wrote a wrong file meant something this build cannot do.
 *
 * The **admission** pass judges each identity's binding alone. One that is paused, revoked or
 * unverifiable is excluded with its reason, opens no socket and has none of its mail asked for;
 * every other identity is admitted and opens. That split is the repair: one canonical CTO without a
 * live binding used to refuse the subscriber for all of them, and the others fell back to polling.
 *
 * A partial start is not allowed to read as a whole one. The exclusions are reported as they are
 * decided, and `admission()` — written into health beside the counters — says `PARTIAL` with each
 * excluded identity's reason for as long as any is excluded.
 */
export const startBuzzMentionSubscriber = (
  options: BuzzMentionSubscriberOptions,
): BuzzMentionSubscriberHandle => {
  const reportAdmission = options.reportAdmission ?? nativeAdmissionReporter;
  const prepared: BuzzMentionSubscription[] = [];
  let closed = false;

  /**
   * Whether `roleKey` is pinned to an admitted identity other than `self`. The rule two identities
   * resolving to one role has always had, applied per identity: the one already admitted keeps it,
   * and the later claimant is excluded rather than the whole subscriber refused.
   */
  const roleHeldByAnother = (roleKey: string, self: BuzzMentionSubscription): boolean =>
    prepared.some((other) => other !== self && other.admitted && other.roleKey === roleKey);

  /** Applies one judgement to one identity and reports what changed. */
  const apply = (subscription: BuzzMentionSubscription, judgement: BuzzMentionIdentityJudgement): void => {
    if (judgement.verdict === "ADMITTED" && !roleHeldByAnother(judgement.binding.roleKey, subscription)) {
      if (subscription.admit(judgement.binding)) {
        reportAdmission({
          identity: subscription.ordinal,
          identityPubkey: subscription.pubkey,
          state: "ADMITTED",
          reason: null,
          roleKey: judgement.binding.roleKey,
        });
      }
      return;
    }
    const reason =
      judgement.verdict === "EXCLUDED" ? judgement.reason : BuzzMentionExclusion.ROLE_HELD_BY_ANOTHER_IDENTITY;
    if (subscription.exclude(reason)) {
      reportAdmission({
        identity: subscription.ordinal,
        identityPubkey: subscription.pubkey,
        state: "EXCLUDED",
        reason,
        roleKey: null,
      });
    }
  };

  const deps: SubscriptionDeps = {
    ...(options.reportEventRefusal ? { reportEventRefusal: options.reportEventRefusal } : {}),
    ownerAuthors: new Set(options.ownerAuthors ?? []),
    ceoAuthors: () => {
      try {
        return options.ceoAuthors?.() ?? [];
      } catch {
        return [];
      }
    },
    relayUrl: options.config.relayUrl,
    sink: options.sink,
    registry: options.registry,
    openSocket: options.openSocket ?? nativeRelaySocketFactory,
    scheduler: options.scheduler ?? nativeSubscriberScheduler(),
    reportRoleNotHeld: options.reportRoleNotHeld ?? nativeRoleNotHeldReporter,
    reportStall: options.reportStall ?? nativeStallReporter,
    reportProbeRefusal: options.reportProbeRefusal ?? nativeProbeRefusalReporter,
    routeStall: options.routeStall ?? null,
    rejudge: (subscription) => {
      if (!closed) apply(subscription, subscription.judge());
    },
  };

  const seenPaths = new Set<string>();
  const seenFiles = new Set<string>();
  const seenPubkeys = new Set<string>();
  const rooms = new Set<string>();
  const identityRooms: BuzzSubscriberIdentityRooms[] = [];

  // The configuration pass. An identity that cannot be used (its key unreadable, or the same key as an earlier one's) is
  // skipped and reported once; the others subscribe.
  const kept: BuzzSubscriberIdentityConfig[] = [];
  options.config.identities.forEach((identity, index) => {
    const place = placeOf(identity, index, options.config.identities);
    const what = `identities[${place.index}]`;
    const skip = (reason: string): void => skipIdentity(place.index, place.count, new Error(reason));
    // The path is compared as configured. Two entries naming one path are one identity written
    // twice, and the duplicate would open a second socket asserting the same role — two claimants
    // for one binding, and a race between them for every message.
    if (seenPaths.has(identity.privateKeyFile)) return skip(`${what} names a key file another identity already names`);
    seenPaths.add(identity.privateKeyFile);

    let material: BuzzSubscriberKeyMaterial;
    try {
      material = loadBuzzSubscriberKey(identity, what);
    } catch (err) {
      return skip(err instanceof Error ? err.message : String(err));
    }
    if (seenFiles.has(material.fileIdentity)) return skip(`${what} key file is the same file as another identity's`);
    seenFiles.add(material.fileIdentity);
    if (seenPubkeys.has(material.pubkey)) return skip(`${what} derives a channel identity another identity already derives`);
    seenPubkeys.add(material.pubkey);
    kept.push(identity);

    // Every configured identity, admitted or not: its rooms restrict the paths that write a room.
    for (const room of identity.rooms) rooms.add(room);
    identityRooms.push(Object.freeze({ actorId: material.pubkey, rooms: Object.freeze([...identity.rooms]) }));
    prepared.push(
      new BuzzMentionSubscription(deps, {
        ordinal: what,
        pubkey: material.pubkey,
        secretKey: material.secretKey,
        rooms: identity.rooms,
      }),
    );
  });
  let configured = kept;

  // The admission pass: every judgement read before anything is applied, so the role-uniqueness
  // rule sees one consistent answer per identity rather than one the previous identity moved.
  const judgements = prepared.map((subscription) => subscription.judge());
  const startupRoles = new Set<string>();
  const startupDecisions = judgements.map((judgement): BuzzMentionIdentityJudgement => {
    if (judgement.verdict !== "ADMITTED") return judgement;
    if (startupRoles.has(judgement.binding.roleKey)) {
      return excluded(BuzzMentionExclusion.ROLE_HELD_BY_ANOTHER_IDENTITY);
    }
    startupRoles.add(judgement.binding.roleKey);
    return judgement;
  });
  // Pinned, or marked excluded, with no socket and no timer yet: the sockets open below or not at
  // all, and an exclusion's timer and report wait until the start is known to have succeeded.
  startupDecisions.forEach((decision, index) => {
    const subscription = prepared[index]!;
    if (decision.verdict === "ADMITTED") subscription.pin(decision.binding);
  });

  // All-or-none, and this is the half the preflight cannot cover.
  //
  // The preflight refuses before anything is open, so its failures cost nothing to unwind. A
  // *construction* failure is different: by the time the second socket throws, the first is open
  // and listening, and the throw leaves this function without ever returning a handle. That
  // connection is then unreachable by construction — the caller holds no object, so no later
  // `close()` can reach it and no reconnect path leads back to it. A partial start at least has
  // an owner; this would have none.
  //
  // Every prepared subscription is closed, including the generation whose socket failed: `open`
  // claims a generation before it constructs, so closing it is what stops that number from being
  // treated as live by anything still holding it. `close` on one that never opened is a no-op.
  //
  // The original error is rethrown rather than wrapped. The operator needs the constructor's own
  // failure — a relay refusal, a bad URL, a runtime with no `WebSocket` — and an unwind error in
  // its place would report that cleanup happened while hiding why startup refused at all.
  /** The subscription that holds an identity, for publishing as it (#1036). */
  const holding = (pubkey: string): BuzzMentionSubscription | null =>
    prepared.find((subscription) => subscription.pubkey === pubkey) ?? null;

  try {
    for (const subscription of prepared) subscription.open();
  } catch (err) {
    closed = true;
    for (const subscription of prepared) subscription.close();
    throw err;
  }

  // Only now, with the start certain: each excluded identity is reported once, and its judgement
  // timer starts asking the registry again.
  startupDecisions.forEach((decision, index) => {
    if (decision.verdict === "EXCLUDED") apply(prepared[index]!, decision);
  });

  const admission = (): BuzzMentionAdmissionSnapshot => {
    const identities = prepared.map((subscription) => subscription.admission());
    const admittedIdentities = identities.filter((one) => one.state === "ADMITTED").length;
    return {
      continuity:
        admittedIdentities === identities.length ? "FULL" : admittedIdentities === 0 ? "NONE" : "PARTIAL",
      configuredIdentities: identities.length,
      admittedIdentities,
      identities,
    };
  };

  const liveness = (): BuzzMentionLivenessSnapshot => {
    const identities = prepared.map((subscription) => subscription.liveness());
    return {
      boundSeconds: SUBSCRIPTION_LIVENESS_BOUND_SECONDS,
      staleIdentities: identities.filter((one) => one.state === "STALE").length,
      identities,
    };
  };

  return {
    get socketCount() { return prepared.length; },
    // Summed rather than per-identity: the operator question this answers is "is anything
    // arriving at all", and a per-identity breakdown is a later refinement of an answer that does
    // not exist yet. Admission is the per-identity part, and it rides beside the sums.
    counters: () => {
      const totals = prepared.map((subscription) => subscription.counters());
      const rejections: Record<string, number> = {};
      for (const one of totals) {
        for (const [reason, count] of Object.entries(one.rejections)) {
          rejections[reason] = (rejections[reason] ?? 0) + count;
        }
      }
      return {
        framesHandled: totals.reduce((sum, one) => sum + one.framesHandled, 0),
        admitted: totals.reduce((sum, one) => sum + one.admitted, 0),
        rejections,
        admission: admission(),
        liveness: liveness(),
      };
    },
    admission,
    checkLiveness: () => {
      if (closed) return;
      // Every notice the route still owes, whichever identity, outage or process it is from, is
      // offered again on every step, whatever the connections are doing.
      try {
        deps.routeStall?.retry();
      } catch {
        /* the route reports its own refusals */
      }
      for (const subscription of prepared) subscription.checkLiveness();
    },
    deliveryEligibility: (holder) => {
      const subscription = prepared.find((one) => one.pubkey === holder.actorId);
      // A closed subscriber judges nothing and gates nothing.
      if (subscription === undefined || closed) return null;
      const judged = subscription.judge();
      const eligible =
        subscription.admitted && judged.verdict === "ADMITTED" && judged.binding.roleKey === holder.roleKey;
      return { eligible, room: eligible && judged.verdict === "ADMITTED" ? judged.binding.room : null };
    },
    reconcile: (identities) => {
      if (closed) throw new Error("subscriber closed");
      if (identities.length) parseBuzzSubscriberConfig(JSON.stringify({relayUrl:options.config.relayUrl,identities}));
      // Load every key before touching a live connection; one that cannot be loaded, or repeats another's key, is skipped
      // and reported once. Unchanged subscriptions retain cursors.
      const pubkeys = new Set<string>();
      const loaded = identities.flatMap((identity, index) => {
        const place = placeOf(identity, index, identities);
        try {
          const material = loadBuzzSubscriberKey(identity, `identities[${place.index}]`);
          if (pubkeys.has(material.pubkey)) throw new Error(`identities[${place.index}] derives a channel identity another identity already derives`);
          pubkeys.add(material.pubkey);
          return [{ identity, material, ordinal: `identities[${place.index}]` }];
        } catch (err) {
          skipIdentity(place.index, place.count, err);
          return [];
        }
      });
      const next: BuzzMentionSubscription[] = [];
      for (const {identity,material,ordinal} of loaded) {
        const oldIndex = configured.findIndex(c => c.privateKeyFile === identity.privateKeyFile && c.encoding === identity.encoding && JSON.stringify(c.rooms) === JSON.stringify(identity.rooms));
        const old = oldIndex < 0 ? undefined : prepared[oldIndex];
        if (old && old.pubkey !== material.pubkey) throw new Error("subscriber key changed at an allocated path");
        const subscription = old ?? new BuzzMentionSubscription(deps,{ordinal,pubkey:material.pubkey,secretKey:material.secretKey,rooms:identity.rooms});
        // Every subscription is named by its place in the list read now, a kept one too.
        subscription.ordinal = ordinal;
        next.push(subscription);
      }
      for (const subscription of prepared) if (!next.includes(subscription)) subscription.close();
      const added = next.filter(s => !prepared.includes(s));
      prepared.splice(0,prepared.length,...next); configured = loaded.map(({ identity }) => identity);
      rooms.clear(); identityRooms.splice(0);
      loaded.forEach(({identity,material}) => {identity.rooms.forEach(room => rooms.add(room));identityRooms.push({actorId:material.pubkey,rooms:[...identity.rooms]});});
      for (const subscription of added) {apply(subscription,subscription.judge());subscription.open();}
    },
    rejudge: () => {
      if (closed) return;
      // Every answer read first, as at startup; then the identities that are not admissible are
      // excluded before any is admitted, so a role moving from one identity to another is released
      // by the first before the second asks for it.
      const fresh = prepared.map((subscription) => subscription.judge());
      prepared.forEach((subscription, index) => {
        const judgement = fresh[index]!;
        if (judgement.verdict === "EXCLUDED") apply(subscription, judgement);
      });
      prepared.forEach((subscription, index) => {
        const judgement = fresh[index]!;
        if (judgement.verdict === "ADMITTED") apply(subscription, judgement);
      });
      // A binding switch is how a change of CEO arrives, and the tick how a CEO's key bound later does.
      for (const subscription of prepared) subscription.refreshLiveAuthors();
    },
    relayUrl: options.config.relayUrl,
    get roleKeys(): readonly string[] {
      return prepared.flatMap((subscription) =>
        subscription.admitted && subscription.roleKey !== null ? [subscription.roleKey] : [],
      );
    },
    get rooms() { return [...rooms]; },
    identityRooms,
    settled: async () => {
      for (const subscription of prepared) await subscription.settled();
    },
    replies: {
      relayUrl: options.config.relayUrl,
      roomsOf: (pubkey) => holding(pubkey)?.rooms ?? null,
      ready: (pubkey) => holding(pubkey)?.ready ?? false,
    },
    close: () => {
      closed = true;
      for (const subscription of prepared) subscription.close();
    },
  };
};

/**
 * The whole path, from "is this daemon configured to subscribe" to an open socket.
 *
 * Absent config is the disabled handle rather than a throw, and a present-but-wrong one is a
 * throw rather than a disabled handle. Those are the two halves of the config authority: a
 * deployment that said nothing gets nothing, and a deployment that said something wrong is told.
 */
export const startBuzzMentionSubscriberFromStateDir = (
  stateDir: string,
  options: Omit<BuzzMentionSubscriberOptions, "config">,
  fallbackRelayUrl?: string,
): BuzzMentionSubscriberHandle => {
  const config = readBuzzSubscriberConfig(stateDir);
  if (config === null) return fallbackRelayUrl ? startBuzzMentionSubscriber({...options,config:{relayUrl:fallbackRelayUrl,identities:[]}}) : DISABLED;
  return startBuzzMentionSubscriber({ ...options, config });
};
