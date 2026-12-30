import { join } from "node:path";

import { afterAll, expect, it } from "vitest";

import { BuzzAdapter, type BuzzSendReceipt, type BuzzTransport } from "../../src/buzz/buzz-adapter.ts";
import { enqueueCeoNotice } from "../../src/ceo/ceo-incident-notices.ts";
import { Role, roleKeyFor } from "../../src/domain/types.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { bindCeo, makeHarness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * The daemon's Buzz delivery timer used to throw whenever one message of a pass failed, and the timer's back-off (up to five
 * minutes) then held every other message too. A failed message now pauses on its own retry time, and the timer keeps going.
 */
it("a notice the relay always refuses holds back neither the timer nor a notice queued after it", async () => {
  const h = makeHarness();
  const ceoSession = bindCeo(h);
  h.cp.db.run(`UPDATE sessions SET buzz_address = 'ceo-room', buzz_actor_id = 'ceo-key' WHERE session_id = ?`, [ceoSession]);
  const sent: string[] = [];
  const relay: BuzzTransport = {
    openChannel: async () => "ceo-room",
    available: async () => true,
    send: async (_channel, content, recipients): Promise<BuzzSendReceipt> => {
      if (content.includes('"bad"')) throw new Error('buzz send failed: {"error":"invalid_content","message":"refused"}');
      sent.push(content);
      return { eventId: `event-${sent.length}`, mentionPubkeys: [...recipients] };
    },
  };
  const buzz = new BuzzAdapter(h.cp.db, h.cp.clock, h.cp.audit, h.cp.sessions, h.cp.bindings, h.cp.outbox, relay);
  const daemon = h.cp.createDaemon({ stateDir: join(h.root, "state"), buzz, deliveryIntervalMs: 10, watchdogIntervalMs: 3_600_000 });
  const ceo = h.cp.bindings.active(roleKeyFor(Role.CEO))!;
  const queue = (key: string, payload: unknown) => {
    const queued = enqueueCeoNotice(h.cp.outbox, ceo, { idempotencyKey: key, runId: null, payload });
    if (!queued.allowed) throw new Error(queued.message);
    return queued.value.messageId;
  };
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    queue("bad-notice", { notification: "CRITICAL_SYSTEM_FAILURE", kind: "bad" });
    (daemon as unknown as { startTimers(): void }).startTimers();
    await wait(100);
    const good = queue("good-notice", { notification: "CRITICAL_SYSTEM_FAILURE", kind: "good" });
    for (let n = 0; n < 50 && sent.length === 0; n += 1) await wait(20);
    expect(sent.filter((content) => content.includes(good))).toHaveLength(1);
    expect(h.cp.db.all(`SELECT 1 FROM audit_events WHERE kind = 'DAEMON_TIMER_FAILED'
      AND json_extract(evidence_json, '$.timer') = 'buzz_delivery'`)).toEqual([]);
  } finally {
    await daemon.stop();
    h.cp.close();
  }
});
