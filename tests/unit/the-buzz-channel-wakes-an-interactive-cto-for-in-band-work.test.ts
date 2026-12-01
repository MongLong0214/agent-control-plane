import { readFileSync } from "node:fs";

import { afterAll, describe, expect, it } from "vitest";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";

import {
  BuzzChannelRelay,
  IN_BAND_POLL_MS,
  type ChannelNotification,
  type ChannelScheduler,
  type PendingInBandRow,
} from "../../src/buzz/buzz-channel.ts";
import { IN_BAND_WAKE_KINDS, inBandPendingReader, pendingInBandRows } from "../../src/buzz/buzz-channel-daemon-reads.ts";
import type { BuzzRelaySocketFactory } from "../../src/buzz/buzz-mention-subscriber.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { IN_BAND_KINDS } from "../../src/outbox/outbox.ts";
import { cleanupTempDirs, makeCore, makeRepo, seedRun } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * Nothing wakes an interactive CTO for an in-band row: the daemon writes to no session it does not drive, and the channel read only
 * Buzz messages. A RESUME_REVIEW sat PENDING for hours for a CTO that was idle, because only a CEO or owner message starts its turns.
 * The channel now tells the session, once per row, that one is waiting; the notice carries no instruction.
 */

const ROOM = "11111111-1111-4111-8111-111111111111";
const cto = generateSecretKey();

const scheduler = (): ChannelScheduler & { advance(ms: number): void } => {
  let ms = 2_000_000;
  let next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout: (fn, delay) => {
      timers.set(next, { at: ms + delay, fn });
      return next++;
    },
    clearTimeout: (handle) => void timers.delete(handle as number),
    nowSeconds: () => Math.floor(ms / 1000),
    advance(by) {
      const target = ms + by;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        ms = Math.max(ms, due[1].at);
        due[1].fn();
      }
      ms = target;
    },
  };
};

/** One channel process: a relay that accepts the channel when asked, whose queue answers `pending()`. */
const channel = (pending: () => readonly PendingInBandRow[], options: { failFirstNotice?: boolean } = {}) => {
  const notifications: ChannelNotification[] = [];
  const sched = scheduler();
  let failures = options.failFirstNotice === true ? 1 : 0;
  const sent: unknown[][] = [];
  let push: (frame: unknown[]) => void = () => undefined;
  const openSocket: BuzzRelaySocketFactory = (_url, handlers) => {
    push = (frame) => handlers.onFrame(JSON.stringify(frame));
    return { send: (frame) => void sent.push(JSON.parse(frame) as unknown[]), close: () => undefined };
  };
  const relay = new BuzzChannelRelay({
    relayUrl: "wss://relay.example.test",
    projectId: "demo",
    secretKey: cto,
    rooms: [ROOM],
    ceoPubkeys: () => [getPublicKey(generateSecretKey())],
    ownerPubkeys: [],
    pendingInBand: pending,
    onNotification: async (n) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("transport closed");
      }
      notifications.push(n);
    },
    openSocket,
    scheduler: sched,
  });
  /** The relay accepts the channel (or, with `accept` false, refuses its AUTH). Does not start the reminders: the client's initialize does. */
  const connect = async (accept = true): Promise<void> => {
    relay.start();
    push(["AUTH", "challenge-1"]);
    await relay.settled();
    const auth = sent.find((f) => f[0] === "AUTH") as [string, { id: string }];
    push(["OK", auth[1].id, accept, accept ? "" : "restricted: not allowed"]);
    await relay.settled();
  };
  /** The MCP client has completed its initialize: the entry starts the reminders here. */
  const initialize = async (): Promise<void> => {
    relay.startInBandNotices();
    await relay.settled();
  };
  const tick = async (ms = IN_BAND_POLL_MS): Promise<void> => {
    sched.advance(ms);
    await relay.settled();
  };
  return { relay, notifications, connect, initialize, tick };
};

const row = (messageId: string, kind = "RESUME_REVIEW"): PendingInBandRow => ({ messageId, kind });

