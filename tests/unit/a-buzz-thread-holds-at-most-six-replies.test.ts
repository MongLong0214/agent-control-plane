import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import type * as NostrPure from "nostr-tools/pure";
import { describe, expect, it, vi } from "vitest";

import { BuzzChannelRelay, type ChannelReceipt, type ChannelScheduler, type ReplyInput, type ReplyOutcome, type WindowRow } from "../../src/buzz/buzz-channel.ts";
import { buildChannelMcpServer, CHANNEL_INSTRUCTIONS } from "../../src/buzz/buzz-channel-mcp.ts";
import { applyChannelReceipts, type ChannelQueueDeps, type ChannelQueueMessage } from "../../src/buzz/buzz-channel-queue.ts";
import type { BuzzRelaySocketFactory } from "../../src/buzz/buzz-mention-subscriber.ts";
import { allow, type Decision } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { outboxDeliveryReadback } from "../../src/outbox/outbox.ts";

/**
 * The owner's rule: one Buzz thread holds at most 6 replies. Past that the poster summarizes the thread and starts a new
 * top-level one. The CTO channel enforces it before it signs anything, and its reply tool can post that new top-level
 * message, which still answers the message it was written for.
 */

/** Every signature made in this file, the channel's included: a refusal before signing leaves the count where it was. */
const signing = vi.hoisted(() => ({ count: 0 }));
vi.mock("nostr-tools/pure", async (importOriginal) => {
  const actual = await importOriginal<typeof NostrPure>();
  return {
    ...actual,
    finalizeEvent: (...args: Parameters<typeof actual.finalizeEvent>) => {
      signing.count += 1;
      return actual.finalizeEvent(...args);
    },
  };
});

const ROOM = "11111111-1111-4111-8111-111111111111";
const NOW = 2_000;
const cto = generateSecretKey();
const ctoPub = getPublicKey(cto);
const ceo = generateSecretKey();
const ceoPub = getPublicKey(ceo);

type Signed = ReturnType<typeof finalizeEvent>;
let signedAt = NOW - 500;
const sign = (key: Uint8Array, tags: string[][], content: string, at = ++signedAt): Signed =>
  finalizeEvent({ kind: 9, created_at: at, tags, content }, key);

/** A clock whose timers fire only when the test moves it. */
const clock = (): ChannelScheduler & { advance(ms: number): void } => {
  let next = 1;
  const timers = new Map<number, () => void>();
  return {
    setTimeout: (fn) => {
      timers.set(next, fn);
      return next++;
    },
    clearTimeout: (handle) => void timers.delete(handle as number),
    nowSeconds: () => NOW,
    advance: () => {
      for (const [id, fn] of [...timers]) {
        timers.delete(id);
        fn();
      }
    },
  };
};

/**
 * A channel over a relay that keeps every event it takes and accepts every one. `relayer` says how it answers: whether it
 * acknowledges a publish at once, and how it answers a question for the events naming a thread's root (`#e`).
 */
