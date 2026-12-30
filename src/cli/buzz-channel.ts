#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

import { BuzzChannelRelay, channelCarryOf, type ChannelCarry, type ChannelNotification, type ChannelStateStore } from "../buzz/buzz-channel.ts";
import { CHANNEL_WORKER_ENV, runBuzzChannelFront, type WorkerToFront } from "../buzz/buzz-channel-front.ts";
import { buildChannelMcpServer, emitChannelNotification } from "../buzz/buzz-channel-mcp.ts";
import { redeliveryReader, windowReader } from "../buzz/buzz-channel-daemon-reads.ts";
import { appendChannelReceipt, channelDir, emittedIds, fileChannelStateStore, trimChannelReceipts, watchChannelInbox } from "../buzz/buzz-channel-files.ts";
import { loadBuzzSubscriberKey, readBuzzSubscriberConfig } from "../buzz/buzz-mention-subscriber.ts";
import { sessionTranscriptCounter, transcriptFolderOf } from "../buzz/session-transcript.ts";

/**
 * A CTO session's Buzz channel, as the stdio MCP server Claude Code spawns for it.
 *
 * Claude Code starts one per CTO session (`--dangerously-load-development-channels
 * server:acp-buzz-channel`) and this process is bound to exactly one CTO identity and its room: it
 * signs with that CTO's own key file and holds no other. What it declares to Claude Code is the
 * channel capability (`experimental["claude/channel"]`) and one tool, `reply`.
 *
 * It speaks to the daemon only through files beneath the daemon's state directory (receipts it
 * appends, the inbox the daemon rings, the events it keeps) and a read-only look at the daemon's
 * database, never over a socket the daemon authenticates: it has no credential to the control plane
 * and asks for none. Everything on stderr is a closed vocabulary of
 * conditions; a key, a token or an event body is never written there.
 *
 * The process Claude Code starts is the front (`src/buzz/buzz-channel-front.ts`): it keeps the session's stdio and runs this
 * same entry, with the same arguments, as a worker from the generation `current` names, starting another when a deploy moves
 * it. `runBuzzChannel` is the worker: it serves MCP over its stdio from the start, and shows rows and replies only while the
 * front says it serves the session (`activate`, until `release`). Run on its own, with no front, it serves at once.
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

/**
 * The channel state store with its attempt records. The shared loader keeps only `events`, which is what lets an older
 * generation load a file holding attempts; they are read here from the same file. Saving writes the whole state, attempts included.
 */
export const withAttempts = (store: ChannelStateStore, path: string): ChannelStateStore => ({
  load: () => {
    const state = store.load();
    if (state === null) return null;
    let attempts: string[] = [];
    try {
      const raw = (JSON.parse(readFileSync(path, "utf8")) as { attempts?: unknown }).attempts;
      if (Array.isArray(raw)) attempts = raw.filter((id): id is string => typeof id === "string");
    } catch {
      /* no attempts readable: none */
    }
    return attempts.length === 0 ? state : { ...state, attempts };
  },
  save: (state) => store.save(state),
});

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

  // A row counts as delivered only once the conversation's transcript shows it: Claude Code drops a notification that comes
  // before its channel handler is registered. Made once per process, so files of the folder are read from their size now.
  const sessionId = process.env["CLAUDE_CODE_SESSION_ID"];
  const transcriptCount = sessionId
    ? sessionTranscriptCounter(
        transcriptFolderOf(process.env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude"), process.env["CLAUDE_PROJECT_DIR"] ?? process.cwd()),
        sessionId,
      )
    : null;

  /** The relay, while this worker serves the session; `null` before it is told to and after it has handed the session on. */
  let relay = null as BuzzChannelRelay | null;
  let initialized = false;
  /** Whether this worker still owes the registration receipt: only a session's first worker writes it. */
  let registering = false;
  // Claude Code completing the MCP handshake is the moment it has the server and its channel capability. A CTO with nothing
  // queued emits no message, so this receipt, carrying the launch id, is what lets the launcher tell the channel came up.
  // The first drain runs then too, not before: a notification sent before it reaches a client that is not listening yet.
  const begin = (): void => {
    if (relay === null || !initialized) return;
    void relay.drain();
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
    (input) => relay?.acknowledge(input) ?? { ok: false, reason: "the channel is changing over to a new version; acknowledge it again" },
  );

  /** Rings this worker's relay while it serves the session; stopped when it hands the session on. */
  let inbox = null as { close(): void } | null;
  /** Serves the session from the saved state and what the worker before this one handed over (`null`: there was none). */
  const activate = (carry: ChannelCarry | null): void => {
    trimChannelReceipts(args.stateDir, args.projectId);
    relay = new BuzzChannelRelay({
      relayUrl,
      projectId: args.projectId,
      secretKey,
      rooms: args.rooms,
      store: withAttempts(fileChannelStateStore(args.stateDir, args.projectId), join(channelDir(args.stateDir), `${args.projectId}.state.json`)),
      // What the daemon routed to this window, read from its database (opened for each read and closed again, so a deploy
      // finds no holder) at the first drain and whenever the daemon rings the inbox.
      backlog: windowReader(args.stateDir, args.projectId, undefined, sessionId ?? null),
      redeliverable: redeliveryReader(args.stateDir),
      emitted: () => emittedIds(args.stateDir, args.projectId),
      ...(args.historyBefore === null ? {} : { historyBefore: args.historyBefore }),
      ...(carry === null ? {} : { carry }),
      ...(transcriptCount === null ? {} : { transcriptCount }),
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
    inbox = watchChannelInbox(args.stateDir, args.projectId, () => {
      if (initialized) void relay?.drain();
    }, () => log("the inbox could not be checked; it is checked again every second, and rows wait until it can be read"));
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
        if (serving?.status().authenticated === false && Date.now() < deadline) setTimeout(accepted, 50);
        else answer({ type: "activated" });
      };
      accepted();
    } else if (type === "release") {
      const giving = relay;
      relay = null;
      inbox?.close();
      inbox = null;
      void (giving === null ? Promise.resolve(null) : giving.handover()).then((carry) => answer({ type: "released", carry }));
    }
  });
  server.onclose = () => done(0);
  process.stdin.once("close", () => done(0));
  front?.once("disconnect", () => done(0));
  const code = await finished;
  inbox?.close();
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
