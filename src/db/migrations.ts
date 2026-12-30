import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type Database from "better-sqlite3";

import { acpError } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";

/** The ordered registry is the only authority for changing a deployed schema. */
export const SCHEMA_VERSION = 64;

/**
 * The oldest on-disk version this build opens (#1551). The steps v12..v61 and their frozen schema
 * snapshots were squashed into schema.sql at v61; a database older than this is refused, never
 * upgraded, and the way back is a v61 backup.
 */
export const OLDEST_SUPPORTED_SCHEMA_VERSION = 61;

const schemaPath = fileURLToPath(new URL("./schema.sql", import.meta.url));
export const schemaSql = (): string => readFileSync(schemaPath, "utf8");

/** Connection PRAGMAs are established by Db before any migration transaction begins. */
export const schemaDdl = (): string =>
  schemaSql().replace(/^\s*PRAGMA\s+(?:journal_mode|foreign_keys|synchronous)\s*=\s*[^;]+;\s*$/gim, "");

/**
 * One ordered step from `fromVersion` to `toVersion`. A step added after v61 also makes its change in
 * schema.sql, so a fresh database and a migrated one reach the same shape, and raises SCHEMA_VERSION.
 */
export interface SchemaMigration {
  id: string;
  fromVersion: number;
  toVersion: number;
  /** Applies only additive DDL or an explicit, reviewed table rebuild. */
  apply(raw: Database.Database): void;
  /** Captures the exact source shape applied in this migration receipt. */
  checksum(): string;
  /** A reviewed parent-table rebuild may need foreign-key checks disabled for its transaction. */
  foreignKeysOffDuringApply?: boolean;
}

const sha256 = (input: string): string =>
  `sha256:${createHash("sha256").update(input).digest("hex")}`;

/**
 * Migration metadata is intentionally separate from schema.sql. It is bootstrap state for
 * the migrator itself and is protected by the same connection-local authority model as
 * evidence rows, so a runtime handler cannot invent a successful upgrade receipt.
 */
