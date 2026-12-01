#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { realpathSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";
import { fileURLToPath } from "node:url";

import { BuzzChannelRelay, channelCarryOf, type ChannelCarry, type ChannelNotification } from "../buzz/buzz-channel.ts";
import { CHANNEL_WORKER_ENV, runBuzzChannelFront, type WorkerToFront } from "../buzz/buzz-channel-front.ts";
import { buildChannelMcpServer, emitChannelNotification } from "../buzz/buzz-channel-mcp.ts";
import { answeredSinceReader, backlogReader, ceoRecordReader, inBandPendingReader } from "../buzz/buzz-channel-daemon-reads.ts";
import {
  appendChannelReceipt,
  fileChannelStateStore,
  readBuzzOwnerPubkeys,
  trimChannelReceipts,
} from "../buzz/buzz-channel-files.ts";
import { loadBuzzSubscriberKey, readBuzzSubscriberConfig } from "../buzz/buzz-mention-subscriber.ts";

/**
 * A CTO session's Buzz channel, as the stdio MCP server Claude Code spawns for it.
 *
 * Claude Code starts one per CTO session (`--dangerously-load-development-channels
 * server:acp-buzz-channel`) and this process is bound to exactly one CTO identity and its room: it
 * signs with that CTO's own key file and holds no other. What it declares to Claude Code is the
 * channel capability (`experimental["claude/channel"]`) and one tool, `reply`.
 *
 * It speaks to the daemon only through files beneath the daemon's state directory (receipts it
 * appends, a cursor it keeps), never over a socket the daemon authenticates: it has no credential
 * to the control plane and asks for none. Everything on stderr is a closed vocabulary of
 * conditions; a key, a token or an event body is never written there.
 *
 * The process Claude Code starts is the front (`src/buzz/buzz-channel-front.ts`): it keeps the session's stdio and runs this
 * same entry, with the same arguments, as a worker from the generation `current` names, starting another when a deploy moves
 * it. `runBuzzChannel` is the worker: it serves MCP over its stdio from the start, and runs the relay only while the front
 * says it serves the session (`activate`, until `release`). Run on its own, with no front, it serves at once.
 */

const USAGE =
  "usage: buzz-channel --project-id <id> --key-file <absolute path> --room <room id> [--room <room id>] " +
  "--state-dir <dir> [--relay-url <wss url>] [--key-encoding hex|nsec] [--launch-id <id>] [--history-before <unix seconds>]";

interface Args {
  projectId: string;
  keyFile: string;
  keyEncoding: "hex" | "nsec";
  rooms: string[];
  stateDir: string;
  relayUrl: string | null;
  /** The launch that started this server, written into every receipt so the launcher can tell its own. */
  launchId: string | null;
  /** A fresh conversation's switch time: a message signed before it is shown as history. */
  historyBefore: number | null;
}

