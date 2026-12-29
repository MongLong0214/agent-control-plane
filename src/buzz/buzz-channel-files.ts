import { closeSync, constants as fsConstants, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";

import { verifyEvent } from "nostr-tools/pure";

import {
  ACKNOWLEDGE_PROOF_KIND,
  ACKNOWLEDGE_TAG,
  isChannelReceipt,
  shownToIncarnation,
  type ChannelEventEntry,
  type ChannelReceipt,
  type ChannelState,
  type ChannelStateStore,
  type SignedEvent,
} from "./buzz-channel.ts";

/**
 * The files a CTO's channel server shares with the daemon, all beneath the daemon's own state
 * directory: the receipts it appends (read, never written, by the daemon), the inbox the daemon
 * rings (written, never read, by the daemon) and the events it keeps for itself. Nothing here is a credential.
 */
export const BUZZ_CHANNEL_DIRNAME = "buzz-channel";
export const BUZZ_CHANNEL_RECEIPT_SUFFIX = ".receipts.jsonl";
export const BUZZ_CHANNEL_INBOX_SUFFIX = ".inbox.jsonl";

const PROJECT_SHAPE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u;

export const channelDir = (stateDir: string): string => join(stateDir, BUZZ_CHANNEL_DIRNAME);

const projectFile = (stateDir: string, projectId: string, suffix: string): string => {
  if (!PROJECT_SHAPE.test(projectId)) throw new Error("project id is not a file-safe name");
  return join(channelDir(stateDir), `${projectId}${suffix}`);
};

export const channelReceiptPath = (stateDir: string, projectId: string): string => projectFile(stateDir, projectId, BUZZ_CHANNEL_RECEIPT_SUFFIX);

/** `<stateDir>/buzz-channel/<projectId>.inbox.jsonl`: the daemon appends a line per row it routes to the window. */
export const channelInboxPath = (stateDir: string, projectId: string): string => projectFile(stateDir, projectId, BUZZ_CHANNEL_INBOX_SUFFIX);

const ensureDir = (stateDir: string): void => {
  mkdirSync(channelDir(stateDir), { recursive: true, mode: 0o700 });
};

/**
 * What makes two receipts the same one, by what reads them: the launcher matches `registered` and `emitted` receipts on the
 * launch id they carry, so those are per launch (a registration also by its time); the daemon settles a reply by its event,
 * and an acknowledgement by its room, the event it names and its signer: one signed by another key is not this one.
 */
const identityOf = (receipt: ChannelReceipt, stampedLaunchId: unknown): string => {
  const launch = typeof stampedLaunchId === "string" ? stampedLaunchId : "";
  return receipt.type === "registered"
    ? `registered|${receipt.registeredAt}|${launch}`
    : receipt.type === "emitted"
      ? "messageId" in receipt
        ? `emitted|${receipt.messageId}|${launch}${receipt.incarnation === undefined ? "" : `|${receipt.incarnation}`}`
        : `emitted|${receipt.room}|${receipt.eventId}|${launch}`
      : receipt.type === "acknowledged" ? `acknowledged|${receipt.room}|${receipt.eventId}|${receipt.event.pubkey}`
        : `replied|${receipt.room}|${receipt.event.id}`;
};

/**
 * What the daemon checks of a `replied` receipt on its own, before it looks for the message it answers: a kind-9 event in
 * exactly the receipt's room, acknowledged by the relay, whose id and signature verify. The daemon also needs the signer to
 * be the session's bound actor, which only it knows; a stored copy that passes this with the same event id carries that same
 * signer, because the id is the hash of every signed field.
 */
export const replyReceiptVerifies = (receipt: Extract<ChannelReceipt, { type: "replied" }>): boolean => {
  const event = receipt.event;
  const rooms = event.tags.filter((tag) => tag[0] === "h").map((tag) => tag[1]);
  return (
    event.kind === 9 &&
    rooms.length === 1 &&
    rooms[0] === receipt.room &&
    (receipt.ack === "ACCEPTED" || receipt.ack === "DUPLICATE") &&
    signatureVerifies(event)
  );
};

/**
 * The same of an `acknowledged` receipt: its proof is a reaction in exactly the receipt's room to exactly the event it
 * names, carrying the signed `acp-ack` marker for that event (so an ordinary ✅ reaction the actor posted is not one),
 * whose id and signature verify. The signer is checked against the session's bound actor by the daemon.
 */
export const acknowledgeReceiptVerifies = (receipt: Extract<ChannelReceipt, { type: "acknowledged" }>): boolean => {
  const event = receipt.event;
  const values = (name: string) => event.tags.filter((tag) => tag[0] === name).map((tag) => tag[1]);
  const rooms = values("h");
  const targets = values("e");
  const marks = values(ACKNOWLEDGE_TAG);
  return event.kind === ACKNOWLEDGE_PROOF_KIND && rooms.length === 1 && rooms[0] === receipt.room &&
    targets.length === 1 && targets[0] === receipt.eventId && marks.length === 1 && marks[0] === receipt.eventId &&
    signatureVerifies(event);
};

/** What the daemon would refuse of a receipt before it looks for its message: a signed proof that does not verify. */
export const receiptVerifies = (receipt: ChannelReceipt): boolean =>
  receipt.type === "replied" ? replyReceiptVerifies(receipt) : receipt.type === "acknowledged" ? acknowledgeReceiptVerifies(receipt) : true;

// A fresh seven-field copy: `verifyEvent` caches its verdict on the object it is given, and a
// spread of an already-verified event carries that verdict over a body that was changed after.
const signatureVerifies = (event: SignedEvent): boolean =>
  verifyEvent({
    id: event.id,
    pubkey: event.pubkey,
    created_at: event.created_at,
    kind: event.kind,
    tags: event.tags.map((tag) => [...tag]),
    content: event.content,
    sig: event.sig,
  });

/**
 * One receipt as one line, stamped with the launch the server was started by; `O_APPEND` makes concurrent writers' lines whole.
 *
 * It returns only when this receipt reads back from the file through `readChannelReceipts`, the daemon's own reader, and
 * throws otherwise, so a caller that records "written" on a return records something the daemon will see. A receipt counts
 * as there only when it is the same one by `identityOf` and passes `receiptVerifies` (a reply's or an acknowledgement's signed proof): a stored copy the
 * daemon would refuse does not stop a valid one being written.
 *   - a receipt already there for the same event (and launch, for the kinds the launcher reads by launch) is success and writes nothing, so a retry never doubles it;
 *   - a last line with no newline is a writer that died mid-line: this receipt starts on a new line, so the fragment stays one
 *     skipped line. When that fragment is this very receipt, whole but for its newline (a short write), only the newline is
 *     written. Both the check and the tail come from one read, so another writer's line that completes the fragment after
 *     it is read never makes this receipt look absent and get appended a second time. No lock is held, so two processes
 *     appending the same receipt at once can still both write it; the daemon settles per row, so that repeat is harmless;
 *   - a writer that appends a fragment between that read and this write joins it to this line, which then does not read back:
 *     the read-back after the write throws, and a retry appends on a clean line;
 *   - a receipt that would not read back (not the shape the reader accepts, or a reply the daemon would refuse) or that was
 *     only partly written throws.
 *
 * The whole file is read for the check and the read-back, as the daemon reads it on every pass; `trimChannelReceipts`
 * bounds it when a server starts. `beforeWrite` is a test seam: it runs between the check and the write.
 */
export const appendChannelReceipt = (
  stateDir: string,
  projectId: string,
  receipt: ChannelReceipt,
  launchId?: string,
  beforeWrite?: () => void,
): void => {
  const line = JSON.stringify(launchId === undefined ? receipt : { ...receipt, launchId });
  const want = identityOf(receipt, launchId);
  const matches = (value: unknown): boolean =>
    isChannelReceipt(value) &&
    identityOf(value, (value as { launchId?: unknown }).launchId) === want &&
    receiptVerifies(value);
  if (!matches(JSON.parse(line) as unknown)) throw new Error("the receipt would not read back");
  ensureDir(stateDir);
  const path = channelReceiptPath(stateDir, projectId);
  const fd = openSync(path, fsConstants.O_RDWR | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o600);
  try {
    const text = readFileSync(path, "utf8");
    if (receiptsIn(text).receipts.some(matches)) return;
    const tail = text === "" || text.endsWith("\n") ? "" : text.slice(text.lastIndexOf("\n") + 1);
    let finishesThis = false;
    try {
      finishesThis = tail !== "" && matches(JSON.parse(tail) as unknown);
    } catch {
      finishesThis = false;
    }
    beforeWrite?.();
    const bytes = Buffer.from(finishesThis ? "\n" : `${tail === "" ? "" : "\n"}${line}\n`, "utf8");
    if (writeSync(fd, bytes) !== bytes.length) throw new Error("the receipt was only partly written");
    if (!readChannelReceipts(path).receipts.some(matches)) throw new Error("the receipt did not read back");
  } finally {
    closeSync(fd);
  }
};

/** Keeps a long-lived line file bounded: an oversized one keeps only its newest lines. */
const trimLines = (path: string, maxBytes: number, keepLines: number): void => {
  if (!existsSync(path) || statSync(path).size <= maxBytes) return;
  const lines = readFileSync(path, "utf8").split("\n").filter((line) => line.length > 0).slice(-keepLines);
  const staging = `${path}.${process.pid}.tmp`;
  writeFileSync(staging, `${lines.join("\n")}\n`, { mode: 0o600 });
  renameSync(staging, path);
};

/** Keeps a long-lived receipt file bounded: at start, an oversized file keeps only its newest lines. */
export const trimChannelReceipts = (stateDir: string, projectId: string, maxBytes = 256 * 1024, keepLines = 200): void =>
  trimLines(channelReceiptPath(stateDir, projectId), maxBytes, keepLines);

/**
 * Rings the window's channel: one `{messageId}` line per row the daemon routed to it, never its text (the row and the
 * admitted message stay the one durable copy). The channel reads nothing from the line; a line is what wakes its watch.
 */
export const appendChannelInbox = (stateDir: string, projectId: string, messageIds: readonly string[]): void => {
  if (messageIds.length === 0) return;
  const path = channelInboxPath(stateDir, projectId);
  ensureDir(stateDir);
  trimLines(path, 64 * 1024, 200);
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, messageIds.map((messageId) => `${JSON.stringify({ messageId })}\n`).join(""));
  } finally {
    closeSync(fd);
  }
};

