import { afterAll, expect, it } from "vitest";
import { enqueueAdHocNotice, NotificationKind } from "../../src/ceo/ceo-incident-notices.ts";
import { Daemon } from "../../src/daemon/daemon.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { OLD_RUN_ROW_WITHDRAWN } from "../../src/outbox/outbox.ts";
import { cleanupTempDirs, seedRun, tempDir } from "../helpers/fixtures.ts";
import { bindCeo, makeHarness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * Packet U item 2: the old run system's rows still waiting in the outbox (a RUN_DISPATCH for a run nothing will move again,
 * PENDING or SENT and never answered) never reach a CTO once nothing asks `runs` about them: the daemon's start withdraws
 * each once, REJECTED with OLD_RUN_ROW_WITHDRAWN, and a CTO is shown only PENDING and SENT rows. The flow engine's rows
 * name no run and are left alone. A second start finds nothing more to withdraw.
 */
it("withdraws the old run rows once at start, and leaves the rows that name no run", async () => {
  const h = makeHarness();
  const run = seedRun({ db: h.cp.db, clock: h.clock, repoPath: h.repoPath, claim: false });
  bindCeo(h);
  const dispatch = (key: string) => {
    const queued = h.cp.outbox.enqueue({
      idempotencyKey: key, roleKey: run.roleKey, bindingGeneration: run.generation, targetSessionId: run.sessionId,
      runId: run.runId, kind: MessageKind.RUN_DISPATCH, payload: { runId: run.runId },
    });
    if (!queued.allowed) throw new Error(queued.message);
    return queued.value.messageId;
  };
  const pending = dispatch("old-dispatch-pending");
  const sent = dispatch("old-dispatch-sent");
  h.cp.db.run(`UPDATE outbox SET status = 'SENT', sent_at = ? WHERE message_id = ?`, [h.clock.nowIso(), sent]);
  const notice = enqueueAdHocNotice(h.cp, NotificationKind.CRITICAL_SYSTEM_FAILURE, null, { whyItMatters: "names no run" });
  if (!notice.allowed) throw new Error(notice.message);
  // A CEO notice about one of the old runs goes with them; an owner's message that names one stays.
  const runNotice = enqueueAdHocNotice(h.cp, NotificationKind.CRITICAL_SYSTEM_FAILURE, run.runId, { whyItMatters: "names a run" });
  if (!runNotice.allowed) throw new Error(runNotice.message);
  const owner = h.cp.outbox.enqueue({ idempotencyKey: "owner-names-run", roleKey: run.roleKey, bindingGeneration: run.generation,
    targetSessionId: run.sessionId, runId: run.runId, kind: MessageKind.OWNER_MESSAGE, payload: { text: "about that run" } });
  if (!owner.allowed) throw new Error(owner.message);
  const statusOf = (id: string) => h.cp.db.get<{ status: string; reason_code: string | null }>(
    `SELECT status, reason_code FROM outbox WHERE message_id = ?`, [id]);
  const kept = h.cp.db.get<{ message_id: string }>(`SELECT message_id FROM outbox WHERE run_id IS NULL AND kind = 'CEO_NOTIFICATION'`)!.message_id;

  const first = new Daemon(h.cp, { stateDir: tempDir("acp-old-run-rows-") });
  try {
    expect((await first.start()).allowed).toBe(true);
    expect(statusOf(pending)).toEqual({ status: "REJECTED", reason_code: OLD_RUN_ROW_WITHDRAWN });
    expect(statusOf(sent)).toEqual({ status: "REJECTED", reason_code: OLD_RUN_ROW_WITHDRAWN });
    expect(statusOf(kept)?.status).toBe("PENDING");
    expect(statusOf(owner.value.messageId)?.status).toBe("PENDING");
    expect(h.cp.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM outbox WHERE run_id IS NOT NULL AND kind <> 'OWNER_MESSAGE' AND status IN ('PENDING', 'IN_FLIGHT', 'SENT')`,
    )?.n).toBe(0);
    expect(h.cp.audit.byKind(OLD_RUN_ROW_WITHDRAWN)).toHaveLength(1);
  } finally {
    await first.stop();
  }

  const second = new Daemon(h.cp, { stateDir: tempDir("acp-old-run-rows-again-") });
  try {
    expect((await second.start()).allowed).toBe(true);
    expect(h.cp.audit.byKind(OLD_RUN_ROW_WITHDRAWN)).toHaveLength(1);
  } finally {
    await second.stop();
    h.cp.close();
  }
});
