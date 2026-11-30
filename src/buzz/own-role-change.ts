import { decode } from "nostr-tools/nip19";
import { makeAuthEvent } from "nostr-tools/nip42";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";

/** How long one role change may take, from connecting to the relay's answer to the event. */
export const OWN_ROLE_CHANGE_TIMEOUT_MS = 15_000;

/** The relay answered and said no: to the authentication or to the event. Anything else is an unknown outcome. */
export class OwnRoleRefused extends Error {}

/** A Nostr secret key as Buzz takes one, 64 hex characters or an nsec, as its bytes. */
const secretKeyOf = (credential: string): Uint8Array => {
  const text = credential.trim();
  if (/^[a-f0-9]{64}$/i.test(text)) return Buffer.from(text, "hex");
  const decoded = decode(text);
  if (decoded.type !== "nsec") throw new Error("the key is neither hex nor an nsec");
  return decoded.data;
};

interface Socket {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

/**
 * Sets the signer's own role in a room with one kind:9000 signed by its own key: the event
 * `buzz channels add-member --channel <room> --pubkey <own key> --role <role>` is meant to send. The Buzz CLI
 * cannot send it, because it leaves out a `p` tag that names its own signer and the relay refuses a role change
 * without one, so it is published here to the relay the CLI uses: NIP-42 first, then the event. Resolves with the
 * event id once the relay accepts it; rejects with {@link OwnRoleRefused}, in the relay's own words, when it refuses,
 * and with a plain error on a timeout or a closed connection. `credential` is the signer's key, hex or nsec.
 */
export const publishOwnRole = (relayUrl: string, credential: string, room: string, role: string,
  timeoutMs = OWN_ROLE_CHANGE_TIMEOUT_MS): Promise<string> => new Promise((resolve, reject) => {
  let secretKey: Uint8Array;
  try {
    secretKey = secretKeyOf(credential);
  } catch (error) {
    return reject(error instanceof Error ? error : new Error("the key could not be read"));
  }
  const WebSocket = (globalThis as { WebSocket?: new (url: string) => Socket }).WebSocket;
  if (WebSocket === undefined) return reject(new Error("this runtime has no WebSocket"));
  const event = finalizeEvent({
    kind: 9000,
    created_at: Math.floor(Date.now() / 1000),
    tags: [["h", room], ["p", getPublicKey(secretKey)], ["role", role]],
    content: "",
  }, secretKey);
  let settled = false;
  let authId: string | null = null;
  let socket: Socket;
  const settle = (error: Error | null): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try {
      socket.close();
    } catch {
      /* already closed */
    }
    if (error === null) resolve(event.id);
    else reject(error);
  };
  const timer = setTimeout(() => settle(new Error("the relay did not answer in time")), timeoutMs);
  try {
    socket = new WebSocket(relayUrl);
  } catch (error) {
    clearTimeout(timer);
    return reject(error instanceof Error ? error : new Error("the relay could not be reached"));
  }
  socket.addEventListener("message", ({ data }) => {
    let frame: unknown;
    try {
      frame = JSON.parse(String(data));
    } catch {
      return settle(new Error("the relay sent a frame that is not JSON"));
    }
    if (!Array.isArray(frame)) return;
    if (frame[0] === "AUTH" && typeof frame[1] === "string" && authId === null) {
      const auth = finalizeEvent(makeAuthEvent(relayUrl, frame[1]), secretKey);
      authId = auth.id;
      socket.send(JSON.stringify(["AUTH", auth]));
    } else if (frame[0] === "OK" && authId !== null && frame[1] === authId) {
      if (frame[2] !== true) return settle(new OwnRoleRefused(`the relay refused authentication: ${String(frame[3])}`));
      socket.send(JSON.stringify(["EVENT", event]));
    } else if (frame[0] === "OK" && frame[1] === event.id) {
      settle(frame[2] === true ? null : new OwnRoleRefused(`the relay refused the role change: ${String(frame[3])}`));
    }
  });
  socket.addEventListener("error", () => settle(new Error("the relay connection failed")));
  socket.addEventListener("close", () => settle(new Error("the relay closed the connection")));
});