export const installMigrationLedger = (raw: Database.Database): void => {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version         INTEGER PRIMARY KEY CHECK (version > 0),
      migration_id    TEXT NOT NULL UNIQUE,
      checksum        TEXT NOT NULL CHECK (checksum LIKE 'sha256:%'),
      backup_file     TEXT,
      backup_checksum TEXT,
      applied_at      TEXT NOT NULL,
      CHECK ((backup_file IS NULL) = (backup_checksum IS NULL))
    );

    CREATE TRIGGER IF NOT EXISTS schema_migrations_insert_authority
    BEFORE INSERT ON schema_migrations
    WHEN acp_schema_migration_authorized() <> 1
    BEGIN
      SELECT RAISE(ABORT, 'SCHEMA_MIGRATION_AUTHORITY_DENIED');
    END;

    CREATE TRIGGER IF NOT EXISTS schema_migrations_immutable
    BEFORE UPDATE ON schema_migrations
    BEGIN
      SELECT RAISE(ABORT, 'SCHEMA_MIGRATION_RECEIPT_IMMUTABLE');
    END;

    CREATE TRIGGER IF NOT EXISTS schema_migrations_no_delete
    BEFORE DELETE ON schema_migrations
    BEGIN
      SELECT RAISE(ABORT, 'SCHEMA_MIGRATION_RECEIPT_IMMUTABLE');
    END;
  `);
};

/** Every ledger trigger, by name; their bodies are compared in full at an open (`assertLoadBearingInvariants`). */
export const LEDGER_TRIGGER_NAMES: readonly string[] = [
    "actor_target_attestations_append_only",
    "actor_target_attestations_no_delete",
    "actor_target_attestations_no_replace",
    "actor_target_bindings_immutable",
    "actor_target_bindings_no_delete",
    "actor_target_bindings_no_replace",
];

/** A trigger's definition, read out of schema.sql by name so the two cannot drift. */
const schemaTriggerDdl = (name: string, ddl: string = schemaDdl()): string => {
  const match = new RegExp(`CREATE TRIGGER IF NOT EXISTS ${name}\\n[\\s\\S]*?\\nEND;`, "m").exec(ddl);
  if (!match) {
    throw acpError(ReasonCode.INTERNAL_ERROR, `trigger ${name} is named here and absent from schema.sql`, {
      trigger: name,
    });
  }
  return match[0];
};

/** The ledger triggers' definitions, read out of schema.sql by name. */
const ledgerTriggerDdl = (): string => {
  const ddl = schemaDdl();
  return LEDGER_TRIGGER_NAMES.map((name) => schemaTriggerDdl(name, ddl)).join("\n\n");
};

/**
 * SEC-OD1 — what an owner decision is, defined once; the schema's guards spell `ownerDecisionShapeSql` over
 * `NEW.`/`OLD.content_json` token for token.
 */
const OWNER_DECISION_KIND = "OWNER_DECISION";

/** The guards' shape test over a content column: valid JSON with any top-level member `kind` = OWNER_DECISION. */
export const ownerDecisionShapeSql = (column: string): string =>
  `json_valid(${column}) = 1 AND EXISTS ( SELECT 1 FROM json_each(${column}) member WHERE member.key = 'kind' ` +
  `AND member.value = '${OWNER_DECISION_KIND}' )`;

/**
 * The floor admission uses for a time v51 derived (an anchor, or the migration itself): that time
 * rounded up to a whole second, for conservative refusal only. A Buzz event is signed in whole
 * seconds, so one signed in the time's own second cannot be shown to postdate a sub-second time;
 * admission compares the signed second with the floor's second, and from the rounded floor on, every
 * admitted event provably postdates it. A time on a whole second is its own floor. Nothing stored is
 * rounded — the anchor, the migration time and every change compared with them keep their own
 * precision — so the rounding can only refuse more, never move a real change before the migration.
 */
export const wholeSecondFloor = (iso: string): string => {
  const ms = Date.parse(iso);
  return ms % 1000 === 0 ? iso : new Date(Math.ceil(ms / 1000) * 1000).toISOString();
};

/**
 * v62 (#1445) drops the canonical CTO rotation (v58): the canonical_cto_rotations table with its four guards, and
 * the rewrite actor_target_bindings_immutable admitted for it, recreated as schema.sql defines it (no UPDATE at
 * all). Nothing writes a rotation any more; the rows the table still holds go with it. No other table or row moves.
 */
const V62_ID = "v62-drop-canonical-cto-rotation";
const v62Sql = (): string => [
  "DROP TRIGGER IF EXISTS canonical_cto_rotations_no_replace;",
  "DROP TRIGGER IF EXISTS canonical_cto_rotations_rides_a_pending_transfer;",
  "DROP TRIGGER IF EXISTS canonical_cto_rotations_acknowledged_once;",
  "DROP TRIGGER IF EXISTS canonical_cto_rotations_no_delete;",
  "DROP TRIGGER IF EXISTS actor_target_bindings_immutable;",
  "DROP TABLE IF EXISTS canonical_cto_rotations;",
  schemaTriggerDdl("actor_target_bindings_immutable"),
].join("\n");
const v62: SchemaMigration = {
  id: V62_ID,
  fromVersion: 61,
  toVersion: 62,
  apply: (raw) => raw.exec(v62Sql()),
  checksum: () => sha256(`${V62_ID}\n${v62Sql()}`),
};

/** A table or index definition, read out of schema.sql by name as `schemaTriggerDdl` reads a trigger. */
const schemaObjectDdl = (kind: "TABLE" | "INDEX" | "UNIQUE INDEX", name: string, ddl: string): string => {
  const end = kind === "TABLE" ? "\\n\\);" : ";";
  const match = new RegExp(`CREATE ${kind} IF NOT EXISTS ${name} [\\s\\S]*?${end}`, "m").exec(ddl);
  if (!match) {
    throw acpError(ReasonCode.INTERNAL_ERROR, `${kind.toLowerCase()} ${name} is named here and absent from schema.sql`, {
      object: name,
    });
  }
  return match[0];
};

/** v63, load control (PRD §9.3): finished `heavy` jobs, a machine reading a minute, and the CEO's settings. */
const v63LoadSql = (ddl: string): string[] => [
  schemaObjectDdl("TABLE", "load_jobs", ddl),
  schemaObjectDdl("INDEX", "load_jobs_kind", ddl),
  schemaObjectDdl("INDEX", "load_jobs_ended", ddl),
  ...["load_machine", "load_settings", "load_projects", "load_changes"].map((table) => schemaObjectDdl("TABLE", table, ddl)),
];

/**
 * v63 adds the flow engine's ledger (docs/prd/FLOW_ENGINE_PRD.md §11): four tables, the index that keeps one open
 * step per item and one to find an item's steps, defined in schema.sql and read from it by name. Additive: no trigger, and no existing table moves.
 *
 * One change to rows: a resident project's repository, registered at the clone its worker turns ran in, is registered at the
 * CTO's own clone again (`allocation_json.clonePath`). No worker turn runs any more and nothing keeps the worker clone up to
 * date, while the engine's `run` steps, the reviewer and load control go by `checkout_path`.
 */
const v63ResidentCheckoutSql = `UPDATE repositories
   SET checkout_path = (SELECT json_extract(p.allocation_json, '$.clonePath') FROM resident_project_provisioning p WHERE p.project_id = repositories.project_id)
 WHERE retired_at IS NULL AND repository_role = 'primary' AND checkout_path LIKE '%/.acp-worker-checkouts/%'
   AND EXISTS (SELECT 1 FROM resident_project_provisioning p
                WHERE p.project_id = repositories.project_id AND p.status = 'COMPLETE' AND json_type(p.allocation_json, '$.clonePath') = 'text');`;
const V63_ID = "v63-flow-ledger";
const v63Sql = (): string => {
  const ddl = schemaDdl();
  return [
    ...["work_items", "work_after", "work_steps"].map((table) => schemaObjectDdl("TABLE", table, ddl)),
    schemaObjectDdl("UNIQUE INDEX", "work_steps_one_open", ddl),
    schemaObjectDdl("INDEX", "work_steps_item", ddl),
    schemaObjectDdl("TABLE", "work_effects", ddl),
    // A CTO conversation finishing after its role moved (§9.2).
    schemaObjectDdl("TABLE", "cto_handovers", ddl),
    schemaObjectDdl("INDEX", "cto_handovers_project", ddl),
    ...v63LoadSql(ddl),
    schemaObjectDdl("TABLE", "cto_questions", ddl),
    schemaObjectDdl("INDEX", "cto_questions_open", ddl),
    ...["work_goals", "work_unlinked_prs", "work_board_sent", "work_changes"].map((table) => schemaObjectDdl("TABLE", table, ddl)),
    schemaObjectDdl("TABLE", "harness_log", ddl),
    v63ResidentCheckoutSql,
  ].join("\n\n");
};
const v63: SchemaMigration = {
  id: V63_ID,
  fromVersion: 62,
  toVersion: 63,
  apply: (raw) => raw.exec(v63Sql()),
  checksum: () => sha256(`${V63_ID}\n${v63Sql()}`),
};

/** The tables of the removed run, bootstrap, capacity and canonical-turn code; their triggers and indexes go with them. */
export const V64_DROPPED_TABLES: readonly string[] = [
  "runs", "run_repositories", "tasks", "task_dependencies", "task_executions", "run_artifacts", "candidate_pipeline_attempts",
  "finalization_attempts", "verification_results", "verification_worktrees", "resource_claims", "baseline_records",
  "github_receipts", "handoffs",
  "bootstrap_applications", "manifest_activation_grants", "manifest_first_activation_grants", "repository_identity_renames",
  "capacity_snapshots", "continuity_state", "telemetry_metrics",
  "telegram_owner_prompts", "peer_message_notice_deliveries",
  "canonical_turns", "canonical_turn_sources", "canonical_turn_observations", "canonical_turn_dispatches",
  "canonical_turn_adjudications", "canonical_turn_adjudication_citations",
  "turn_outcome_kinds", "turn_resolution_authorities", "turn_observation_consistency",
];

/**
 * v64 drops the removed code's tables (V64_DROPPED_TABLES). Every other table keeps its rows and rowids, except:
 * an ACTIVE assignment of a removed role is revoked; a live outbox row of the run system is withdrawn exactly as
 * `Outbox.withdrawRunRows` does; a resident repository still at its worker clone goes back to the CTO's clone (v63's
 * statement); and `resident_project_provisioning` is rebuilt, same name, columns, rows and rowids, without its
 * foreign key to `runs`. First go the triggers on kept tables that name a dropped table. Foreign keys are off while
 * it runs, or dropping `runs` would delete through them.
 */
const v64Sql = (): string => {
  const ddl = schemaDdl();
  const provisioningColumns = "run_id, project_id, binding_json, allocation_json, confirmation_json, steps_json, status, last_error, updated_at";
  return [
    ...["assignments_worker_session_independent", "assignments_worker_session_independent_on_activate",
      "conversational_actors_worker_session_independent", "projects_active_manifest_moves_by_grant",
      "inbound_messages_referenced_by_turn"].map((trigger) => `DROP TRIGGER IF EXISTS ${trigger};`),
    `UPDATE assignments SET status = 'REVOKED', revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), revoked_reason = 'the role was removed (v64)'
 WHERE status = 'ACTIVE' AND role IN ('BOOTSTRAP_CTO', 'WORKER', 'BLIND_REVIEWER', 'OPTIONAL_ADVERSARIAL_REVIEWER');`,
    `UPDATE outbox SET status = 'REJECTED', reason_code = 'OLD_RUN_ROW_WITHDRAWN', retry_eligible = 0, next_attempt_at = NULL
 WHERE status IN ('PENDING', 'IN_FLIGHT', 'SENT')
   AND (kind IN ('RUN_DISPATCH', 'REVISION_REQUEST', 'ESCALATION_REPLY', 'RESUME_REVIEW', 'DRAIN_REQUEST', 'HANDOFF_PACKAGE')
        OR (kind = 'CEO_NOTIFICATION' AND run_id IS NOT NULL));`,
    v63ResidentCheckoutSql,
    `CREATE TEMP TABLE v64_resident_project_provisioning AS SELECT rowid AS row_id, ${provisioningColumns} FROM main.resident_project_provisioning;`,
    "DROP TABLE main.resident_project_provisioning;",
    schemaObjectDdl("TABLE", "resident_project_provisioning", ddl),
    `INSERT INTO main.resident_project_provisioning (rowid, ${provisioningColumns})
  SELECT row_id, ${provisioningColumns} FROM temp.v64_resident_project_provisioning ORDER BY row_id;`,
    "DROP TABLE temp.v64_resident_project_provisioning;",
    ...["identity_immutable", "no_replace", "no_delete"].map((name) => schemaTriggerDdl(`resident_project_provisioning_${name}`, ddl)),
    ...V64_DROPPED_TABLES.map((table) => `DROP TABLE IF EXISTS ${table};`),
  ].join("\n\n");
};
const V64_ID = "v64-drop-run-tables";
const v64: SchemaMigration = {
  id: V64_ID,
  fromVersion: 63,
  toVersion: 64,
  apply: (raw) => raw.exec(v64Sql()),
  checksum: () => sha256(`${V64_ID}\n${v64Sql()}`),
  foreignKeysOffDuringApply: true,
};

/** Steps after v61, in order. */
export const MIGRATIONS: readonly SchemaMigration[] = Object.freeze([v62, v63, v64]);

interface RequiredTrigger {
  name: string;
  sentinel: string;
  /** The schema version whose migration made this trigger load-bearing. */
  introducedIn?: number;
}

const REQUIRED_TRIGGERS: ReadonlyArray<RequiredTrigger> = [
  {name:"project_retirements_identity_immutable",sentinel:"BOOTSTRAP_APPLICATION_IMMUTABLE"},
  {name:"project_retirements_no_replace",sentinel:"BOOTSTRAP_APPLICATION_IMMUTABLE"},
  {name:"project_retirements_no_delete",sentinel:"BOOTSTRAP_APPLICATION_IMMUTABLE"},
  {name:"resident_project_provisioning_identity_immutable",sentinel:"BOOTSTRAP_APPLICATION_IMMUTABLE"},
  {name:"resident_project_provisioning_no_replace",sentinel:"BOOTSTRAP_APPLICATION_IMMUTABLE"},
  {name:"resident_project_provisioning_no_delete",sentinel:"BOOTSTRAP_APPLICATION_IMMUTABLE"},
  {name:"canonical_session_entitlements_identity_immutable",sentinel:"BOOTSTRAP_APPLICATION_IMMUTABLE"},
  {name:"canonical_session_entitlements_no_replace",sentinel:"BOOTSTRAP_APPLICATION_IMMUTABLE"},
  {name:"canonical_session_entitlements_no_delete",sentinel:"BOOTSTRAP_APPLICATION_IMMUTABLE"},
  { name: "sessions_workdir_immutable", sentinel: "SESSION_WORKDIR_IMMUTABLE" },
];

/**
 * The rest of schema.sql's triggers. Splitting them out of REQUIRED_TRIGGERS records why the
 * original seven were listed and these twenty were not: the first list was assembled by hand
 * around the guards someone had reason to worry about, and nothing ever reconciled it against
 * the schema. A rule-inventory sweep found the gap — 20 of 29 triggers had no existence check,
 * so dropping one during a migration rewrite failed nothing. Most tests enter through the
 * application path, which never notices that the database-layer backstop is gone; the loss
 * would surface only when someone tried the raw-SQL bypass the trigger exists to refuse.
 *
 * `tests/unit/schema-trigger-coverage.test.ts` now reconciles the two mechanically, so this
 * list cannot fall behind schema.sql again.
 */
const REQUIRED_SCHEMA_TRIGGERS: ReadonlyArray<RequiredTrigger> = [
  { name: "buzz_events_no_replace", sentinel: "INBOUND_PAYLOAD_IMMUTABLE" },
  { name: "buzz_events_immutable", sentinel: "INBOUND_PAYLOAD_IMMUTABLE" },
  { name: "buzz_events_no_delete", sentinel: "INBOUND_PAYLOAD_IMMUTABLE" },
  { name: "outbox_holder_message_terminal", sentinel: "INSERT INTO holder_message_terminals" },
  { name: "holder_message_terminals_immutable", sentinel: "HOLDER_MESSAGE_DEPARTURE_IMMUTABLE" },
  { name: "holder_message_terminals_no_delete", sentinel: "HOLDER_MESSAGE_DEPARTURE_IMMUTABLE" },
  { name: "holder_message_terminals_no_replace", sentinel: "HOLDER_MESSAGE_DEPARTURE_IMMUTABLE" },
  { name: "manifests_immutable", sentinel: "MANIFEST_IMMUTABLE" },
  { name: "sessions_incarnation_immutable", sentinel: "SESSION_INCARNATION_IMMUTABLE" },
  { name: "sessions_secret_hash_immutable", sentinel: "SESSION_SECRET_HASH_IMMUTABLE" },
  { name: "sessions_credential_epoch_rotation", sentinel: "SESSION_CREDENTIAL_EPOCH_INVALID" },
  { name: "sessions_credential_epoch_starts_at_zero", sentinel: "SESSION_CREDENTIAL_EPOCH_INVALID" },
  { name: "sessions_buzz_actor_immutable", sentinel: "SESSION_BUZZ_ACTOR_IMMUTABLE" },
  { name: "conversational_actors_retirement_terminal", sentinel: "ACTOR_RETIREMENT_TERMINAL" },
  { name: "conversational_actors_runtime_ready", sentinel: "ACTOR_RUNTIME_NOT_READY" },
  { name: "conversational_actor_registration_generation_monotonic", sentinel: "ACTOR_REGISTRATION_GENERATION_NOT_MONOTONIC" },
  { name: "conversational_actor_registration_retirement_terminal", sentinel: "ACTOR_REGISTRATION_RETIREMENT_TERMINAL" },
  { name: "assignments_generation_monotonic", sentinel: "BINDING_GENERATION_NOT_MONOTONIC" },
  { name: "assignments_generation_immutable", sentinel: "BINDING_IDENTITY_IMMUTABLE" },
  { name: "assignments_revocation_terminal", sentinel: "BINDING_REVOKED_TERMINAL" },
  { name: "assignments_active_generation_current", sentinel: "BINDING_REVOKED_TERMINAL" },
  { name: "assignments_active_generation_insert_guard", sentinel: "BINDING_REVOKED_TERMINAL" },
  { name: "outbox_request_fingerprint_immutable", sentinel: "OUTBOX_REQUEST_FINGERPRINT_IMMUTABLE" },
  { name: "conversational_actors_no_replace", sentinel: "CONVERSATIONAL_ACTOR_NO_REPLACE" },
  { name: "manifests_no_replace", sentinel: "MANIFEST_NO_REPLACE" },
  { name: "sessions_no_replace", sentinel: "SESSION_NO_REPLACE" },
  { name: "assignments_no_replace", sentinel: "ASSIGNMENT_NO_REPLACE" },
  { name: "conversational_actor_registrations_no_replace", sentinel: "CONVERSATIONAL_ACTOR_REGISTRATION_NO_REPLACE" },
  { name: "outbox_no_replace", sentinel: "OUTBOX_NO_REPLACE" },
  { name: "audit_events_no_replace", sentinel: "AUDIT_NO_REPLACE" },
  { name: "audit_events_append_only", sentinel: "AUDIT_APPEND_ONLY" },
  { name: "audit_events_no_delete", sentinel: "AUDIT_APPEND_ONLY" },
  { name: "actor_target_bindings_no_replace", sentinel: "ACTOR_TARGET_BINDING_NO_REPLACE" },
  { name: "actor_target_attestations_no_replace", sentinel: "ACTOR_TARGET_ATTESTATION_NO_REPLACE" },
  { name: "actor_target_attestations_append_only", sentinel: "ACTOR_TARGET_ATTESTATION_APPEND_ONLY" },
  { name: "actor_target_attestations_no_delete", sentinel: "ACTOR_TARGET_ATTESTATION_APPEND_ONLY" },
  { name: "actor_target_bindings_immutable", sentinel: "ACTOR_TARGET_BINDING_IMMUTABLE" },
  { name: "actor_target_bindings_no_delete", sentinel: "ACTOR_TARGET_BINDING_IMMUTABLE" },
  { name: "attestation_generation_matches_assignment", sentinel: "ATTESTATION_GENERATION_MISMATCH" },
  { name: "conversational_actors_incarnation_matches_session_on_insert", sentinel: "ACTOR_SESSION_INCARNATION_MISMATCH" },
  { name: "conversational_actors_incarnation_matches_session_on_update", sentinel: "ACTOR_SESSION_INCARNATION_MISMATCH" },
  { name: "inbound_messages_payload_immutable", sentinel: "INBOUND_PAYLOAD_IMMUTABLE" },
  { name: "inbound_messages_no_replace", sentinel: "INBOUND_MESSAGE_NO_REPLACE" },
  { name: "inbound_messages_turn_claim_identity_immutable", sentinel: "INBOUND_TURN_CLAIM_IDENTITY_IMMUTABLE" },
  { name: "inbound_messages_override_authority_immutable", sentinel: "INBOUND_OVERRIDE_AUTHORITY_IMMUTABLE" },
  { name: "inbound_messages_override_claim_authority", sentinel: "INGRESS_OVERRIDE_CLAIM_AUTHORITY_DENIED" },
  { name: "inbound_messages_override_insert_authority", sentinel: "INGRESS_OVERRIDE_CLAIM_AUTHORITY_DENIED" },
  { name: "inbound_messages_delete_authority", sentinel: "INGRESS_MESSAGE_DELETE_AUTHORITY_DENIED" },
  { name: "inbound_claim_authority_markers_insert_guard", sentinel: "INGRESS_OVERRIDE_CLAIM_AUTHORITY_DENIED" },
  { name: "inbound_messages_owner_reply_key_immutable", sentinel: "INBOUND_OWNER_REPLY_KEY_IMMUTABLE" },
  { name: "peer_message_carries_insert_authority", sentinel: "PEER_MESSAGE_CARRY_AUTHORITY_DENIED" },
  { name: "peer_message_carries_no_replace", sentinel: "PEER_MESSAGE_CARRY_NO_REPLACE" },
  { name: "peer_message_carries_immutable", sentinel: "PEER_MESSAGE_CARRY_IMMUTABLE" },
  { name: "peer_message_carries_no_delete", sentinel: "PEER_MESSAGE_CARRY_IMMUTABLE" },
  { name: "peer_message_refusal_notices_insert_authority", sentinel: "PEER_MESSAGE_NOTICE_AUTHORITY_DENIED" },
  { name: "peer_message_refusal_notices_no_replace", sentinel: "PEER_MESSAGE_NOTICE_NO_REPLACE" },
  { name: "peer_message_refusal_notices_immutable", sentinel: "PEER_MESSAGE_NOTICE_IMMUTABLE" },
  { name: "peer_message_refusal_notices_no_delete", sentinel: "PEER_MESSAGE_NOTICE_IMMUTABLE" },
  { name: "inbound_messages_buzz_source_key_immutable", sentinel: "INBOUND_BUZZ_SOURCE_KEY_IMMUTABLE" },
  // Raises nothing: its load-bearing part is the write, so the write is its sentinel.
  { name: "outbox_holder_message_departs", sentinel: "INSERT INTO holder_message_departures" },
  { name: "outbox_message_id_immutable", sentinel: "OUTBOX_MESSAGE_ID_IMMUTABLE" },
  { name: "holder_message_departures_no_replace", sentinel: "HOLDER_MESSAGE_DEPARTURE_NO_REPLACE" },
  { name: "holder_message_departures_immutable", sentinel: "HOLDER_MESSAGE_DEPARTURE_IMMUTABLE" },
  { name: "holder_message_departures_no_delete", sentinel: "HOLDER_MESSAGE_DEPARTURE_IMMUTABLE" },
  { name: "outbox_departed_no_delete", sentinel: "OUTBOX_DEPARTED_ROW_NO_DELETE" },
  // Raise nothing: as `outbox_holder_message_departs`, their load-bearing part is the write.
  { name: "outbox_holder_message_source_departs", sentinel: "INSERT INTO holder_message_source_departures" },
  { name: "inbound_messages_turn_terminal_departs", sentinel: "INSERT INTO holder_message_source_departures" },
  { name: "inbound_messages_turn_terminal_departs_on_insert", sentinel: "INSERT INTO holder_message_source_departures" },
  { name: "holder_message_source_departures_no_replace", sentinel: "HOLDER_MESSAGE_SOURCE_DEPARTURE_NO_REPLACE" },
  { name: "holder_message_source_departures_immutable", sentinel: "HOLDER_MESSAGE_SOURCE_DEPARTURE_IMMUTABLE" },
  { name: "holder_message_source_departures_no_delete", sentinel: "HOLDER_MESSAGE_SOURCE_DEPARTURE_IMMUTABLE" },
  { name: "assignments_session_holds_no_worker", sentinel: "WORKER_SESSION_NOT_INDEPENDENT" },
  { name: "assignments_session_holds_no_worker_on_activate", sentinel: "WORKER_SESSION_NOT_INDEPENDENT" },
  { name: "conversational_actors_session_holds_no_worker", sentinel: "WORKER_SESSION_NOT_INDEPENDENT" },
  { name: "projects_no_replace", sentinel: "PROJECT_NO_REPLACE" },
  { name: "outbox_no_rowid_replace", sentinel: "OUTBOX_NO_REPLACE" },
  { name: "outbox_rowid_immutable", sentinel: "OUTBOX_NO_REPLACE" },
  { name: "outbox_rowid_positive", sentinel: "OUTBOX_NO_REPLACE" },
  { name: "inbound_messages_no_rowid_replace", sentinel: "INBOUND_MESSAGE_NO_REPLACE" },
  { name: "inbound_messages_rowid_immutable", sentinel: "INBOUND_MESSAGE_NO_REPLACE" },
  { name: "inbound_messages_rowid_positive", sentinel: "INBOUND_MESSAGE_NO_REPLACE" },
  { name: "canonical_entitlement_transfers_no_replace", sentinel: "CANONICAL_ENTITLEMENT_TRANSFER_IMMUTABLE" },
  { name: "canonical_entitlement_transfers_supersede_only", sentinel: "CANONICAL_ENTITLEMENT_TRANSFER_IMMUTABLE" },
  { name: "canonical_entitlement_transfers_identity_immutable", sentinel: "CANONICAL_ENTITLEMENT_TRANSFER_IMMUTABLE" },
  { name: "canonical_entitlement_transfers_no_delete", sentinel: "CANONICAL_ENTITLEMENT_TRANSFER_IMMUTABLE" },
  { name: "canonical_session_entitlements_no_transferred_identity", sentinel: "CANONICAL_ENTITLEMENT_TRANSFER_IMMUTABLE" },
];

const REQUIRED_LEDGER_TRIGGERS: ReadonlyArray<RequiredTrigger> = [
  { name: "schema_migrations_insert_authority", sentinel: "SCHEMA_MIGRATION_AUTHORITY_DENIED" },
  { name: "schema_migrations_immutable", sentinel: "SCHEMA_MIGRATION_RECEIPT_IMMUTABLE" },
  { name: "schema_migrations_no_delete", sentinel: "SCHEMA_MIGRATION_RECEIPT_IMMUTABLE" },
];

/**
 * Names alone are not enough: a same-named no-op trigger would make a corrupt database look
 * healthy. A supported image older than this build is checked against the registry at its recorded
 * schema version (`introducedIn`), so it is not rejected because a later step added a trigger.
 *
 * The denial marker is not enough either, and that is what this file learned the expensive way. A
 * database created at `132309a` kept a settlement trigger calling a four-argument marker that no
 * longer exists; the body was wrong in the one way that mattered and still contained
 * `CANONICAL_TURN_MATERIALIZATION_AUTHORITY_DENIED`, so this check passed it as healthy and every
 * settlement afterwards threw. A substring proves a name is present in a body. It does not prove
 * the body is the one the guard was written as.
 *
 * So for the ledger triggers — the set whose bodies this module can produce — the whole body is
 * compared against the live schema, normalised the way SQLite stores it. The rest still rest on
 * their sentinel, which is a weaker check and is written down as one: there is no extractor for
 * their definitions, and a check that quietly skipped what it could not verify would be the same
 * defect wearing this function's name.
 */
const normaliseTriggerSql = (sql: string): string =>
  sql.replace(/CREATE TRIGGER IF NOT EXISTS /, "CREATE TRIGGER ").replace(/;\s*$/, "").trim();

/** The body each ledger trigger is defined as, by name, taken from the live schema. */
const ledgerTriggerBodies = (): ReadonlyMap<string, string> => {
  const bodies = new Map<string, string>();
  for (const match of ledgerTriggerDdl().matchAll(
    /CREATE TRIGGER IF NOT EXISTS (\w+)\n[\s\S]*?\nEND;/g,
  )) {
    bodies.set(match[1]!, normaliseTriggerSql(match[0]));
  }
  return bodies;
};

export const assertLoadBearingInvariants = (
  raw: Database.Database,
  schemaVersion: number = SCHEMA_VERSION,
): void => {
  // Bodies are compared only at the current version; an older supported image keeps the definitions
  // of its own version.
  const bodies = schemaVersion === SCHEMA_VERSION ? ledgerTriggerBodies() : new Map<string, string>();
  const expected = [
    ...REQUIRED_SCHEMA_TRIGGERS,
    ...REQUIRED_TRIGGERS,
    ...REQUIRED_LEDGER_TRIGGERS,
  ];
  for (const trigger of expected) {
    if (trigger.introducedIn !== undefined && trigger.introducedIn > schemaVersion) continue;
    const row = raw
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
      .get(trigger.name) as { sql?: string | null } | undefined;
    const expectedBody = bodies.get(trigger.name);
    if (row?.sql && expectedBody !== undefined && normaliseTriggerSql(row.sql) !== expectedBody) {
      throw acpError(
        ReasonCode.INTERNAL_ERROR,
        `load-bearing trigger ${trigger.name} does not have the body this schema defines`,
        { trigger: trigger.name, schemaVersion },
      );
    }
    if (!row?.sql || !row.sql.includes(trigger.sentinel)) {
      throw acpError(
        ReasonCode.INTERNAL_ERROR,
        "database is missing a load-bearing schema invariant",
        { trigger: trigger.name, sentinel: trigger.sentinel },
      );
    }
  }
};

export const assertMigrationLedgerAt = (raw: Database.Database, version: number): void => {
  const table = raw
    .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get() as { n: number };
  if (table.n !== 1) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "database has no migration ledger", { version });
  }
  const receipt = raw
    .prepare("SELECT migration_id, checksum FROM schema_migrations WHERE version = ?")
    .get(version) as { migration_id: string; checksum: string } | undefined;
  if (!receipt || !/^sha256:[a-f0-9]{64}$/.test(receipt.checksum)) {
    throw acpError(ReasonCode.INTERNAL_ERROR, "database migration receipt is missing or malformed", {
      version,
      receipt: receipt ?? null,
    });
  }
};

/** Refuses a version this build cannot open or upgrade, naming the way back. */
export const assertSupportedSchemaVersion = (version: number): void => {
  if (version >= OLDEST_SUPPORTED_SCHEMA_VERSION) return;
  throw acpError(
    ReasonCode.SCHEMA_VERSION_UNSUPPORTED,
    `unsupported schema version ${version}: this build opens v${OLDEST_SUPPORTED_SCHEMA_VERSION} and later only; ` +
      `restore from a v${OLDEST_SUPPORTED_SCHEMA_VERSION} backup`,
    {
      found: version,
      oldestSupported: OLDEST_SUPPORTED_SCHEMA_VERSION,
      expected: SCHEMA_VERSION,
      action: `restore from a v${OLDEST_SUPPORTED_SCHEMA_VERSION} backup`,
    },
  );
};

export const migrationChainFrom = (version: number): readonly SchemaMigration[] => {
  assertSupportedSchemaVersion(version);
  const chain: SchemaMigration[] = [];
  let cursor = version;
  while (cursor < SCHEMA_VERSION) {
    const next = MIGRATIONS.find((migration) => migration.fromVersion === cursor);
    if (!next) {
      throw acpError(
        ReasonCode.INTERNAL_ERROR,
        "database schema is older than this build and no ordered migration is defined",
        { expected: SCHEMA_VERSION, found: version, missingFromVersion: cursor },
      );
    }
    chain.push(next);
    cursor = next.toVersion;
  }
  return chain;
};

export const bootstrapChecksum = (): string => sha256(`bootstrap-v${SCHEMA_VERSION}\n${schemaSql()}`);
