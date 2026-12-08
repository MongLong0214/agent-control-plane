/**
 * Invariant: an outbox message reaches a destination (its generation's room and recipient) at most once — however
 * delivery loops overlap, sends settle, and claim leases lapse — and a message that has left PENDING never goes back to
 * PENDING or IN_FLIGHT once it is SENT, ACKED, REJECTED or EXPIRED.
 *
 * Proof: exhaustive over every interleaving, up to the depth below, of: a delivery loop starting
 * (`BuzzAdapter.deliverPending`, which runs until it parks in the transport's send), the oldest parked send being
 * accepted, refused before anything left (ECONNREFUSED: retryable) or timing out (outcome unknown), and the clock
 * moving past the claim lease and the retry backoff. A send counts as possibly delivered once accepted or timed out;
 * a refused one delivered nothing. The outbox lifecycle table is enforced by trigger throughout, so every status write
 * those operations make takes a listed edge.
 */
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { BuzzAdapter, type BuzzSendReceipt, type BuzzTransport } from "../../src/buzz/buzz-adapter.ts";
import { ManualClock } from "../../src/core/clock.ts";
import { AuditLog } from "../../src/db/audit.ts";
import { Db } from "../../src/db/database.ts";
import { OUTBOX_LIFECYCLE } from "../../src/domain/lifecycles.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { Outbox } from "../../src/outbox/outbox.ts";
import { BindingRegistry } from "../../src/session/binding-registry.ts";
import { SessionRegistry } from "../../src/session/session-registry.ts";
import { cleanupTempDirs, seedRun, tempDir } from "../helpers/fixtures.ts";
import { explore } from "./explore.ts";
import { enforceLifecycles } from "./lifecycle-triggers.ts";

afterAll(cleanupTempDirs);

const LEASE_AND_BACKOFF_MS = 6 * 60 * 1000;
const SETTLED = new Set(["SENT", "ACKED", "REJECTED", "EXPIRED"]);

interface ParkedSend {
  destination: string;
  /** The claim the send was made under, read when it parked. */
  claimToken: string | null;
  resolve(receipt: BuzzSendReceipt): void;
  reject(error: Error): void;
}

interface Core {
  db: Db;
  clock: ManualClock;
  audit: AuditLog;
  outbox: Outbox;
  sessions: SessionRegistry;
  bindings: BindingRegistry;
}

interface World {
  core: Core;
  adapter: BuzzAdapter;
  messageId: string;
  parked: ParkedSend[];
  /** Possibly delivered sends, by destination. */
  landed: Map<string, number>;
  /** Every status the row has been observed in, in order. */
  statuses: string[];
}

/**
 * One database for every replay: a database takes most of a replay's time to build. Each replay queues its own message
 * under its own key and, when it ends, that message is set aside (REJECTED, unclaimed) so no later loop picks it up.
 */
let shared: { core: Core; seeded: ReturnType<typeof seedRun> } | null = null;
let replays = 0;
const sharedCore = () => {
  if (shared) return shared;
  // A file, not `:memory:`, so the lifecycle triggers can be installed beside the control plane's connection.
  const root = join(tempDir("acp-invariant-outbox-"), "state");
  mkdirSync(root);
  chmodSync(root, 0o700);
  const db = new Db(join(root, "state.sqlite"));
  enforceLifecycles(join(root, "state.sqlite"), [OUTBOX_LIFECYCLE]);
  const clock = new ManualClock();
  const audit = new AuditLog(db, clock);
  const outbox = new Outbox(db, clock, audit, () => false);
  const sessions = new SessionRegistry(db, clock, audit);
  const core = { db, clock, audit, outbox, sessions, bindings: new BindingRegistry(db, clock, audit, sessions, outbox) };
  const seeded = seedRun({ db: core.db, clock: core.clock, repoPath: tempDir("acp-invariant-outbox-"), claim: false });
  core.db.run(`UPDATE sessions SET buzz_address = 'room', buzz_actor_id = 'actor:cto' WHERE session_id = ?`, [seeded.sessionId]);
  shared = { core, seeded };
  return shared;
};
afterAll(() => shared?.core.db.close());

