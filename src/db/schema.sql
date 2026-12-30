-- Agent Control Plane — persistence model.
--
-- PRD §30. Table count is not a quality goal: a table exists only where there is an
-- independent lifecycle, an integrity constraint that needs enforcing, or a query that
-- cannot be answered from a JSON blob. Each table below carries its justification.
--
-- Explicitly excluded (PRD §30.4): event sourcing, audit hash chain, generic policy DSL,
-- distributed consensus, cloud DB.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = FULL;

-- ---------------------------------------------------------------------------
-- manifests
--   Lifecycle: portable project contract, immutable, outlives any single run.
--   Integrity: content is addressed by its own canonical digest (§30.2 #10 — the
--   active manifest digest must be an immutable artifact reference).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS manifests (
  digest        TEXT PRIMARY KEY,
  schema_id     TEXT NOT NULL,
  content_json  TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  CHECK (digest LIKE 'sha256:%')
);

-- CP-HI-03 — an approved contract cannot be edited after approval; verification pins this digest.
CREATE TRIGGER IF NOT EXISTS manifests_immutable
BEFORE UPDATE ON manifests
BEGIN
  SELECT RAISE(ABORT, 'MANIFEST_IMMUTABLE');
END;

-- CP-HI-06 — same census, same hole: a manifest is immutable and REPLACE rewrote it by digest.
CREATE TRIGGER IF NOT EXISTS manifests_no_replace
BEFORE INSERT ON manifests
WHEN EXISTS (SELECT 1 FROM manifests WHERE digest = NEW.digest)
BEGIN
  SELECT RAISE(ABORT, 'MANIFEST_NO_REPLACE');
END;

