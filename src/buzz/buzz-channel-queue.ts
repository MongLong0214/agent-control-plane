import { existsSync, mkdirSync, readdirSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";

import type { Decision } from "../core/errors.ts";
import { buzzMessageEventId, ownerMessagePointerOf } from "../ingress/buzz-message.ts";
import type { TurnSettlement } from "../ingress/ingress-guard.ts";
import { outboxDeliveryReadback, type HolderIdentity, type OutboxMessage } from "../outbox/outbox.ts";
import type { ChannelReceipt } from "./buzz-channel.ts";
import { REPLY_KIND_TAG, alsoAnsweredOf, answeredEventOf, isChannelReceipt, replyParentOf } from "./buzz-channel.ts";
import { BUZZ_CHANNEL_RECEIPT_SUFFIX, channelDir, readChannelReceipts, receiptVerifies } from "./buzz-channel-files.ts";

/**
 * The daemon's half of a CTO's Buzz channel: what the durable queue does with a channel's receipts.
 *
 * The queue stays the record, and the channel is the only way an owner or peer message reaches its CTO;
 * the message moves when the channel says what happened to it:
 *
 *   - `emitted`: the channel wrote the row into the session. An owner or peer message moves `PENDING -> SENT`
 *     for the exact holder it is addressed to (`Outbox.deliverForHolder`); an in-band row is settled as
 *     `role_dispatch_pending` settles what it hands over (`Outbox.settleShownInBand`). A channel before #1441
 *     names a Buzz message by its event and room instead of its row, and that is still applied.
 *   - `replied`: the CTO's reply was posted, by the reply tool or seen on the relay whatever sent it.
 *     It completes exactly one message: the one whose event the reply answers by its NIP-10 `reply`
 *     marker, when the reply is a signed kind-9 by the identity this session is bound to as its Buzz
 *     actor, in the room the message came from. A reply is settled per message it completed, never as
 *     a whole receipt, so a message admitted after its reply was read is still completed. Each earlier message
 *     the reply names in an `acp-also-answers` tag is completed too, by the same checks, its turn settled as
 *     answered by that reply (#1605); a message the reply does not name is never completed by it.
 *   - `acknowledged`: the CTO marked one message as needing no answer. It is completed by the same checks as a
 *     reply (its proof signed by the bound actor, in the message's room), its turn settled as acknowledged.
 *   An `acp-also-answers` or acknowledged message is completed only once it reached this CTO: its row already SENT,
 *   or an `emitted` receipt for it in the file. Until then it is left PENDING and looked at again on a later pass.
 *
 * A receipt is a claim by a file anyone running as this user can append to, so none of it is trusted
 * for what it says about itself: the message is found from the daemon's own rows, the reply's
 * signature and tags are checked here, and a receipt that matches no pending message changes nothing.
 * Nothing is lost by ignoring one: the message stays `PENDING` and the doctor names it.
 */

/** What the row says about delivery, as the shared interpretation reads it: never a status on its own. */
export type ChannelQueueDelivery = ReturnType<typeof outboxDeliveryReadback>;

export interface ChannelQueueMessage {
  readonly messageId: string;
  /** The row's status and failure class through `outboxDeliveryReadback`, the one projection every reader uses. */
  readonly delivery: ChannelQueueDelivery;
  readonly holder: HolderIdentity;
  readonly eventId: string;
  /** The Buzz room the event was written in; `null` when the stored envelope cannot say. */
  readonly room: string | null;
}

export interface ChannelQueueDeps {
  /** The role's pending or handed-over Buzz messages, as the daemon's own rows describe them. */
  messages(roleKey: string): readonly ChannelQueueMessage[];
  /** The Buzz identity this holder's session is bound to, or `null`. */
  boundActor(holder: HolderIdentity): string | null;
  /** Marks exactly this message delivered to its holder (`PENDING -> SENT`). */
  deliver(message: ChannelQueueMessage): Decision<unknown>;
  /** Completes exactly this message (`SENT -> ACKED`) with its turn; `settlement` names why when no reply of its own answered it. */
  complete(message: ChannelQueueMessage, settlement?: TurnSettlement): Decision<void>;
  /** Settles an in-band row the channel showed its holder: `true` when it moved, `false` when nothing was left to move. */
  settleInBand(messageId: string): Decision<boolean>;
}

export interface ChannelApplyResult {
  delivered: string[];
  completed: string[];
  ignored: number;
  /** Receipts that did not have a receipt's shape, or whose handling threw: skipped, the rest still applied. */
  invalid: number;
}

/** A receipt's identity: the same receipt read again from the file is the same key. */
const receiptKey = (receipt: ChannelReceipt): string =>
  receipt.type === "registered" ? `registered|${receipt.registeredAt}`
    : receipt.type === "replied" ? `replied|${receipt.room}|${receipt.event.id}`
      : receipt.type === "acknowledged" ? `acknowledged|${receipt.room}|${receipt.eventId}|${receipt.event.pubkey}`
      : "messageId" in receipt ? `emitted|${receipt.messageId}` : `emitted|${receipt.room}|${receipt.eventId}`;

/** A reply is settled for the one message it completed: its key, then the message id after this separator. */
const ROW = "\u0000";

/**
 * Applies `receipts` to the role's queue, reading the queue once for the whole batch and finding each
 * receipt's message by its event id, so a role with a long queue and a long receipts file costs one
 * read and one pass, not one read per receipt.
 *
 * `settled` holds the receipts a previous pass already carried out (a delivery that happened, a
 * completion that happened); they are skipped, and the ones this pass carries out are added. The queue's
 * own rows stay the durable record of what was applied: a restarted daemon starts with no `settled`, reads
 * the queue once, and finds each receipt's effect already there, so nothing is delivered twice.
 */
export const applyChannelReceipts = (
  deps: ChannelQueueDeps,
  roleKey: string,
  receipts: readonly unknown[],
  settled: Set<string> = new Set(),
): ChannelApplyResult => {
  const result: ChannelApplyResult = { delivered: [], completed: [], ignored: 0, invalid: 0 };
  let queue: Map<string, ChannelQueueMessage> | null = null;
  const queued = (): Map<string, ChannelQueueMessage> => {
    if (queue === null) {
      const index = new Map<string, ChannelQueueMessage>();
      // The first row for an event is the one a receipt moves, as it was when each receipt searched the list in order.
      for (const message of deps.messages(roleKey)) if (!index.has(message.eventId)) index.set(message.eventId, message);
      queue = index;
    }
    return queue;
  };
  // What an `emitted` receipt in this batch says the channel showed: rows by message id, and a pre-#1441 one by room and event.
  let shown: Set<string> | null = null;
  const shownHere = (message: ChannelQueueMessage): boolean => {
    if (shown === null) {
      shown = new Set(receipts.flatMap((receipt) => !isChannelReceipt(receipt) || receipt.type !== "emitted" ? []
        : "messageId" in receipt ? [receipt.messageId] : [`${receipt.room}${ROW}${receipt.eventId}`]));
    }
    return shown.has(message.messageId) || shown.has(`${message.room}${ROW}${message.eventId}`);
  };
  for (const receipt of receipts) {
    // One receipt that is not a receipt, or that the queue cannot make sense of, never stops the others.
    if (!isChannelReceipt(receipt)) {
      result.invalid += 1;
      continue;
    }
    // A `registered` receipt proves a launch to its launcher and moves no message.
    if (receipt.type === "registered") continue;
    const key = receiptKey(receipt);
    try {
      if (receipt.type === "replied" || receipt.type === "acknowledged") {
        // The message a reply answers closes with its own turn; each one it or an acknowledgement names closes as that says.
        const named: [string | null, TurnSettlement | undefined][] = receipt.type === "acknowledged"
          ? [[receipt.eventId, { kind: "ACKNOWLEDGED", ackEventId: receipt.event.id }]]
          : [[answeredEventOf(receipt.event), undefined],
              ...alsoAnsweredOf(receipt.event).map((id): [string, TurnSettlement] => [id, { kind: "ANSWERED_BY_REPLY", replyEventId: receipt.event.id }])];
        for (const [eventId, settlement] of named) {
          const target = eventId === null ? undefined : queued().get(eventId);
          if (target === undefined) result.ignored += 1;
          // A message closed by naming it rather than by answering it must have reached this CTO first, by the daemon's
          // own record (its row already SENT) or by the channel's `emitted` receipt for it; until then it waits.
          else if (settlement !== undefined && !target.delivery.delivered && !shownHere(target)) result.ignored += 1;
          else if (!settled.has(`${key}${ROW}${target.messageId}`) && applyReply(deps, receipt, target, result, queued(), settlement)) {
            settled.add(`${key}${ROW}${target.messageId}`);
          }
        }
        continue;
      }
      if (settled.has(key)) continue;
      if ("messageId" in receipt ? applyShown(deps, receipt.messageId, result, queued()) : applyOne(deps, receipt, result, queued())) settled.add(key);
    } catch {
      result.invalid += 1;
    }
  }
  return result;
};

/**
 * Whether an `emitted{messageId}` receipt needs nothing more: an owner or peer message is delivered as `applyOne` delivers
 * it, and any other row is the in-band one the daemon settles. An in-band row is tried once per watcher, whatever the
 * outcome: a refusal is recorded where it is made, and asking again would only record it again.
 */
const applyShown = (deps: ChannelQueueDeps, messageId: string, result: ChannelApplyResult, queue: Map<string, ChannelQueueMessage>): boolean => {
  const message = [...queue.values()].find((queued) => queued.messageId === messageId);
  if (message !== undefined) return settleOne(deps, message, false, result, queue);
  const settled = deps.settleInBand(messageId);
  if (settled.allowed && settled.value) result.delivered.push(messageId);
  else result.ignored += 1;
  return true;
};

/** Whether a pre-#1441 `emitted{eventId,room}` receipt's effect is now in the queue, so a later pass has nothing left to do for it. */
const applyOne = (
  deps: ChannelQueueDeps,
  receipt: Extract<ChannelReceipt, { type: "emitted"; eventId: string }>,
  result: ChannelApplyResult,
  queue: Map<string, ChannelQueueMessage>,
): boolean => {
  const message = queue.get(receipt.eventId);
  if (message === undefined || message.room === null || message.room !== receipt.room) {
    result.ignored += 1;
    return false;
  }
  return settleOne(deps, message, false, result, queue);
};

/**
 * Whether a CTO's posted reply completed `message`, the one whose event its `reply` marker names (or, on a top-level post
 * that continues a full thread, its `acp-continues` tag, or one of its `acp-also-answers` tags), or an acknowledgement
 * completed the one it names: signed by the holder's bound Buzz actor, in the message's room. Naming the event's id is the
 * proof it answered or acknowledged that message.
 */
const applyReply = (
  deps: ChannelQueueDeps,
  receipt: Extract<ChannelReceipt, { type: "replied" | "acknowledged" }>,
  message: ChannelQueueMessage,
  result: ChannelApplyResult,
  queue: Map<string, ChannelQueueMessage>,
  settlement?: TurnSettlement,
): boolean => {
  if (
    message.room === null ||
    message.room !== receipt.room ||
    receipt.event.pubkey !== deps.boundActor(message.holder) ||
    // The rest is the check the receipt writer applies too, so a stored copy it counts as written is one accepted here.
    !receiptVerifies(receipt)
  ) {
    result.ignored += 1;
    return false;
  }
  return settleOne(deps, message, true, result, queue, settlement);
};

/** Delivers `message` when it has not been, then completes it when asked to. A message whose outcome is unknown, or held from automatic resend, is not this module's to move. */
const settleOne = (
  deps: ChannelQueueDeps,
  message: ChannelQueueMessage,
  complete: boolean,
  result: ChannelApplyResult,
  queue: Map<string, ChannelQueueMessage>,
  settlement?: TurnSettlement,
): boolean => {
  let current = message;
  if (current.delivery.automaticResendHeld) {
    result.ignored += 1;
    return false;
  }
  if (!current.delivery.delivered) {
    if (!deps.deliver(current).allowed) {
      result.ignored += 1;
      return false;
    }
    result.delivered.push(current.messageId);
    // The row is SENT now, with no failure class: read the same way it will be next time.
    current = { ...current, delivery: outboxDeliveryReadback({ status: "SENT", failureClass: null }) };
    queue.set(current.eventId, current);
  }
  if (!complete) return true;
  if (current.delivery.delivered && !current.delivery.completed) {
    if (!deps.complete(current, settlement).allowed) {
      result.ignored += 1;
      return false;
    }
    result.completed.push(current.messageId);
    // A completed row is no longer a pending or handed-over message: the next read would not list it.
    queue.delete(current.eventId);
  }
  return true;
};

/**
 * A post the CTO signed itself, seen on its relay connection whatever sent it: the buzz CLI, or a reply after the channel
 * forgot the event (#1608). Its NIP-10 `reply` marker alone names the message it answers; that message's turn closes as
 * answered by this post, by a reply receipt's checks (signed by the holder's bound actor, in the message's room), and
 * only once the message reached the CTO (its row SENT). A lone `root` marker or a reply to another message closes nothing,
 * and neither does a post of the reply tool (`acp-kind`), whose own receipt closes what it answers.
 */
export const applyDirectReply = (
  deps: ChannelQueueDeps,
  roleKey: string,
  event: { readonly id: string; readonly pubkey: string; readonly tags: readonly (readonly string[])[] },
): boolean => {
  const parent = replyParentOf(event);
  const rooms = event.tags.filter((tag) => tag[0] === "h");
  if (parent === null || rooms.length !== 1 || event.tags.some((tag) => tag[0] === REPLY_KIND_TAG)) return false;
  const message = deps.messages(roleKey).find((queued) => queued.eventId === parent);
  if (message === undefined || message.room !== rooms[0]![1] || !message.delivery.delivered || event.pubkey !== deps.boundActor(message.holder)) {
    return false;
  }
  return deps.complete(message, { kind: "ANSWERED_BY_REPLY", replyEventId: event.id }).allowed;
};

/** Every receipt file beneath the daemon's state directory: its project, its well-formed receipts, and the numbers of the lines skipped. */
export const readAllChannelReceipts = (stateDir: string): { projectId: string; receipts: ChannelReceipt[]; skipped: number[] }[] => {
  const dir = channelDir(stateDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(BUZZ_CHANNEL_RECEIPT_SUFFIX))
    .map((name) => ({ projectId: name.slice(0, -BUZZ_CHANNEL_RECEIPT_SUFFIX.length), ...readChannelReceipts(join(dir, name)) }));
};

/** The message-resolving half of `ChannelQueueDeps`, over the daemon's database. */
export interface ChannelQueueDatabase {
  all<T>(sql: string, params?: readonly unknown[]): T[];
  get<T>(sql: string, params?: readonly unknown[]): T | undefined;
}

/** The room an admitted message came from is fixed when it is admitted, so it is read from the database once. */
const ROOM_CACHE_LIMIT = 10_000;

export const channelQueueMessages = (db: ChannelQueueDatabase, incarnationOf: (sessionId: string) => string | null) => {
  const rooms = new Map<string, string | null>();
  return (roleKey: string): ChannelQueueMessage[] =>
    db
      .all<{ message_id: string; status: "PENDING" | "SENT"; failure_class: OutboxMessage["failureClass"]; role_key: string; binding_generation: number; target_session_id: string; payload_json: string }>(
        `SELECT message_id, status, failure_class, role_key, binding_generation, target_session_id, payload_json FROM outbox
          WHERE role_key = ? AND kind IN ('OWNER_MESSAGE','PEER_MESSAGE') AND status IN ('PENDING','SENT')
          ORDER BY created_at, rowid`,
        [roleKey],
      )
      .flatMap((row): ChannelQueueMessage[] => {
        let pointer: ReturnType<typeof ownerMessagePointerOf> = null;
        try {
          pointer = ownerMessagePointerOf(JSON.parse(row.payload_json) as unknown);
        } catch {
          return [];
        }
        const incarnation = incarnationOf(row.target_session_id);
        if (pointer === null || incarnation === null) return [];
        const roomKey = `${pointer.sourceChannel}\u0000${pointer.sourceNonce}`;
        let room: string | null = null;
        if (rooms.has(roomKey)) room = rooms.get(roomKey) ?? null;
        else {
          const source = db.get<{ payload_json: string | null }>(
            "SELECT payload_json FROM inbound_messages WHERE channel = ? AND nonce = ?",
            [pointer.sourceChannel, pointer.sourceNonce],
          );
          try {
            const envelope = source?.payload_json ? (JSON.parse(source.payload_json) as { conversation?: unknown }) : null;
            room = typeof envelope?.conversation === "string" ? envelope.conversation : null;
          } catch {
            room = null;
          }
          // A row that is not there yet is asked for again; one that is there does not change.
          if (source != null) {
            if (rooms.size >= ROOM_CACHE_LIMIT) rooms.clear();
            rooms.set(roomKey, room);
          }
        }
        return [{
          messageId: row.message_id,
          delivery: outboxDeliveryReadback({ status: row.status, failureClass: row.failure_class ?? null }),
          holder: {
            roleKey: row.role_key,
            bindingGeneration: row.binding_generation,
            targetSessionId: row.target_session_id,
            sessionIncarnation: incarnation,
          },
          eventId: buzzMessageEventId(pointer.sourceNonce),
          room,
        }];
      });
};

export interface ChannelReceiptWatcher {
  /** Applies every receipt on disk now; safe to call at any time and as often as wanted. */
  apply(): ChannelApplyResult[];
  /**
   * Asks for a pass: now when none has run lately, otherwise once more shortly, however many ask in between.
   * What a burst of admissions calls, so a replay of missed mentions is one pass and not one per mention.
   */
  request(): void;
  close(): void;
}

/** The least time between two passes asked for with `request`. */
export const CHANNEL_RECEIPT_PASS_GAP_MS = 100;

/**
 * Applies receipts when a receipt file changes, once at start, and whenever the caller says a new
 * message was admitted (a receipt can arrive before the daemon has admitted the event it names).
 * Event-driven: a directory watch, not a poll.
 *
 * A receipt a pass carried out is remembered for the life of the watcher and not applied again; the
 * receipts still waiting for their message are looked at again each pass, against one read of the queue.
 */
export const watchChannelReceipts = (
  stateDir: string,
  roleKeyOf: (projectId: string) => string,
  deps: ChannelQueueDeps,
  onError: (error: unknown) => void = () => undefined,
  /** Told once per skipped line, never once per replay of the file. */
  onSkipped: (projectId: string, line: number) => void = () => undefined,
): ChannelReceiptWatcher => {
  const dir = channelDir(stateDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let busy = false;
  let closed = false;
  let lastPassAt = Number.NEGATIVE_INFINITY;
  let timer: NodeJS.Timeout | null = null;
  const reported = new Set<string>();
  const settledByProject = new Map<string, Set<string>>();
  const apply = (): ChannelApplyResult[] => {
    if (busy) return [];
    busy = true;
    lastPassAt = Date.now();
    try {
      return readAllChannelReceipts(stateDir).map(({ projectId, receipts, skipped }) => {
        for (const line of skipped) {
          if (reported.has(`${projectId}:${line}`)) continue;
          reported.add(`${projectId}:${line}`);
          onSkipped(projectId, line);
        }
        const settled = settledByProject.get(projectId) ?? new Set<string>();
        const result = applyChannelReceipts(deps, roleKeyOf(projectId), receipts, settled);
        // Only receipts still in the file are remembered, so a trimmed file does not leave its old keys behind.
        const present = new Set(receipts.map(receiptKey));
        for (const key of settled) if (!present.has(key.split(ROW)[0]!)) settled.delete(key);
        settledByProject.set(projectId, settled);
        return result;
      });
    } catch (error) {
      onError(error);
      return [];
    } finally {
      busy = false;
    }
  };
  const request = (): void => {
    if (closed || timer !== null) return;
    const wait = lastPassAt + CHANNEL_RECEIPT_PASS_GAP_MS - Date.now();
    if (wait <= 0) {
      apply();
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      if (!closed) apply();
    }, wait);
    timer.unref();
  };
  let watcher: FSWatcher | null = null;
  try {
    // The inbox the daemon rings and the channel's own state are not receipts.
    watcher = watch(dir, { persistent: false }, (_event, name) => {
      if (name === null || name.endsWith(BUZZ_CHANNEL_RECEIPT_SUFFIX)) request();
    });
    watcher.on("error", onError);
  } catch (error) {
    onError(error);
  }
  apply();
  return {
    apply,
    request,
    close: () => {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      watcher?.close();
    },
  };
};
