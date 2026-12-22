import { afterAll, describe, expect, it } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

import {
  BuzzChannelRelay,
  CHANNEL_CHECK_TEXT,
  CHECKS_IN_A_ROW,
  shownToIncarnation,
  type ChannelCarry,
  type ChannelNotification,
  type ChannelReceipt,
  type ChannelScheduler,
  type ChannelState,
  type ChannelStateStore,
  type WindowRow,
} from "../../src/buzz/buzz-channel.ts";
import { fileChannelStateStore } from "../../src/buzz/buzz-channel-files.ts";
import { sessionTranscriptCounter } from "../../src/buzz/session-transcript.ts";
import { withAttempts } from "../../src/cli/buzz-channel.ts";
import type { BuzzRelaySocketFactory, BuzzRelaySocketHandlers } from "../../src/buzz/buzz-mention-subscriber.ts";

/**
 * Claude Code drops a channel notification that comes before its channel handler is registered, and the transport never says
 * so; only the conversation's transcript does. An instruction is shown at most once per message id, ever: one whose arrival
 * is unclear is kept unconfirmed for the host to alarm on, never sent again. What may repeat is a harmless channel check.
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
const rowOf = (event: ReturnType<typeof mention>, extra: Partial<WindowRow> = {}): WindowRow =>
  ({ messageId: `msg_${event.id.slice(0, 8)}`, kind: "PEER_MESSAGE", principal: "ceo", runId: null, event, ...extra });
const NO_CHECK: ChannelCarry = { notified: [], work: [] };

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

/** A state store in memory, as the file keeps it: what was saved last is what loads. */
const memoryStore = (initial: ChannelState | null = null) => {
  let state = initial;
  let failing = false;
  const store: ChannelStateStore & { failing(on: boolean): void; state(): ChannelState | null } = {
    load: () => state,
    save: (next) => {
      if (failing) throw new Error("disk full");
      state = JSON.parse(JSON.stringify(next)) as ChannelState;
    },
    failing: (on) => void (failing = on),
    state: () => state,
  };
  return store;
};

type Arrival = number | null;

