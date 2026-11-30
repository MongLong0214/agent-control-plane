import { afterAll, describe, expect, it } from "vitest";

import type { ControlPlane } from "../../src/app/control-plane.ts";
import { IngressGuard } from "../../src/ingress/ingress-guard.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { makeHarness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * #1444 deleted the Telegram long-poll consumer, which was the only writer and the only reader of
 * two pieces of owner-prompt state. A host upgraded from a build that ran it can still hold them:
 *
 * - `telegram_owner_prompts` rows, one per prompt Telegram accepted;
 * - `inbound_messages` reservations on channel `telegram-owner-prompt`, one per prompt send, in any
 *   of the three states the consumer used (PENDING, RETRYABLE, APPLIED).
 *
 * The rows below are shaped exactly as that consumer wrote them (`telegram-polling.ts` before
 * #1444: `insertOwnerPromptInTransaction`, and the reservation INSERT in `createOwnerPromptStore`).
 * The kept build reads neither. Nothing selects `telegram_owner_prompts`. No admit path writes the
 * reservation channel, so `IngressGuard.prune` never runs against it. The doctor's channel-agnostic
 * scan for unresolved turns needs a `turn_claim_json` that a reservation never had. So a build
 * restarted on such a database ignores them with no effect: no finding names them, no prune
 * removes them, and they are byte-for-byte what they were.
 */
const LEGACY_AT = "2026-06-01T00:00:00.000Z";
const LEGACY_RUN = "run_legacy_owner_prompt";
const LEGACY_DIGEST = `sha256:${"a".repeat(64)}`;

const reservation = (key: string, status: "PENDING" | "RETRYABLE" | "APPLIED", messageId?: number): string =>
  JSON.stringify({
    kind: "TELEGRAM_OWNER_PROMPT",
    status,
    key,
    runId: LEGACY_RUN,
    item: "owner confirms the candidate",
    chatId: "-100999",
    candidateSnapshotDigest: LEGACY_DIGEST,
    correlationId: `telegram:owner-gate:${key}`,
    ...(messageId === undefined ? {} : { messageId }),
  });

const seedLegacyState = (cp: ControlPlane): void => {
  cp.db.run(
    `INSERT INTO telegram_owner_prompts
       (chat_id, message_id, correlation_id, run_id, candidate_snapshot_digest, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    ["-100999", 901, "telegram:owner-gate:prompt:applied", LEGACY_RUN, LEGACY_DIGEST, LEGACY_AT],
  );
  for (const [key, status, messageId] of [
    ["prompt:pending", "PENDING", undefined],
    ["prompt:retryable", "RETRYABLE", undefined],
    ["prompt:applied", "APPLIED", 901],
  ] as const) {
    cp.db.run(
      `INSERT INTO inbound_messages (channel, nonce, actor, received_at, result_json)
       VALUES ('telegram-owner-prompt', ?, ?, ?, ?)`,
      [key, "-100999", LEGACY_AT, reservation(key, status, messageId)],
    );
  }
};

const legacyState = (cp: ControlPlane): unknown => ({
  prompts: cp.db.all(`SELECT * FROM telegram_owner_prompts ORDER BY chat_id, message_id`),
  reservations: cp.db.all(
    `SELECT * FROM inbound_messages WHERE channel = 'telegram-owner-prompt' ORDER BY nonce`,
  ),
});

describe("#1444 owner-prompt state left by the deleted long-poll consumer", () => {
  it("is ignored with no effect by the restarted build: no finding names it, nothing prunes or changes it", async () => {
    const before = makeHarness();
    seedLegacyState(before.cp);
    before.cp.close();

    // The upgrade: the kept build opens the database the old one wrote.
    const h = makeHarness({ root: before.root, repoPath: before.repoPath, clock: before.clock });
    try {
      const seeded = legacyState(h.cp);
      expect(seeded).toMatchObject({ prompts: [{ run_id: LEGACY_RUN }], reservations: [{}, {}, {}] });

      // Every channel the kept build admits on prunes its own expired rows on admission. The
      // reservations are older than any nonce TTL, so a prune that reached their channel would
      // delete them here.
      const guard = new IngressGuard(h.cp.db, h.cp.clock, h.cp.audit, {
        telegram: { allowedActors: ["owner"], allowedConversations: ["chat"] },
        buzz: { allowedActors: ["owner"], allowedConversations: ["room"] },
      });
      expect(guard.admit({ channel: "telegram", actor: "owner", conversation: "chat", nonce: "after-upgrade", payload: {} })
        .allowed).toBe(true);
      expect(guard.admit({ channel: "buzz", actor: "owner", conversation: "room", nonce: "after-upgrade", payload: {} })
        .allowed).toBe(true);

      const report = await h.cp.doctor.run("system");
      expect(JSON.stringify(report.findings)).not.toMatch(/telegram-owner-prompt|prompt:(pending|retryable|applied)|run_legacy_owner_prompt/);

      expect(legacyState(h.cp)).toEqual(seeded);
    } finally {
      h.cp.close();
    }
  });
});
