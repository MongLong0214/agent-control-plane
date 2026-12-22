import { afterAll, describe, expect, it } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

import {
  BuzzChannelRelay,
  MAX_EMISSIONS,
  SENT_AGAIN_MARKER,
  type ChannelCarry,
  type ChannelNotification,
  type ChannelReceipt,
  type ChannelScheduler,
  type WindowRow,
} from "../../src/buzz/buzz-channel.ts";
import { sessionTranscriptCounter } from "../../src/buzz/session-transcript.ts";
import type { BuzzRelaySocketFactory, BuzzRelaySocketHandlers } from "../../src/buzz/buzz-mention-subscriber.ts";

/**
 * Claude Code drops a channel notification that comes before its channel handler is registered, and the transport never says
 * so. Only the conversation's transcript does: a message the session took is an enqueue row there. These are the ways a channel
 * still records a message as delivered that never arrived, or shows one twice that did.
 */

const ROOM = "11111111-1111-4111-8111-111111111111";
const cto = generateSecretKey();
const ctoPub = getPublicKey(cto);
const ceo = generateSecretKey();
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** The clock starts at second 2000: a message signed later is one this process saw arrive. */
const LATER = 3_000;
const mention = (content: string, createdAt = LATER, tags: string[][] = []) =>
  finalizeEvent({ kind: 9, created_at: createdAt, tags: [["h", ROOM], ["p", ctoPub], ...tags], content }, ceo);
const rowOf = (event: ReturnType<typeof mention>): WindowRow =>
  ({ messageId: `msg_${event.id.slice(0, 8)}`, kind: "PEER_MESSAGE", principal: "ceo", runId: null, event });

const clock = (): ChannelScheduler & { advance(ms: number): void } => {
  let ms = 2_000_000;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let next = 1;
  return {
    setTimeout: (fn, delay) => {
      timers.set(next, { at: ms + delay, fn });
      return next++;
    },
    clearTimeout: (handle) => void timers.delete(handle as number),
    nowSeconds: () => Math.floor(ms / 1000),
    advance: (by) => {
      ms += by;
      for (const [id, timer] of [...timers]) if (timer.at <= ms) {
        timers.delete(id);
        timer.fn();
      }
    },
  };
};

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const harness = (options: { transcript?: boolean; carry?: ChannelCarry; ownPosts?: ReturnType<typeof mention>[] } = {}) => {
  const rows: WindowRow[] = [];
  const notifications: ChannelNotification[] = [];
  const receipts: ChannelReceipt[] = [];
  const diagnostics: string[] = [];
  const counts = new Map<string, number>();
  const connections: { sent: unknown[][]; handlers: BuzzRelaySocketHandlers; push(frame: unknown[]): void }[] = [];
  const scheduler = clock();
  const openSocket: BuzzRelaySocketFactory = (_url, handlers) => {
    const connection = { sent: [] as unknown[][], handlers, push: (frame: unknown[]) => handlers.onFrame(JSON.stringify(frame)) };
    connections.push(connection);
    return {
      send: (raw) => {
        const frame = JSON.parse(raw) as unknown[];
        connection.sent.push(frame);
        const filter = frame[2] as { authors?: unknown } | undefined;
        // This CTO's own posts, as the relay holds them.
        if (frame[0] === "REQ" && filter?.authors !== undefined) {
          for (const post of options.ownPosts ?? []) connection.push(["EVENT", frame[1], post]);
          connection.push(["EOSE", frame[1]]);
        }
      },
      close: () => undefined,
    };
  };
  const relay = new BuzzChannelRelay({
    relayUrl: "wss://relay.example.test",
    projectId: "demo",
    secretKey: cto,
    rooms: [ROOM],
    backlog: () => rows,
    ...(options.carry ? { carry: options.carry } : {}),
    ...(options.transcript === false ? {} : { transcriptCount: (id: string) => counts.get(id) ?? 0 }),
    onNotification: async (n) => void notifications.push(n),
    onReceipt: (r) => void receipts.push(r),
    onDiagnostic: (line) => void diagnostics.push(line),
    openSocket,
    scheduler,
  });
  const connect = async () => {
    relay.start();
    const connection = connections.at(-1)!;
    connection.push(["AUTH", "challenge"]);
    await relay.settled();
    const auth = connection.sent.find((f) => f[0] === "AUTH") as [string, { id: string }];
    connection.push(["OK", auth[1].id, true, ""]);
    await relay.settled();
  };
  /** Moves the clock in the steps the channel polls at. */
  const tick = async (ms: number) => {
    for (let at = 0; at < ms; at += 100) {
      scheduler.advance(100);
      await flush();
    }
  };
  const ring = async (...routed: WindowRow[]) => {
    rows.push(...routed);
    void relay.drain();
    await flush();
  };
  const take = (row: WindowRow) => counts.set(row.messageId, (counts.get(row.messageId) ?? 0) + 1);
  const emittedFor = (row: WindowRow) => receipts.filter((r) => r.type === "emitted" && "messageId" in r && r.messageId === row.messageId);
  return { relay, rows, notifications, receipts, diagnostics, connect, tick, ring, take, emittedFor };
};