describe("the channel tells its CTO that an in-band instruction is waiting", () => {
  it("sends one notice, from the channel itself, that names no sender and carries no instruction, and points at role_dispatch_pending", async () => {
    const c = channel(() => [row("msg_a55935782bb4499787be6f33")]);
    await c.connect();
    await c.initialize();
    expect(c.notifications).toHaveLength(1);
    const [notice] = c.notifications;
    expect(notice!.content).toMatch(/role_dispatch_pending/u);
    expect(notice!.meta).toMatchObject({ kind: "in_band_pending", in_band_kind: "RESUME_REVIEW", message_id: "msg_a55935782bb4499787be6f33", project: "demo" });
    // Never a CEO or owner identity, and nothing to reply under: it is not a Buzz event.
    expect(notice!.meta).not.toHaveProperty("sender_role");
    expect(notice!.meta).not.toHaveProperty("sender_pubkey");
    expect(notice!.meta).not.toHaveProperty("event_id");
    expect(notice!.meta).not.toHaveProperty("room");
    c.relay.close();
  });

  it("does not repeat a notice on later polls, and announces a row that appears later exactly once", async () => {
    let queue: PendingInBandRow[] = [row("msg_one")];
    const c = channel(() => queue);
    await c.connect();
    await c.initialize();
    await c.tick();
    await c.tick();
    expect(c.notifications.map((n) => n.meta["message_id"])).toEqual(["msg_one"]);
    queue = [row("msg_one"), row("msg_two", "RUN_DISPATCH")];
    await c.tick();
    await c.tick();
    expect(c.notifications.map((n) => n.meta["message_id"])).toEqual(["msg_one", "msg_two"]);
    c.relay.close();
  });

  it("does not announce a row again when it leaves the queue and comes back in the same process, and never once the channel is closed", async () => {
    let queue: PendingInBandRow[] = [row("msg_one")];
    const c = channel(() => queue);
    await c.connect();
    await c.initialize();
    queue = [];
    await c.tick();
    queue = [row("msg_one")];
    await c.tick();
    expect(c.notifications).toHaveLength(1);
    c.relay.close();
    queue = [row("msg_new")];
    await c.tick(IN_BAND_POLL_MS * 3);
    expect(c.notifications).toHaveLength(1);
  });

  it("tries again at the next poll when the session did not take the notice", async () => {
    const c = channel(() => [row("msg_one")], { failFirstNotice: true });
    await c.connect();
    await c.initialize();
    expect(c.notifications).toHaveLength(0);
    await c.tick();
    expect(c.notifications.map((n) => n.meta["message_id"])).toEqual(["msg_one"]);
    c.relay.close();
  });

  it("announces rows already pending when a channel process starts, for a restarted channel as for a first one", async () => {
    const queue = [row("msg_waiting_since_before_the_deploy")];
    const first = channel(() => queue);
    await first.connect();
    await first.initialize();
    first.relay.close();
    const restarted = channel(() => queue);
    await restarted.connect();
    await restarted.initialize();
    expect(first.notifications).toHaveLength(1);
    expect(restarted.notifications.map((n) => n.meta["message_id"])).toEqual(["msg_waiting_since_before_the_deploy"]);
    restarted.relay.close();
  });

  it("sends nothing before the client's initialize, however long the relay has been up, and the first reminder follows it", async () => {
    const c = channel(() => [row("msg_one")]);
    await c.connect();
    await c.tick(IN_BAND_POLL_MS * 3);
    expect(c.notifications).toHaveLength(0);
    await c.initialize();
    expect(c.notifications.map((n) => n.meta["message_id"])).toEqual(["msg_one"]);
    c.relay.close();
  });

  it("the entry starts the reminders only once the MCP initialized callback has run, and nowhere else", () => {
    // A worker serves only while the front says so, so the one call waits for both; only the initialized callback says the client is listening.
    const entry = readFileSync(new URL("../../src/cli/buzz-channel.ts", import.meta.url), "utf8");
    expect(entry.match(/startInBandNotices\(\)/gu)).toHaveLength(1);
    expect(entry).toMatch(/if \(relay === null \|\| !initialized\) return;\s*relay\.startInBandNotices\(\);/u);
    expect(entry.match(/initialized = true/gu)).toHaveLength(1);
    expect(entry).toMatch(/buildChannelMcpServer\([^]*?\(\) => \{\s*initialized = true;/u);
  });

  it("still reminds when the relay refuses the channel's AUTH, and keeps asking the queue", async () => {
    let reads = 0;
    let queue: PendingInBandRow[] = [row("msg_one")];
    const c = channel(() => {
      reads += 1;
      return queue;
    });
    await c.connect(false);
    await c.initialize();
    expect(c.notifications).toHaveLength(1);
    queue = [row("msg_one"), row("msg_two")];
    await c.tick(45_000);
    expect(reads).toBeGreaterThanOrEqual(4);
    expect(c.notifications.map((n) => n.meta["message_id"])).toEqual(["msg_one", "msg_two"]);
    c.relay.close();
  });

  it("a database that cannot be opened for one poll leaves what was announced alone, so nothing is announced twice", async () => {
    let openable = true;
    const open = () => openable
      ? { reads: { get: <T>() => ({ binding_generation: 1 }) as T, all: <T>() => [{ message_id: "msg_one", kind: "RESUME_REVIEW" }] as T[] }, close: () => undefined }
      : null;
    const c = channel(inBandPendingReader("/state", "demo", open));
    await c.connect();
    await c.initialize();
    expect(c.notifications).toHaveLength(1);
    openable = false;
    await c.tick();
    openable = true;
    await c.tick();
    await c.tick();
    expect(c.notifications.map((n) => n.meta["message_id"])).toEqual(["msg_one"]);
    c.relay.close();
  });

  it("a queue that cannot be read costs nothing: no notice, and the next poll asks again", async () => {
    let broken = true;
    const c = channel(() => {
      if (broken) throw new Error("database is locked");
      return [row("msg_one")];
    });
    await c.connect();
    await c.initialize();
    expect(c.notifications).toHaveLength(0);
    broken = false;
    await c.tick();
    expect(c.notifications).toHaveLength(1);
    c.relay.close();
  });
});

describe("what the channel reads from the daemon's queue for the wake", () => {
  const seed = () => {
    const core = makeCore();
    const seeded = seedRun({ db: core.db, clock: core.clock, repoPath: makeRepo() });
    const projectId = seeded.roleKey.slice("PRIMARY_CTO:".length);
    const enqueue = (key: string, kind: MessageKind, over: { generation?: number; roleKey?: string } = {}): string => {
      const queued = core.outbox.enqueue({
        idempotencyKey: key,
        roleKey: over.roleKey ?? seeded.roleKey,
        bindingGeneration: over.generation ?? seeded.generation,
        targetSessionId: seeded.sessionId,
        runId: seeded.runId,
        kind,
        payload: { runId: seeded.runId },
      });
      if (!queued.allowed) throw new Error(queued.message);
      return queued.value.messageId;
    };
    return { core, seeded, projectId, enqueue };
  };

  it("lists the PENDING in-band rows of the role's current binding, oldest first, and no payload", () => {
    const { core, projectId, enqueue } = seed();
    const first = enqueue("a", MessageKind.RESUME_REVIEW);
    const second = enqueue("b", MessageKind.RUN_DISPATCH);
    expect(pendingInBandRows(core.db, projectId)).toEqual([
      { messageId: first, kind: "RESUME_REVIEW" },
      { messageId: second, kind: "RUN_DISPATCH" },
    ]);
  });

  it("leaves out what the CTO would not be handed: a settled row, another generation's, another role's and a Buzz message", () => {
    const { core, seeded, projectId, enqueue } = seed();
    const mine = enqueue("mine", MessageKind.REVISION_REQUEST);
    const settled = enqueue("settled", MessageKind.RUN_DISPATCH);
    core.db.run("UPDATE outbox SET status = 'ACKED', acked_at = ? WHERE message_id = ?", [core.clock.nowIso(), settled]);
    const older = enqueue("older", MessageKind.RESUME_REVIEW);
    core.db.run("UPDATE outbox SET binding_generation = ? WHERE message_id = ?", [seeded.generation + 5, older]);
    enqueue("peer", MessageKind.PEER_MESSAGE);
    expect(pendingInBandRows(core.db, projectId).map((r) => r.messageId)).toEqual([mine]);
    expect(pendingInBandRows(core.db, "prj_someone_else")).toEqual([]);
  });

  it("reads through the outbox_role index, so another project's pending backlog does not slow the poll", () => {
    const { core, projectId, enqueue } = seed();
    enqueue("a", MessageKind.RESUME_REVIEW);
    let asked: { sql: string; params: unknown[] } | null = null;
    pendingInBandRows({
      get: (sql, params) => core.db.get(sql, params),
      all: (sql, params) => {
        asked = { sql, params: params ?? [] };
        return core.db.all(sql, params);
      },
    }, projectId);
    expect(asked).not.toBeNull();
    const plan = core.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${asked!.sql}`, asked!.params).map((step) => step.detail).join("\n");
    expect(plan).toMatch(/USING (COVERING )?INDEX outbox_role/u);
    expect(plan).not.toMatch(/outbox_pending/u);
  });

  it("lists exactly the kinds the outbox serves in band", () => {
    expect(new Set<string>(IN_BAND_WAKE_KINDS)).toEqual(new Set<string>(IN_BAND_KINDS));
  });

  it("opens the database for the one read and closes it again", () => {
    let opened = 0;
    let closed = 0;
    const read = inBandPendingReader("/state", "demo", () => {
      opened += 1;
      return { reads: { get: <T>() => ({ binding_generation: 1 }) as T, all: <T>() => [{ message_id: "msg_x", kind: "RUN_DISPATCH" }] as T[] }, close: () => void (closed += 1) };
    });
    expect(read()).toEqual([{ messageId: "msg_x", kind: "RUN_DISPATCH" }]);
    expect([opened, closed]).toEqual([1, 1]);
    // A database that cannot be opened is a failed read, not an empty queue.
    expect(() => inBandPendingReader("/state", "demo", () => null)()).toThrow(/could not be opened/u);
  });
});