/** How often `watchFileChanges` looks at its files. */
const FILE_CHECK_MS = 1_000;

const isMissing = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

/**
 * Calls `changed` from a check about once a second that finds any file `paths` lists appeared, gone, or different from
 * the check before by identity (device and inode, so a rename over it counts), size or mtime. In between only `stat`
 * (and whatever `paths` reads) runs, and nothing is called. Not `fs.watch`: on macOS that goes through fseventsd, which
 * has dropped an event outright and held others for most of a minute (#1632).
 *
 * The first look is taken before this returns, so a change made right after the call is seen. A missing file or
 * directory is a file that is not there; any other failure goes to `onError` once for as long as it lasts, the file
 * keeps its last look, and checking goes on. The timer never keeps the process alive, and nothing is called after `close`.
 */
export const watchFileChanges = (paths: () => readonly string[], changed: () => void, onError: (error: unknown) => void): { close(): void } => {
  let closed = false;
  let failing = new Set<string>();
  const look = (previous: ReadonlyMap<string, string>): Map<string, string> => {
    const failed = new Set<string>();
    const fail = (where: string, error: unknown): void => {
      const key = `${where}\u0000${(error as NodeJS.ErrnoException | null)?.code ?? String(error)}`;
      failed.add(key);
      if (!failing.has(key)) onError(error);
    };
    let listed: readonly string[] = [];
    try {
      listed = paths();
    } catch (error) {
      if (!isMissing(error)) {
        fail("", error);
        failing = failed;
        return new Map(previous);
      }
    }
    const now = new Map<string, string>();
    for (const path of listed) {
      try {
        const stat = statSync(path);
        now.set(path, `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`);
      } catch (error) {
        if (isMissing(error)) continue;
        fail(path, error);
        const kept = previous.get(path);
        if (kept !== undefined) now.set(path, kept);
      }
    }
    failing = failed;
    return now;
  };
  let last = look(new Map());
  const timer = setInterval(() => {
    if (closed) return;
    const now = look(last);
    const moved = now.size !== last.size || [...now].some(([path, stamp]) => last.get(path) !== stamp);
    last = now;
    if (moved && !closed) changed();
  }, FILE_CHECK_MS);
  timer.unref();
  return {
    close: () => {
      closed = true;
      clearInterval(timer);
    },
  };
};

