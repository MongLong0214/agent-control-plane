/**
 * Invariant: an idempotency key names at most one outbox row, ever: enqueuing again under the key answers with that
 * row (a replay) or refuses, whatever state the row is in, so a settled message is never queued a second time.
 *
 * Proof: the unique index `outbox_idempotency` and the `outbox_no_replace` trigger (src/db/schema.sql:2225, :2213)
 * refuse a second row for any writer, and no product path deletes an outbox row (a holder message's row cannot be
 * deleted at all once it left PENDING: `outbox_departed_no_delete`, :2623). The test is exhaustive over the first row's
 * status × the same or a different request, through `Outbox.enqueue`, and checks the raw insert too.
 */
import { afterAll, describe, expect, it } from "vitest";

import type { OutboxStatus } from "../../src/domain/lifecycles.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { cleanupTempDirs, makeCore, seedRun, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const STATUSES: OutboxStatus[] = ["PENDING", "IN_FLIGHT", "SENT", "ACKED", "REJECTED", "EXPIRED"];

describe("an idempotency key names one outbox message", () => {
  it("answers a re-enqueue with the existing row or a refusal, in every status, and never writes a second row", () => {
    const core = makeCore();
    const seeded = seedRun({ db: core.db, clock: core.clock, repoPath: tempDir("acp-invariant-idempotency-"), claim: false });
    const enqueue = (key: string, goal: string) => core.outbox.enqueue({
      idempotencyKey: key, roleKey: seeded.roleKey, bindingGeneration: 1, targetSessionId: seeded.sessionId,
      runId: seeded.runId, kind: MessageKind.RUN_DISPATCH, payload: { goal },
    });
    for (const status of STATUSES) for (const goal of ["same", "different"]) {
      const key = `invariant-${status}-${goal}`;
      const first = enqueue(key, "same");
      if (!first.allowed) throw new Error(first.message);
      // The row is put in each status directly: which status it is in is the precondition, not what is under test.
      core.db.run(`UPDATE outbox SET status = ?, claim_token = CASE WHEN ? = 'IN_FLIGHT' THEN 'clm_t' END WHERE message_id = ?`,
        [status, status, first.value.messageId]);
      let again: ReturnType<typeof enqueue> | Error;
      try {
        again = enqueue(key, goal);
      } catch (error) {
        again = error as Error;
      }
      if (!(again instanceof Error) && again.allowed) expect(again.value.messageId, `${status} ${goal}`).toBe(first.value.messageId);
      expect(core.db.all(`SELECT 1 FROM outbox WHERE idempotency_key = ?`, [key]), `${status} ${goal}`).toHaveLength(1);
      expect(() => core.db.run(
        `INSERT INTO outbox (message_id, idempotency_key, role_key, binding_generation, target_session_id, kind, payload_json,
                             payload_digest, request_fingerprint, expires_at, created_at, status)
         SELECT 'msg_raw_copy', idempotency_key, role_key, binding_generation, target_session_id, kind, payload_json,
                payload_digest, request_fingerprint, expires_at, created_at, 'PENDING' FROM outbox WHERE message_id = ?`,
        [first.value.messageId],
      ), `${status} ${goal}`).toThrow();
    }
    core.db.close();
  });
});
