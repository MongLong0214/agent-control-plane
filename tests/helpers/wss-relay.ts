import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";

import type { BuzzRelaySocketFactory } from "../../src/buzz/buzz-mention-subscriber.ts";

/**
 * A relay the daemon's own subscriber reaches over a real `wss://localhost` connection, as it reaches the live one:
 * a TLS WebSocket server whose every connection is handed to a relay emulation written as a socket factory (such as
 * `storingRelay` in `buzz-mention-relay.ts`). The certificate is self-signed and made with `openssl`; a daemon trusts
 * it through NODE_EXTRA_CA_CERTS=`cert`.
 */
export interface WssRelay {
  url: string;
  /** The certificate a client is to trust. */
  cert: string;
  close(): Promise<void>;
}

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const frame = (opcode: number, payload: Buffer): Buffer => {
  const head = payload.length < 126 ? Buffer.from([0x80 | opcode, payload.length])
    : payload.length < 65_536 ? Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff])
      : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(payload.length)); return b; })()]);
  return Buffer.concat([head, payload]);
};

/** Serves `relay` on a free port of localhost until closed. */
export const startWssRelay = async (dir: string, relay: BuzzRelaySocketFactory): Promise<WssRelay> => {
  const key = join(dir, "relay.key.pem");
  const cert = join(dir, "relay.cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
  const sockets = new Set<Socket>();
  const server: Server = createServer({ key: readFileSync(key), cert: readFileSync(cert) });
  server.on("upgrade", (request, socket: Socket) => {
    sockets.add(socket);
    const accept = createHash("sha1").update(`${String(request.headers["sec-websocket-key"])}${GUID}`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let open = true;
    const end = (): void => {
      if (!open) return;
      open = false;
      peer.close();
      socket.destroy();
    };
    const peer = relay(`wss://localhost${request.url ?? "/"}`, {
      onOpen: () => undefined,
      onFrame: (raw) => {
        if (open) socket.write(frame(0x1, Buffer.from(raw, "utf8")));
      },
      onClose: end,
    });
    let buffered = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        if (buffered.length < 2) return;
        const opcode = buffered[0]! & 0x0f;
        let length = buffered[1]! & 0x7f;
        let at = 2;
        if (length === 126) {
          if (buffered.length < 4) return;
          length = buffered.readUInt16BE(2);
          at = 4;
        } else if (length === 127) {
          if (buffered.length < 10) return;
          length = Number(buffered.readBigUInt64BE(2));
          at = 10;
        }
        const masked = (buffered[1]! & 0x80) !== 0;
        if (buffered.length < at + (masked ? 4 : 0) + length) return;
        const mask = masked ? buffered.subarray(at, at + 4) : null;
        at += masked ? 4 : 0;
        const payload = Buffer.from(buffered.subarray(at, at + length));
        if (mask) for (let i = 0; i < payload.length; i += 1) payload[i]! ^= mask[i % 4]!;
        buffered = buffered.subarray(at + length);
        if (opcode === 0x1) peer.send(payload.toString("utf8"));
        else if (opcode === 0x9) socket.write(frame(0xa, payload));
        else if (opcode === 0x8) end();
      }
    });
    socket.on("close", end);
    socket.on("error", end);
  });
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `wss://localhost:${port}/`,
    cert,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};