const harness = (options: {
  transcript?: boolean;
  carry?: ChannelCarry;
  ownPosts?: ReturnType<typeof mention>[];
  store?: ReturnType<typeof memoryStore>;
  /** What the session does with the nth notification: its transcript line after so many ms, or never (`null`). */
  arrival?: (n: ChannelNotification, nth: number) => Arrival;
  onNotification?: (n: ChannelNotification) => Promise<void>;
  count?: (id: string, since?: number) => number;
} = {}) => {
  const rows: WindowRow[] = [];
  const notifications: ChannelNotification[] = [];
  const receipts: ChannelReceipt[] = [];
  const diagnostics: string[] = [];
  const counts = new Map<string, number>();
  const connections: { sent: unknown[][]; handlers: BuzzRelaySocketHandlers; push(frame: unknown[]): void }[] = [];
  const scheduler = clock();
  const store = options.store ?? memoryStore();
  const take = (id: string) => counts.set(id, (counts.get(id) ?? 0) + 1);
  const openSocket: BuzzRelaySocketFactory = (_url, handlers) => {
    const connection = { sent: [] as unknown[][], handlers, push: (frame: unknown[]) => handlers.onFrame(JSON.stringify(frame)) };
    connections.push(connection);
    return {
      send: (raw) => {
        const frame = JSON.parse(raw) as unknown[];
        connection.sent.push(frame);
        const filter = frame[2] as { authors?: unknown } | undefined;
        if (frame[0] === "REQ" && filter?.authors !== undefined) {
          for (const post of options.ownPosts ?? []) connection.push(["EVENT", frame[1], post]);
          connection.push(["EOSE", frame[1]]);
        }
      },
      close: () => undefined,
    };
  };
  let nth = 0;
  const relay = new BuzzChannelRelay({
    relayUrl: "wss://relay.example.test",
    projectId: "demo",
    secretKey: cto,
    rooms: [ROOM],
    backlog: () => rows,
    store,
    ...(options.carry ? { carry: options.carry } : {}),
    ...(options.transcript === false ? {} : { transcriptCount: options.count ?? ((id: string) => counts.get(id) ?? 0) }),
    onNotification: options.onNotification ?? (async (n) => {
      notifications.push(n);
      const after = (options.arrival ?? (() => 0))(n, nth++);
      if (after === 0) take(n.meta["message_id"]!);
      else if (after !== null) scheduler.setTimeout(() => take(n.meta["message_id"]!), after);
    }),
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
  const emittedFor = (row: WindowRow) => receipts.filter((r) => r.type === "emitted" && "messageId" in r && r.messageId === row.messageId);
  const shown = () => notifications.filter((n) => n.meta["kind"] !== "CHANNEL_CHECK").map((n) => n.meta["message_id"]);
  const checks = () => notifications.filter((n) => n.meta["kind"] === "CHANNEL_CHECK");
  return { relay, rows, notifications, receipts, diagnostics, store, connect, tick, ring, take, emittedFor, shown, checks, scheduler };
};

describe("a young session is checked before any row is shown", () => {
  it("holds the rows until a check reaches the transcript, then shows each once, in order", async () => {
    const h = harness({ arrival: (n, nth) => (n.meta["kind"] === "CHANNEL_CHECK" && nth < 2 ? null : 0) });
    const rows = [rowOf(mention("one")), rowOf(mention("two")), rowOf(mention("three"))];
    await h.ring(...rows);
    expect(h.shown()).toEqual([]);
    expect(h.receipts).toEqual([]);
    await h.tick(11_000);
    expect(h.checks()).toHaveLength(3);
    expect(h.checks()[0]).toMatchObject({ content: CHANNEL_CHECK_TEXT, meta: { principal: "acp", kind: "CHANNEL_CHECK" } });
    expect(new Set(h.checks().map((n) => n.meta["message_id"])).size).toBe(3);
    expect(h.shown()).toEqual(rows.map((r) => r.messageId));
    expect(h.receipts.map((r) => "messageId" in r && r.messageId)).toEqual(rows.map((r) => r.messageId));
    expect(h.store.state()?.events.some(([id]) => id.startsWith("check_"))).toBe(false);
  });

  it("checks once a minute after twelve unseen checks", async () => {
    const h = harness({ arrival: (n) => (n.meta["kind"] === "CHANNEL_CHECK" ? null : 0) });
    await h.ring(rowOf(mention("waits")));
    await h.tick(12 * 5_100);
    expect(h.checks()).toHaveLength(13);
    await h.tick(30_000);
    expect(h.checks()).toHaveLength(13);
    await h.tick(31_000);
    expect(h.checks()).toHaveLength(14);
    expect(h.shown()).toEqual([]);
    h.relay.close();
  });

  it("takes a check whose transcript line comes late, whichever check it was", async () => {
    const h = harness({ arrival: (n) => (n.meta["kind"] === "CHANNEL_CHECK" ? 15_000 : 0) });
    const row = rowOf(mention("waits"));
    await h.ring(row);
    await h.tick(16_000);
    expect(h.checks().length).toBeLessThanOrEqual(4);
    expect(h.shown()).toEqual([row.messageId]);
  });

  it("stops checking a session whose transcript never shows one, and never shows it the row", async () => {
    const h = harness({ arrival: (n) => (n.meta["kind"] === "CHANNEL_CHECK" ? null : 0) });
    const row = rowOf(mention("waits"));
    await h.ring(row);
    await h.tick(12 * 5_100 + 8 * 60_100);
    expect(h.checks()).toHaveLength(CHECKS_IN_A_ROW);
    await h.tick(600_000);
    expect(h.checks()).toHaveLength(CHECKS_IN_A_ROW);
    expect(h.diagnostics.some((line) => line.includes("no channel check reached"))).toBe(true);
    await h.ring();
    expect(h.checks()).toHaveLength(CHECKS_IN_A_ROW + 1);
    expect(h.shown()).toEqual([]);
    // A line that turns up after all is taken at the next ring.
    h.take(h.checks()[0]!.meta["message_id"]!);
    await h.tick(200);
    expect(h.shown()).toEqual([row.messageId]);
  });

  it("sends no check when nothing waits, when the process is older than a minute, or when it took the session over", async () => {
    const idle = harness();
    await idle.relay.drain();
    expect(idle.notifications).toEqual([]);
    const old = harness();
    old.scheduler.advance(61_000);
    await old.ring(rowOf(mention("old process")));
    expect(old.checks()).toEqual([]);
    expect(old.shown()).toHaveLength(1);
    const swapped = harness({ carry: NO_CHECK });
    await swapped.ring(rowOf(mention("swapped")));
    expect(swapped.checks()).toEqual([]);
  });
});

describe("a row is shown once, and receipted only once the conversation took it", () => {
  it.each([6_000, 15_000, 35_000, 600_000])("a row taken %i ms late is shown once and receipted then, without holding the next past 5 s", async (late) => {
    const a = rowOf(mention("late"));
    const b = rowOf(mention("next"));
    const h = harness({ carry: NO_CHECK, arrival: (n) => (n.meta["message_id"] === a.messageId ? late : 0) });
    await h.ring(a, b);
    await h.tick(5_200);
    expect(h.shown()).toEqual([a.messageId, b.messageId]);
    expect(h.emittedFor(b)).toHaveLength(1);
    expect(h.emittedFor(a)).toEqual([]);
    await h.tick(late + 11_000 - 5_200);
    await h.relay.drain();
    expect(h.shown()).toEqual([a.messageId, b.messageId]);
    expect(h.emittedFor(a)).toHaveLength(1);
    expect(h.store.state()?.attempts ?? []).toEqual([]);
  });

  it("records the attempt before showing the row, and does not show it when the record cannot be written", async () => {
    const store = memoryStore();
    const row = rowOf(mention("recorded"));
    let recorded: readonly string[] | undefined;
    const h = harness({ carry: NO_CHECK, store, onNotification: async () => void (recorded = store.state()?.attempts) });
    await h.ring(row);
    expect(recorded).toEqual([row.messageId]);
    const failing = memoryStore();
    failing.failing(true);
    const f = harness({ carry: NO_CHECK, store: failing });
    await f.ring(rowOf(mention("unrecorded")));
    expect(f.notifications).toEqual([]);
    expect(f.diagnostics).toHaveLength(1);
  });

  it("never shows again a row a process before it recorded, also one that died before showing it; a late line still receipts it", async () => {
    const store = memoryStore();
    const row = rowOf(mention("crashed"));
    const first = harness({ carry: NO_CHECK, store, onNotification: () => new Promise<void>(() => undefined) });
    await first.ring(row);
    expect(store.state()?.attempts).toEqual([row.messageId]);
    const second = harness({ store });
    await second.ring(row);
    await second.tick(70_000);
    expect(second.notifications).toEqual([]);
    expect(second.receipts).toEqual([]);
    expect(second.diagnostics).toHaveLength(1);
    second.take(row.messageId);
    await second.tick(10_100);
    expect(second.emittedFor(row)).toHaveLength(1);
    expect(store.state()?.attempts ?? []).toEqual([]);
  });

  it("shows a carried notified message the transcript does not hold, and receipts without showing one it holds", async () => {
    const asked = mention("forwarded, never arrived");
    const held = rowOf(mention("already there"));
    const h = harness({ carry: { notified: [rowOf(asked).messageId, asked.id], work: [] } });
    h.take(held.messageId);
    await h.ring(rowOf(asked), held);
    expect(h.shown()).toEqual([rowOf(asked).messageId]);
    expect(h.emittedFor(held)).toHaveLength(1);
  });

  it("does not show a row from before this process that an earlier conversation of the folder already took", async () => {
    const dir = mkdtempSync(join(tmpdir(), "transcript-"));
    dirs.push(dir);
    const row: WindowRow = { messageId: "msg_fresh_relaunch", kind: "RUN_DISPATCH", principal: "acp", runId: "run_1", payload: {}, createdAt: 1_000 };
    writeFileSync(join(dir, "old.jsonl"), enqueue(row.messageId));
    const h = harness({ count: sessionTranscriptCounter(dir, "s1") });
    await h.ring(row);
    expect(h.notifications).toEqual([]);
    expect(h.emittedFor(row)).toHaveLength(1);
  });

  it("counts an acknowledgement of the shown message as taken", async () => {
    const asked = mention("ack me");
    const row = rowOf(asked);
    const h = harness({ carry: NO_CHECK, arrival: () => null });
    await h.ring(row);
    expect(h.relay.acknowledge({ room: ROOM, eventId: asked.id })).toEqual({ ok: true });
    await h.tick(200);
    expect(h.emittedFor(row)).toHaveLength(1);
  });

  it("ends a wait on handover, without a receipt", async () => {
    const h = harness({ carry: NO_CHECK, arrival: () => null });
    await h.ring(rowOf(mention("in flight")));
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

describe("a message shown again to a new incarnation (#1610)", () => {
  const again = (event: ReturnType<typeof mention>, incarnation: string) =>
    rowOf(event, { redelivered: { firstShownAt: "2026-12-22T10:00:00Z" }, incarnation });

  it("is a notice naming the event, never its text, shown once per incarnation, and can be answered", async () => {
    const asked = mention("deploy the thing");
    const h = harness({ carry: NO_CHECK });
    await h.ring(again(asked, "inc-1"));
    await h.relay.drain();
    expect(h.notifications).toHaveLength(1);
    const [notice] = h.notifications;
    expect(notice!.content).not.toContain("deploy the thing");
    expect(notice!.content).toContain(`--since ${LATER - 1} --before ${LATER + 1}`);
    expect(notice!.meta).toMatchObject({ event_id: asked.id, room: ROOM, redelivered: "unanswered", principal: "ceo" });
    expect(h.receipts).toMatchObject([{ type: "emitted", incarnation: "inc-1" }]);
    expect(h.relay.acknowledge({ room: ROOM, eventId: asked.id })).toEqual({ ok: true });
    await expect(h.relay.reply({ room: ROOM, eventId: asked.id, kind: "report", text: "done" })).resolves.toEqual({ ok: false, reason: "the relay connection is not up" });
    // A new incarnation is a new conversation, and its channel a new process over the same state.
    const next = harness({ carry: NO_CHECK, store: h.store });
    await next.ring(again(asked, "inc-2"));
    expect(next.notifications).toHaveLength(1);
  });

  it("is not shown again for an incarnation a process before recorded", async () => {
    const asked = mention("once");
    const row = again(asked, "inc-1");
    const h = harness({ carry: NO_CHECK, store: memoryStore({ events: [], attempts: [shownToIncarnation(row.messageId, "inc-1")] }) });
    await h.ring(row);
    expect(h.notifications).toEqual([]);
  });
});

describe("a message this CTO already answered while no channel was up", () => {
  const ownReply = (to: string, createdAt: number) =>
    finalizeEvent({ kind: 9, created_at: createdAt, tags: [["h", ROOM], ["e", to, "", "reply"], ["acp-kind", "report"]], content: "done" }, cto);

  it("is not shown, and its replied receipt is written", async () => {
    const asked = mention("before this process", 1_000);
    const answer = ownReply(asked.id, 1_500);
    const h = harness({ carry: NO_CHECK, ownPosts: [answer] });
    await h.connect();
    await h.ring(rowOf(asked));
    await h.relay.settled();
    expect(h.notifications).toEqual([]);
    expect(h.receipts).toMatchObject([{ type: "replied", parentEventId: asked.id, event: { id: answer.id } }]);
  });

  it("is shown when the own reply answers another message of the thread", async () => {
    const root = mention("root", 900);
    const asked = mention("follow-up", 1_000, [["e", root.id, "", "reply"]]);
    const h = harness({ carry: NO_CHECK, ownPosts: [ownReply(root.id, 1_500)] });
    await h.connect();
    await h.ring(rowOf(asked));
    await flush();
    expect(h.notifications.map((n) => n.content)).toEqual(["follow-up"]);
    expect(h.receipts.some((r) => r.type === "replied")).toBe(false);
  });
});

const enqueue = (id: string) =>
  `${JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: "t", content: `<channel source="acp-buzz-channel" principal="ceo" message_id="${id}">x</channel>` })}\n`;

describe("the channel state file", () => {
  it("loads a file from before attempts, and a file with attempts loads under the shared loader's rules", () => {
    const dir = mkdtempSync(join(tmpdir(), "channel-state-"));
    dirs.push(dir);
    const base = fileChannelStateStore(dir, "demo");
    const path = join(dir, "buzz-channel", "demo.state.json");
    base.save({ events: [["a".repeat(64), 1, "p", ROOM, "a".repeat(64), true, "ceo"]] });
    expect(withAttempts(base, path).load()).toEqual({ events: [["a".repeat(64), 1, "p", ROOM, "a".repeat(64), true, "ceo"]] });
    withAttempts(base, path).save({ events: [], attempts: ["msg_1"] });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ events: [], attempts: ["msg_1"] });
    expect(base.load()).toEqual({ events: [] });
    expect(withAttempts(base, path).load()).toEqual({ events: [], attempts: ["msg_1"] });
  });
});

describe("the transcript reader", () => {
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

  it("reads an older conversation in full, once, for a row from before it, but not one last written before that row", () => {
    const dir = folder();
    writeFileSync(join(dir, "old.jsonl"), enqueue("msg_old"));
    const count = sessionTranscriptCounter(dir, "s1");
    expect(count("msg_old", Math.floor(Date.now() / 1000) + 3_600)).toBe(0);
    expect(count("msg_old", 0)).toBe(1);
    expect(count("msg_old", 0)).toBe(1);
  });
});