export const parseBuzzChannelArgs = (argv: readonly string[]): Args => {
  const out: Args = { projectId: "", keyFile: "", keyEncoding: "hex", rooms: [], stateDir: "", relayUrl: null, launchId: null, historyBefore: null };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${flag ?? "argument"} needs a value`);
    if (flag === "--project-id") out.projectId = value;
    else if (flag === "--key-file") out.keyFile = value;
    else if (flag === "--key-encoding") {
      if (value !== "hex" && value !== "nsec") throw new Error("--key-encoding must be hex or nsec");
      out.keyEncoding = value;
    } else if (flag === "--room") out.rooms.push(value);
    else if (flag === "--state-dir") out.stateDir = value;
    else if (flag === "--relay-url") out.relayUrl = value;
    else if (flag === "--launch-id") {
      if (!/^[A-Za-z0-9][A-Za-z0-9-]{3,63}$/u.test(value)) throw new Error("--launch-id must be 4 to 64 letters, digits or dashes");
      out.launchId = value;
    } else if (flag === "--history-before") {
      if (!/^[0-9]{1,12}$/u.test(value)) throw new Error("--history-before must be unix seconds");
      out.historyBefore = Number(value);
    }
    else throw new Error(`unknown argument ${flag}`);
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(out.projectId)) throw new Error("--project-id is required");
  if (!isAbsolute(out.keyFile) || normalize(out.keyFile) !== out.keyFile) throw new Error("--key-file must be an absolute normalized path");
  if (out.rooms.length === 0) throw new Error("--room is required");
  if (!isAbsolute(out.stateDir)) throw new Error("--state-dir must be an absolute path");
  return out;
};

const log = (line: string): void => {
  process.stderr.write(`buzz-channel: ${line}\n`);
};

/**
 * How long a worker taking a session over waits for its relay to accept the channel before it says it serves: the front then
 * hands it the requests it held, and a reply sent before the relay accepts is refused as "not up". A relay that is down is not
 * the worker's failure, so after this it says it serves anyway and keeps reconnecting, as any channel does.
 */
const ACCEPTED_WAIT_MS = 10_000;

export const runBuzzChannel = async (argv: readonly string[]): Promise<number> => {
  let args: Args;
  try {
    args = parseBuzzChannelArgs(argv);
  } catch (error) {
    log(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }

  let relayUrl: string;
  let secretKey: Uint8Array;
  try {
    const url = args.relayUrl ?? readBuzzSubscriberConfig(args.stateDir)?.relayUrl ?? process.env["ACP_BUZZ_RELAY_URL"];
    if (!url?.startsWith("wss://")) throw new Error("no wss relay url: pass --relay-url or configure the daemon's relay");
    relayUrl = url;
    secretKey = loadBuzzSubscriberKey({ privateKeyFile: args.keyFile, encoding: args.keyEncoding, rooms: args.rooms }, "channel identity").secretKey;
  } catch (error) {
    log((error as Error).message);
    return 3;
  }

  /** The relay, while this worker serves the session; `null` before it is told to and after it has handed the session on. */
  let relay = null as BuzzChannelRelay | null;
  let initialized = false;
  /** Whether this worker still owes the registration receipt: only a session's first worker writes it. */
  let registering = false;
  // Claude Code completing the MCP handshake is the moment it has the server and its channel capability. A CTO with nothing
  // queued emits no message, so this receipt, carrying the launch id, is what lets the launcher tell the channel came up.
  // The in-band reminders start then too, not before: the client is listening now, and they need nothing from the relay.
  const begin = (): void => {
    if (relay === null || !initialized) return;
    relay.startInBandNotices();
    if (!registering) return;
    registering = false;
    try {
      appendChannelReceipt(args.stateDir, args.projectId, { type: "registered", registeredAt: Math.floor(Date.now() / 1000) }, args.launchId ?? undefined);
    } catch {
      log("the registration receipt could not be written");
    }
  };
  const server = buildChannelMcpServer(
    (input) => relay?.reply(input) ?? Promise.resolve({ ok: false, reason: "the channel is changing over to a new version; send the reply again" }),
    () => {
      initialized = true;
      begin();
    },
  );

  /** Serves the session from the saved state and what the worker before this one handed over (`null`: there was none). */
  const activate = (carry: ChannelCarry | null): void => {
    trimChannelReceipts(args.stateDir, args.projectId);
    // Who the CEO is, and whether it may be delivered to now, are read from the daemon's one CEO record when an event is
    // decided, never cached or pinned: a rotation or a re-claim is followed at once. The database is opened for each read and
    // closed again, so this process holds nothing of the daemon's between reads and a deploy finds no holder.
    const ceoRecord = ceoRecordReader(args.stateDir);
    relay = new BuzzChannelRelay({
      relayUrl,
      projectId: args.projectId,
      secretKey,
      rooms: args.rooms,
      ceoRecord,
      ownerPubkeys: readBuzzOwnerPubkeys(args.stateDir),
      store: fileChannelStateStore(args.stateDir, args.projectId),
      // What the daemon's queue still holds for this role: read when the relay accepts the channel and on every poll, each delivered once, oldest first.
      backlog: backlogReader(args.stateDir, args.projectId),
      // In-band instructions never travel as Buzz messages: the channel tells the session one is waiting, and the session pulls it.
      pendingInBand: inBandPendingReader(args.stateDir, args.projectId),
      // This CTO's own replies are asked for back to the oldest message still queued, so one posted by any path completes it.
      answeredSince: answeredSinceReader(args.stateDir, args.projectId),
      ...(args.historyBefore === null ? {} : { historyBefore: args.historyBefore }),
      ...(carry === null ? {} : { carry }),
      onNotification: (n: ChannelNotification) => emitChannelNotification(server, n),
      onReceipt: (receipt) => {
        try {
          appendChannelReceipt(args.stateDir, args.projectId, receipt, args.launchId ?? undefined);
          return true;
        } catch {
          log("a receipt could not be written; the message stays pending in the control plane's queue");
          return false;
        }
      },
      onDiagnostic: log,
    });
    relay.start();
    registering = carry === null;
    begin();
  };

  let done!: (code: number) => void;
  const finished = new Promise<number>((resolve) => {
    done = resolve;
  });
  const serve = (carry: ChannelCarry | null): boolean => {
    try {
      activate(carry);
      return true;
    } catch (error) {
      log((error as Error).message);
      done(3);
      return false;
    }
  };

  const front = process.send === undefined ? null : process;
  // On its own the relay is built before MCP is connected, as it always was: what it refuses ends the process with nothing served.
  if (front === null && !serve(null)) return 3;
  await server.connect(new StdioServerTransport());
  front?.on("message", (message: unknown) => {
    const type = typeof message === "object" && message !== null ? (message as { type?: unknown }).type : undefined;
    const answer = (said: WorkerToFront): void => void front.send?.(said);
    if (type === "activate" && relay === null) {
      if (!serve(channelCarryOf((message as { carry?: unknown }).carry))) return;
      const serving = relay as BuzzChannelRelay | null;
      const deadline = Date.now() + ACCEPTED_WAIT_MS;
      const accepted = (): void => {
        if (serving?.status().subscribed === false && Date.now() < deadline) setTimeout(accepted, 50);
        else answer({ type: "activated" });
      };
      accepted();
    } else if (type === "release") {
      const giving = relay;
      relay = null;
      void (giving === null ? Promise.resolve(null) : giving.handover()).then((carry) => answer({ type: "released", carry }));
    }
  });
  server.onclose = () => done(0);
  process.stdin.once("close", () => done(0));
  front?.once("disconnect", () => done(0));
  const code = await finished;
  relay?.close();
  return code;
};

/**
 * Whether this module is the program that was started.
 *
 * `import.meta.url` is always the realpath Node resolved the module through, but `process.argv[1]` is whatever
 * path the caller passed, and the resident launcher passes `<state>/current/dist/cli/buzz-channel.js` with `current`
 * a link to the generation in use. Comparing the two literally never matches there: the process exits 0 having done
 * nothing, and Claude Code reports the server closed. Both sides are resolved to their realpath, as `agentctl` does;
 * a path that cannot be resolved is "not main", never thrown.
 */
const isMainModule = (): boolean => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
};

/**
 * Exits once everything written to stdout has been handed to the pipe. `process.exit` drops what a pipe has not taken yet, and
 * a front whose worker died owes the client an answer for every request that worker held. A reader that is gone, or stops
 * reading for `EXIT_DRAIN_MS`, does not keep the process.
 */
const EXIT_DRAIN_MS = 10_000;
const exitOnceWritten = (code: number): void => {
  const deadline = Date.now() + EXIT_DRAIN_MS;
  const check = (): void => {
    if (process.stdout.writableLength === 0 || process.stdout.destroyed || Date.now() > deadline) process.exit(code);
    else setTimeout(check, 10);
  };
  check();
};

if (isMainModule()) {
  // The process Claude Code starts is the front; the front starts this same entry, marked, as the worker that runs the channel.
  const run = process.env[CHANNEL_WORKER_ENV] === "1" ? runBuzzChannel : runBuzzChannelFront;
  run(process.argv.slice(2)).then(exitOnceWritten, () => exitOnceWritten(1));
}