/**
 * Calls `ring` within about a second of the daemon ringing this project's inbox (`watchFileChanges`), including when the
 * inbox first appears, is replaced by a trim, or is only touched. A project id that is not a file name is reported and rings nothing.
 */
export const watchChannelInbox = (stateDir: string, projectId: string, ring: () => void, onError: (error: unknown) => void = () => undefined): { close(): void } => {
  let inbox: string;
  try {
    inbox = channelInboxPath(stateDir, projectId);
  } catch (error) {
    onError(error);
    return { close: () => undefined };
  }
  return watchFileChanges(() => [inbox], ring, onError);
};

/**
 * The message and event ids an `emitted` receipt in this project's file names, whatever launch wrote it, and for a row shown
 * again to an incarnation (#1610) that row for that incarnation (`shownToIncarnation`).
 */
export const emittedIds = (stateDir: string, projectId: string): Set<string> =>
  new Set(readChannelReceipts(channelReceiptPath(stateDir, projectId)).receipts.flatMap((receipt) =>
    receipt.type !== "emitted" ? [] : !("messageId" in receipt) ? [receipt.eventId]
      : receipt.incarnation === undefined ? [receipt.messageId] : [receipt.messageId, shownToIncarnation(receipt.messageId, receipt.incarnation)]));

/**
 * Every well-formed receipt in one file, oldest first, and the 1-based numbers of the lines that were not.
 * A line that does not parse or does not have a receipt's shape is skipped and reported by its number, and
 * the lines around it are read as if it were not there. A final line with no newline after it is the
 * writer mid-append, not a malformed receipt, and is skipped without being reported.
 */
