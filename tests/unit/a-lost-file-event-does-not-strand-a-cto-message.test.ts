import type * as FsModule from "node:fs";
import { appendFileSync, chmodSync, mkdirSync, statSync, utimesSync, writeFileSync } from "node:fs";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChannelReceipt } from "../../src/buzz/buzz-channel.ts";
import { appendChannelInbox, channelDir, channelInboxPath, channelReceiptPath, watchChannelInbox } from "../../src/buzz/buzz-channel-files.ts";
import { channelQueueMessages, watchChannelReceipts, type ChannelQueueDatabase, type ChannelQueueDeps } from "../../src/buzz/buzz-channel-queue.ts";
import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { buzzMessageNonce } from "../../src/ingress/buzz-message.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

/**
 * #1632. A CTO's channel and the daemon woke each other only on a file event; on macOS fseventsd dropped one and held
 * others for up to 42 s, so a CEO message stayed PENDING for 14 minutes. Here `fs.watch` never reports anything, as when
 * every event is lost: the inbox still rings and a receipt is still applied, from the files themselves, within a check.
 *
 * Timers are fake, so a check is the clock moved past the one-second interval. Receipt-file reads are counted.
 */
const counted = vi.hoisted(() => ({ receiptReads: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>();
  const silent: { on(): unknown; close(): void } = { on: () => silent, close: () => undefined };
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    if (String(args[0]).endsWith(".receipts.jsonl")) counted.receiptReads += 1;
    return actual.readFileSync(...args);
  }) as typeof actual.readFileSync;
  return { ...actual, watch: (() => silent) as unknown as typeof actual.watch, readFileSync };
});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(cleanupTempDirs);

const checks = (n = 1): void => {
  vi.advanceTimersByTime(n * 1_500);
};

describe("the channel's inbox rings without a file event", () => {
  const watching = (dir: string) => {
    const seen = { rings: 0, errors: [] as unknown[] };
    const watch = watchChannelInbox(dir, "p", () => {
      seen.rings += 1;
    }, (error) => seen.errors.push(error));
    return { seen, close: () => watch.close() };
  };

  it("rings when the daemon appends a row", () => {
    const dir = tempDir("acp-inbox-wake-");
    appendChannelInbox(dir, "p", ["m1"]);
    const w = watching(dir);
    try {
      appendChannelInbox(dir, "p", ["m2"]);
      checks();
      expect(w.seen.rings).toBe(1);
      appendChannelInbox(dir, "p", ["m3"]);
      checks();
      expect(w.seen.rings).toBe(2);
    } finally {
      w.close();
    }
  });

  it("rings when the inbox is only touched", () => {
    const dir = tempDir("acp-inbox-touch-");
    appendChannelInbox(dir, "p", ["m1"]);
    const path = channelInboxPath(dir, "p");
    const w = watching(dir);
    try {
      const { mtime, size } = statSync(path);
      utimesSync(path, mtime, new Date(mtime.getTime() + 60_000));
      expect(statSync(path).size).toBe(size);
      checks();
      expect(w.seen.rings).toBe(1);
    } finally {
      w.close();
    }
  });

  it("rings when the inbox first appears after the watch started", () => {
    const dir = tempDir("acp-inbox-late-");
    const w = watching(dir);
    try {
      checks();
      expect(w.seen.rings).toBe(0);
      appendChannelInbox(dir, "p", ["m1"]);
      checks();
      expect(w.seen.rings).toBe(1);
      expect(w.seen.errors).toEqual([]);
    } finally {
      w.close();
    }
  });

  it("calls nothing while the inbox does not change", () => {
    const dir = tempDir("acp-inbox-quiet-");
    appendChannelInbox(dir, "p", ["m1"]);
    const w = watching(dir);
    try {
      checks(5);
      expect(w.seen).toEqual({ rings: 0, errors: [] });
    } finally {
      w.close();
    }
  });

  it("calls nothing after close", () => {
    const dir = tempDir("acp-inbox-closed-");
    appendChannelInbox(dir, "p", ["m1"]);
    const w = watching(dir);
    w.close();
    appendChannelInbox(dir, "p", ["m2"]);
    checks(3);
    expect(w.seen.rings).toBe(0);
  });

  it("reports an inbox it cannot read once, keeps checking, and rings once it can read a change", () => {
    const dir = tempDir("acp-inbox-denied-");
    appendChannelInbox(dir, "p", ["m1"]);
    const w = watching(dir);
    try {
      chmodSync(channelDir(dir), 0o000);
      try {
        checks(5);
      } finally {
        chmodSync(channelDir(dir), 0o700);
      }
      expect(w.seen.errors).toHaveLength(1);
      expect(w.seen.rings).toBe(0);
      appendChannelInbox(dir, "p", ["m2"]);
      checks();
      expect(w.seen.rings).toBe(1);
      expect(w.seen.errors).toHaveLength(1);
    } finally {
      w.close();
    }
  });
});

