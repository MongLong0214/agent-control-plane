import { afterAll, describe, expect, it } from "vitest";

import { windowBacklog } from "../../src/buzz/buzz-channel-daemon-reads.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { OLD_RUN_ROW_WITHDRAWN } from "../../src/outbox/outbox.ts";
import { SELF_CLAIM_EXECUTOR_KIND } from "../../src/registry/canonical-self-claim.ts";
import { cleanupTempDirs, makeCore, makeRepo, seedRun } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * The run system's instructions are no longer written, and the query on `runs` that hid the rows of ended runs is gone.
 * A row of one still live in the database is never shown in a CTO's window and never sent: the first outbox sweep (the
 * daemon's start, and every send sweep before it selects) withdraws it, once, with a record of why.
 */

const RUN_KINDS = [
  MessageKind.RUN_DISPATCH, MessageKind.REVISION_REQUEST, MessageKind.ESCALATION_REPLY,
  MessageKind.RESUME_REVIEW, MessageKind.DRAIN_REQUEST, MessageKind.HANDOFF_PACKAGE,
];

const world = (canonical: boolean) => {
  const core = makeCore();
  const seeded = seedRun({ db: core.db, clock: core.clock, repoPath: makeRepo() });
  if (canonical) {
    core.db.run(`INSERT INTO actor_target_bindings (target_binding_id, target_actor_id, executor_kind, target_locator, target_locator_digest, bound_at)
      SELECT 'target-cto', actor_id, ?, 'conversation', 'sha256:conversation', 't' FROM assignments WHERE role_key = ?`,
    [SELF_CLAIM_EXECUTOR_KIND, seeded.roleKey]);
  }
  const to = { roleKey: seeded.roleKey, bindingGeneration: seeded.generation, targetSessionId: seeded.sessionId, runId: seeded.runId };
  const enqueue = (kind: MessageKind, key: string, payload: unknown): string => {
    const queued = core.outbox.enqueue({ ...to, idempotencyKey: key, kind, payload });
    if (!queued.allowed) throw new Error(queued.message);
    return queued.value.messageId;
  };
  const old = RUN_KINDS.map((kind) => enqueue(kind, `old-${kind}`, { kind }));
  const queued = core.outbox.enqueue({ ...to, runId: null, idempotencyKey: "notice", kind: MessageKind.CTO_NOTICE, payload: { notice: "n1", text: "still shown" } });
  if (!queued.allowed) throw new Error(queued.message);
  const notice = queued.value.messageId;
  return { core, seeded, old, notice };
};

describe("an instruction of the removed run system", () => {
  it("is not in the CTO's window, and the start's sweep withdraws it once", () => {
    const { core, seeded, old, notice } = world(true);
    expect(windowBacklog(core.db, seeded.projectId).map((row) => row.messageId)).toEqual([notice]);

    expect(core.outbox.withdrawRunRows()).toEqual(old);
    expect(old.map((id) => core.outbox.get(id)?.status)).toEqual(RUN_KINDS.map(() => "REJECTED"));
    expect(old.map((id) => core.db.get<{ reason_code: string }>(`SELECT reason_code FROM outbox WHERE message_id = ?`, [id])?.reason_code))
      .toEqual(RUN_KINDS.map(() => OLD_RUN_ROW_WITHDRAWN));
    expect(core.outbox.get(notice)?.status).toBe("PENDING");
    expect(core.audit.byKind(OLD_RUN_ROW_WITHDRAWN).map((event) => event.evidence)).toEqual([
      expect.objectContaining({ count: RUN_KINDS.length, messageIds: old }),
    ]);

    // Once: the upkeep timer's next sweep finds nothing more to withdraw.
    expect(core.outbox.withdrawRunRows()).toEqual([]);
    expect(core.audit.byKind(OLD_RUN_ROW_WITHDRAWN)).toHaveLength(1);
    expect(windowBacklog(core.db, seeded.projectId).map((row) => row.messageId)).toEqual([notice]);
  });

  it("is never sent: the send sweep withdraws it before it selects", () => {
    const { core, old, notice } = world(false);
    expect(core.outbox.claimDeliverable(50).map((message) => message.messageId)).toEqual([notice]);
    expect(old.map((id) => core.outbox.get(id)?.status)).toEqual(RUN_KINDS.map(() => "REJECTED"));
  });
});