export const readChannelReceipts = (path: string): { receipts: ChannelReceipt[]; skipped: number[] } => {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { receipts: [], skipped: [] };
  }
  return receiptsIn(text);
};

/** `readChannelReceipts` over text already read. */
const receiptsIn = (text: string): { receipts: ChannelReceipt[]; skipped: number[] } => {
  const receipts: ChannelReceipt[] = [];
  const skipped: number[] = [];
  const lines = text.split("\n");
  const complete = text.endsWith("\n") ? lines.length : lines.length - 1;
  for (let i = 0; i < complete; i += 1) {
    const line = lines[i]!;
    if (line.length === 0) continue;
    let value: unknown;
    try {
      value = JSON.parse(line) as unknown;
    } catch {
      skipped.push(i + 1);
      continue;
    }
    if (isChannelReceipt(value)) receipts.push(value);
    else skipped.push(i + 1);
  }
  return { receipts, skipped };
};

/** The events a restarted channel server can still answer. Atomic, owner-only. */
export const fileChannelStateStore = (stateDir: string, projectId: string): ChannelStateStore => {
  const path = projectFile(stateDir, projectId, ".state.json");
  return {
    load: (): ChannelState | null => {
      try {
        const value = JSON.parse(readFileSync(path, "utf8")) as { events?: unknown };
        if (!Array.isArray(value.events)) return null;
        // An entry that is not exactly an event is dropped, not guessed at; the entries around it are kept.
        return {
          events: value.events.flatMap((entry): ChannelEventEntry[] =>
            Array.isArray(entry) && (entry.length === 6 || (entry.length === 7 && typeof entry[6] === "string")) &&
            typeof entry[0] === "string" && typeof entry[1] === "number" && typeof entry[2] === "string" &&
            typeof entry[3] === "string" && typeof entry[4] === "string" && typeof entry[5] === "boolean"
              ? [entry as unknown as ChannelEventEntry] : []),
        };
      } catch {
        return null;
      }
    },
    save: (state) => {
      ensureDir(stateDir);
      const staging = `${path}.${process.pid}.tmp`;
      writeFileSync(staging, JSON.stringify(state), { mode: 0o600 });
      renameSync(staging, path);
    },
  };
};