const harness = async () => {
  const sent: unknown[][] = [];
  const receipts: ChannelReceipt[] = [];
  const notified: string[] = [];
  const stored = new Map<string, Signed>();
  const relayer = { autoAck: true, threads: "answer" as "answer" | "close" | "silent" };
  const rows: WindowRow[] = [];
  const scheduler = clock();
  let push: (frame: unknown[]) => void = () => undefined;
  const openSocket: BuzzRelaySocketFactory = (_url, handlers) => {
    push = (frame) => handlers.onFrame(JSON.stringify(frame));
    return {
      send: (raw) => {
        const frame = JSON.parse(raw) as unknown[];
        sent.push(frame);
        if (frame[0] === "EVENT") {
          const event = frame[1] as Signed;
          stored.set(event.id, event);
          if (relayer.autoAck) push(["OK", event.id, true, ""]);
        }
        const filter = frame[2] as { "#e"?: string[]; "#h"?: string[] } | undefined;
        if (frame[0] === "REQ" && Array.isArray(filter?.["#e"])) {
          if (relayer.threads === "close") push(["CLOSED", frame[1], "error: not now"]);
          if (relayer.threads !== "answer") return;
          for (const event of stored.values()) {
            const inRoom = event.tags.some((t) => t[0] === "h" && t[1] === filter["#h"]?.[0]);
            if (inRoom && event.tags.some((t) => t[0] === "e" && filter["#e"]!.includes(t[1]!))) push(["EVENT", frame[1], event]);
          }
          push(["EOSE", frame[1]]);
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
    onNotification: async (n) => void notified.push(n.meta["event_id"] ?? ""),
    onReceipt: (r) => {
      receipts.push(r);
      return true;
    },
    openSocket,
    scheduler,
  });
  relay.start();
  push(["AUTH", "challenge"]);
  await relay.settled();
  const auth = sent.find((f) => f[0] === "AUTH") as [string, { id: string }];
  push(["OK", auth[1].id, true, ""]);
  await relay.settled();
  /** Hands over the frames already due and the work they started. */
  const flush = async () => {
    for (let n = 0; n < 5; n += 1) {
      await relay.settled();
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return {
    relay,
    relayer,
    scheduler,
    notified,
    flush,
    /** What the relay already holds, written before this channel started. */
    seed: (...events: Signed[]) => {
      for (const event of events) stored.set(event.id, event);
    },
    /** The relay holds it, and the daemon routes it to the window and rings it (the CTO's own posts are never routed). */
    deliver: async (event: Signed) => {
      stored.set(event.id, event);
      if (event.pubkey !== ctoPub) rows.push({ messageId: `msg_${event.id.slice(0, 8)}`, kind: "PEER_MESSAGE", principal: "ceo", runId: null, event });
      await relay.drain();
      await relay.settled();
    },
    ack: async (id: string) => {
      push(["OK", id, true, ""]);
      await relay.settled();
    },
    published: () => sent.filter((f) => f[0] === "EVENT").map((f) => f[1] as Signed),
    threadQuestions: () => sent.filter((f) => f[0] === "REQ" && Array.isArray((f[2] as { "#e"?: unknown })["#e"])),
    replied: () => receipts.filter((r): r is Extract<ChannelReceipt, { type: "replied" }> => r.type === "replied"),
  };
};

type Harness = Awaited<ReturnType<typeof harness>>;

const posted = (outcome: ReplyOutcome): string => {
  if (!outcome.ok) throw new Error(`refused: ${outcome.reason}`);
  return outcome.eventId;
};

/** A CEO topic and six replies under it, three by this CTO and three by the CEO, each answering the one before. */
const fullThread = async (h: Harness) => {
  const root = sign(ceo, [["h", ROOM], ["p", ctoPub]], "the topic");
  await h.deliver(root);
  let last = root;
  for (let n = 1; n <= 3; n += 1) {
    const mine = posted(await h.relay.reply({ room: ROOM, eventId: last.id, kind: "report", text: `cto ${n}` }));
    last = sign(ceo, [["h", ROOM], ["e", root.id, "", "root"], ["e", mine, "", "reply"], ["p", ctoPub]], `ceo ${n}`);
    await h.deliver(last);
  }
  return { root, last };
};

describe("a Buzz thread holds at most six replies", () => {
  it("publishes replies one through six and refuses the seventh before anything is signed", async () => {
    const h = await harness();
    const root = sign(ceo, [["h", ROOM], ["p", ctoPub]], "the topic");
    await h.deliver(root);
    for (let n = 1; n <= 6; n += 1) {
      await expect(h.relay.reply({ room: ROOM, eventId: root.id, kind: "report", text: `reply ${n}` })).resolves.toMatchObject({ ok: true, ack: "ACCEPTED" });
    }
    expect(h.published()).toHaveLength(6);

    const signaturesBefore = signing.count;
    const seventh = await h.relay.reply({ room: ROOM, eventId: root.id, kind: "report", text: "reply 7" });
    expect(seventh).toMatchObject({ ok: false, reasonCode: "BUZZ_THREAD_REPLY_CAP_REACHED" });
    expect(seventh.ok ? "" : seventh.reason).toMatch(/6 replies.*new top-level message.*new_thread/u);
    expect(signing.count).toBe(signaturesBefore);
    expect(h.published()).toHaveLength(6);
    expect(h.replied()).toHaveLength(6);
  });

  it("counts a reply still waiting for the relay, so two sent at once cannot both take the last place", async () => {
    const h = await harness();
    const root = sign(ceo, [["h", ROOM], ["p", ctoPub]], "the topic");
    await h.deliver(root);
    for (let n = 1; n <= 5; n += 1) posted(await h.relay.reply({ room: ROOM, eventId: root.id, kind: "report", text: `reply ${n}` }));

    const [sixth, seventh] = await Promise.all([
      h.relay.reply({ room: ROOM, eventId: root.id, kind: "report", text: "reply 6" }),
      h.relay.reply({ room: ROOM, eventId: root.id, kind: "report", text: "reply 7" }),
    ]);
    expect(sixth).toMatchObject({ ok: true });
    expect(seventh).toMatchObject({ ok: false, reasonCode: "BUZZ_THREAD_REPLY_CAP_REACHED" });
    expect(h.published()).toHaveLength(6);
  });

  it("asks the relay for the whole thread when it has not heard all of it, and refuses the seventh it would otherwise post", async () => {
    const h = await harness();
    // A thread written before this channel started: only its sixth reply reaches the subscription.
    const root = sign(ceo, [["h", ROOM], ["p", ctoPub]], "the topic", NOW - 3_000);
    const earlier: Signed[] = [];
    let parent = root;
    for (let n = 1; n <= 5; n += 1) {
      parent = sign(n % 2 === 1 ? cto : ceo, [["h", ROOM], ["e", root.id, "", "root"], ["e", parent.id, "", "reply"]], `reply ${n}`, NOW - 3_000 + n);
      earlier.push(parent);
    }
    h.seed(root, ...earlier);
    const sixth = sign(ceo, [["h", ROOM], ["e", root.id, "", "root"], ["e", parent.id, "", "reply"], ["p", ctoPub]], "reply 6");
    await h.deliver(sixth);
    expect(h.notified).toEqual([sixth.id]);

    const signaturesBefore = signing.count;
    const seventh = await h.relay.reply({ room: ROOM, eventId: sixth.id, kind: "report", text: "reply 7" });
    expect(seventh).toMatchObject({ ok: false, reasonCode: "BUZZ_THREAD_REPLY_CAP_REACHED" });
    expect(signing.count).toBe(signaturesBefore);
    expect(h.published()).toEqual([]);
    expect(h.threadQuestions()).toHaveLength(1);
    expect(h.threadQuestions()[0]![2]).toMatchObject({ kinds: [9], "#e": [root.id], "#h": [ROOM] });
  });

  it.each([
    ["closes the question", "close"],
    ["never answers it", "silent"],
  ] as const)("refuses with its own reason, rather than risk a seventh, when the relay %s", async (_how, threads) => {
    const h = await harness();
    const root = sign(ceo, [["h", ROOM], ["p", ctoPub]], "the topic", NOW - 3_000);
    h.seed(root);
    const asked = sign(ceo, [["h", ROOM], ["e", root.id, "", "reply"], ["p", ctoPub]], "a reply in a thread this channel never saw start");
    await h.deliver(asked);
    h.relayer.threads = threads;

    const pending = h.relay.reply({ room: ROOM, eventId: asked.id, kind: "report", text: "answer" });
    await h.flush();
    h.scheduler.advance(0);
    const outcome = await pending;
    expect(outcome).toMatchObject({ ok: false, reasonCode: "BUZZ_THREAD_REPLY_COUNT_UNAVAILABLE" });
    expect(outcome.ok ? "" : outcome.reason).toMatch(/relay did not say how many replies.*rather than risk a seventh/u);
    expect(h.published()).toEqual([]);
  });

  it("counts its own reply once when the relay shows it back before acknowledging it", async () => {
    const h = await harness();
    const root = sign(ceo, [["h", ROOM], ["p", ctoPub]], "the topic");
    await h.deliver(root);
    for (let n = 1; n <= 4; n += 1) posted(await h.relay.reply({ room: ROOM, eventId: root.id, kind: "report", text: `reply ${n}` }));

    h.relayer.autoAck = false;
    const fifth = h.relay.reply({ room: ROOM, eventId: root.id, kind: "report", text: "reply 5" });
    await h.flush();
    // The relay's echo of the fifth on the subscription, before its OK.
    await h.deliver(h.published().at(-1)!);
    const sixth = h.relay.reply({ room: ROOM, eventId: root.id, kind: "report", text: "reply 6" });
    await h.flush();
    expect(h.published()).toHaveLength(6);
    for (const event of h.published().slice(4)) await h.ack(event.id);
    await expect(fifth).resolves.toMatchObject({ ok: true });
    await expect(sixth).resolves.toMatchObject({ ok: true });
  });

  it("counts every reply in the thread, the CEO's as well as this CTO's", async () => {
    const h = await harness();
    const { last } = await fullThread(h);
    expect(h.published()).toHaveLength(3);

    const signaturesBefore = signing.count;
    await expect(h.relay.reply({ room: ROOM, eventId: last.id, kind: "report", text: "cto 4" })).resolves.toMatchObject({
      ok: false,
      reasonCode: "BUZZ_THREAD_REPLY_CAP_REACHED",
    });
    expect(signing.count).toBe(signaturesBefore);
    expect(h.published()).toHaveLength(3);
  });
});

describe("a full thread is continued as a new top-level message", () => {
  it("is posted in the same room, signed as this CTO, with its kind, naming the old thread's root and the message it answers", async () => {
    const h = await harness();
    const { root, last } = await fullThread(h);

    const outcome = await h.relay.reply({ room: ROOM, eventId: last.id, kind: "report", text: "summary of the thread so far", newThread: true });
    expect(outcome).toMatchObject({ ok: true, ack: "ACCEPTED" });
    const started = h.published().at(-1)!;
    expect(started.id).toBe(posted(outcome));
    expect(started.pubkey).toBe(ctoPub);
    expect(started.kind).toBe(9);
    expect(verifyEvent(started)).toBe(true);
    // Top-level: no `e` tag, so the relay starts a thread with it; still addressed to the author of what it answers.
    expect(started.tags).toEqual([["h", ROOM], ["p", ceoPub], ["acp-kind", "report"], ["acp-continues", root.id, last.id]]);
    expect(h.replied().at(-1)).toMatchObject({ room: ROOM, parentEventId: last.id, event: { id: started.id } });

    // The new thread is one this CTO is in: the CEO's answer to it is delivered, and answered under it.
    const answer = sign(ceo, [["h", ROOM], ["e", started.id, "", "reply"]], "continue here");
    await h.deliver(answer);
    expect(h.notified.at(-1)).toBe(answer.id);
    await expect(h.relay.reply({ room: ROOM, eventId: answer.id, kind: "report", text: "continuing" })).resolves.toMatchObject({ ok: true });
    expect(h.published().at(-1)!.tags.filter((t) => t[0] === "e")).toEqual([["e", started.id, "", "root"], ["e", answer.id, "", "reply"]]);
  });

  it("completes the message it answers in the daemon's queue, as a threaded reply does", async () => {
    const h = await harness();
    const { last } = await fullThread(h);
    await h.relay.reply({ room: ROOM, eventId: last.id, kind: "report", text: "summary", newThread: true });
    const receipt = h.replied().at(-1)!;
    expect(receipt.event.tags.some((t) => t[0] === "e")).toBe(false);

    const holder = { roleKey: "PRIMARY_CTO:demo", bindingGeneration: 1, targetSessionId: "s", sessionIncarnation: "i" };
    let status: "SENT" | "ACKED" = "SENT";
    const ok: Decision<void> = allow(ReasonCode.OK, undefined);
    const deps: ChannelQueueDeps = {
      messages: (): ChannelQueueMessage[] =>
        status === "ACKED" ? [] : [{ messageId: "m1", delivery: outboxDeliveryReadback({ status, failureClass: null }), holder, eventId: last.id, room: ROOM }],
      boundActor: () => ctoPub,
      settleInBand: () => allow(ReasonCode.OK, false),
      deliver: () => ok,
      complete: () => {
        status = "ACKED";
        return ok;
      },
    };
    expect(applyChannelReceipts(deps, holder.roleKey, [receipt]).completed).toEqual(["m1"]);
  });
});

describe("the reply tool", () => {
  it("offers new_thread, tells the session the cap and the way out, and names the refusal's code", async () => {
    const calls: ReplyInput[] = [];
    const server = buildChannelMcpServer(async (input) => {
      calls.push(input);
      return calls.length === 1
        ? { ok: false, reasonCode: ReasonCode.BUZZ_THREAD_REPLY_CAP_REACHED, reason: "this thread already holds 6 replies" }
        : { ok: true, eventId: "ab".repeat(32), ack: "ACCEPTED" };
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "claude-code-stand-in", version: "0" }, { capabilities: {} });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

    const tool = (await client.listTools()).tools[0]!;
    expect((tool.inputSchema.properties as Record<string, { type?: string }>)["new_thread"]).toMatchObject({ type: "boolean" });
    expect(tool.inputSchema.required).toEqual(["room", "event_id", "kind", "text"]);
    expect(CHANNEL_INSTRUCTIONS).toMatch(/at most 6 replies/u);
    expect(CHANNEL_INSTRUCTIONS).toMatch(/new_thread/u);

    const args = { room: ROOM, event_id: "cd".repeat(32), kind: "report", text: "x" };
    const refused = await client.callTool({ name: "reply", arguments: args });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("BUZZ_THREAD_REPLY_CAP_REACHED: this thread already holds 6 replies");
    expect(calls[0]!.newThread).toBeUndefined();

    await expect(client.callTool({ name: "reply", arguments: { ...args, new_thread: true } })).resolves.toMatchObject({ content: [{ text: `posted ${"ab".repeat(32)}` }] });
    expect(calls[1]).toMatchObject({ newThread: true });
    await expect(client.callTool({ name: "reply", arguments: { ...args, new_thread: "yes" } })).resolves.toMatchObject({ isError: true });
    expect(calls).toHaveLength(2);
    await client.close();
  });
});