const ROOM = "room-1";
const ROLE = "PRIMARY_CTO:p";
const receiptLine = (eventId: string): string =>
  `${JSON.stringify({ type: "emitted", eventId, room: ROOM, senderPubkey: "owner", emittedAt: 1 } satisfies ChannelReceipt)}\n`;

/** A fake of the daemon's database holding one PENDING Buzz message per event id, whose message id is that event id. */
const queueOf = (eventIds: readonly string[]) => {
  const states = new Map<string, "PENDING" | "SENT">(eventIds.map((id) => [id, "PENDING"]));
  let reads = 0;
  const db: ChannelQueueDatabase = {
    all: <T>(): T[] => {
      reads += 1;
      return eventIds.map((eventId) => ({
        message_id: eventId,
        status: states.get(eventId)!,
        failure_class: null,
        role_key: ROLE,
        binding_generation: 1,
        target_session_id: "s",
        payload_json: JSON.stringify({ sourceChannel: "buzz", sourceNonce: buzzMessageNonce(eventId), sourcePayloadDigest: "sha256:x" }),
      })) as unknown as T[];
    },
    get: <T>(): T | undefined => {
      reads += 1;
      return { payload_json: JSON.stringify({ conversation: ROOM }) } as unknown as T;
    },
  };
  const delivered: string[] = [];
  const deps: ChannelQueueDeps = {
    messages: channelQueueMessages(db, () => "incarnation"),
    boundActor: () => null,
    settleInBand: () => allow(ReasonCode.OK, false),
    deliver: (message) => {
      delivered.push(message.messageId);
      states.set(message.messageId, "SENT");
      return allow(ReasonCode.OK, undefined);
    },
    complete: () => allow(ReasonCode.OK, undefined),
  };
  return { deps, delivered, reads: () => reads };
};

const receiptDir = (prefix: string): string => {
  const stateDir = tempDir(prefix);
  mkdirSync(channelDir(stateDir), { recursive: true });
  return stateDir;
};

describe("the daemon applies a channel's receipt without a file event", () => {
  it("applies a receipt appended to a file, and one in a receipts file that appeared after the start", () => {
    const stateDir = receiptDir("acp-receipts-wake-");
    writeFileSync(channelReceiptPath(stateDir, "p"), "");
    const q = queueOf(["evt-p", "evt-q"]);
    const watcher = watchChannelReceipts(stateDir, () => ROLE, q.deps);
    try {
      appendFileSync(channelReceiptPath(stateDir, "p"), receiptLine("evt-p"));
      checks();
      expect(q.delivered).toEqual(["evt-p"]);
      appendFileSync(channelReceiptPath(stateDir, "q"), receiptLine("evt-q"));
      checks();
      expect(q.delivered).toEqual(["evt-p", "evt-q"]);
    } finally {
      watcher.close();
    }
  });

  it("reads neither the database nor a receipt file while no receipt file changes", () => {
    const stateDir = receiptDir("acp-receipts-quiet-");
    appendFileSync(channelReceiptPath(stateDir, "p"), receiptLine("evt-p"));
    const q = queueOf(["evt-p"]);
    const watcher = watchChannelReceipts(stateDir, () => ROLE, q.deps);
    try {
      expect(q.delivered).toEqual(["evt-p"]);
      const reads = q.reads();
      const fileReads = counted.receiptReads;
      checks(5);
      expect(q.reads()).toBe(reads);
      expect(counted.receiptReads).toBe(fileReads);
    } finally {
      watcher.close();
    }
  });

  it("applies nothing after close", () => {
    const stateDir = receiptDir("acp-receipts-closed-");
    const q = queueOf(["evt-p"]);
    const watcher = watchChannelReceipts(stateDir, () => ROLE, q.deps);
    watcher.close();
    const fileReads = counted.receiptReads;
    appendFileSync(channelReceiptPath(stateDir, "p"), receiptLine("evt-p"));
    checks(3);
    expect(q.delivered).toEqual([]);
    expect(q.reads()).toBe(0);
    expect(counted.receiptReads).toBe(fileReads);
  });
});
