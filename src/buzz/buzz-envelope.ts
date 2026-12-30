import type { OutboxMessage } from "../outbox/outbox.ts";

/** What of a message its Buzz post carries. */
export type EnvelopedMessage = Pick<OutboxMessage,
  "roleKey" | "bindingGeneration" | "targetSessionId" | "runId" | "messageId" | "payloadDigest" | "expiresAt" | "kind" | "payload">;

/**
 * The body of a message's Buzz post. The wire form carries the fence explicitly, so a receiving session can reject a
 * message that does not match the generation it believes it holds. A caller that must fit a post in Buzz's limit measures
 * this, the whole of it.
 */
export const renderEnvelope = (message: EnvelopedMessage, line: string | null = null): string =>
  [
    ...(line === null ? [] : [`${line}\n`]),
    `<acp-envelope roleKey="${message.roleKey}" bindingGeneration="${message.bindingGeneration}"`,
    ` targetSessionId="${message.targetSessionId}" runId="${message.runId ?? ""}"`,
    ` messageId="${message.messageId}"`,
    ` payloadDigest="${message.payloadDigest}" expiresAt="${message.expiresAt}">`,
    `\n${message.kind}\n`,
    JSON.stringify(message.payload, null, 2),
    "\n</acp-envelope>",
  ].join("");
