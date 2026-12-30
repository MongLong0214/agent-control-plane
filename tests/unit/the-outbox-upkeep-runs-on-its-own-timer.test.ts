import { afterAll, expect, it } from "vitest";
import { Daemon } from "../../src/daemon/daemon.ts";
import { Role, roleKeyFor } from "../../src/domain/types.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { bindCeo, makeHarness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * Packet U item 3: with the watchdog, the claims and the run passes gone, the outbox's own upkeep still runs on a serving
 * daemon: a row that passes its expiry after the start is expired by the `outbox_upkeep` timer, with no restart. A CEO
 * notice, a holder's message and an in-band row never expire by their window (`Outbox.expireOverdue`), so the row here is a
 * hand-off package to a session that is no adopted canonical runtime, which does.
 */
it("a row that expires while the daemon serves is expired by the upkeep timer", async () => {
  const h = makeHarness();
  bindCeo(h);
  const daemon = new Daemon(h.cp, { stateDir: tempDir("acp-outbox-upkeep-"), watchdogIntervalMs: 25 });
  try {
    expect((await daemon.start()).allowed).toBe(true);
    const ceo = h.cp.bindings.active(roleKeyFor(Role.CEO))!;
    const queued = h.cp.outbox.enqueue({
      idempotencyKey: "upkeep-handoff", roleKey: ceo.roleKey, bindingGeneration: ceo.bindingGeneration,
      targetSessionId: ceo.sessionId, runId: null, kind: MessageKind.HANDOFF_PACKAGE, payload: { note: "expires while serving" },
    });
    if (!queued.allowed) throw new Error(queued.message);
    h.cp.db.run(`UPDATE outbox SET expires_at = '2000-01-01T00:00:00.000Z' WHERE message_id = ?`, [queued.value.messageId]);
    const statusNow = () => h.cp.db.get<{ status: string }>(`SELECT status FROM outbox WHERE message_id = ?`, [queued.value.messageId])?.status;
    const deadline = Date.now() + 5_000;
    while (statusNow() !== "EXPIRED" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    expect(statusNow()).toBe("EXPIRED");
  } finally {
    await daemon.stop();
    h.cp.close();
  }
});