/** Lets a delivery loop run until it parks in a send or returns. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
};

const row = (world: World) => world.core.db.get<{
  status: string; attempts: number; failure_class: string | null; retry_eligible: number; claim_token: string | null;
  claimed_at: string | null; next_attempt_at: string | null;
}>(`SELECT status, attempts, failure_class, retry_eligible, claim_token, claimed_at, next_attempt_at FROM outbox WHERE message_id = ?`,
  [world.messageId])!;

const observe = (world: World): void => {
  const status = row(world).status;
  if (world.statuses.at(-1) !== status) world.statuses.push(status);
};

const fresh = (): World => {
  const { core, seeded } = sharedCore();
  const queued = core.outbox.enqueue({
    idempotencyKey: `invariant-dispatch-${++replays}`,
    roleKey: seeded.roleKey,
    bindingGeneration: 1,
    targetSessionId: seeded.sessionId,
    runId: seeded.runId,
    kind: MessageKind.RUN_DISPATCH,
    payload: { goal: "at most once" },
  });
  if (!queued.allowed) throw new Error(queued.message);
  const world = { core, messageId: queued.value.messageId, parked: [], landed: new Map(), statuses: [] } as unknown as World;
  const transport: BuzzTransport = {
    openChannel: async () => "room",
    available: async () => true,
    send: (channel, _content, recipients) => new Promise<BuzzSendReceipt>((resolve, reject) => {
      world.parked.push({ destination: `${channel}|${recipients.join(",")}`, claimToken: row(world).claim_token, resolve, reject });
    }),
  };
  world.adapter = new BuzzAdapter(core.db, core.clock, core.audit, core.sessions, core.bindings, core.outbox, transport);
  observe(world);
  return world;
};

const resolveOldest = async (world: World, outcome: "accept" | "refuse" | "timeout"): Promise<void> => {
  const send = world.parked.shift();
  if (!send) return;
  if (outcome !== "refuse") world.landed.set(send.destination, (world.landed.get(send.destination) ?? 0) + 1);
  if (outcome === "accept") send.resolve({ eventId: "evt_invariant", mentionPubkeys: [] });
  else send.reject(new Error(outcome === "refuse" ? "connect ECONNREFUSED 127.0.0.1:443" : "send timed out after 10000ms"));
  await settle();
};

const apply = async (world: World, op: string): Promise<void> => {
  switch (op) {
    case "loop":
      void world.adapter.deliverPending();
      await settle();
      break;
    case "accept":
    case "refuse":
    case "timeout":
      await resolveOldest(world, op);
      break;
    case "clock":
      world.core.clock.advance(LEASE_AND_BACKOFF_MS);
      break;
    default:
      throw new Error(`unknown op ${op}`);
  }
  observe(world);
};

/** What the operations read: the row, the destination record, the parked sends, and which deadlines have passed. */
const key = (world: World): string => {
  const now = world.core.clock.nowIso();
  const r = row(world);
  const destinations = world.core.db.all<{ outcome: string; sent_at: string }>(
    `SELECT outcome, sent_at FROM outbox_sent_destinations WHERE message_id = ? ORDER BY room, recipient`, [world.messageId],
  ).map((d) => `${d.outcome}:${Date.parse(now) - Date.parse(d.sent_at) >= 5 * 60 * 1000}`);
  return JSON.stringify({
    status: r.status, attempts: r.attempts, failure: r.failure_class, retry: r.retry_eligible,
    claimed: r.claim_token !== null,
    claimStale: r.claimed_at !== null && Date.parse(now) - Date.parse(r.claimed_at) >= 5 * 60 * 1000,
    retryDue: r.next_attempt_at !== null && r.next_attempt_at <= now,
    destinations,
    parked: world.parked.map((send) => send.claimToken !== null && send.claimToken === r.claim_token),
    landed: [...world.landed.values()],
    settledOnce: world.statuses.some((status) => SETTLED.has(status)),
  });
};

const check = (world: World, trace: readonly string[]): void => {
  for (const [destination, count] of world.landed) {
    expect(count, `${trace.join(" → ")}: ${count} possibly delivered sends to ${destination}`).toBeLessThanOrEqual(1);
  }
  const firstSettled = world.statuses.findIndex((status) => SETTLED.has(status));
  if (firstSettled >= 0) {
    const reopened = world.statuses.slice(firstSettled).filter((status) => !SETTLED.has(status));
    expect(reopened, `${trace.join(" → ")}: statuses ${world.statuses.join(" → ")}`).toEqual([]);
  }
};

describe("an outbox message reaches its destination at most once", () => {
  it("holds over every interleaving of delivery loops, send outcomes and lease expiry up to depth 7", async () => {
    const explored = await explore<World>({
      ops: ["loop", "accept", "refuse", "timeout", "clock"],
      depth: 7,
      fresh,
      apply,
      key,
      check,
      dispose: (world) => world.core.db.run(
        `UPDATE outbox SET status = 'REJECTED', claim_token = NULL, claimed_at = NULL
          WHERE message_id = ? AND status IN ('PENDING', 'IN_FLIGHT')`, [world.messageId]),
    });
    // Not vacuous: the reclaimed-lease and retried-send states were reached, and the triggers were live throughout.
    expect(explored.states).toBeGreaterThan(10);
    expect(() => shared!.core.db.run(`UPDATE outbox SET status = 'PENDING' WHERE status = 'REJECTED'`))
      .toThrow(/INVARIANT_LIFECYCLE_EDGE/);
  });
});
