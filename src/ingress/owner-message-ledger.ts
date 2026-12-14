import type { ControlPlane } from "../app/control-plane.ts";
import { channelQueueMessages, type ChannelQueueDeps } from "../buzz/buzz-channel-queue.ts";

/**
 * The durable queue's side of a CTO's Buzz channel (`src/buzz/buzz-channel-queue.ts`): a message the channel
 * wrote into the session is marked delivered (`PENDING -> SENT`), and one the CTO answered is settled
 * (`SENT -> ACKED`, with its ingress turn), both for the exact holder the row is addressed to. An in-band
 * row the channel showed is settled as `role_dispatch_pending` settles it.
 */
export const channelQueueDepsFor = (cp: ControlPlane): ChannelQueueDeps => ({
  messages: channelQueueMessages(cp.db, (sessionId) => cp.sessions.get(sessionId)?.incarnation ?? null),
  boundActor: (holder) => cp.sessions.get(holder.targetSessionId)?.buzzActorId ?? null,
  deliver: (message) => cp.outbox.deliverForHolder(message.messageId, message.holder),
  complete: (message, settlement) => cp.outbox.completeForHolder(message.messageId, message.holder, settlement),
  settleInBand: (messageId) => cp.outbox.settleShownInBand(messageId),
});