describe("a row is receipted only once the conversation took it", () => {
  it("sends a lost first emission again, marked as the same message, and receipts it once it is taken", async () => {
    const h = harness();
    const row = rowOf(mention("status?"));
    await h.ring(row);
    expect(h.notifications).toHaveLength(1);
    expect(h.receipts).toEqual([]);
    await h.tick(5_000);
    expect(h.receipts).toEqual([]);
    await h.tick(5_000);
    expect(h.notifications).toHaveLength(2);
    expect(h.notifications[1]!.content).toBe(`${SENT_AGAIN_MARKER}\nstatus?`);
    h.take(row);
    await h.tick(200);
    expect(h.emittedFor(row)).toHaveLength(1);
    await h.tick(60_000);
    expect(h.notifications).toHaveLength(2);
    expect(h.emittedFor(row)).toHaveLength(1);
  });

  it("does not send again when the transcript write comes late, inside the wait", async () => {
    const h = harness();
    const row = rowOf(mention("late"));
    await h.ring(row);
    await h.tick(3_000);
    h.take(row);
    await h.tick(200);
    await h.tick(60_000);
    expect(h.notifications).toHaveLength(1);
    expect(h.emittedFor(row)).toHaveLength(1);
  });

  it("receipts without showing a message the transcript already holds", async () => {
    const h = harness();
    const row = rowOf(mention("already there"));
    h.take(row);
    await h.ring(row);
    expect(h.notifications).toEqual([]);
    expect(h.emittedFor(row)).toHaveLength(1);
  });

  it("shows a carried notified message the transcript does not hold", async () => {
    const asked = mention("forwarded, never arrived");
    const row = rowOf(asked);
    const h = harness({ carry: { notified: [row.messageId, asked.id], work: [] } });
    await h.ring(row);
    expect(h.notifications.map((n) => n.content)).toEqual(["forwarded, never arrived"]);
  });

  it("counts a reply to the shown message as taken", async () => {
    const h = harness();
    await h.connect();
    const asked = mention("ack me");
    const row = rowOf(asked);
    await h.ring(row);
    expect(h.relay.acknowledge({ room: ROOM, eventId: asked.id })).toEqual({ ok: true });
    await h.tick(200);
    expect(h.emittedFor(row)).toHaveLength(1);
  });

  it("gives a row up after its last emission, leaves it unreceipted, and goes on with the next", async () => {
    const h = harness();
    const lost = rowOf(mention("never taken"));
    const next = rowOf(mention("next"));
    await h.ring(lost, next);
    await h.tick(5_000 * MAX_EMISSIONS + 75_000 + 500);
    expect(h.notifications.filter((n) => n.meta["message_id"] === lost.messageId)).toHaveLength(MAX_EMISSIONS);
    expect(h.diagnostics.some((line) => line.includes("never reached the conversation"))).toBe(true);
    expect(h.notifications.at(-1)!.meta["message_id"]).toBe(next.messageId);
    h.take(next);
    await h.tick(200);
    expect(h.emittedFor(lost)).toEqual([]);
    expect(h.emittedFor(next)).toHaveLength(1);
  });

  it("ends a confirmation wait on handover, without a receipt", async () => {
    const h = harness();
    const row = rowOf(mention("in flight"));
    await h.ring(row);
    await expect(h.relay.handover()).resolves.toMatchObject({ work: [] });
    expect(h.receipts).toEqual([]);
  });

  it("changes nothing without a transcript", async () => {
    const h = harness({ transcript: false });
    const row = rowOf(mention("as before"));
    await h.ring(row);
    expect(h.notifications).toHaveLength(1);
    expect(h.emittedFor(row)).toHaveLength(1);
  });
});

