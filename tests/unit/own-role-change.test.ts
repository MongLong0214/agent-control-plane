import { afterEach, expect, it } from "vitest";
import { nsecEncode } from "nostr-tools/nip19";
import { getPublicKey, verifyEvent } from "nostr-tools/pure";

import { OwnRoleRefused, publishOwnRole } from "../../src/buzz/own-role-change.ts";
import type { BuzzMentionEvent } from "../../src/buzz/buzz-mention-subscriber.ts";
import { startLocalWebSocketRelay, type LocalWebSocketRelay } from "../helpers/local-websocket-relay.ts";

const key = "3".repeat(64);
const pubkey = getPublicKey(Buffer.from(key, "hex"));
const room = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
let relay: LocalWebSocketRelay | null = null;
afterEach(async () => { await relay?.close(); relay = null; });

it.each(["hex", "nsec"] as const)("publishes the signer's own role change, signed by its %s key, with the p tag naming itself, after NIP-42", async encoding => {
  relay = await startLocalWebSocketRelay();
  const received: { event: BuzzMentionEvent; authenticatedAs: string | null }[] = [];
  relay.onEvent = (event, connection) => { received.push({ event, authenticatedAs: connection.authenticatedAs }); return { ok: true, message: "" }; };
  const credential = encoding === "hex" ? key : nsecEncode(Buffer.from(key, "hex"));
  const id = await publishOwnRole(relay.url, credential, room, "member");
  expect(received).toHaveLength(1);
  const [{ event, authenticatedAs }] = received as [typeof received[number]];
  expect(event).toMatchObject({ id, pubkey, kind: 9000, tags: [["h", room], ["p", pubkey], ["role", "member"]] });
  expect(verifyEvent({ ...event, tags: event.tags.map(tag => [...tag]) })).toBe(true);
  expect(authenticatedAs).toBe(pubkey);
});

it("rejects with the relay's own words when it refuses the event, and with a plain error when nothing answers", async () => {
  relay = await startLocalWebSocketRelay();
  relay.onEvent = () => ({ ok: false, message: "restricted: not a channel member" });
  const refused = await publishOwnRole(relay.url, key, room, "member").catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(OwnRoleRefused);
  expect(String(refused)).toContain("restricted: not a channel member");
  relay.onEvent = null;
  const silent = await publishOwnRole(relay.url, key, room, "member", 300).catch((error: unknown) => error);
  expect(silent).toBeInstanceOf(Error);
  expect(silent).not.toBeInstanceOf(OwnRoleRefused);
});