-- ---------------------------------------------------------------------------
-- projects  (PRD §9.1)
--   Holds identity + activation reference only. NOT a copy of the manifest.
--   activity is DERIVED from primary CTO binding presence and is therefore not
--   stored as an independent column; availability comes from runtime health.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS projects (
  project_id             TEXT PRIMARY KEY,
  name                   TEXT NOT NULL,
  active_manifest_digest TEXT REFERENCES manifests(digest),
  availability           TEXT NOT NULL DEFAULT 'HEALTHY'
                           CHECK (availability IN ('HEALTHY','DEGRADED','UNAVAILABLE')),
  buzz_address           TEXT,
  retired_at             TEXT,
  supersedes_project_id  TEXT REFERENCES projects(project_id),
  suspended              INTEGER NOT NULL DEFAULT 0 CHECK (suspended IN (0,1)),
  created_at             TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- repositories  (PRD §9.2, Integration §11)
--   Machine-local binding SSOT. Absolute checkout paths live here and nowhere
--   else — never in a committed manifest.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS repositories (
  repository_id          TEXT PRIMARY KEY,
  identity               TEXT NOT NULL,     -- normalized remote identity
  checkout_path          TEXT NOT NULL,            -- absolute, machine-local
  project_id             TEXT REFERENCES projects(project_id) ON DELETE SET NULL,
  repository_role        TEXT,                     -- 'primary' | 'secondary' | ...
  trust_class            TEXT NOT NULL DEFAULT 'OWNER_TRUSTED'
                           CHECK (trust_class IN ('OWNER_TRUSTED','UNTRUSTED')),
  active_manifest_digest TEXT REFERENCES manifests(digest),
  observed_remote_url    TEXT,
  last_observed_head     TEXT,
  last_observed_at       TEXT,
  drift_state            TEXT NOT NULL DEFAULT 'UNKNOWN'
                           CHECK (drift_state IN ('UNKNOWN','IN_SYNC','DRIFTED')),
  retired_at             TEXT,
  registration           TEXT NOT NULL DEFAULT 'REGISTERED'
                           CHECK (registration IN ('REGISTERED','TEMPORARY')),
  temporary_for_run      TEXT,                     -- §16.3 run-scoped binding
  created_at             TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS repositories_project ON repositories(project_id);

-- A checkout is a machine-local identity binding, not an alias that two repository
-- identities may claim. Sharing it would let write guards disagree about provenance.
CREATE UNIQUE INDEX IF NOT EXISTS repositories_checkout_path ON repositories(checkout_path) WHERE retired_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS repositories_active_identity ON repositories(identity) WHERE retired_at IS NULL;

-- ---------------------------------------------------------------------------
-- sessions  (PRD §9.3, §5.5, §5.6)
--   A runtime session, not an organisational identity. BUSY is derived from owned
--   active runs and deliberately absent from the lifecycle enum.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sessions (
  session_id     TEXT PRIMARY KEY,
  incarnation    TEXT NOT NULL,
  provider       TEXT NOT NULL,
  model          TEXT NOT NULL,
  effort         TEXT,
  lifecycle      TEXT NOT NULL
                   CHECK (lifecycle IN ('STARTING','READY','DRAINING','STOPPED','ERROR')),
  buzz_address   TEXT,
  -- §27.2 — the Buzz *actor* identity this session speaks as, which is not the same fact
  -- as `buzz_address`: an address is a shared routing destination anybody can name, so it
  -- can never authorize an inbound message. This column is the separately authenticated
  -- identity an inbound actor is resolved through, and it is written only by
  -- SessionRegistry.bindBuzzActor, which requires the session secret plus an ingress
  -- authenticator that vouches for the actor id.
  buzz_actor_id  TEXT,
  -- Never retain the session secret itself. The hash is enough to bind a local
  -- handshake while keeping credentials out of durable state (§31.5).
  session_secret_hash TEXT,
  -- #246 C1b (schema v42) — how many times this session's credential was rotated in place. It moves
  -- only together with the secret, by exactly one, on the same READY row and incarnation; see
  -- `sessions_secret_hash_immutable` and `sessions_credential_epoch_rotation` below.
  credential_epoch INTEGER NOT NULL DEFAULT 0 CHECK (credential_epoch >= 0),
  os_pid         INTEGER,
  -- CP-HI-04 — a pid alone does not identify a process. Pids are reused, and this column is
  -- resolved back to a session inside assertReviewerIndependence, so a reused pid could hide a
  -- producer and let it review its own run (#505). The start time makes the pair unique for as
  -- long as the process lives.
  os_process_started_at TEXT,
  workdir        TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  stopped_at     TEXT
);

-- CP-HI-02 — incarnation is the session's identity; rewriting it re-points every receipt that named it.
-- §30.2 #3 — session incarnation is immutable for the life of the session row.
CREATE TRIGGER IF NOT EXISTS sessions_incarnation_immutable
BEFORE UPDATE OF incarnation ON sessions
WHEN NEW.incarnation <> OLD.incarnation
BEGIN
  SELECT RAISE(ABORT, 'SESSION_INCARNATION_IMMUTABLE');
END;

-- CP-HI-06 — the session credential, rewritable by an ordinary statement.
--
-- Every guard on this table is `BEFORE UPDATE OF <column>`, and `INSERT OR REPLACE` is a delete
-- and an insert: no UPDATE fires, so none of them sees it. `recursive_triggers` does not help
-- either — it makes the implicit delete fire DELETE triggers, and this table has none. Measured
-- on ACP's own connection, which sets that pragma ON:
--
--   UPDATE session_secret_hash  -> refused
--   INSERT OR REPLACE           -> hash, incarnation, Buzz channel identity and workdir rewritten
--
-- The comment above `sessions_secret_hash_immutable` says a rewritable hash lets a local caller
-- mint itself a new credential. That was true and the guard did not cover the statement that
-- does it.
CREATE TRIGGER IF NOT EXISTS sessions_no_replace
BEFORE INSERT ON sessions
WHEN EXISTS (
  SELECT 1 FROM sessions
   WHERE (session_id = NEW.session_id)
           OR (buzz_actor_id = NEW.buzz_actor_id AND (buzz_actor_id IS NOT NULL AND lifecycle IN ('STARTING','READY','DRAINING')) AND (NEW.buzz_actor_id IS NOT NULL AND NEW.lifecycle IN ('STARTING','READY','DRAINING')))
)
BEGIN
  SELECT RAISE(ABORT, 'SESSION_NO_REPLACE');
END;

-- CP-HI-02 — a rotated secret would let a second peer inherit an established session's authority.
-- An issued session secret cannot be cleared, and it is replaced only by a rotation: the peer that
-- holds the plaintext is the only thing that proves an MCP caller is this session, so a hash any
-- statement could rewrite would let a local caller mint itself a new credential.
--
-- #246 C1b (schema v42) — a rotation is the one legitimate replacement: the same statement moves
-- `credential_epoch` up by exactly one and writes a different, non-null hash, on a READY row that
-- keeps its session id and incarnation. Every other change of the hash is refused as before. A
-- respawn still issues a new session row; a rotation keeps the conversation and its row.
CREATE TRIGGER IF NOT EXISTS sessions_secret_hash_immutable
BEFORE UPDATE OF session_secret_hash ON sessions
WHEN OLD.session_secret_hash IS NOT NULL
  AND (NEW.session_secret_hash IS NULL OR NEW.session_secret_hash <> OLD.session_secret_hash)
  AND NOT (NEW.credential_epoch = OLD.credential_epoch + 1
           AND NEW.session_id = OLD.session_id
           AND NEW.incarnation = OLD.incarnation
           AND OLD.lifecycle = 'READY' AND NEW.lifecycle = 'READY')
BEGIN
  SELECT RAISE(ABORT, 'SESSION_SECRET_HASH_IMMUTABLE');
END;

-- CP-HI-02 — #246 C1b (schema v42): the credential epoch is what an authenticated connection is fenced by, so
-- it moves only as part of a rotation: up by exactly one, together with a new non-null secret, on
-- the same READY row and incarnation. It never moves back, never skips, and never moves alone.
CREATE TRIGGER IF NOT EXISTS sessions_credential_epoch_rotation
BEFORE UPDATE OF credential_epoch ON sessions
WHEN NEW.credential_epoch <> OLD.credential_epoch
  AND NOT (NEW.credential_epoch = OLD.credential_epoch + 1
           AND OLD.session_secret_hash IS NOT NULL
           AND NEW.session_secret_hash IS NOT NULL
           AND NEW.session_secret_hash <> OLD.session_secret_hash
           AND NEW.session_id = OLD.session_id
           AND NEW.incarnation = OLD.incarnation
           AND OLD.lifecycle = 'READY' AND NEW.lifecycle = 'READY')
BEGIN
  SELECT RAISE(ABORT, 'SESSION_CREDENTIAL_EPOCH_INVALID');
END;

-- CP-HI-02 — #246 C1b (schema v42): a session row begins at epoch 0; an epoch is a count of rotations this
-- row went through, and a row inserted ahead of its own history would fence connections by
-- rotations that never happened.
CREATE TRIGGER IF NOT EXISTS sessions_credential_epoch_starts_at_zero
BEFORE INSERT ON sessions
WHEN NEW.credential_epoch <> 0
BEGIN
  SELECT RAISE(ABORT, 'SESSION_CREDENTIAL_EPOCH_INVALID');
END;

-- Only one *live* session may speak as a given Buzz channel identity. Two live sessions holding the
-- same actor id would make inbound resolution ambiguous, which is how an actor could be
-- routed onto a role it never held. Terminal sessions are excluded so a respawn can
-- re-register the actor the stopped incarnation used.
CREATE UNIQUE INDEX IF NOT EXISTS sessions_buzz_actor
  ON sessions(buzz_actor_id)
  WHERE buzz_actor_id IS NOT NULL AND lifecycle IN ('STARTING','READY','DRAINING');

-- CP-HI-02 — channel identity is write-once, so allowlist membership cannot be moved onto a live session.
-- An actor binding is write-once. If it could be rewritten, one authenticated write would
-- be enough to later re-point an authenticated actor identity at a different session and
-- inherit whatever role that session holds.
CREATE TRIGGER IF NOT EXISTS sessions_buzz_actor_immutable
BEFORE UPDATE OF buzz_actor_id ON sessions
WHEN OLD.buzz_actor_id IS NOT NULL
  AND (NEW.buzz_actor_id IS NULL OR NEW.buzz_actor_id <> OLD.buzz_actor_id)
BEGIN
  SELECT RAISE(ABORT, 'SESSION_BUZZ_ACTOR_IMMUTABLE');
END;

-- A runtime's workdir is a durable fact used when a session is routed again. Once a
-- provisioned session records it, callers may not rewrite or clear it behind the runtime's
-- back; a new process gets a new session row instead.
-- CP-HI-01 — a session's managed workdir is fixed at admission; a moved root would put
-- agent writes outside the boundary the Guard was told to enforce.
CREATE TRIGGER IF NOT EXISTS sessions_workdir_immutable
BEFORE UPDATE OF workdir ON sessions
WHEN OLD.workdir IS NOT NULL
  AND (NEW.workdir IS NULL OR NEW.workdir <> OLD.workdir)
BEGIN
  SELECT RAISE(ABORT, 'SESSION_WORKDIR_IMMUTABLE');
END;

-- ---------------------------------------------------------------------------
-- conversational_actors  (#449)
--   The long-lived counterpart that owns a transcript. A session is a replaceable model
--   runtime; the actor is what survives replacing one. Failover moves current_session_id
--   here and leaves the binding — and therefore binding_generation — alone.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS conversational_actors (
  actor_id                    TEXT PRIMARY KEY,
  kind                        TEXT NOT NULL
                                CHECK (kind IN ('CEO','BOOTSTRAP_CTO','PRIMARY_CTO',
                                                'BLIND_REVIEWER','WORKER',
                                                'OPTIONAL_ADVERSARIAL_REVIEWER')),
  current_session_id          TEXT REFERENCES sessions(session_id),
  current_session_incarnation TEXT,
  created_at                  TEXT NOT NULL,
  retired_at                  TEXT,
  retired_reason              TEXT,
  CHECK ((current_session_id IS NULL) = (current_session_incarnation IS NULL)),
  CHECK ((retired_at IS NULL) = (retired_reason IS NULL))
);

CREATE INDEX IF NOT EXISTS conversational_actors_session
  ON conversational_actors(current_session_id);

-- CP-HI-08 — an actor's runtime may only ever point at a READY session (#493).
--
-- task_executions_worker_binding_required used to rest on assignments.session_id, which is
-- immutable under assignments_generation_immutable. After #493 it rests on this column, which is
-- mutable — so the guard would have traded an enforced dependency for a conventional one, and a
-- convention is what CP-HI-08 exists to catch. This makes it enforced again: nothing can repoint
-- an actor at a session that is not ready to work, whatever writes it.
CREATE TRIGGER IF NOT EXISTS conversational_actors_runtime_ready
BEFORE UPDATE OF current_session_id ON conversational_actors
WHEN NEW.current_session_id IS NOT NULL
 AND NEW.current_session_id IS NOT OLD.current_session_id
 AND NOT EXISTS (
   SELECT 1 FROM sessions
    WHERE session_id = NEW.current_session_id AND lifecycle = 'READY'
 )
BEGIN
  SELECT RAISE(ABORT, 'ACTOR_RUNTIME_NOT_READY');
END;

-- CP-HI-04 / #666 round 7 — `current_session_incarnation` is a copy of `sessions.incarnation`
-- for whatever session `current_session_id` names; nothing enforced that the two stayed equal.
-- A plain `UPDATE conversational_actors SET current_session_incarnation = ?` fires no existing
-- trigger — `conversational_actors_runtime_ready` above watches `current_session_id` alone — so
-- an incarnation that never existed could sit beside a real, READY session id, and a query
-- trusting the copy would admit through it. `sessions.incarnation` is immutable for a session's
-- lifetime (`sessions_incarnation_immutable`), so this is the one value the copy could ever
-- honestly be; refused at both the insert that first sets the pointer and any later update of
-- either column, since watching only one would let a caller move it alone and leave the other
-- disagreeing with the row `current_session_id` names.
CREATE TRIGGER IF NOT EXISTS conversational_actors_incarnation_matches_session_on_insert
BEFORE INSERT ON conversational_actors
WHEN NEW.current_session_id IS NOT NULL
 AND EXISTS (
   SELECT 1 FROM sessions
    WHERE session_id = NEW.current_session_id
      AND incarnation <> NEW.current_session_incarnation
 )
BEGIN
  SELECT RAISE(ABORT, 'ACTOR_SESSION_INCARNATION_MISMATCH');
END;

-- CP-HI-04 — the update half of the same rule: a later write must not move the pointer away
-- from the session's own incarnation either.
CREATE TRIGGER IF NOT EXISTS conversational_actors_incarnation_matches_session_on_update
BEFORE UPDATE OF current_session_id, current_session_incarnation ON conversational_actors
WHEN NEW.current_session_id IS NOT NULL
 AND EXISTS (
   SELECT 1 FROM sessions
    WHERE session_id = NEW.current_session_id
      AND incarnation <> NEW.current_session_incarnation
 )
BEGIN
  SELECT RAISE(ABORT, 'ACTOR_SESSION_INCARNATION_MISMATCH');
END;

-- CP-HI-04 — retirement is terminal, for the same reason revocation is: an actor brought back
-- after its bindings were fenced would make superseded authority current again.
CREATE TRIGGER IF NOT EXISTS conversational_actors_retirement_terminal
BEFORE UPDATE ON conversational_actors
WHEN OLD.retired_at IS NOT NULL AND NEW.retired_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'ACTOR_RETIREMENT_TERMINAL');
END;

-- CP-HI-06 — retirement is terminal, and REPLACE undid it.
--
-- `conversational_actors_retirement_terminal` guards UPDATE, so it never saw an
-- `INSERT OR REPLACE` on an existing actor_id: SQLite skips the implicit delete's triggers when
-- `recursive_triggers` is off, which it is on any connection ACP did not open. Measured — a
-- retired actor's `retired_at` went from a timestamp to NULL under the same id, and retirement is
-- what stops an actor taking turns.
--
-- Found by the census in scripts/verify-append-only-tables-are-closed.mjs rather than by anyone
-- looking, which is the point of having it.
CREATE TRIGGER IF NOT EXISTS conversational_actors_no_replace
BEFORE INSERT ON conversational_actors
WHEN EXISTS (SELECT 1 FROM conversational_actors WHERE actor_id = NEW.actor_id)
BEGIN
  SELECT RAISE(ABORT, 'CONVERSATIONAL_ACTOR_NO_REPLACE');
END;

-- ---------------------------------------------------------------------------
-- conversational_actor_registrations  (L5 canonical active-set authority)
--   Registration binds an existing first-class actor identity to a caller-owned actor
--   generation. It neither creates an actor nor starts or assigns a runtime.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS conversational_actor_registry_state (
  registry_id             INTEGER PRIMARY KEY CHECK (registry_id = 1),
  registry_set_generation INTEGER NOT NULL CHECK (registry_set_generation >= 0)
);

INSERT OR IGNORE INTO conversational_actor_registry_state
  (registry_id, registry_set_generation) VALUES (1, 0);

CREATE TABLE IF NOT EXISTS conversational_actor_registrations (
  actor_id           TEXT NOT NULL REFERENCES conversational_actors(actor_id),
  actor_generation   INTEGER NOT NULL CHECK (actor_generation > 0),
  registration_state TEXT NOT NULL CHECK (registration_state IN ('REGISTERED','RETIRED')),
  registered_at      TEXT NOT NULL,
  retired_at         TEXT,
  retired_reason     TEXT,
  PRIMARY KEY (actor_id, actor_generation),
  CHECK ((retired_at IS NULL) = (retired_reason IS NULL)),
  CHECK ((registration_state = 'REGISTERED') = (retired_at IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS conversational_actor_registrations_active_actor
  ON conversational_actor_registrations(actor_id)
  WHERE registration_state = 'REGISTERED';

-- CP-HI-04 — registration generations only advance; reusing an older generation would
-- make superseded actor membership current again.
CREATE TRIGGER IF NOT EXISTS conversational_actor_registration_generation_monotonic
BEFORE INSERT ON conversational_actor_registrations
WHEN NEW.actor_generation <= COALESCE(
  (SELECT MAX(actor_generation) FROM conversational_actor_registrations
    WHERE actor_id = NEW.actor_id), 0)
BEGIN
  SELECT RAISE(ABORT, 'ACTOR_REGISTRATION_GENERATION_NOT_MONOTONIC');
END;

-- CP-HI-06 — registration state is monotone under UPDATE only.
--
-- The whole key, not its first column. This table's key is (actor_id, actor_generation),
-- and a version of this trigger that named only the actor refused a *rotation* — a new row
-- at a higher generation, which is the operation the registry exists to perform. A REPLACE
-- guard that names less than the key refuses legitimate inserts; one that names more lets
-- the collision through.
CREATE TRIGGER IF NOT EXISTS conversational_actor_registrations_no_replace
BEFORE INSERT ON conversational_actor_registrations
WHEN EXISTS (
  SELECT 1 FROM conversational_actor_registrations
   WHERE (actor_id = NEW.actor_id AND actor_generation = NEW.actor_generation)
           OR (actor_id = NEW.actor_id AND (registration_state = 'REGISTERED') AND (NEW.registration_state = 'REGISTERED'))
)
BEGIN
  SELECT RAISE(ABORT, 'CONVERSATIONAL_ACTOR_REGISTRATION_NO_REPLACE');
END;

-- CP-HI-04 — registration retirement is terminal; reactivation would bypass the fencing
-- generation required for a new membership decision.
CREATE TRIGGER IF NOT EXISTS conversational_actor_registration_retirement_terminal
BEFORE UPDATE OF registration_state ON conversational_actor_registrations
WHEN OLD.registration_state = 'RETIRED' AND NEW.registration_state <> 'RETIRED'
BEGIN
  SELECT RAISE(ABORT, 'ACTOR_REGISTRATION_RETIREMENT_TERMINAL');
END;

-- ---------------------------------------------------------------------------
-- assignments  (PRD §9.4 role binding)
--   role_key is the logical endpoint: 'CEO', 'PRIMARY_CTO:<projectId>',
--   'BLIND_REVIEWER:<runId>', 'WORKER:<taskId>', 'BOOTSTRAP_CTO:<runId>'.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS assignments (
  assignment_id      TEXT PRIMARY KEY,
  role_key           TEXT NOT NULL,
  role               TEXT NOT NULL
                       CHECK (role IN ('CEO','BOOTSTRAP_CTO','PRIMARY_CTO','BLIND_REVIEWER',
                                       'WORKER','OPTIONAL_ADVERSARIAL_REVIEWER')),
  project_id         TEXT REFERENCES projects(project_id) ON DELETE CASCADE,
  run_id             TEXT,
  task_id            TEXT,
  actor_id           TEXT NOT NULL REFERENCES conversational_actors(actor_id),
  -- The runtime at binding time, not the live one. #449 moved the live pointer to
  -- conversational_actors.current_session_id; this stays immutable so assignments_owner_tuple
  -- and the composite FK from runs keep identifying one binding row.
  session_id         TEXT NOT NULL REFERENCES sessions(session_id),
  session_incarnation TEXT NOT NULL,
  binding_generation INTEGER NOT NULL CHECK (binding_generation > 0),
  mode               TEXT NOT NULL CHECK (mode IN ('PREFERRED','FALLBACK')),
  status             TEXT NOT NULL CHECK (status IN ('ACTIVE','REVOKED')),
  created_at         TEXT NOT NULL,
  revoked_at         TEXT,
  revoked_reason     TEXT
);

-- §30.2 #2 — at most one ACTIVE binding per logical role key.
CREATE UNIQUE INDEX IF NOT EXISTS assignments_active_role_key
  ON assignments(role_key) WHERE status = 'ACTIVE';

-- §30.2 #1 — at most one ACTIVE primary CTO per project (defence in depth over the
-- role_key uniqueness above, which already embeds the project id).
CREATE UNIQUE INDEX IF NOT EXISTS assignments_active_primary_cto
  ON assignments(project_id) WHERE role = 'PRIMARY_CTO' AND status = 'ACTIVE';

-- CP-HI-04 — fencing generations only advance; a lowered one revives a superseded role holder.
-- §30.2 #4 — binding generation is monotonic per role key.
CREATE TRIGGER IF NOT EXISTS assignments_generation_monotonic
BEFORE INSERT ON assignments
WHEN NEW.binding_generation <= COALESCE(
  (SELECT MAX(binding_generation) FROM assignments WHERE role_key = NEW.role_key), 0)
BEGIN
  SELECT RAISE(ABORT, 'BINDING_GENERATION_NOT_MONOTONIC');
END;

-- CP-HI-06 — revocation is terminal, and REPLACE un-revokes.
CREATE TRIGGER IF NOT EXISTS assignments_no_replace
BEFORE INSERT ON assignments
WHEN EXISTS (
  SELECT 1 FROM assignments
   WHERE (assignment_id = NEW.assignment_id)
           OR (role_key = NEW.role_key AND (status = 'ACTIVE') AND (NEW.status = 'ACTIVE'))
           OR (project_id = NEW.project_id AND (role = 'PRIMARY_CTO' AND status = 'ACTIVE') AND (NEW.role = 'PRIMARY_CTO' AND NEW.status = 'ACTIVE'))
           OR (role_key = NEW.role_key AND binding_generation = NEW.binding_generation AND session_id = NEW.session_id AND session_incarnation = NEW.session_incarnation)
)
BEGIN
  SELECT RAISE(ABORT, 'ASSIGNMENT_NO_REPLACE');
END;

-- CP-HI-04 — the identity columns of a binding are fixed once written.
-- INSERT-only monotonicity is not enough: lowering binding_generation, or moving a low
-- generation into another role's history via role_key, would reactivate stale authority.
CREATE TRIGGER IF NOT EXISTS assignments_generation_immutable
BEFORE UPDATE OF binding_generation, role_key, actor_id, session_id, session_incarnation,
                 role, project_id, run_id, task_id ON assignments
WHEN NEW.binding_generation <> OLD.binding_generation
  OR NEW.role_key <> OLD.role_key
  OR NEW.actor_id <> OLD.actor_id
  OR NEW.session_id <> OLD.session_id
  OR NEW.session_incarnation <> OLD.session_incarnation
  OR NEW.role <> OLD.role
  OR NEW.project_id IS NOT OLD.project_id
  OR NEW.run_id IS NOT OLD.run_id
  OR NEW.task_id IS NOT OLD.task_id
BEGIN
  SELECT RAISE(ABORT, 'BINDING_IDENTITY_IMMUTABLE');
END;

-- CP-HI-04 — revocation is terminal; re-activating a revoked binding defeats fencing.
-- Revocation advances a fencing generation. Re-activating an old row would make stale
-- authority current again after every newer generation has been revoked.
CREATE TRIGGER IF NOT EXISTS assignments_revocation_terminal
BEFORE UPDATE OF status ON assignments
WHEN OLD.status = 'REVOKED' AND NEW.status <> 'REVOKED'
BEGIN
  SELECT RAISE(ABORT, 'BINDING_REVOKED_TERMINAL');
END;

-- CP-HI-04 — the ACTIVE row for a role key is always its newest generation.
-- Defence in depth over the monotonic insertion trigger: an ACTIVE row is always the
-- newest generation for its logical role endpoint.
CREATE TRIGGER IF NOT EXISTS assignments_active_generation_current
BEFORE UPDATE OF status ON assignments
WHEN NEW.status = 'ACTIVE'
 AND NEW.binding_generation < COALESCE(
   (SELECT MAX(binding_generation)
      FROM assignments
     WHERE role_key = NEW.role_key AND assignment_id <> NEW.assignment_id),
   0
 )
BEGIN
  SELECT RAISE(ABORT, 'BINDING_REVOKED_TERMINAL');
END;

-- CP-HI-04 — refuses an insert that would sit behind a live binding, closing the INSERT side of the same rule.
CREATE TRIGGER IF NOT EXISTS assignments_active_generation_insert_guard
BEFORE INSERT ON assignments
WHEN EXISTS (
  SELECT 1 FROM assignments
   WHERE role_key = NEW.role_key
     AND status = 'ACTIVE'
     AND binding_generation < NEW.binding_generation
)
BEGIN
  SELECT RAISE(ABORT, 'BINDING_REVOKED_TERMINAL');
END;

-- A run owner pin has to identify one actual role binding, not a mix of fields from
-- different rows. The unique parent key is immutable under the trigger above.
CREATE UNIQUE INDEX IF NOT EXISTS assignments_owner_tuple
  ON assignments(role_key, binding_generation, session_id, session_incarnation);

CREATE INDEX IF NOT EXISTS assignments_session ON assignments(session_id, status);
CREATE INDEX IF NOT EXISTS assignments_run ON assignments(run_id);
CREATE INDEX IF NOT EXISTS assignments_actor ON assignments(actor_id, status);

-- CP-HI-04 — the same rule whichever role is attached first. A session that already holds an ACTIVE
-- WORKER binding — as the binding-time session or as its actor's live runtime — takes no ACTIVE
-- non-WORKER binding, and a non-WORKER binding cannot be minted on the WORKER's own actor. Without
-- this, provisioning the worker first and then binding, switching (REPLACED) or failing over
-- (SURVIVED) the CTO onto its session gave one runtime both authorities (ACP1069-R1-02).
CREATE TRIGGER IF NOT EXISTS assignments_session_holds_no_worker
BEFORE INSERT ON assignments
WHEN NEW.role <> 'WORKER' AND NEW.status = 'ACTIVE' AND EXISTS (
  SELECT 1 FROM assignments w
    LEFT JOIN conversational_actors wc ON wc.actor_id = w.actor_id
   WHERE w.role = 'WORKER' AND w.status = 'ACTIVE'
     AND (w.actor_id = NEW.actor_id
          OR w.session_id IN (
               NEW.session_id,
               (SELECT c.current_session_id FROM conversational_actors c WHERE c.actor_id = NEW.actor_id))
          OR wc.current_session_id IN (
               NEW.session_id,
               (SELECT c.current_session_id FROM conversational_actors c WHERE c.actor_id = NEW.actor_id)))
)
BEGIN
  SELECT RAISE(ABORT, 'WORKER_SESSION_NOT_INDEPENDENT');
END;

-- CP-HI-04 — and for a non-WORKER binding that becomes ACTIVE by UPDATE on such a session.
CREATE TRIGGER IF NOT EXISTS assignments_session_holds_no_worker_on_activate
BEFORE UPDATE OF status ON assignments
WHEN NEW.role <> 'WORKER' AND NEW.status = 'ACTIVE' AND OLD.status IS NOT 'ACTIVE' AND EXISTS (
  SELECT 1 FROM assignments w
    LEFT JOIN conversational_actors wc ON wc.actor_id = w.actor_id
   WHERE w.role = 'WORKER' AND w.status = 'ACTIVE'
     AND (w.actor_id = NEW.actor_id
          OR w.session_id IN (
               NEW.session_id,
               (SELECT c.current_session_id FROM conversational_actors c WHERE c.actor_id = NEW.actor_id))
          OR wc.current_session_id IN (
               NEW.session_id,
               (SELECT c.current_session_id FROM conversational_actors c WHERE c.actor_id = NEW.actor_id)))
)
BEGIN
  SELECT RAISE(ABORT, 'WORKER_SESSION_NOT_INDEPENDENT');
END;

-- CP-HI-04 — and for the live pointer of an actor that holds a non-WORKER role: a CTO or CEO
-- runtime may fail over, but never onto a session a WORKER binding holds. (An actor holding both
-- roles is refused when it moves by `conversational_actors_worker_session_independent`.)
CREATE TRIGGER IF NOT EXISTS conversational_actors_session_holds_no_worker
BEFORE UPDATE OF current_session_id ON conversational_actors
WHEN NEW.current_session_id IS NOT NULL
 AND NEW.current_session_id IS NOT OLD.current_session_id
 AND EXISTS (
   SELECT 1 FROM assignments o
    WHERE o.actor_id = NEW.actor_id AND o.role <> 'WORKER' AND o.status = 'ACTIVE'
 )
 AND EXISTS (
   SELECT 1 FROM assignments w
     LEFT JOIN conversational_actors wc ON wc.actor_id = w.actor_id
    WHERE w.role = 'WORKER' AND w.status = 'ACTIVE'
      AND (w.session_id = NEW.current_session_id
           OR (wc.current_session_id = NEW.current_session_id AND wc.actor_id <> NEW.actor_id))
 )
BEGIN
  SELECT RAISE(ABORT, 'WORKER_SESSION_NOT_INDEPENDENT');
END;

-- CP-HI-06 — #246 B2-b: the pointer guard below watches UPDATE, and REPLACE rewrites a row by its key
-- without one, so a project row is never replaced.
CREATE TRIGGER IF NOT EXISTS projects_no_replace
BEFORE INSERT ON projects
WHEN EXISTS (SELECT 1 FROM projects WHERE project_id = NEW.project_id)
BEGIN
  SELECT RAISE(ABORT, 'PROJECT_NO_REPLACE');
END;

-- ---------------------------------------------------------------------------
-- outbox  (PRD §15.7 fenced envelope, §27.5)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS outbox (
  message_id         TEXT PRIMARY KEY,
  idempotency_key    TEXT NOT NULL,
  role_key           TEXT NOT NULL,
  binding_generation INTEGER NOT NULL,
  target_session_id  TEXT NOT NULL,
  run_id             TEXT,
  kind               TEXT NOT NULL,
  payload_json       TEXT NOT NULL,
  payload_digest     TEXT NOT NULL,
  -- A retry/recovery path must bind its request and policy explicitly rather than infer
  -- either from a mutable payload after an outage.
  -- The original enqueue identity is retained across retargeting. It must be present and
  -- cannot be rewritten, otherwise an idempotency-key collision could be made to look like
  -- a replay after the fact.
  request_fingerprint TEXT NOT NULL,
  retry_max_attempts  INTEGER NOT NULL DEFAULT 5 CHECK (retry_max_attempts >= 0),
  retry_backoff_ms    INTEGER NOT NULL DEFAULT 1000 CHECK (retry_backoff_ms >= 0),
  expires_at         TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  -- 'RETARGETED' is not a status: retargeting moves binding_generation and
  -- target_session_id while the row stays PENDING, and the fact is recorded in
  -- reason_code. Keeping it in this enum let a row be parked in a state no delivery loop
  -- selects and no fence sweeps, which is neither queued nor terminal.
  status             TEXT NOT NULL
                       CHECK (status IN ('PENDING','IN_FLIGHT','SENT','ACKED','REJECTED',
                                         'EXPIRED')),
  -- §34.1 — a delivery loop *claims* a message rather than merely selecting it, so two
  -- overlapping loops cannot both send the same envelope.
  claim_token        TEXT,
  claimed_at         TEXT,
  attempts           INTEGER NOT NULL DEFAULT 0,
  last_error         TEXT,
  -- Retry state is durable, not delivery-loop-local: after a crash the next loop must be
  -- able to tell a failure that may be attempted again from one that may not, and when.
  -- The vocabulary is the same as task_executions.failure_class.
  failure_class      TEXT CHECK (failure_class IN ('transient','repairable','contract','security',
                                                   'policy','capacity','infrastructure',
                                                   'unknown_observed')),
  retry_eligible     INTEGER NOT NULL DEFAULT 0 CHECK (retry_eligible IN (0,1)),
  next_attempt_at    TEXT,
  sent_at            TEXT,
  acked_at           TEXT,
  reason_code        TEXT,
  -- What makes the class meaningful rather than decorative: only a class whose cause can
  -- plausibly clear on its own may be retried, so a contract, security or policy failure
  -- cannot be marked retryable by any writer, including raw SQL.
  CHECK (retry_eligible = 0 OR failure_class IN ('transient','capacity','infrastructure')),
  -- A retry must be deferred to an instant. Eligibility without a next attempt time is the
  -- immediate re-send loop §34.1 forbids, and a next attempt time on an ineligible row
  -- would be a deferral nobody honours.
  CHECK (retry_eligible = 0 OR next_attempt_at IS NOT NULL),
  CHECK (next_attempt_at IS NULL OR retry_eligible = 1)
);

-- CP-HI-05 — the fingerprint is the replay identity of an external write; rewriting it enables a double send.
CREATE TRIGGER IF NOT EXISTS outbox_request_fingerprint_immutable
BEFORE UPDATE OF request_fingerprint ON outbox
WHEN NEW.request_fingerprint <> OLD.request_fingerprint
BEGIN
  SELECT RAISE(ABORT, 'OUTBOX_REQUEST_FINGERPRINT_IMMUTABLE');
END;

-- CP-HI-06 — the request fingerprint is what makes a send idempotent.
CREATE TRIGGER IF NOT EXISTS outbox_no_replace
BEFORE INSERT ON outbox
WHEN EXISTS (
  SELECT 1 FROM outbox
   WHERE (message_id = NEW.message_id)
           OR (idempotency_key = NEW.idempotency_key)
)
BEGIN
  SELECT RAISE(ABORT, 'OUTBOX_NO_REPLACE');
END;

-- §30.2 #5
CREATE UNIQUE INDEX IF NOT EXISTS outbox_idempotency ON outbox(idempotency_key);
CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(status, created_at);
CREATE INDEX IF NOT EXISTS outbox_role ON outbox(role_key, binding_generation, status);
-- The delivery loop selects queued rows whose deferral window has opened.
CREATE INDEX IF NOT EXISTS outbox_retry_ready ON outbox(next_attempt_at) WHERE status = 'PENDING';

-- ---------------------------------------------------------------------------
-- peer_message_carries  (schema v40, ACP-PEER-SUCCESSION-01)
--   Lifecycle: one record per decision the canonical self-claim's dead-predecessor recovery makes
--   about a queued CEO peer message (#1044) addressed to the released CTO generation: CARRIED once
--   to the same conversation's next generation, or REFUSED — rejected, with a reason category the
--   successor is shown so it can tell the CEO. Written in the claim transaction that recovers the
--   predecessor, binds the successor and moves the outbox row, or not at all.
--   Integrity: the peer hand-over accepts a holder other than the one the admission proof names
--   only through a CARRIED record that matches it field for field, and only while the admitted
--   row at the record's key still digests to the record's `source_payload_digest` (ACP-RESTART-02)
--   — the digest the insert trigger verified against that row when the record was written, never
--   the outbox pointer's, which any statement can rewrite. The outbox row's
--   OUTBOX_RETARGETED mark and the recovery audit row's `actor` text are ordinary columns any
--   statement can write, and are not evidence of anything. A record is inserted only under the
--   connection-local marker `Db.withPeerMessageCarry` raises for one exact succession, from a
--   capability only the self-claim mints; it is never updated and never deleted. WITHOUT ROWID: its
--   declared key is its only identity, so no REPLACE through a hidden rowid deletes a record.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS peer_message_carries (
  message_id               TEXT NOT NULL,
  outcome                  TEXT NOT NULL CHECK (outcome IN ('CARRIED','REFUSED')),
  refusal                  TEXT CHECK (refusal IN ('DIFFERENT_ACTOR_OR_SIGNER','DIFFERENT_LINEAGE',
                                                   'ALREADY_CARRIED','ALREADY_CLAIMED',
                                                   'SOURCE_UNREADABLE')),
  -- The admitted event, as the outbox row's pointer names it: the ingress row's key.
  source_channel           TEXT,
  source_nonce             TEXT,
  -- ACP-RESTART-02: the digest of the payload the admitted row at that key held when the record
  -- was written, verified by the insert trigger against that row. Null only on a REFUSED record
  -- whose source could not be read.
  source_payload_digest    TEXT,
  role_key                 TEXT NOT NULL,
  from_session_id          TEXT NOT NULL,
  from_session_incarnation TEXT NOT NULL,
  from_binding_generation  INTEGER NOT NULL,
  from_assignment_id       TEXT NOT NULL,
  to_session_id            TEXT NOT NULL,
  to_session_incarnation   TEXT NOT NULL,
  to_binding_generation    INTEGER NOT NULL,
  to_assignment_id         TEXT NOT NULL,
  -- The one conversational actor both generations belong to, its claimed conversation UUID and
  -- the Buzz channel identity both runtimes speak as.
  actor_id                 TEXT NOT NULL,
  conversation_uuid        TEXT NOT NULL,
  buzz_actor_id            TEXT NOT NULL,
  -- The DEAD_BINDING_RECOVERED audit row the same transaction wrote for the predecessor.
  recovery_audit_event_id  INTEGER NOT NULL,
  created_at               TEXT NOT NULL,
  PRIMARY KEY (message_id, outcome),
  CHECK ((outcome = 'CARRIED') = (refusal IS NULL)),
  CHECK (outcome = 'REFUSED' OR (source_channel IS NOT NULL AND source_nonce IS NOT NULL
                                 AND source_payload_digest IS NOT NULL)),
  -- One hop: a carry names the generation after the released one, and another runtime.
  CHECK (to_binding_generation = from_binding_generation + 1),
  CHECK (to_session_id <> from_session_id)
) WITHOUT ROWID;

-- CP-HI-06 — the hand-over's only evidence of a same-conversation succession, so ordinary SQL must
-- not be able to write one. `acp_peer_message_carry_authorized` answers 1 only while the
-- self-claim's carry holds the marker for this exact succession, and a CARRIED record only when that
-- succession was proven continuous. It is also handed the admitted row the record's key names, and
-- answers 1 only when the record's payload digest is that row's (ACP-RESTART-02): required on a
-- CARRIED record, and checked on a REFUSED one whenever it states one.
CREATE TRIGGER IF NOT EXISTS peer_message_carries_insert_authority
BEFORE INSERT ON peer_message_carries
WHEN acp_peer_message_carry_authorized(
  NEW.outcome, NEW.role_key,
  NEW.from_session_id, NEW.from_session_incarnation, NEW.from_binding_generation, NEW.from_assignment_id,
  NEW.to_session_id, NEW.to_session_incarnation, NEW.to_binding_generation, NEW.to_assignment_id,
  NEW.actor_id, NEW.conversation_uuid, NEW.buzz_actor_id, NEW.recovery_audit_event_id,
  NEW.source_payload_digest,
  (SELECT payload_json FROM inbound_messages
    WHERE channel = NEW.source_channel AND nonce = NEW.source_nonce)
) <> 1
BEGIN
  SELECT RAISE(ABORT, 'PEER_MESSAGE_CARRY_AUTHORITY_DENIED');
END;

-- CP-HI-06 — one carry and one refusal per message, ever; a second of either is refused, not merged.
CREATE TRIGGER IF NOT EXISTS peer_message_carries_no_replace
BEFORE INSERT ON peer_message_carries
WHEN EXISTS (
  SELECT 1 FROM peer_message_carries
   WHERE message_id = NEW.message_id AND outcome = NEW.outcome
)
BEGIN
  SELECT RAISE(ABORT, 'PEER_MESSAGE_CARRY_NO_REPLACE');
END;

-- CP-HI-08 — a carry record is evidence: never rewritten.
CREATE TRIGGER IF NOT EXISTS peer_message_carries_immutable
BEFORE UPDATE ON peer_message_carries
BEGIN
  SELECT RAISE(ABORT, 'PEER_MESSAGE_CARRY_IMMUTABLE');
END;

-- CP-HI-08 — and never removed: a deleted CARRIED record would let a second carry of the same row in.
CREATE TRIGGER IF NOT EXISTS peer_message_carries_no_delete
BEFORE DELETE ON peer_message_carries
BEGIN
  SELECT RAISE(ABORT, 'PEER_MESSAGE_CARRY_IMMUTABLE');
END;

CREATE INDEX IF NOT EXISTS peer_message_carries_by_successor
  ON peer_message_carries(to_session_id, to_binding_generation);

-- ---------------------------------------------------------------------------
-- peer_message_refusal_notices  (schema v40, ACP-RESTART-04)
--   Lifecycle: the notice owed to the CEO for a queued peer message (#1044) that ACP rejected while
--   it was still PENDING — on a revoke (a plain one, or the operator's dead-binding door), a
--   takeover by another runtime, a same-generation runtime move, or a canonical restart that
--   refused to carry it. One OWED entry per message, written by the fence in the transaction that rejects the row;
--   one REPORTED entry, written when the role's current holder takes the telling on itself — before
--   it tells the CEO, so that one channel tells it (amendment 1). Shown, as metadata only, to
--   whoever holds the role while an OWED entry has no REPORTED one and the daemon has no delivery of
--   it in doubt or settled (`peer_message_notice_deliveries`) — whether or not that holder is the
--   carry successor. The daemon tells the CEO itself where it can (acp-daemon-notice/v1); the holder
--   is the channel for what the daemon does not deliver.
--   Integrity: the outbox row's status says the message was rejected, not that anyone was told; an
--   ordinary statement can write either. So an entry is inserted only under the connection-local
--   marker `Db.withPeerMessageNotice` raises for that one exact entry, from a capability only the
--   outbox mints at the rejecting fence and at the holder's report; a REPORTED entry only beside
--   the OWED one for the same message and role. Never updated, never deleted. Never the payload.
--   WITHOUT ROWID, so no REPLACE through a hidden rowid deletes an entry.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS peer_message_refusal_notices (
  message_id               TEXT NOT NULL,
  entry                    TEXT NOT NULL CHECK (entry IN ('OWED','REPORTED')),
  role_key                 TEXT NOT NULL,
  -- OWED: why the message was rejected — the path's category, or the restart's carry refusal.
  reason                   TEXT CHECK (reason IN ('REVOKED','REPLACED','RUNTIME_MOVED',
                                                  'DIFFERENT_ACTOR_OR_SIGNER','DIFFERENT_LINEAGE',
                                                  'ALREADY_CARRIED','ALREADY_CLAIMED',
                                                  'SOURCE_UNREADABLE')),
  -- OWED: the Buzz identity that signed the event and the admitted event's key, as the outbox
  -- row's pointer named them when it was rejected; null when that pointer could not be read.
  sender                   TEXT,
  source_channel           TEXT,
  source_nonce             TEXT,
  -- OWED: the generation and session the message was addressed to. REPORTED: the holder that
  -- reported it, with its incarnation.
  binding_generation       INTEGER NOT NULL,
  session_id               TEXT NOT NULL,
  session_incarnation      TEXT,
  created_at               TEXT NOT NULL,
  PRIMARY KEY (message_id, entry),
  CHECK ((entry = 'OWED') = (reason IS NOT NULL)),
  CHECK (entry = 'OWED' OR session_incarnation IS NOT NULL)
) WITHOUT ROWID;

-- CP-HI-06 — an entry is evidence that the CEO is owed a notice, or was given one; ordinary SQL must
-- not be able to write either. `acp_peer_message_notice_authorized` answers 1 only while the outbox
-- holds the marker for this exact entry, and a REPORTED entry needs its OWED one.
CREATE TRIGGER IF NOT EXISTS peer_message_refusal_notices_insert_authority
BEFORE INSERT ON peer_message_refusal_notices
WHEN acp_peer_message_notice_authorized(
  NEW.message_id, NEW.entry, NEW.role_key, NEW.reason, NEW.sender, NEW.source_channel,
  NEW.source_nonce, NEW.binding_generation, NEW.session_id, NEW.session_incarnation
) <> 1
  OR (NEW.entry = 'REPORTED' AND NOT EXISTS (
    SELECT 1 FROM peer_message_refusal_notices
     WHERE message_id = NEW.message_id AND entry = 'OWED' AND role_key = NEW.role_key
  ))
BEGIN
  SELECT RAISE(ABORT, 'PEER_MESSAGE_NOTICE_AUTHORITY_DENIED');
END;

-- CP-HI-06 — one OWED and one REPORTED entry per message, ever; a second of either is refused.
CREATE TRIGGER IF NOT EXISTS peer_message_refusal_notices_no_replace
BEFORE INSERT ON peer_message_refusal_notices
WHEN EXISTS (
  SELECT 1 FROM peer_message_refusal_notices
   WHERE message_id = NEW.message_id AND entry = NEW.entry
)
BEGIN
  SELECT RAISE(ABORT, 'PEER_MESSAGE_NOTICE_NO_REPLACE');
END;

-- CP-HI-08 — an entry is never rewritten.
CREATE TRIGGER IF NOT EXISTS peer_message_refusal_notices_immutable
BEFORE UPDATE ON peer_message_refusal_notices
BEGIN
  SELECT RAISE(ABORT, 'PEER_MESSAGE_NOTICE_IMMUTABLE');
END;

-- CP-HI-08 — and never removed: a deleted OWED entry is a CEO who is never told.
CREATE TRIGGER IF NOT EXISTS peer_message_refusal_notices_no_delete
BEFORE DELETE ON peer_message_refusal_notices
BEGIN
  SELECT RAISE(ABORT, 'PEER_MESSAGE_NOTICE_IMMUTABLE');
END;

CREATE INDEX IF NOT EXISTS peer_message_refusal_notices_by_role
  ON peer_message_refusal_notices(role_key, entry);

-- ---------------------------------------------------------------------------
-- holder_message_departures  (schema v40, review finding 01)
--   Lifecycle: one row per outbox message, of any kind, that has ever left PENDING — handed over,
--   claimed by a delivery loop, sent, acknowledged, rejected, expired, or moved by any other
--   statement. `TRANSITION`: written by `outbox_holder_message_departs` in the statement that moved
--   the row, whoever wrote it. `BACKFILL`: written by v40 for a row that had already left PENDING
--   before the trigger existed; its earlier status was not observed, so `from_status` is null.
--   Integrity: the outbox row's status, attempts, sent_at and claim_token are ordinary columns any
--   statement can put back, and so is its kind, so a row that reads as a PENDING holder-claimed
--   message (`HOLDER_CLAIMED_KINDS`) may still have been claimed — as itself, or as another kind.
--   "Never claimed" is read here instead: only the holder-claimed hand-over paths read this table,
--   and a message with a departure is never carried to a successor, never re-addressed and never
--   handed to a holder again, whatever its row says now. Every kind is recorded so a kind rewritten
--   before the row left PENDING cannot hide the departure; a generic row that a retry or a lease
--   reclaim returns to PENDING is not affected, because no generic path reads this table. A
--   departure is never updated, replaced or deleted. Its INSERT needs no authority: a forged
--   departure can only make a message ineligible, which fails safe. WITHOUT ROWID: a REPLACE through a
--   hidden rowid, on a connection whose recursive triggers are off, deleted a genuine departure while
--   every guard here checked only `message_id`; with no rowid the declared key is the only identity.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS holder_message_departures (
  message_id   TEXT PRIMARY KEY NOT NULL,
  from_status  TEXT,
  to_status    TEXT NOT NULL,
  departed_at  TEXT NOT NULL,
  basis        TEXT NOT NULL CHECK (basis IN ('TRANSITION','BACKFILL')),
  CHECK ((basis = 'TRANSITION') = (from_status IS NOT NULL))
) WITHOUT ROWID;

-- CP-HI-06 — the departure is recorded by the database for every writer, raw SQL included, the
-- moment a row first leaves PENDING; a later status write cannot take it back. No kind filter: the
-- kind is as rewritable as the status, and a row that left PENDING under another kind was claimed
-- all the same. A second departure of the same message is not attempted, so the no-replace guard
-- below never refuses a product write, including a generic retry that leaves PENDING again.
CREATE TRIGGER IF NOT EXISTS outbox_holder_message_departs
AFTER UPDATE OF status ON outbox
WHEN OLD.status = 'PENDING' AND NEW.status <> 'PENDING'
  AND NOT EXISTS (SELECT 1 FROM holder_message_departures WHERE message_id = NEW.message_id)
BEGIN
  INSERT INTO holder_message_departures (message_id, from_status, to_status, departed_at, basis)
  VALUES (NEW.message_id, OLD.status, NEW.status, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'TRANSITION');
END;

-- CP-HI-06 — a departure names its message by id, so the id is fixed once written: a departed row
-- renamed and put back to PENDING in one statement fires no departure (it leaves SENT, not PENDING)
-- and its new id has none, so it would read as a message nobody was ever handed. No product path
-- writes an outbox row's id after its INSERT.
CREATE TRIGGER IF NOT EXISTS outbox_message_id_immutable
BEFORE UPDATE OF message_id ON outbox
WHEN NEW.message_id IS NOT OLD.message_id
BEGIN
  SELECT RAISE(ABORT, 'OUTBOX_MESSAGE_ID_IMMUTABLE');
END;

-- CP-HI-06 — one departure per message, ever; a second is refused, not merged.
CREATE TRIGGER IF NOT EXISTS holder_message_departures_no_replace
BEFORE INSERT ON holder_message_departures
WHEN EXISTS (
  SELECT 1 FROM holder_message_departures
   WHERE message_id = NEW.message_id
)
BEGIN
  SELECT RAISE(ABORT, 'HOLDER_MESSAGE_DEPARTURE_NO_REPLACE');
END;

-- CP-HI-08 — a departure is evidence that the message was claimed: never rewritten.
CREATE TRIGGER IF NOT EXISTS holder_message_departures_immutable
BEFORE UPDATE ON holder_message_departures
BEGIN
  SELECT RAISE(ABORT, 'HOLDER_MESSAGE_DEPARTURE_IMMUTABLE');
END;

-- CP-HI-08 — and never removed: a deleted departure would let a reverted row be handed over again.
CREATE TRIGGER IF NOT EXISTS holder_message_departures_no_delete
BEFORE DELETE ON holder_message_departures
BEGIN
  SELECT RAISE(ABORT, 'HOLDER_MESSAGE_DEPARTURE_IMMUTABLE');
END;

-- CP-HI-06 — a row that ever left PENDING is history its departure names. No product path deletes an
-- outbox row, and deleting this one is the first half of queueing its event again under another id.
-- (A REPLACE through the outbox's hidden rowid, on a connection whose recursive triggers are off,
-- still skips this; the event-keyed record below is what refuses the re-queued row.)
CREATE TRIGGER IF NOT EXISTS outbox_departed_no_delete
BEFORE DELETE ON outbox
WHEN EXISTS (SELECT 1 FROM holder_message_departures WHERE message_id = OLD.message_id)
BEGIN
  SELECT RAISE(ABORT, 'OUTBOX_DEPARTED_ROW_NO_DELETE');
END;

-- ---------------------------------------------------------------------------
-- holder_message_source_departures  (schema v40, review finding 01)
--   Lifecycle: one row per admitted event — the ingress row's key, as a holder-claimed outbox row's
--   pointer names it (`ownerMessagePointerOf`) — and reason. `MESSAGE_DEPARTED`: written by
--   `outbox_holder_message_source_departs` when an outbox row pointing at the event first leaves
--   PENDING. `TURN_TERMINAL`: written by `inbound_messages_turn_terminal_departs` (and its INSERT
--   twin) when the event's turn claim first holds a terminal fact — `repliedAt`, `noReplyAt` or
--   `settledAt`. `BACKFILL`: written by v40 for what had already happened before the triggers.
--   Integrity: a departure keyed by the message id is not enough. A writer can delete a claimed outbox
--   row and insert its pointer again under a new id, or copy the pointer beside the original; the
--   terminal fact lives in `turn_claim_json`, which an ordinary `json_remove` edits and whose row a
--   REPLACE through its hidden rowid recreates. Keyed by the event itself, this outlives all of them.
--   The holder's claim, a takeover's retarget and a runtime move refuse a row whose event has a
--   `MESSAGE_DEPARTED` entry; the restart's carry refuses either reason. WITHOUT ROWID; never updated,
--   replaced or deleted. Its INSERT needs no authority: a forged entry can only make a message
--   ineligible, which fails safe.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS holder_message_source_departures (
  source_channel TEXT NOT NULL,
  source_nonce   TEXT NOT NULL,
  reason         TEXT NOT NULL CHECK (reason IN ('MESSAGE_DEPARTED','TURN_TERMINAL')),
  -- MESSAGE_DEPARTED: the outbox message whose departure spent the event. TURN_TERMINAL: null.
  message_id     TEXT,
  recorded_at    TEXT NOT NULL,
  basis          TEXT NOT NULL CHECK (basis IN ('TRANSITION','BACKFILL')),
  PRIMARY KEY (source_channel, source_nonce, reason),
  CHECK ((reason = 'MESSAGE_DEPARTED') = (message_id IS NOT NULL))
) WITHOUT ROWID;

-- CP-HI-06 — the event an outbox row points at is spent the moment the row first leaves PENDING,
-- for every writer and every kind, as `outbox_holder_message_departs` records the row itself. The
-- pointer is read the way `ownerMessagePointerOf` reads it; `CASE` keeps a payload that is not JSON
-- off json_extract, so such a row still moves and simply names no event.
CREATE TRIGGER IF NOT EXISTS outbox_holder_message_source_departs
AFTER UPDATE OF status ON outbox
WHEN OLD.status = 'PENDING' AND NEW.status <> 'PENDING'
  AND (CASE WHEN json_valid(NEW.payload_json) = 1
            THEN json_extract(NEW.payload_json, '$.sourceChannel') = 'buzz'
                 AND json_type(NEW.payload_json, '$.sourceNonce') = 'text'
            ELSE 0 END) = 1
  AND NOT EXISTS (
    SELECT 1 FROM holder_message_source_departures
     WHERE source_channel = 'buzz' AND reason = 'MESSAGE_DEPARTED'
       AND source_nonce = (CASE WHEN json_valid(NEW.payload_json) = 1
                                THEN json_extract(NEW.payload_json, '$.sourceNonce') END))
BEGIN
  INSERT INTO holder_message_source_departures
    (source_channel, source_nonce, reason, message_id, recorded_at, basis)
  VALUES ('buzz', json_extract(NEW.payload_json, '$.sourceNonce'), 'MESSAGE_DEPARTED', NEW.message_id,
          strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'TRANSITION');
END;

-- CP-HI-06 — one entry per event and reason, ever; a second is refused, not merged.
CREATE TRIGGER IF NOT EXISTS holder_message_source_departures_no_replace
BEFORE INSERT ON holder_message_source_departures
WHEN EXISTS (
  SELECT 1 FROM holder_message_source_departures
   WHERE source_channel = NEW.source_channel AND source_nonce = NEW.source_nonce AND reason = NEW.reason
)
BEGIN
  SELECT RAISE(ABORT, 'HOLDER_MESSAGE_SOURCE_DEPARTURE_NO_REPLACE');
END;

-- CP-HI-08 — an entry is evidence that the event was handed over or answered: never rewritten.
CREATE TRIGGER IF NOT EXISTS holder_message_source_departures_immutable
BEFORE UPDATE ON holder_message_source_departures
BEGIN
  SELECT RAISE(ABORT, 'HOLDER_MESSAGE_SOURCE_DEPARTURE_IMMUTABLE');
END;

-- CP-HI-08 — and never removed: a deleted entry would let the event be queued and handed over again.
CREATE TRIGGER IF NOT EXISTS holder_message_source_departures_no_delete
BEFORE DELETE ON holder_message_source_departures
BEGIN
  SELECT RAISE(ABORT, 'HOLDER_MESSAGE_SOURCE_DEPARTURE_IMMUTABLE');
END;

-- ---------------------------------------------------------------------------
-- inbound_messages
--   Lifecycle: ingress replay defence (§27.1 nonce/idempotency, §27.3 MCP).
--   Integrity: unique nonce per channel is the whole point.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inbound_messages (
  channel     TEXT NOT NULL,
  nonce       TEXT NOT NULL,
  actor       TEXT NOT NULL,
  received_at TEXT NOT NULL,
  -- This Telegram message's *reply delivery*: reserved, sent, applied. One lifecycle.
  result_json TEXT,
  -- The turn this message's handler took the right to run. A different lifecycle, and it used to
  -- live in `result_json` beside the one above.
  --
  -- Measured (#646): the reply reservation writes `result_json` whole, and its precondition —
  -- "not PENDING and not APPLIED" — treats a claimed turn as a free slot. So an ordinary timeout,
  -- which is the common case at a measured 3m15s turn against a 120s deadline, produces a reply,
  -- the reservation overwrites the claim, and the turn identity goes with it. `unresolvedTurns`
  -- then returns nothing and no one knows a turn was in flight. The crash path kept the claim,
  -- which is exactly the path the tests covered.
  --
  -- Two lifecycles in one field is the whole defect: the reply's advanced and took the turn's with
  -- it. They reference each other by id now and share no storage.
  turn_claim_json TEXT,
  -- What the sender actually said, kept because nothing else keeps it (#631).
  --
  -- The three columns above are all *about* a message: its key, its reply's delivery, its turn's
  -- claim. None of them is the message. For Telegram that made the transport the sole custodian
  -- of the owner's own words, and the restart path spends that copy: a redelivered update whose
  -- turn is unresolved is refused INGRESS_TURN_OUTCOME_UNKNOWN with a null reply, the poller
  -- settles it, and settling advances the offset — which is how ACP tells Telegram to drop it.
  -- Answer never sent, copy never kept, and the message becomes indistinguishable from one the
  -- owner never wrote.
  --
  -- Written once, by `IngressGuard.admit`'s INSERT, before any handler runs — so it is on disk
  -- before anything can advance an offset past it. Never updated, and the trigger below is what
  -- makes that structural rather than a convention: #646's defect was two lifecycles sharing
  -- `result_json`, where the reply's advance overwrote the turn's claim. A third lifecycle
  -- reachable by UPDATE would be the same defect a third time.
  payload_json TEXT,
  PRIMARY KEY (channel, nonce)
);

CREATE INDEX IF NOT EXISTS inbound_received ON inbound_messages(received_at);

-- CP-HI-08 — the admitted payload is the sender's own words and the only copy ACP holds. Every
-- other column on this row is updated by some lifecycle; this one is write-once so that no
-- lifecycle can reach it, which is the structural form of the separation #646 had to make by hand.
-- Rewritten, it degrades silently in the exact way CP-HI-08 forbids: a turn interrupted by a crash
-- stops being distinguishable from a message the owner never sent (#631).
CREATE TRIGGER IF NOT EXISTS inbound_messages_payload_immutable
BEFORE UPDATE OF payload_json ON inbound_messages
WHEN NEW.payload_json IS NOT OLD.payload_json
BEGIN
  SELECT RAISE(ABORT, 'INBOUND_PAYLOAD_IMMUTABLE');
END;

-- CP-HI-06 — same census, same hole as the rows above: the UPDATE rule is only half of write-once.
-- `INSERT OR REPLACE` deletes the row and writes a new one, so it rewrites a payload without ever
-- running an UPDATE trigger, and the replay defence this table exists for goes with it — a
-- replaced row is a nonce that has never been seen. Found by `pnpm schema:census`, which refuses a
-- table guarded on one verb and open on the other (#631).
CREATE TRIGGER IF NOT EXISTS inbound_messages_no_replace
BEFORE INSERT ON inbound_messages
WHEN EXISTS (
  SELECT 1 FROM inbound_messages
   WHERE channel = NEW.channel AND nonce = NEW.nonce
)
BEGIN
  SELECT RAISE(ABORT, 'INBOUND_MESSAGE_NO_REPLACE');
END;

-- CP-HI-06 — deleting the durable nonce first must not turn the no-replace rule into a rewrite.
-- Only the ingress guard's bounded retention and legacy-promotion paths hold this connection-local
-- capability; an arbitrary Db holder cannot erase admission evidence and insert a forged claim.
CREATE TRIGGER IF NOT EXISTS inbound_messages_delete_authority
BEFORE DELETE ON inbound_messages
WHEN acp_ingress_delete_authorized(OLD.channel) <> 1
BEGIN
  SELECT RAISE(ABORT, 'INGRESS_MESSAGE_DELETE_AUTHORITY_DENIED');
END;

-- CP-HI-06 — a claimed ingress turn's target tuple is historical evidence. A lifecycle writer
-- may add its terminal facts, but it must never alter the turn it is closing or the exact Hermes
-- runtime tuple that a future receipt is compared with. `CASE` keeps malformed raw JSON on the
-- refusal path instead of evaluating json_extract and turning a typed denial into a SQLite parser
-- error. The INSERT case remains open: claimTurn's first write is what fixes the identity.
CREATE TRIGGER IF NOT EXISTS inbound_messages_turn_claim_identity_immutable
BEFORE UPDATE OF turn_claim_json ON inbound_messages
WHEN OLD.turn_claim_json IS NOT NULL
 AND CASE
   WHEN NEW.turn_claim_json IS NULL
     OR json_valid(OLD.turn_claim_json) <> 1
     OR json_valid(NEW.turn_claim_json) <> 1 THEN 1
   WHEN json_extract(NEW.turn_claim_json, '$.turnRequestId')
          IS NOT json_extract(OLD.turn_claim_json, '$.turnRequestId')
     OR json_extract(NEW.turn_claim_json, '$.sessionDigest')
          IS NOT json_extract(OLD.turn_claim_json, '$.sessionDigest')
     OR json_extract(NEW.turn_claim_json, '$.promptDigest')
          IS NOT json_extract(OLD.turn_claim_json, '$.promptDigest')
     OR json_extract(NEW.turn_claim_json, '$.bindingDigest')
          IS NOT json_extract(OLD.turn_claim_json, '$.bindingDigest')
     OR json_extract(NEW.turn_claim_json, '$.receiptIdentity')
          IS NOT json_extract(OLD.turn_claim_json, '$.receiptIdentity') THEN 1
   ELSE 0
 END = 1
BEGIN
  SELECT RAISE(ABORT, 'INBOUND_TURN_CLAIM_IDENTITY_IMMUTABLE');
END;

-- CP-HI-06 — v38 override authority is write-once after claim. This separate trigger leaves the frozen v36
-- identity trigger and its historical backfill intact; schema replay may install it before v38.
-- This and the two v38 claim guards below test for a receipt at v38 *or later*. A database
-- bootstrapped after v38 holds only its own version's receipt, so a test for exactly 38 left all
-- three inert there; v39 reinstalls them with this body.
CREATE TRIGGER IF NOT EXISTS inbound_messages_override_authority_immutable
BEFORE UPDATE OF turn_claim_json ON inbound_messages
WHEN OLD.turn_claim_json IS NOT NULL
 AND EXISTS (SELECT 1 FROM schema_migrations WHERE version >= 38)
 AND CASE
   WHEN NEW.turn_claim_json IS NULL
     OR json_valid(OLD.turn_claim_json) <> 1
     OR json_valid(NEW.turn_claim_json) <> 1 THEN 1
   WHEN EXISTS (SELECT 1 FROM json_tree(NEW.turn_claim_json)
     WHERE typeof(key) = 'text' GROUP BY parent, key HAVING COUNT(*) > 1) THEN 1
   WHEN json_extract(NEW.turn_claim_json, '$.canonicalTarget')
          IS NOT json_extract(OLD.turn_claim_json, '$.canonicalTarget')
     OR json_extract(NEW.turn_claim_json, '$.overriddenUnresolvedNonces')
          IS NOT json_extract(OLD.turn_claim_json, '$.overriddenUnresolvedNonces')
     OR json_extract(NEW.turn_claim_json, '$.batchConsumedNonces')
          IS NOT json_extract(OLD.turn_claim_json, '$.batchConsumedNonces')
     OR json_extract(NEW.turn_claim_json, '$.batchUnconsumedNonces')
          IS NOT json_extract(OLD.turn_claim_json, '$.batchUnconsumedNonces') THEN 1
   ELSE 0
 END = 1
BEGIN
  SELECT RAISE(ABORT, 'INBOUND_OVERRIDE_AUTHORITY_IMMUTABLE');
END;

-- CP-HI-06 — a first-write target/override proof must come from the admitted ingress row's
-- guard, not an arbitrary Db.run UPDATE. Lifecycle writes cannot mint this connection marker.
CREATE TABLE IF NOT EXISTS inbound_claim_authority_markers (
  channel TEXT NOT NULL,
  nonce TEXT NOT NULL,
  PRIMARY KEY (channel, nonce)
);

-- CP-HI-06 — direct SQL cannot mint an ingress override marker outside the guard's exact row scope.
CREATE TRIGGER IF NOT EXISTS inbound_claim_authority_markers_insert_guard
BEFORE INSERT ON inbound_claim_authority_markers
WHEN acp_ingress_claim_authorized(NEW.channel, NEW.nonce, NULL) <> 1
BEGIN
  SELECT RAISE(ABORT, 'INGRESS_OVERRIDE_CLAIM_AUTHORITY_DENIED');
END;

-- CP-HI-06 — the first bound claim must have a same-transaction guard marker.
CREATE TRIGGER IF NOT EXISTS inbound_messages_override_claim_authority
BEFORE UPDATE OF turn_claim_json ON inbound_messages
WHEN OLD.turn_claim_json IS NULL AND NEW.turn_claim_json IS NOT NULL
 AND EXISTS (SELECT 1 FROM schema_migrations WHERE version >= 38)
 AND CASE
   WHEN json_valid(NEW.turn_claim_json) <> 1 THEN 1
   WHEN EXISTS (SELECT 1 FROM json_tree(NEW.turn_claim_json)
     WHERE typeof(key) = 'text' GROUP BY parent, key HAVING COUNT(*) > 1) THEN 1
   WHEN json_type(NEW.turn_claim_json, '$.canonicalTarget') IS NOT NULL
     OR json_type(NEW.turn_claim_json, '$.overriddenUnresolvedNonces') IS NOT NULL
     THEN acp_ingress_claim_authorized(NEW.channel, NEW.nonce, NEW.turn_claim_json) <> 1
   ELSE 0
 END = 1
BEGIN
  SELECT RAISE(ABORT, 'INGRESS_OVERRIDE_CLAIM_AUTHORITY_DENIED');
END;

-- CP-HI-06 — DELETE followed by INSERT is also a first claim. The same exact claim bytes that
-- authorize the ordinary UPDATE path are required when a bound claim arrives on a new row.
CREATE TRIGGER IF NOT EXISTS inbound_messages_override_insert_authority
BEFORE INSERT ON inbound_messages
WHEN NEW.turn_claim_json IS NOT NULL
 AND EXISTS (SELECT 1 FROM schema_migrations WHERE version >= 38)
 AND CASE
   WHEN json_valid(NEW.turn_claim_json) <> 1 THEN 1
   WHEN EXISTS (SELECT 1 FROM json_tree(NEW.turn_claim_json)
     WHERE typeof(key) = 'text' GROUP BY parent, key HAVING COUNT(*) > 1) THEN 1
   WHEN json_type(NEW.turn_claim_json, '$.canonicalTarget') IS NOT NULL
     OR json_type(NEW.turn_claim_json, '$.overriddenUnresolvedNonces') IS NOT NULL
     THEN acp_ingress_claim_authorized(NEW.channel, NEW.nonce, NEW.turn_claim_json) <> 1
   ELSE 0
 END = 1
BEGIN
  SELECT RAISE(ABORT, 'INGRESS_OVERRIDE_CLAIM_AUTHORITY_DENIED');
END;

-- CP-HI-06 — an owner reply's recorded intent (#1036, R1056-02) is found by its key alone: channel
-- 'owner-reply-intent' and the turn's id as nonce. The payload, REPLACE and DELETE guards above keep
-- the row; they did not keep its key, and an UPDATE that moved the nonce left the reader finding no
-- intent, so a retry signed and sent a second, different reply. No row may leave this channel,
-- enter it, or change its nonce in it by UPDATE.
CREATE TRIGGER IF NOT EXISTS inbound_messages_owner_reply_key_immutable
BEFORE UPDATE OF channel, nonce ON inbound_messages
WHEN (OLD.channel = 'owner-reply-intent' OR NEW.channel = 'owner-reply-intent')
 AND (NEW.channel IS NOT OLD.channel OR NEW.nonce IS NOT OLD.nonce)
BEGIN
  SELECT RAISE(ABORT, 'INBOUND_OWNER_REPLY_KEY_IMMUTABLE');
END;

-- CP-HI-06 — a Buzz event's admitted row (ACP-RESTART-02, schema v40) is found by its key alone:
-- channel 'buzz' and the event's nonce, named by the outbox pointer and by a peer message's carry
-- record. The payload, REPLACE and DELETE guards above keep the row; they did not keep its key, so
-- an UPDATE could move the admitted CEO instruction aside and a new row with other words take its
-- key. No row may leave this channel, enter it, or change its nonce in it by UPDATE. The whole
-- channel rather than its peer rows alone: nothing moves a Buzz key, and an owner mention's row is
-- found by its key the same way.
CREATE TRIGGER IF NOT EXISTS inbound_messages_buzz_source_key_immutable
BEFORE UPDATE OF channel, nonce ON inbound_messages
WHEN (OLD.channel = 'buzz' OR NEW.channel = 'buzz')
 AND (NEW.channel IS NOT OLD.channel OR NEW.nonce IS NOT OLD.nonce)
BEGIN
  SELECT RAISE(ABORT, 'INBOUND_BUZZ_SOURCE_KEY_IMMUTABLE');
END;

-- CP-HI-06 — an admitted Buzz event's turn is spent the moment its claim first holds a terminal fact,
-- for every writer; the record stands however the claim JSON, or the row, is rewritten afterwards.
CREATE TRIGGER IF NOT EXISTS inbound_messages_turn_terminal_departs
AFTER UPDATE OF turn_claim_json ON inbound_messages
WHEN NEW.channel = 'buzz' AND NEW.turn_claim_json IS NOT NULL
  AND (CASE WHEN json_valid(NEW.turn_claim_json) = 1
            THEN json_type(NEW.turn_claim_json, '$.repliedAt') IS NOT NULL
              OR json_type(NEW.turn_claim_json, '$.noReplyAt') IS NOT NULL
              OR json_type(NEW.turn_claim_json, '$.settledAt') IS NOT NULL
            ELSE 0 END) = 1
  AND NOT EXISTS (
    SELECT 1 FROM holder_message_source_departures
     WHERE source_channel = NEW.channel AND source_nonce = NEW.nonce AND reason = 'TURN_TERMINAL')
BEGIN
  INSERT INTO holder_message_source_departures
    (source_channel, source_nonce, reason, message_id, recorded_at, basis)
  VALUES (NEW.channel, NEW.nonce, 'TURN_TERMINAL', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'TRANSITION');
END;

-- CP-HI-06 — the same for an admitted row inserted with its terminal fact already in its claim.
CREATE TRIGGER IF NOT EXISTS inbound_messages_turn_terminal_departs_on_insert
AFTER INSERT ON inbound_messages
WHEN NEW.channel = 'buzz' AND NEW.turn_claim_json IS NOT NULL
  AND (CASE WHEN json_valid(NEW.turn_claim_json) = 1
            THEN json_type(NEW.turn_claim_json, '$.repliedAt') IS NOT NULL
              OR json_type(NEW.turn_claim_json, '$.noReplyAt') IS NOT NULL
              OR json_type(NEW.turn_claim_json, '$.settledAt') IS NOT NULL
            ELSE 0 END) = 1
  AND NOT EXISTS (
    SELECT 1 FROM holder_message_source_departures
     WHERE source_channel = NEW.channel AND source_nonce = NEW.nonce AND reason = 'TURN_TERMINAL')
BEGIN
  INSERT INTO holder_message_source_departures
    (source_channel, source_nonce, reason, message_id, recorded_at, basis)
  VALUES (NEW.channel, NEW.nonce, 'TURN_TERMINAL', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'TRANSITION');
END;

-- ---------------------------------------------------------------------------
-- audit_events  (PRD §30.1)
--   Append-only record of authority decisions. Deliberately NOT a hash chain
--   (§30.4) and deliberately NOT the state SSOT — state lives in its own tables.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  at           TEXT NOT NULL,
  kind         TEXT NOT NULL,
  reason_code  TEXT,
  run_id       TEXT,
  project_id   TEXT,
  session_id   TEXT,
  role_key     TEXT,
  actor        TEXT,
  evidence_json TEXT NOT NULL
);

-- CP-HI-08 — §40 explainability depends on the audit trail never being rewritten.
CREATE TRIGGER IF NOT EXISTS audit_events_append_only
BEFORE UPDATE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'AUDIT_APPEND_ONLY');
END;

-- CP-HI-06 — the provenance every canonical turn cites, rewritable by an ordinary statement.
--
-- `audit_events` had append-only on UPDATE and no-delete on DELETE and nothing on INSERT, so an
-- external connection could `INSERT OR REPLACE` a row by its id: SQLite skips the implicit
-- delete's triggers when `recursive_triggers` is off, and a connection ACP did not open has it
-- off by default. Measured on this head — `ORIGINAL|{"v":1}` became `FORGED|{"v":2}` under the
-- same `event_id`, the canonical turn went on citing that id, and `foreign_key_check` reported
-- nothing, because every reference stayed valid while what it referenced changed underneath.
--
-- Found by a census after the same hole was closed on five ledger tables and missed here. The
-- lesson is in the census, not the trigger: guarding a table means covering INSERT, UPDATE and
-- DELETE, and REPLACE is an INSERT that deletes.
CREATE TRIGGER IF NOT EXISTS audit_events_no_replace
BEFORE INSERT ON audit_events
WHEN EXISTS (SELECT 1 FROM audit_events WHERE event_id = NEW.event_id)
BEGIN
  SELECT RAISE(ABORT, 'AUDIT_NO_REPLACE');
END;

-- CP-HI-08 — erasing a denial or takeover destroys exactly what explainability needs.
-- Append-only means no deletes either: erasing a denial or a takeover record would
-- destroy exactly the evidence §40 requires for explainability.
CREATE TRIGGER IF NOT EXISTS audit_events_no_delete
BEFORE DELETE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'AUDIT_APPEND_ONLY');
END;

CREATE INDEX IF NOT EXISTS audit_run ON audit_events(run_id, at);
CREATE INDEX IF NOT EXISTS audit_kind ON audit_events(kind, at);


-- The canonical-turn ledger
--
-- Four tables, because four different facts were being asked of one:
--
--   actor_target_bindings       which Hermes conversation an ACP actor owns. Lifetime bijection.
--   actor_target_attestations   the authenticated proof of that binding, per runtime generation.
--   canonical_turns             one outstanding turn per actor, and how it ended.
--   canonical_turn_sources      which inbound messages a turn consumed, and the retry chain.
--
-- The shape this replaces put a digest of the *source* conversation in a column named for the
-- target, kept turn state in the row that also tracks the source message's reply delivery, and
-- permitted two outstanding turns on one conversation. Each was a different fact wearing another
-- one's name.
--
-- Nothing writes any of this before the target protocol exists, and that is structural rather
-- than a matter of discipline: a turn requires a binding and an attestation, and only an
-- authenticated preflight bind can produce them. Admission fails closed at the schema.

-- Seeded and immutable in intent; not yet enforced at this boundary. Nothing here blocks an
-- application-time `INSERT OR IGNORE INTO executor_kinds` from introducing an unlisted value. A
-- `BEFORE INSERT` trigger cannot be added the way schema.sql's other triggers normally are: v12/v13
-- replay the whole *current* schema.sql when climbing from an old database, installing such a
-- trigger far earlier in a replayed chain than its migration number would suggest.
-- `v21-canonical-turns` (src/db/migrations.ts, frozen, checksummed, unchangeable) creates this
-- table and seeds it with its own `INSERT OR IGNORE INTO executor_kinds (executor_kind) VALUES
-- ('hermes')` — an unconditional insert-blocking trigger installed that early would abort this
-- frozen step's own, otherwise-harmless re-seed, failing a v11-origin chain replay with
-- `EXECUTOR_KIND_IMMUTABLE`. Enforcing this needs a version-gated install (the
-- `REQUIRED_LEDGER_TRIGGERS`/`introducedIn`-scoped mechanism the canonical-turn triggers use,
-- which schema.sql's plain triggers do not have) or a change to v12/v13's full-replay behavior.
-- Until one of those lands, a migration is the only place a new executor kind may be introduced.
CREATE TABLE IF NOT EXISTS executor_kinds (
  executor_kind TEXT PRIMARY KEY
);
INSERT OR IGNORE INTO executor_kinds (executor_kind) VALUES ('hermes');
-- v37 (#760) — the canonical CTO self-claim primitive's target executor family.
INSERT OR IGNORE INTO executor_kinds (executor_kind) VALUES ('claude-cli');

CREATE TABLE IF NOT EXISTS actor_target_bindings (
  target_binding_id     TEXT PRIMARY KEY,
  target_actor_id       TEXT NOT NULL REFERENCES conversational_actors(actor_id),
  executor_kind         TEXT NOT NULL REFERENCES executor_kinds(executor_kind),
  -- What the target itself accepts as a lookup handle. Not parsed from a command line, not
  -- echoed by the runtime, not typed twice by an operator — supplied by an authenticated
  -- preflight bind, because every other route is a claim rather than a proof.
  target_locator        TEXT NOT NULL,
  -- For comparison, logging and uniqueness. A digest cannot serve as a lookup handle; keeping
  -- both means neither has to do the other's job.
  target_locator_digest TEXT NOT NULL,
  bound_at              TEXT NOT NULL,
  -- Lifetime, not active-only. An active-only constraint would let a retired actor's target be
  -- rebound to a fresh actor, which is exactly the alias a re-bootstrap produces today.
  UNIQUE (target_actor_id),
  UNIQUE (executor_kind, target_locator_digest),
  -- Referenced as a pair by canonical_turns, so a turn cannot cite a binding that belongs to a
  -- different actor.
  UNIQUE (target_binding_id, target_actor_id)
);

-- Append-only. A binding is the actor's lifetime target; an attestation is the evidence that a
-- particular runtime, under a particular authority generation, verified it.
CREATE TABLE IF NOT EXISTS actor_target_attestations (
  target_attestation_id         TEXT PRIMARY KEY,
  target_binding_id             TEXT NOT NULL REFERENCES actor_target_bindings(target_binding_id),
  protocol_version              TEXT NOT NULL,
  attestation_digest            TEXT NOT NULL,
  executor_session_id           TEXT NOT NULL,
  executor_session_incarnation  TEXT NOT NULL,
  binding_generation            INTEGER NOT NULL,
  -- The specific `assignments` row this attestation was made under (#666 round 4). Neither
  -- `role` nor `role_key` said enough on their own: generation is minted per role_key
  -- (`BindingRegistry.nextGeneration`), and one physical actor can hold, in sequence or at once,
  -- assignments under *different* role_keys that share one `role` (#657's reuse), each counting
  -- its own generation from 1. A bare `role = kind` match let a stale attestation for one
  -- role_key be revived by an unrelated role_key's identical, unrelated generation number. The
  -- assignment id has no such ambiguity: it is minted once per bind/rebind and never reused, so
  -- naming it *is* naming the exact role_key and generation this attestation speaks about.
  -- Nullable for a legacy row this migration cannot back-fill (nothing writes an attestation in
  -- production yet, so none exists to lose) — `claim()` cannot match a NULL to any assignment,
  -- so an unfilled row is correctly read as unverifiable rather than current.
  assignment_id                 TEXT REFERENCES assignments(assignment_id),
  -- A Hermes target-bind response is raw executor evidence. It stays nullable because a v33
  -- attestation has no receipt that this migration can honestly manufacture; readers reject NULL.
  target_bind_receipt_json      TEXT CHECK (
    target_bind_receipt_json IS NULL OR json_valid(target_bind_receipt_json)
  ),
  -- Bootstrap's expected executor identity is durable authority, independent of executor JSON.
  -- v33 rows cannot prove the expectation and remain NULL, which current readers reject.
  target_bind_executor_runtime_identity TEXT CHECK (
    target_bind_executor_runtime_identity IS NULL OR length(target_bind_executor_runtime_identity) > 0
  ),
  attested_at                   TEXT NOT NULL,
  UNIQUE (target_binding_id, attestation_digest),
  UNIQUE (target_attestation_id, target_binding_id)
);

-- CP-HI-04 — an attestation is a named runtime generation's proof about a binding. v22 called
-- this table append-only and nothing enforced it; an editable one lets a stale generation be
-- presented as current, which is exactly what admission reads.
CREATE TRIGGER IF NOT EXISTS actor_target_attestations_append_only
BEFORE UPDATE ON actor_target_attestations
BEGIN
  SELECT RAISE(ABORT, 'ACTOR_TARGET_ATTESTATION_APPEND_ONLY');
END;

-- CP-HI-06 — removing an attestation removes the evidence a settled turn cites.
CREATE TRIGGER IF NOT EXISTS actor_target_attestations_no_delete
BEFORE DELETE ON actor_target_attestations
BEGIN
  SELECT RAISE(ABORT, 'ACTOR_TARGET_ATTESTATION_APPEND_ONLY');
END;

-- CP-HI-04 / #666 round 5 — `assignment_id` pins which assignment an attestation speaks for; on its own it
-- says nothing about what the attestation *claims* about that assignment. A row could cite a
-- real, ACTIVE assignment_id while recording a generation that assignment's own row does not
-- carry — the two are supposed to always agree (an honest writer reads both off the same
-- assignment), and an unchecked copy is exactly the hazard: `claim()`'s join matched on identity
-- alone, admitted the claim, and `canonical_turns` recorded a generation no attestation ever
-- attested. Refused here, at the one point the row can still be stopped, rather than left to a
-- read-time comparison alone. Named `attestation_…`, not `actor_target_attestations_…`, on
-- purpose: it is not an append-only ledger trigger, and `LEDGER_TRIGGER_NAMES`' repair migration
-- would try to create it (referencing the `assignment_id` column) on a database still migrating
-- through versions where that column does not exist yet.
CREATE TRIGGER IF NOT EXISTS attestation_generation_matches_assignment
BEFORE INSERT ON actor_target_attestations
WHEN NEW.assignment_id IS NOT NULL
 AND EXISTS (
   SELECT 1 FROM assignments
    WHERE assignment_id = NEW.assignment_id
      AND binding_generation <> NEW.binding_generation
 )
BEGIN
  SELECT RAISE(ABORT, 'ATTESTATION_GENERATION_MISMATCH');
END;

-- CP-HI-04 — replacing a binding is the alias arriving by a third spelling, after edit and
-- delete were both refused.
CREATE TRIGGER IF NOT EXISTS actor_target_bindings_no_replace
BEFORE INSERT ON actor_target_bindings
WHEN EXISTS (
  SELECT 1 FROM actor_target_bindings
   WHERE (target_binding_id = NEW.target_binding_id)
           OR (target_actor_id = NEW.target_actor_id)
           OR (executor_kind = NEW.executor_kind AND target_locator_digest = NEW.target_locator_digest)
           OR (target_binding_id = NEW.target_binding_id AND target_actor_id = NEW.target_actor_id)
)
BEGIN
  SELECT RAISE(ABORT, 'ACTOR_TARGET_BINDING_NO_REPLACE');
END;

-- CP-HI-04 — replacing an attestation presents a stale generation as current, which is what
-- admission reads.
CREATE TRIGGER IF NOT EXISTS actor_target_attestations_no_replace
BEFORE INSERT ON actor_target_attestations
WHEN EXISTS (
  SELECT 1 FROM actor_target_attestations
   WHERE (target_attestation_id = NEW.target_attestation_id)
           OR (target_binding_id = NEW.target_binding_id AND attestation_digest = NEW.attestation_digest)
           OR (target_attestation_id = NEW.target_attestation_id AND target_binding_id = NEW.target_binding_id)
)
BEGIN
  SELECT RAISE(ABORT, 'ACTOR_TARGET_ATTESTATION_NO_REPLACE');
END;

-- CP-HI-04 — the binding is a lifetime bijection between an actor and one conversation. A
-- rewritable one is how a retired actor's target gets re-pointed at a fresh actor.
-- v62 (#1445) — no rewrite at all again: the canonical CTO rotation that v58 admitted one for is gone.
CREATE TRIGGER IF NOT EXISTS actor_target_bindings_immutable
BEFORE UPDATE ON actor_target_bindings
BEGIN
  SELECT RAISE(ABORT, 'ACTOR_TARGET_BINDING_IMMUTABLE');
END;

-- CP-HI-04 — a deleted binding frees its target locator for a different actor, which is the
-- same alias arriving by removal rather than by edit.
CREATE TRIGGER IF NOT EXISTS actor_target_bindings_no_delete
BEFORE DELETE ON actor_target_bindings
BEGIN
  SELECT RAISE(ABORT, 'ACTOR_TARGET_BINDING_IMMUTABLE');
END;

-- ---------------------------------------------------------------------------
-- rowid no-replace guards (#1094, schema v46)
--   `outbox`, `inbound_messages` and `canonical_turns` are rowid tables, and their `_no_replace`
--   triggers compare declared keys only. Measured: an `INSERT OR REPLACE` naming an existing rowid
--   with a new key replaced that row, and `UPDATE OR REPLACE … SET rowid = <existing>` deleted the
--   other row, with every declared-key guard silent. Per table, the three guards below refuse both
--   and an explicit non-positive rowid, raising the table's existing `*_NO_REPLACE` sentinel.
--   They close REPLACE through the hidden rowid on ACP's connection and on one it did not open. They
--   are not a boundary against a raw writer, which can drop a trigger.
--
--   The positive-rowid guard is what keeps the insert guard sound. In a BEFORE INSERT trigger
--   `NEW.rowid` is -1 when the statement names no rowid, so one row at rowid -1 would make the insert
--   guard refuse every ordinary insert; and an automatic rowid is the largest plus one, which stays
--   non-positive while the largest is. No code writes an explicit rowid to these tables. v46 counts
--   non-positive rowids first and refuses to install these over a table holding one; it never
--   deletes or renumbers a row.
-- ---------------------------------------------------------------------------
-- CP-HI-06 — a REPLACE naming an existing rowid deletes that message without colliding on its key.
CREATE TRIGGER IF NOT EXISTS outbox_no_rowid_replace
BEFORE INSERT ON outbox
WHEN EXISTS (SELECT 1 FROM outbox WHERE rowid = NEW.rowid)
BEGIN
  SELECT RAISE(ABORT, 'OUTBOX_NO_REPLACE');
END;

-- CP-HI-06 — `UPDATE OR REPLACE … SET rowid` onto another row deletes that row; a row's rowid is fixed.
CREATE TRIGGER IF NOT EXISTS outbox_rowid_immutable
BEFORE UPDATE ON outbox
WHEN NEW.rowid IS NOT OLD.rowid
BEGIN
  SELECT RAISE(ABORT, 'OUTBOX_NO_REPLACE');
END;

-- CP-HI-06 — a non-positive rowid is what would turn the insert guard against ordinary inserts.
CREATE TRIGGER IF NOT EXISTS outbox_rowid_positive
AFTER INSERT ON outbox
WHEN NEW.rowid <= 0
BEGIN
  SELECT RAISE(ABORT, 'OUTBOX_NO_REPLACE');
END;

-- CP-HI-06 — a REPLACE naming an existing rowid deletes an admitted nonce without colliding on its key.
CREATE TRIGGER IF NOT EXISTS inbound_messages_no_rowid_replace
BEFORE INSERT ON inbound_messages
WHEN EXISTS (SELECT 1 FROM inbound_messages WHERE rowid = NEW.rowid)
BEGIN
  SELECT RAISE(ABORT, 'INBOUND_MESSAGE_NO_REPLACE');
END;

-- CP-HI-06 — `UPDATE OR REPLACE … SET rowid` onto another row deletes that row; a row's rowid is fixed.
CREATE TRIGGER IF NOT EXISTS inbound_messages_rowid_immutable
BEFORE UPDATE ON inbound_messages
WHEN NEW.rowid IS NOT OLD.rowid
BEGIN
  SELECT RAISE(ABORT, 'INBOUND_MESSAGE_NO_REPLACE');
END;

-- CP-HI-06 — a non-positive rowid is what would turn the insert guard against ordinary inserts.
CREATE TRIGGER IF NOT EXISTS inbound_messages_rowid_positive
AFTER INSERT ON inbound_messages
WHEN NEW.rowid <= 0
BEGIN
  SELECT RAISE(ABORT, 'INBOUND_MESSAGE_NO_REPLACE');
END;


-- ---------------------------------------------------------------------------
-- Durable Buzz events and message-ID terminal deduplication (schema v51).
-- Recipient admission/claim/ACK lives in inbound_messages and outbox; the signed body lives once.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS buzz_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json))
) WITHOUT ROWID;

-- CP-HI-08 — accepted signed event bytes cannot be replaced.
CREATE TRIGGER IF NOT EXISTS buzz_events_no_replace
BEFORE INSERT ON buzz_events
WHEN EXISTS (SELECT 1 FROM buzz_events WHERE event_id = NEW.event_id)
BEGIN
  SELECT RAISE(ABORT, 'INBOUND_PAYLOAD_IMMUTABLE');
END;
-- CP-HI-08 — accepted signed event bytes cannot be rewritten.
CREATE TRIGGER IF NOT EXISTS buzz_events_immutable
BEFORE UPDATE ON buzz_events
BEGIN
  SELECT RAISE(ABORT, 'INBOUND_PAYLOAD_IMMUTABLE');
END;
-- CP-HI-08 — accepted signed event bytes outlive every recipient delivery.
CREATE TRIGGER IF NOT EXISTS buzz_events_no_delete
BEFORE DELETE ON buzz_events
BEGIN
  SELECT RAISE(ABORT, 'INBOUND_PAYLOAD_IMMUTABLE');
END;

-- Once ACKed or explicitly rejected, resetting a mutable outbox status cannot replay the ID.
CREATE TABLE IF NOT EXISTS holder_message_terminals (
  message_id TEXT PRIMARY KEY NOT NULL
) WITHOUT ROWID;
-- CP-HI-08 — a completed message ID remains durably deduplicated.
CREATE TRIGGER IF NOT EXISTS outbox_holder_message_terminal
AFTER UPDATE OF status ON outbox
WHEN NEW.status IN ('ACKED','REJECTED','EXPIRED')
  AND NOT EXISTS (SELECT 1 FROM holder_message_terminals WHERE message_id = NEW.message_id)
BEGIN
  INSERT INTO holder_message_terminals (message_id) VALUES (NEW.message_id);
END;
-- CP-HI-08 — a completion receipt cannot be rewritten.
CREATE TRIGGER IF NOT EXISTS holder_message_terminals_immutable
BEFORE UPDATE ON holder_message_terminals
BEGIN
  SELECT RAISE(ABORT, 'HOLDER_MESSAGE_DEPARTURE_IMMUTABLE');
END;
-- CP-HI-08 — a deleted completion receipt must not enable replay.
CREATE TRIGGER IF NOT EXISTS holder_message_terminals_no_delete
BEFORE DELETE ON holder_message_terminals
BEGIN
  SELECT RAISE(ABORT, 'HOLDER_MESSAGE_DEPARTURE_IMMUTABLE');
END;

-- CP-HI-08 — a completion receipt cannot be replaced.
CREATE TRIGGER IF NOT EXISTS holder_message_terminals_no_replace
BEFORE INSERT ON holder_message_terminals
WHEN EXISTS (SELECT 1 FROM holder_message_terminals WHERE message_id = NEW.message_id)
BEGIN
  SELECT RAISE(ABORT, 'HOLDER_MESSAGE_DEPARTURE_IMMUTABLE');
END;

-- ---------------------------------------------------------------------------
-- ACP-R1-04 — each role's own membership history per Buzz room (schema v51).
-- When a role first became a recipient in a room: written when a binding, a runtime move or an
-- address change puts the role's current runtime on that room, and never moved earlier. Historical
-- suppression of retained room traffic is judged against this record alone — not against a
-- session's current, mutable address or the role's current runtime pointer — and it is separate from
-- delivery and ACK state.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS role_room_memberships (
  role_key     TEXT NOT NULL,
  conversation TEXT NOT NULL,
  joined_at    TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  PRIMARY KEY (role_key, conversation)
) WITHOUT ROWID;

-- ---------------------------------------------------------------------------
-- ACP-R1-04 — the Buzz room history v51 could not prove (schema v51), one row per role on record at
-- the migration: everything the role was addressed before `unknown_before` (the migration's own time)
-- is unknown, because v50 kept no record that proves it, and v51 inferred none. `room` and
-- `known_since` name the room the role's current binding is anchored in and since when, when it has
-- one, and `binding_generation` and `session_id` the anchored binding and runtime: mail signed before
-- `unknown_before` is admitted only while the role's binding, runtime and room are still exactly these.
-- `anchor_fallback` names why a role could be anchored only at the migration itself (its stop-window
-- mail is refused); `anchor_json` is what the anchor rests on. Written once by the v51 step; the
-- daemon records every mention it refuses for the role that was signed before `unknown_before`.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS role_room_history_unknown (
  role_key           TEXT PRIMARY KEY NOT NULL,
  unknown_before     TEXT NOT NULL,
  room               TEXT,
  known_since        TEXT,
  binding_generation INTEGER,
  session_id         TEXT,
  -- Durable ordering: timestamp equality cannot prove that a later change preceded migration.
  audit_high_water   INTEGER NOT NULL DEFAULT 0 CHECK (audit_high_water >= 0),
  anchor_fallback    TEXT CHECK (anchor_fallback IS NULL OR anchor_fallback IN ('RUNTIME_MOVE_UNRECORDED')),
  anchor_json        TEXT NOT NULL CHECK (json_valid(anchor_json))
) WITHOUT ROWID;

-- ---------------------------------------------------------------------------
-- FCR-08 — where a Buzz send of an outbox row may have landed (schema v51): the exact room and
-- recipient key of each attempt, written before the transport call and settled with its outcome. Whether a later receiver is the one a row was already sent to is judged from this record
-- alone — never from a session's current, mutable address or identity. A row with no entry here has
-- no such evidence, and its earlier receiver is unknown.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS outbox_sent_destinations (
  message_id TEXT NOT NULL,
  room       TEXT NOT NULL,
  recipient  TEXT NOT NULL,
  -- PENDING_SEND: a send there is in flight (written before the transport call); ACCEPTED: the relay
  -- took it there; UNKNOWN: the send's outcome is unknown (it may be there). A refused send removes
  -- its own PENDING_SEND; one that never settles counts as UNKNOWN after the claim lease.
  outcome    TEXT NOT NULL CHECK (outcome IN ('PENDING_SEND','ACCEPTED','UNKNOWN')),
  sent_at    TEXT NOT NULL,
  PRIMARY KEY (message_id, room, recipient)
) WITHOUT ROWID;

-- v52: one frozen allocation/confirmation per bootstrap, and per-operation recovery evidence.
CREATE TABLE IF NOT EXISTS resident_project_provisioning (
  run_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL UNIQUE,
  binding_json TEXT NOT NULL,
  allocation_json TEXT NOT NULL,
  confirmation_json TEXT NOT NULL,
  steps_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','COMPLETE','RETIRING','RETIRED')),
  last_error TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS canonical_session_entitlements (
  session_uuid TEXT PRIMARY KEY,
  project_id TEXT NOT NULL UNIQUE REFERENCES projects(project_id),
  buzz_actor_id TEXT NOT NULL,
  buzz_address TEXT NOT NULL,
  provisioning_run_id TEXT REFERENCES resident_project_provisioning(run_id),
  revision INTEGER NOT NULL DEFAULT 1,
  revoked_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS canonical_entitlements_active_actor
  ON canonical_session_entitlements(buzz_actor_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS project_retirements (
  project_id TEXT PRIMARY KEY REFERENCES projects(project_id),
  requested_at TEXT NOT NULL,
  reason TEXT NOT NULL,
  completed_at TEXT
);
-- CP-HI-03 — the frozen allocation and confirmation retain their original identity and history.
CREATE TRIGGER IF NOT EXISTS resident_project_provisioning_identity_immutable
BEFORE UPDATE ON resident_project_provisioning
WHEN NEW.run_id IS NOT OLD.run_id OR NEW.project_id IS NOT OLD.project_id
  OR NEW.binding_json IS NOT OLD.binding_json OR NEW.confirmation_json IS NOT OLD.confirmation_json
  OR (OLD.allocation_json <> '{}' AND NEW.allocation_json IS NOT OLD.allocation_json)
BEGIN
  SELECT RAISE(ABORT, 'BOOTSTRAP_APPLICATION_IMMUTABLE');
END;
-- CP-HI-03 — the frozen allocation and confirmation retain their original identity and history.
CREATE TRIGGER IF NOT EXISTS resident_project_provisioning_no_replace
BEFORE INSERT ON resident_project_provisioning
WHEN EXISTS (SELECT 1 FROM resident_project_provisioning WHERE run_id = NEW.run_id OR project_id = NEW.project_id)
BEGIN
  SELECT RAISE(ABORT, 'BOOTSTRAP_APPLICATION_IMMUTABLE');
END;
-- CP-HI-03 — the frozen allocation and confirmation retain their original identity and history.
CREATE TRIGGER IF NOT EXISTS resident_project_provisioning_no_delete
BEFORE DELETE ON resident_project_provisioning
BEGIN
  SELECT RAISE(ABORT, 'BOOTSTRAP_APPLICATION_IMMUTABLE');
END;
-- CP-HI-02 — entitlement identities and retirement tombstones cannot be replaced or erased.
CREATE TRIGGER IF NOT EXISTS canonical_session_entitlements_identity_immutable
BEFORE UPDATE ON canonical_session_entitlements
WHEN NEW.session_uuid IS NOT OLD.session_uuid OR NEW.project_id IS NOT OLD.project_id
 OR NEW.buzz_actor_id IS NOT OLD.buzz_actor_id OR NEW.buzz_address IS NOT OLD.buzz_address
 OR NEW.provisioning_run_id IS NOT OLD.provisioning_run_id
 OR OLD.revoked_at IS NOT NULL
 OR NEW.revision <> OLD.revision + 1 OR NEW.revoked_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'BOOTSTRAP_APPLICATION_IMMUTABLE');
END;
-- CP-HI-02 — entitlement identities and retirement tombstones cannot be replaced or erased.
CREATE TRIGGER IF NOT EXISTS canonical_session_entitlements_no_replace
BEFORE INSERT ON canonical_session_entitlements
WHEN EXISTS (SELECT 1 FROM canonical_session_entitlements WHERE session_uuid = NEW.session_uuid OR project_id = NEW.project_id OR (buzz_actor_id = NEW.buzz_actor_id AND revoked_at IS NULL AND NEW.revoked_at IS NULL))
BEGIN
  SELECT RAISE(ABORT, 'BOOTSTRAP_APPLICATION_IMMUTABLE');
END;
-- CP-HI-02 — entitlement identities and retirement tombstones cannot be replaced or erased.
CREATE TRIGGER IF NOT EXISTS canonical_session_entitlements_no_delete
BEFORE DELETE ON canonical_session_entitlements
BEGIN
  SELECT RAISE(ABORT, 'BOOTSTRAP_APPLICATION_IMMUTABLE');
END;

-- v57 — a CEO transfer of a project's canonical PRIMARY_CTO entitlement to another conversation. A transfer
-- is written PENDING (claimed_at and revoked_at NULL) beside the project's still-effective entitlement, which
-- keeps its conversation, Buzz identity and inbound path. The new conversation's self-claim revokes that
-- predecessor (the entitlement row, or the transfer that holds it), which stays its tombstone, and marks the
-- transfer claimed in the same transaction: from then on the claimed, unrevoked transfer is the project's
-- entitlement, with the predecessor's Buzz actor, room and provisioning run. A pending transfer is cancelled by
-- revoking it unclaimed.
CREATE TABLE IF NOT EXISTS canonical_entitlement_transfers (
  transfer_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  from_session_uuid TEXT NOT NULL,
  to_session_uuid TEXT NOT NULL,
  buzz_actor_id TEXT NOT NULL,
  buzz_address TEXT NOT NULL,
  provisioning_run_id TEXT REFERENCES resident_project_provisioning(run_id),
  expected_binding_generation INTEGER NOT NULL,
  requested_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  claimed_at TEXT,
  claimed_binding_generation INTEGER,
  revision INTEGER NOT NULL DEFAULT 1,
  revoked_at TEXT,
  CHECK (from_session_uuid <> to_session_uuid)
) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS canonical_entitlement_transfers_one_pending
  ON canonical_entitlement_transfers(project_id) WHERE claimed_at IS NULL AND revoked_at IS NULL;
-- CP-HI-02 — v57: REPLACE rewrites a row by its key without an UPDATE, so a transfer is never replaced: not by
-- its id, not as its project's pending transfer, and not for a conversation a live or claimed transfer names.
-- The table is WITHOUT ROWID, so no rowid is there to replace it by.
CREATE TRIGGER IF NOT EXISTS canonical_entitlement_transfers_no_replace
BEFORE INSERT ON canonical_entitlement_transfers
WHEN EXISTS (SELECT 1 FROM canonical_entitlement_transfers
              WHERE transfer_id = NEW.transfer_id
                 OR (project_id = NEW.project_id AND claimed_at IS NULL AND revoked_at IS NULL)
                 OR (to_session_uuid = NEW.to_session_uuid AND (claimed_at IS NOT NULL OR revoked_at IS NULL)))
BEGIN
  SELECT RAISE(ABORT, 'CANONICAL_ENTITLEMENT_TRANSFER_IMMUTABLE');
END;
-- CP-HI-02 — v57: a transfer is born pending, from exactly its project's current unrevoked entitlement with that
-- entitlement's identity, to a conversation never entitled anywhere, of a project not retired.
CREATE TRIGGER IF NOT EXISTS canonical_entitlement_transfers_supersede_only
BEFORE INSERT ON canonical_entitlement_transfers
WHEN NEW.revoked_at IS NOT NULL OR NEW.claimed_at IS NOT NULL OR NEW.claimed_binding_generation IS NOT NULL
 OR NEW.revision <> 1
 OR EXISTS (SELECT 1 FROM project_retirements WHERE project_id = NEW.project_id)
 OR EXISTS (SELECT 1 FROM projects WHERE project_id = NEW.project_id AND retired_at IS NOT NULL)
 OR EXISTS (SELECT 1 FROM canonical_session_entitlements WHERE session_uuid = NEW.to_session_uuid)
 OR EXISTS (SELECT 1 FROM canonical_entitlement_transfers WHERE from_session_uuid = NEW.to_session_uuid AND claimed_at IS NOT NULL)
 OR NOT (
   EXISTS (SELECT 1 FROM canonical_session_entitlements e
            WHERE e.session_uuid = NEW.from_session_uuid AND e.project_id = NEW.project_id
              AND e.revoked_at IS NULL AND e.buzz_actor_id = NEW.buzz_actor_id
              AND e.buzz_address = NEW.buzz_address AND e.provisioning_run_id IS NEW.provisioning_run_id)
   OR EXISTS (SELECT 1 FROM canonical_entitlement_transfers t
            WHERE t.to_session_uuid = NEW.from_session_uuid AND t.project_id = NEW.project_id
              AND t.claimed_at IS NOT NULL AND t.revoked_at IS NULL AND t.buzz_actor_id = NEW.buzz_actor_id
              AND t.buzz_address = NEW.buzz_address AND t.provisioning_run_id IS NEW.provisioning_run_id))
BEGIN
  SELECT RAISE(ABORT, 'CANONICAL_ENTITLEMENT_TRANSFER_IMMUTABLE');
END;
-- CP-HI-02 — v57: a transfer's identity never changes. An update only claims it once, after its predecessor was
-- revoked and while nothing else holds the project, or revokes it once (a cancel, a supersession, a retirement).
CREATE TRIGGER IF NOT EXISTS canonical_entitlement_transfers_identity_immutable
BEFORE UPDATE ON canonical_entitlement_transfers
WHEN NEW.transfer_id IS NOT OLD.transfer_id OR NEW.project_id IS NOT OLD.project_id
 OR NEW.from_session_uuid IS NOT OLD.from_session_uuid OR NEW.to_session_uuid IS NOT OLD.to_session_uuid
 OR NEW.buzz_actor_id IS NOT OLD.buzz_actor_id OR NEW.buzz_address IS NOT OLD.buzz_address
 OR NEW.provisioning_run_id IS NOT OLD.provisioning_run_id
 OR NEW.expected_binding_generation IS NOT OLD.expected_binding_generation
 OR NEW.requested_by IS NOT OLD.requested_by OR NEW.created_at IS NOT OLD.created_at
 OR OLD.revoked_at IS NOT NULL OR NEW.revision <> OLD.revision + 1
 OR NOT ((OLD.claimed_at IS NULL AND NEW.claimed_at IS NOT NULL AND NEW.claimed_binding_generation IS NOT NULL
          AND NEW.revoked_at IS NULL
          AND (EXISTS (SELECT 1 FROM canonical_session_entitlements e
                        WHERE e.session_uuid = NEW.from_session_uuid AND e.project_id = NEW.project_id AND e.revoked_at IS NOT NULL)
            OR EXISTS (SELECT 1 FROM canonical_entitlement_transfers t
                        WHERE t.to_session_uuid = NEW.from_session_uuid AND t.project_id = NEW.project_id
                          AND t.claimed_at IS NOT NULL AND t.revoked_at IS NOT NULL))
          AND NOT EXISTS (SELECT 1 FROM canonical_entitlement_transfers h
                           WHERE h.project_id = NEW.project_id AND h.transfer_id <> NEW.transfer_id
                             AND h.claimed_at IS NOT NULL AND h.revoked_at IS NULL))
      OR (NEW.revoked_at IS NOT NULL AND NEW.claimed_at IS OLD.claimed_at
          AND NEW.claimed_binding_generation IS OLD.claimed_binding_generation))
BEGIN
  SELECT RAISE(ABORT, 'CANONICAL_ENTITLEMENT_TRANSFER_IMMUTABLE');
END;
-- CP-HI-02 — v57: a transfer is never erased.
CREATE TRIGGER IF NOT EXISTS canonical_entitlement_transfers_no_delete
BEFORE DELETE ON canonical_entitlement_transfers
BEGIN
  SELECT RAISE(ABORT, 'CANONICAL_ENTITLEMENT_TRANSFER_IMMUTABLE');
END;
-- CP-HI-02 — v57: a conversation a live or claimed transfer names is never granted again, and the Buzz actor a
-- claimed transfer holds is not granted twice.
CREATE TRIGGER IF NOT EXISTS canonical_session_entitlements_no_transferred_identity
BEFORE INSERT ON canonical_session_entitlements
WHEN EXISTS (SELECT 1 FROM canonical_entitlement_transfers
              WHERE ((to_session_uuid = NEW.session_uuid OR from_session_uuid = NEW.session_uuid)
                     AND (claimed_at IS NOT NULL OR revoked_at IS NULL))
                 OR (buzz_actor_id = NEW.buzz_actor_id AND claimed_at IS NOT NULL AND revoked_at IS NULL
                     AND NEW.revoked_at IS NULL))
BEGIN
  SELECT RAISE(ABORT, 'CANONICAL_ENTITLEMENT_TRANSFER_IMMUTABLE');
END;

-- CP-HI-02 — a retirement preserves history and permanently suppresses old entitlement sources.
CREATE TRIGGER IF NOT EXISTS project_retirements_identity_immutable
BEFORE UPDATE ON project_retirements
WHEN NEW.project_id IS NOT OLD.project_id OR NEW.requested_at IS NOT OLD.requested_at
 OR NEW.reason IS NOT OLD.reason OR OLD.completed_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'BOOTSTRAP_APPLICATION_IMMUTABLE');
END;
-- CP-HI-02 — a retirement preserves history and permanently suppresses old entitlement sources.
CREATE TRIGGER IF NOT EXISTS project_retirements_no_replace
BEFORE INSERT ON project_retirements
WHEN EXISTS (SELECT 1 FROM project_retirements WHERE project_id = NEW.project_id)
BEGIN
  SELECT RAISE(ABORT, 'BOOTSTRAP_APPLICATION_IMMUTABLE');
END;
-- CP-HI-02 — a retirement preserves history and permanently suppresses old entitlement sources.
CREATE TRIGGER IF NOT EXISTS project_retirements_no_delete
BEFORE DELETE ON project_retirements
BEGIN
  SELECT RAISE(ABORT, 'BOOTSTRAP_APPLICATION_IMMUTABLE');
END;

-- ---------------------------------------------------------------------------
-- work_items, work_after, work_steps, work_effects  (FLOW_ENGINE_PRD §11, v63)
--   The flow engine's ledger. One transition of one item is one transaction over
--   these tables (src/flow/ledger.ts): the step it closes, the step it opens, the
--   effects it records and the children it makes, or none of them.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS work_items (
  id            INTEGER PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES projects(project_id),
  split_step    TEXT REFERENCES work_steps(id),
  flow          TEXT NOT NULL,
  node          TEXT NOT NULL,
  title         TEXT NOT NULL,
  request       TEXT NOT NULL,
  repository_id TEXT REFERENCES repositories(repository_id),
  pr_number     INTEGER,
  vars_json     TEXT NOT NULL DEFAULT '{}',
  origin        TEXT UNIQUE,
  due_at        TEXT,
  state         TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('planned','open','done','dropped')),
  evidence      TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  goal_id       INTEGER REFERENCES work_goals(id),
  rank          INTEGER,
  issue_number  INTEGER,
  CHECK (state <> 'done' OR evidence IS NOT NULL),
  UNIQUE (repository_id, pr_number)
);

CREATE TABLE IF NOT EXISTS work_after (
  item_id  INTEGER NOT NULL REFERENCES work_items(id),
  needs_id INTEGER NOT NULL REFERENCES work_items(id),
  PRIMARY KEY (item_id, needs_id)
);

CREATE TABLE IF NOT EXISTS work_steps (
  id          TEXT PRIMARY KEY,
  item_id     INTEGER NOT NULL REFERENCES work_items(id),
  node        TEXT NOT NULL,
  role_key    TEXT,
  harness     TEXT NOT NULL,
  outcome     TEXT,
  note        TEXT,
  output_json TEXT,
  again_at    TEXT,
  started_at  TEXT NOT NULL,
  ended_at    TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS work_steps_one_open ON work_steps(item_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS work_steps_item ON work_steps(item_id);

CREATE TABLE IF NOT EXISTS work_effects (
  id         INTEGER PRIMARY KEY,
  step_id    TEXT NOT NULL REFERENCES work_steps(id),
  kind       TEXT NOT NULL,
  input_json TEXT NOT NULL,
  state      TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','started','done','cancelled')),
  at         TEXT NOT NULL,
  UNIQUE (step_id, kind)
);

-- ---------------------------------------------------------------------------
-- cto_handovers  (FLOW_ENGINE_PRD §9.2, v63)
--   A CTO conversation the role is moving or has moved away from, while its
--   process finishes what it started. Written by `agentctl cto relaunch --fresh`
--   before the new conversation starts (moved_at NULL), stamped when the role
--   moves, followed by the daemon (src/cto/handover-follow.ts) until the old
--   process ends (finished_at). The one-CTO check does not count its process.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS cto_handovers (
  conversation      TEXT PRIMARY KEY,
  project_id        TEXT NOT NULL,
  next_conversation TEXT NOT NULL,
  pid               INTEGER,
  start_token       TEXT,
  tmux              TEXT,
  transcript        TEXT NOT NULL,
  socket            TEXT,
  open_json         TEXT NOT NULL DEFAULT '[]',
  told_json         TEXT NOT NULL DEFAULT '[]',
  created_at        TEXT NOT NULL,
  moved_at          TEXT,
  finished_at       TEXT,
  finish_reason     TEXT
);
CREATE INDEX IF NOT EXISTS cto_handovers_project ON cto_handovers(project_id) WHERE finished_at IS NULL;

-- ---------------------------------------------------------------------------
-- load_jobs, load_machine, load_settings, load_projects, load_changes  (FLOW_ENGINE_PRD §9.3, v63)
--   `heavy` jobs and how they ended, one machine reading a minute, and the
--   settings the CEO changes at run time (src/load/load-service.ts). Jobs and
--   readings are kept 30 days.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS load_jobs (
  id          INTEGER PRIMARY KEY,
  job         TEXT NOT NULL,
  project_id  TEXT,
  kind        TEXT NOT NULL,
  class       TEXT NOT NULL,
  waited_s    REAL NOT NULL,
  wait_code   TEXT,
  wait_why    TEXT,
  ran_s       REAL NOT NULL,
  peak_bytes  INTEGER NOT NULL,
  exit_code   INTEGER,
  arrived_at  TEXT NOT NULL,
  started_at  TEXT NOT NULL,
  ended_at    TEXT NOT NULL,
  UNIQUE (job, arrived_at)
);
CREATE INDEX IF NOT EXISTS load_jobs_kind ON load_jobs(project_id, kind, ended_at);
CREATE INDEX IF NOT EXISTS load_jobs_ended ON load_jobs(ended_at);

CREATE TABLE IF NOT EXISTS load_machine (
  at          TEXT PRIMARY KEY,
  free_bytes  INTEGER NOT NULL,
  pressure    TEXT NOT NULL,
  swap_bytes  INTEGER NOT NULL,
  swap_growth INTEGER NOT NULL,
  cpu_idle    REAL,
  running     INTEGER NOT NULL,
  waiting     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS load_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS load_projects (
  project_id TEXT PRIMARY KEY,
  priority   INTEGER,
  cap        INTEGER,
  held       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS load_changes (
  id          INTEGER PRIMARY KEY,
  at          TEXT NOT NULL,
  change      TEXT NOT NULL,
  line        TEXT,
  attached_at TEXT
);

-- A CTO's question to the CEO, open until a later post in its room answers it (src/buzz/cto-question-reminders.ts).
CREATE TABLE IF NOT EXISTS cto_questions (
  event_id    TEXT PRIMARY KEY,
  role_key    TEXT NOT NULL,
  room        TEXT NOT NULL,
  kind        TEXT NOT NULL,
  guessed     INTEGER NOT NULL CHECK (guessed IN (0,1)),
  asked_at    INTEGER NOT NULL,
  text        TEXT NOT NULL,
  asker       TEXT NOT NULL,
  reminded_at TEXT,
  reminders   INTEGER NOT NULL DEFAULT 0,
  closed_at   TEXT,
  closed_by   TEXT
);
CREATE INDEX IF NOT EXISTS cto_questions_open ON cto_questions(room) WHERE closed_at IS NULL;
-- ---------------------------------------------------------------------------
-- work_goals, work_unlinked_prs, work_board_sent, work_changes  (FLOW_ENGINE_PRD §9.1, v63)
--   The roadmap's goals; the owner's open pull requests no item is linked to, as
--   the last read of each repository left them; what the board last wrote per
--   project (canvas, status) and since when its CTO works off the book, so a
--   restart repeats none of it;
--   and one line per change of an item, written in the change's own transaction,
--   so `work brief --since <n>` never skips one that commits later.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS work_goals (
  id         INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  name       TEXT NOT NULL,
  due_at     TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, name)
);

CREATE TABLE IF NOT EXISTS work_unlinked_prs (
  repository_id TEXT PRIMARY KEY REFERENCES repositories(repository_id),
  project_id    TEXT NOT NULL REFERENCES projects(project_id),
  pulls_json    TEXT NOT NULL,
  read_at       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS work_board_sent (
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  what       TEXT NOT NULL,
  value      TEXT,
  at         TEXT NOT NULL,
  PRIMARY KEY (project_id, what)
);

CREATE TABLE IF NOT EXISTS work_changes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    INTEGER NOT NULL REFERENCES work_items(id),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  at         TEXT NOT NULL,
  line       TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- harness_log  (FLOW_ENGINE_PRD §10, §11, v63)
--   Every harness candidate the exam measured, kept or not: its problem, change
--   (a diff), prediction and observed scores. `run` is the exam run that measured
--   it, so a run stopped and started again keeps one row.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS harness_log (
  id        INTEGER PRIMARY KEY,
  at        TEXT NOT NULL,
  problem   TEXT NOT NULL,
  change    TEXT NOT NULL,
  predicted TEXT NOT NULL,
  observed  TEXT,
  kept      INTEGER CHECK (kept IN (0, 1)),
  run       TEXT UNIQUE
);