describe("a message this CTO already answered while no channel was up", () => {
  const ownReply = (to: string, createdAt: number) =>
    finalizeEvent({ kind: 9, created_at: createdAt, tags: [["h", ROOM], ["e", to, "", "reply"], ["acp-kind", "report"]], content: "done" }, cto);

  it("is not shown, and its replied receipt is written", async () => {
    const asked = mention("before this process", 1_000);
    const answer = ownReply(asked.id, 1_500);
    const h = harness({ ownPosts: [answer] });
    await h.connect();
    await h.ring(rowOf(asked));
    await h.relay.settled();
    expect(h.notifications).toEqual([]);
    expect(h.receipts).toMatchObject([{ type: "replied", parentEventId: asked.id, event: { id: answer.id } }]);
  });

  it("is shown when the own reply answers another message of the thread", async () => {
    const root = mention("root", 900);
    const asked = mention("follow-up", 1_000, [["e", root.id, "", "reply"]]);
    const h = harness({ ownPosts: [ownReply(root.id, 1_500)] });
    await h.connect();
    await h.ring(rowOf(asked));
    await flush();
    expect(h.notifications.map((n) => n.content)).toEqual(["follow-up"]);
    expect(h.receipts.some((r) => r.type === "replied")).toBe(false);
  });
});

describe("the transcript reader", () => {
  const enqueue = (id: string) =>
    `${JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: "t", content: `<channel source="acp-buzz-channel" principal="ceo" message_id="${id}">x</channel>` })}\n`;
  const folder = () => {
    const dir = mkdtempSync(join(tmpdir(), "transcript-"));
    dirs.push(dir);
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  it("counts only enqueue rows, not the same text quoted in a tool result", () => {
    const dir = folder();
    const quoted = { type: "user", message: { content: [{ type: "tool_result", content: enqueue("msg_a") }] } };
    writeFileSync(join(dir, "s1.jsonl"), `${JSON.stringify(quoted)}\n${enqueue("msg_b")}`);
    const count = sessionTranscriptCounter(dir, "s1");
    expect(count("msg_a")).toBe(0);
    expect(count("msg_b")).toBe(1);
  });

  it("waits for a partial last line to be completed", () => {
    const dir = folder();
    const line = enqueue("msg_p");
    writeFileSync(join(dir, "s1.jsonl"), line.slice(0, 40));
    const count = sessionTranscriptCounter(dir, "s1");
    expect(count("msg_p")).toBe(0);
    appendFileSync(join(dir, "s1.jsonl"), line.slice(40));
    expect(count("msg_p")).toBe(1);
    expect(count("msg_p")).toBe(1);
  });

  it("reads a session file created after it started", () => {
    const dir = folder();
    const count = sessionTranscriptCounter(dir, "s1");
    expect(count("msg_c")).toBe(0);
    writeFileSync(join(dir, "s1.jsonl"), enqueue("msg_c"));
    expect(count("msg_c")).toBe(1);
  });

  it("counts a new conversation's file after /clear, and only what another file gained since it started", () => {
    const dir = folder();
    writeFileSync(join(dir, "old.jsonl"), enqueue("msg_old"));
    const count = sessionTranscriptCounter(dir, "s1");
    expect(count("msg_old")).toBe(0);
    appendFileSync(join(dir, "old.jsonl"), enqueue("msg_more"));
    writeFileSync(join(dir, "s2.jsonl"), enqueue("msg_new"));
    expect(count("msg_more")).toBe(1);
    expect(count("msg_new")).toBe(1);
  });
});
