import { afterAll, describe, expect, it } from "vitest";

import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { makeHarness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * Raw SQL against the canonical ledger. Nothing in ACP writes a canonical turn any more (#1551); the rows it holds
 * are history, and the schema still refuses the writes that would rewrite them. These are the counterexamples.
 */
type Harness = ReturnType<typeof makeHarness>;

const NOW = "2026-08-21T00:00:00.000Z";

const target = (h: Harness): string => {
  h.cp.db.run(
    `INSERT INTO sessions (session_id, incarnation, provider, model, lifecycle, created_at, updated_at)
     VALUES ('ses','inc','claude','opus','READY',?,?)`,
    [NOW, NOW],
  );
  h.cp.db.run(
    `INSERT INTO conversational_actors
       (actor_id, kind, current_session_id, current_session_incarnation, created_at)
     VALUES ('a','CEO','ses','inc',?)`,
    [NOW],
  );
  h.cp.db.run(
    `INSERT INTO actor_target_bindings
       (target_binding_id, target_actor_id, executor_kind, target_locator, target_locator_digest, bound_at)
     VALUES ('b','a','hermes','locator','digest',?)`,
    [NOW],
  );
  // The active role binding the attestation's generation names, so `claim()`'s currency check
  // (#666) has a current generation to find.
  h.cp.db.run(
    `INSERT INTO assignments
       (assignment_id, role_key, role, actor_id, session_id, session_incarnation,
        binding_generation, mode, status, created_at)
     VALUES ('asg','CEO:a','CEO','a','ses','inc',1,'PREFERRED','ACTIVE',?)`,
    [NOW],
  );
  h.cp.db.run(
    `INSERT INTO actor_target_attestations
       (target_attestation_id, target_binding_id, protocol_version, attestation_digest,
        executor_session_id, executor_session_incarnation, binding_generation, assignment_id,
        attested_at)
     VALUES ('t','b','v1','att','ses','inc',1,'asg',?)`,
    [NOW],
  );
  return "a";
};

describe("a binding and its attestations are append-only", () => {
  it("refuses to edit an attestation's generation", () => {
    // The one that matters for admission: `claim()` reads the latest attestation, so an editable
    // one lets a stale generation be presented as current.
    const h = makeHarness();
    target(h);

    expect(() =>
      h.cp.db.run(`UPDATE actor_target_attestations SET binding_generation = 9`),
    ).toThrow(/ACTOR_TARGET_ATTESTATION_APPEND_ONLY/);
  });

  it("refuses to delete a binding, which would free its locator for another actor", () => {
    const h = makeHarness();
    target(h);

    expect(() => h.cp.db.run(`DELETE FROM actor_target_bindings`)).toThrow(
      /ACTOR_TARGET_BINDING_IMMUTABLE/,
    );
  });
});

describe("an outcome may only be recorded under an authority that could have observed it", () => {
  const settledRow = (outcome: string, authority: string, auditId = 1) => `
    INSERT INTO canonical_turns
      (turn_request_id, target_actor_id, target_binding_id, target_attestation_id,
       executor_session_id, executor_session_incarnation, binding_generation,
       prompt_digest, claimed_at, claim_audit_event_id, lifecycle_state, outcome_kind, settled_at,
       resolution_authority, reason_code, evidence_digest)
    VALUES ('x','a','b','t','ses','inc',1,'p','${NOW}',${auditId},'SETTLED','${outcome}','${NOW}',
            '${authority}','OK','e')`;

  it("refuses COMPLETED under pre-dispatch authority", () => {
    // Measured before the CHECK existed: accepted. An authority that by definition saw nothing
    // run was recording a completion.
    const h = makeHarness();
    target(h);
    h.cp.db.run(`INSERT INTO audit_events (at, kind, evidence_json) VALUES (?, 'FIXTURE', '{}')`, [NOW]);

    expect(() => h.cp.db.run(settledRow("COMPLETED", "ACP_PRE_DISPATCH"))).toThrow();
  });

  it("refuses COMPLETED under ACP's own observation, because watching is not proving", () => {
    // The authority argument, as a constraint. ACP seeing a reply come back is real evidence and
    // is recorded as an observation — but a turn marked COMPLETED is never re-run, so getting it
    // wrong loses the owner's message rather than duplicating it.
    const h = makeHarness();
    target(h);

    expect(() => h.cp.db.run(settledRow("COMPLETED", "ACP_OBSERVED_HERMES_REPLY"))).toThrow();
  });
});
