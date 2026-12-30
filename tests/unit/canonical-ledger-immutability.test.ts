import { afterAll, describe, expect, it } from "vitest";

import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { makeHarness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * Raw SQL against the actor-target ledger: its bindings and attestations are history, and the schema refuses the
 * writes that would rewrite them. These are the counterexamples.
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
