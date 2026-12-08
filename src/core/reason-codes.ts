/**
 * Stable reason codes.
 *
 * PRD §40 Explainability: every denial and every state transition returns a stable
 * reason code plus the core evidence that produced it. These strings are part of the
 * external contract (MCP callers, CLI, audit records) and MUST NOT be renamed once
 * published — add a new code instead.
 */
export const ReasonCode = {
  // --- generic -------------------------------------------------------------
  OK: "OK",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  NOT_FOUND: "NOT_FOUND",
  INVALID_ARGUMENT: "INVALID_ARGUMENT",
  CONFLICT: "CONFLICT",
  /** A daemon-state path is missing, permissive, wrongly owned, or symlinked. */
  STATE_PATH_INSECURE: "STATE_PATH_INSECURE",

  // --- CP-HI-01 Managed Write Guard ---------------------------------------
  WRITE_REQUIRES_MANAGED_RUN: "WRITE_REQUIRES_MANAGED_RUN",
  WRITE_RUN_NOT_ACTIVE: "WRITE_RUN_NOT_ACTIVE",
  WRITE_BINDING_GENERATION_STALE: "WRITE_BINDING_GENERATION_STALE",
  WRITE_TARGET_OUTSIDE_RUN_SCOPE: "WRITE_TARGET_OUTSIDE_RUN_SCOPE",
  WRITE_PATH_NOT_CLAIMED: "WRITE_PATH_NOT_CLAIMED",
  WRITE_ALLOWED: "WRITE_ALLOWED",
  DIRECT_READ_ONLY_ALLOWED: "DIRECT_READ_ONLY_ALLOWED",
  DIRECT_WRITE_ROOT_REQUIRED: "DIRECT_WRITE_ROOT_REQUIRED",
  WRITE_TARGET_RESOURCE_MISMATCH: "WRITE_TARGET_RESOURCE_MISMATCH",
  WRITE_EFFECT_FENCE_LOST: "WRITE_EFFECT_FENCE_LOST",
  // Source-read leases deny in three distinguishable ways: the caller holds no usable
  // lease (_REQUIRED), no lease can be taken because a managed write over the same source
  // is already authorised (_HELD), or a source mutation collided with a live lease
  // (_CONFLICT).
  SOURCE_READ_LEASE_REQUIRED: "SOURCE_READ_LEASE_REQUIRED",
  SOURCE_READ_LEASE_HELD: "SOURCE_READ_LEASE_HELD",
  SOURCE_READ_LEASE_CONFLICT: "SOURCE_READ_LEASE_CONFLICT",

  // --- CP-HI-02 Single Runtime Authority ----------------------------------
  COMPLETION_AUTHORITY_DENIED: "COMPLETION_AUTHORITY_DENIED",
  GATE_AUTHORITY_DENIED: "GATE_AUTHORITY_DENIED",
  MERGE_AUTHORITY_DENIED: "MERGE_AUTHORITY_DENIED",
  RUN_STATE_TRANSITION_AUTHORITY_DENIED: "RUN_STATE_TRANSITION_AUTHORITY_DENIED",

  // --- CP-HI-03 Candidate Contract Pinning --------------------------------
  CONTRACT_DIGEST_MISMATCH: "CONTRACT_DIGEST_MISMATCH",
  /**
   * The pinned contract could not be produced to compare at all — the manifest is not
   * retrievable, the run-scoped pin is absent/malformed, a stored record's own digest does
   * not match its content, or a lookup meant to resolve to exactly one contract could not.
   * #448: an unreadable record is not a verdict that it disagrees; folding "unknown" into
   * "mismatch" told a caller a comparison happened and disagreed, when no comparison ever
   * took place. This holds at every entry point that reaches this state — preparing a PR,
   * post-CEO-approval finalization, and the CI-trust path alike — not only the first one
   * that was fixed.
   */
  CONTRACT_UNVERIFIED: "CONTRACT_UNVERIFIED",
  CANDIDATE_CANNOT_WEAKEN_CONTRACT: "CANDIDATE_CANNOT_WEAKEN_CONTRACT",
  CONTRACT_CHANGE_REQUIRES_DEDICATED_RUN: "CONTRACT_CHANGE_REQUIRES_DEDICATED_RUN",
  REPOSITORY_IDENTITY_MISMATCH: "REPOSITORY_IDENTITY_MISMATCH",

  // --- CP-HI-04 Independent Quality Role ----------------------------------
  REVIEWER_NOT_INDEPENDENT: "REVIEWER_NOT_INDEPENDENT",
  REVIEWER_SESSION_IS_PRODUCER: "REVIEWER_SESSION_IS_PRODUCER",
  /**
   * A WORKER binding named a session that reviewed the same run, or violated a storage-level
   * worker separation constraint. Implementer/reviewer separation survives role reuse.
   */
  WORKER_SESSION_NOT_INDEPENDENT: "WORKER_SESSION_NOT_INDEPENDENT",
  /**
   * A role with a fixed runtime (a BOOTSTRAP_CTO or a WORKER: Claude Opus) would run on another
   * provider or model. Continuity asked to constitute one elsewhere is refused before anything
   * starts, and the daemon pauses the run; a re-dispatch that would reuse a persisted bootstrap CTO
   * binding on another runtime is refused, and the binding is neither reused nor replaced (C1-01).
   */
  ROLE_RUNTIME_SUBSTITUTION_REFUSED: "ROLE_RUNTIME_SUBSTITUTION_REFUSED",

  // --- CP-HI-05 Trusted GitHub Credential ---------------------------------
  TRUSTED_CREDENTIAL_UNAVAILABLE: "TRUSTED_CREDENTIAL_UNAVAILABLE",
  TRUSTED_CREDENTIAL_LEAK_BLOCKED: "TRUSTED_CREDENTIAL_LEAK_BLOCKED",
  GITHUB_APP_ENV_FILE_MISSING: "GITHUB_APP_ENV_FILE_MISSING",
  GITHUB_APP_ENV_FILE_UNREADABLE: "GITHUB_APP_ENV_FILE_UNREADABLE",
  GITHUB_APP_ENV_FILE_INSECURE: "GITHUB_APP_ENV_FILE_INSECURE",
  GITHUB_APP_PRIVATE_KEY_MISSING: "GITHUB_APP_PRIVATE_KEY_MISSING",
  GITHUB_APP_PRIVATE_KEY_UNREADABLE: "GITHUB_APP_PRIVATE_KEY_UNREADABLE",
  GITHUB_APP_PRIVATE_KEY_INSECURE: "GITHUB_APP_PRIVATE_KEY_INSECURE",
  GITHUB_APP_CONFIGURATION_INVALID: "GITHUB_APP_CONFIGURATION_INVALID",
  GITHUB_APP_JWT_SIGNING_FAILED: "GITHUB_APP_JWT_SIGNING_FAILED",
  GITHUB_APP_IDENTITY_UNVERIFIED: "GITHUB_APP_IDENTITY_UNVERIFIED",
  GITHUB_APP_PERMISSION_DENIED: "GITHUB_APP_PERMISSION_DENIED",
  GITHUB_APP_TOKEN_EXCHANGE_FAILED: "GITHUB_APP_TOKEN_EXCHANGE_FAILED",
  GATE_CREATOR_UNTRUSTED: "GATE_CREATOR_UNTRUSTED",
  GATE_PAYLOAD_PROVENANCE_INVALID: "GATE_PAYLOAD_PROVENANCE_INVALID",

  // --- CP-HI-06 Exact Evidence --------------------------------------------
  SNAPSHOT_STALE: "SNAPSHOT_STALE",
  SNAPSHOT_DIGEST_MISMATCH: "SNAPSHOT_DIGEST_MISMATCH",
  EVIDENCE_STALE: "EVIDENCE_STALE",
  /**
   * A freeze found a SUCCEEDED task whose own commit is not in the candidate's history for its
   * repository. Each STANDARD_WORK task's branch is created at the run's pinned base rather than
   * stacked on another task's branch (#512 S-TB), so the freeze integrates every SUCCEEDED task's
   * commit onto that base (S6-C); this is the post-condition on the final candidate head, integrated
   * or not, for any commit the candidate still does not hold. Not staleness: nothing moved since an
   * earlier read. The candidate is refused before review or publication, naming the missing task
   * and commit.
   */
  CANDIDATE_MISSING_TASK_COMMIT: "CANDIDATE_MISSING_TASK_COMMIT",
  /**
   * A freeze found a SUCCEEDED task whose commit is in the candidate's history but whose change is
   * not in the candidate's tree: a path the task changed against its pinned base stands there with
   * other bytes, or is missing (a merge that kept one side, `-s ours`, does exactly this). Refused
   * before review or publication, naming the task and each such path.
   */
  CANDIDATE_MISSING_TASK_CHANGE: "CANDIDATE_MISSING_TASK_CHANGE",
  /**
   * #1268 — a freeze of a run whose contract requires CommitLore found a commit between the base it froze and
   * the exact head it froze that is neither one of this run's SUCCEEDED worker commits whose CommitLore evidence
   * names exactly the commit's own `Record-Id` trailers, nor an integration merge this freeze's CommitLore check
   * was bound to (that commit, its parents in order, its tree and its message). Refused before anything is
   * written, naming the first such commit and why (`refusal`).
   */
  CANDIDATE_FOREIGN_COMMIT: "CANDIDATE_FOREIGN_COMMIT",
  /**
   * #1268 — the same freeze could not establish that range: the frozen base is not an ancestor of the frozen
   * head (`refusal: BASE_NOT_ANCESTOR`), or a commit object of it could not be read (`OBJECT_UNREADABLE`).
   * Refused before anything is written.
   */
  CANDIDATE_RANGE_UNVERIFIABLE: "CANDIDATE_RANGE_UNVERIFIABLE",
  /**
   * #1268 — the same freeze re-read a checkout's HEAD after its CommitLore range check and found it is not the
   * HEAD the candidate was frozen from, so the head checked would not be the one frozen. Refused before anything
   * is written; a new freeze reads the checkout again.
   */
  CANDIDATE_HEAD_MOVED: "CANDIDATE_HEAD_MOVED",

  // --- CP-HI-07 Human Role ------------------------------------------------
  OWNER_AUTHORITY_NOT_DELEGABLE: "OWNER_AUTHORITY_NOT_DELEGABLE",
  HUMAN_GATE_REQUIRED: "HUMAN_GATE_REQUIRED",
  HUMAN_GATE_UNSATISFIED: "HUMAN_GATE_UNSATISFIED",
  /**
   * #1189 B1 — an OWNER_DECISION_REQUIRED that does not name an owner-only reason from
   * `OWNER_ONLY_REASONS` and the specific action it blocks.
   */
  OWNER_DECISION_REASON_REQUIRED: "OWNER_DECISION_REASON_REQUIRED",
  /** #1189 B1 — an OWNER_DECISION_REQUIRED whose reason is a judgement the CEO's own authority closes. */
  OWNER_DECISION_CEO_SCOPE: "OWNER_DECISION_CEO_SCOPE",

  // --- CP-HI-08 No Silent Degradation -------------------------------------
  EVIDENCE_MISSING: "EVIDENCE_MISSING",
  COVERAGE_INCOMPLETE: "COVERAGE_INCOMPLETE",
  PROBE_FAILED: "PROBE_FAILED",
  /**
   * A decision whose audit row is written inside its own transaction was not committed, because
   * that row could not be written. Distinct from `INTERNAL_ERROR` because the state is known: the
   * transaction rolled back, so nothing the decision would have committed is present, and a retry
   * at the same expected generation meets the state it expected.
   */
  AUDIT_WRITE_FAILED: "AUDIT_WRITE_FAILED",
  ISOLATION_LOST: "ISOLATION_LOST",
  /**
   * The reviewer's isolation was enforced and its identity handshake then did not answer.
   *
   * Separate from `ISOLATION_LOST` because the adapter checks isolation *first*: by the time a
   * handshake can time out, `isolationEnforced` and the egress evidence have already been
   * verified. Reporting that run as "isolation could not be proved" sends an operator hunting a
   * sandbox or profile fault for what is a reviewer that did not reply — measured on #512, where
   * the credential in the reviewer capsule had not refreshed in five days.
   */
  REVIEWER_SESSION_HANDSHAKE_TIMEOUT: "REVIEWER_SESSION_HANDSHAKE_TIMEOUT",
  /**
   * The packet reviewer has no private credential scope it could actually use.
   *
   * Reported by the doctor so the state is visible before a review needs it. Measured on #512:
   * `ACP_REVIEWER_CODEX_HOME` was set in neither the launcher nor the run harness, the capsules
   * existed with nothing pointing at one, and the deployment looked healthy until a review asked
   * for a reviewer — at which point a claim is permanent whether or not the run succeeds.
   */
  PACKET_REVIEWER_SCOPE_UNAVAILABLE: "PACKET_REVIEWER_SCOPE_UNAVAILABLE",
  /** The daemon's per-project reviewer file could not be applied whole, so no entry of it applies. */
  REVIEWER_PREFERENCES_INVALID: "REVIEWER_PREFERENCES_INVALID",
  /**
   * A provider adapter's pinned executable is not something that can be spawned.
   *
   * A pin is resolved once, by an installer that ran at some other time, and then followed for
   * the daemon's whole life. #954 is what that costs when it is followed without being read back:
   * this host's daemon started at 01:59:50Z holding `versions/2.1.278`, the provider's updater
   * repointed the stable name and pruned that directory a minute later, and every capacity probe
   * afterwards spawned a path that was gone. What the deployment reported was `sensorHealth:
   * ERROR`, `runtimeHealth: UNAVAILABLE`, `buckets: []` and a CTO role revoked every ~3 minutes
   * for eight generations — every one of them a symptom, and none of them the cause.
   *
   * The evidence names the pin as pinned, never its realpath: the operator's next step is on the
   * pin, and on the case that produced this there is no realpath left to name.
   */
  PROVIDER_EXECUTABLE_UNUSABLE: "PROVIDER_EXECUTABLE_UNUSABLE",
  /**
   * The reviewer answered its identity handshake in a shape this adapter cannot read.
   *
   * The third state at one throw, and the last one still wearing `ISOLATION_LOST`. Reaching it
   * means isolation was proved, the process exited 0 and did not time out — so the reviewer
   * *answered*; what failed is that no `thread.started` event carrying a `thread_id` was in the
   * output, and without one the session cannot be resumed. Calling that lost isolation sends an
   * operator to the sandbox for what is a provider whose output shape moved.
   */
  REVIEWER_SESSION_UNREADABLE_ANSWER: "REVIEWER_SESSION_UNREADABLE_ANSWER",
  VERIFICATION_GAP: "VERIFICATION_GAP",

  // --- run lifecycle -------------------------------------------------------
  RUN_TRANSITION_ILLEGAL: "RUN_TRANSITION_ILLEGAL",
  RUN_ALREADY_TERMINAL: "RUN_ALREADY_TERMINAL",
  RUN_OWNER_NOT_PINNED: "RUN_OWNER_NOT_PINNED",
  RUN_OWNER_REVOKED: "RUN_OWNER_REVOKED",
  RUN_DISPATCH_BLOCKED_CTO_DRAINING: "RUN_DISPATCH_BLOCKED_CTO_DRAINING",
  RUN_QUEUED_AWAITING_CTO: "RUN_QUEUED_AWAITING_CTO",
  /**
   * A run's start or a write on a repository whose checks a serving daemon has not finished, or found failing
   * (`WorkReadiness`). Nothing is recorded as an attempt: the work resumes once a check of the repository passes.
   */
  WORK_NOT_READY: "WORK_NOT_READY",
  /** A write by work a daemon set off and then stopped (`background-work.ts`): refused, nothing written. */
  BACKGROUND_WORK_STOPPED: "BACKGROUND_WORK_STOPPED",

  // --- task ----------------------------------------------------------------
  TASK_DEPENDENCY_UNSATISFIED: "TASK_DEPENDENCY_UNSATISFIED",
  TASK_DEPENDENCY_CYCLE: "TASK_DEPENDENCY_CYCLE",
  /**
   * #1242 — a task with dependsOn predecessors starts from their SUCCEEDED commits integrated on the
   * run's pinned base, and one of those predecessors has no commit that can be read: no SUCCEEDED
   * receipt naming one, no recorded write target, or a commit its repository no longer holds. Its
   * write target is refused, never recorded at the run's base instead.
   */
  TASK_PREDECESSOR_COMMIT_MISSING: "TASK_PREDECESSOR_COMMIT_MISSING",
  /**
   * #1242 — two of a task's dependsOn predecessors change one path, or a path and one beneath it, and
   * neither is built on the other, so no base holding both can be made (freeze's rule, #1236). Its
   * write target is refused, never recorded at the run's base instead.
   */
  TASK_PREDECESSORS_OVERLAP: "TASK_PREDECESSORS_OVERLAP",
  /**
   * #1232 — a file a task imports is not the bytes its manifest entry declares: the staged file has
   * another size or sha256, so nothing is imported; or the worker's turn changed an imported file, so
   * nothing is committed.
   */
  IMPORT_DIGEST_MISMATCH: "IMPORT_DIGEST_MISMATCH",
  /**
   * #1232 — an opaque import failed its CTO-attested manifest/container policy: a top-level signature
   * is policy-refused, a recognized PNG/TrueType container fails selected bounded checks, or text
   * imports exceed what their review patch can carry. Refusal does not imply accepted bytes are safe.
   */
  IMPORT_CONTENT_REFUSED: "IMPORT_CONTENT_REFUSED",
  TASK_RECEIPT_MISSING: "TASK_RECEIPT_MISSING",
  TASK_RESULT_COUNT_MISMATCH: "TASK_RESULT_COUNT_MISMATCH",
  /**
   * CEO msg_8f666e55 (review r2) — a SUCCEEDED task a correction would supersede has a task outside its own
   * chain of corrections building on it (dependsOn, or a base recorded to start from it, #1242). No candidate
   * both drops the task and keeps what was built on it, so the correction is not registered, or the freeze
   * that would honour a registered one is refused.
   */
  CORRECTION_ORIGINAL_HAS_DEPENDENTS: "CORRECTION_ORIGINAL_HAS_DEPENDENTS",

  // --- session / binding ---------------------------------------------------
  SESSION_NOT_READY: "SESSION_NOT_READY",
  SESSION_INCARNATION_IMMUTABLE: "SESSION_INCARNATION_IMMUTABLE",
  BINDING_GENERATION_STALE: "BINDING_GENERATION_STALE",
  BINDING_REVOKED: "BINDING_REVOKED",
  BINDING_ALREADY_ACTIVE: "BINDING_ALREADY_ACTIVE",
  WORKER_BINDING_REQUIRED: "WORKER_BINDING_REQUIRED",
  /**
   * #1246 — the claimed worktree's repository keeps a split index (`core.splitIndex`, or a
   * `sharedindex.*` file). Git touches the shared index on every read of it, so a worker turn cannot
   * hold the git dir unchanged; the turn is refused before anything is prepared or launched.
   */
  WORKER_REPOSITORY_SPLIT_INDEX_UNSUPPORTED: "WORKER_REPOSITORY_SPLIT_INDEX_UNSUPPORTED",
  /**
   * #1268 — a worker turn of a run whose CommitLore mode is `required` or `preferred` did not get CommitLore's
   * context for every path it may change, at its base: a lookup that failed, timed out, answered in part, or
   * did not fit. Refused before an execution opens or anything launches, naming the base, the target and each
   * uncovered path (and value). A `preferred` turn starts once the run owner's supplement for exactly those
   * paths at that base is bound (`refusal: SUPPLEMENT_REFUSED` names what did not bind); a `required` one never.
   */
  WORKER_COMMITLORE_CONTEXT_INCOMPLETE: "WORKER_COMMITLORE_CONTEXT_INCOMPLETE",
  /**
   * #1268 — a worker turn of a `required` or `preferred` run may change a path for which CommitLore withheld
   * `[blocked]` records, so whether it may be changed cannot be decided; a turn's owned paths cannot be split
   * mid-turn, and no supplement stands in for withheld content, so the whole turn is refused before an
   * execution opens.
   */
  WORKER_COMMITLORE_CONTEXT_BLOCKED: "WORKER_COMMITLORE_CONTEXT_BLOCKED",
  PRIMARY_CTO_ALREADY_BOUND: "PRIMARY_CTO_ALREADY_BOUND",
  SWITCHOVER_BLOCKED_ACTIVE_RUNS: "SWITCHOVER_BLOCKED_ACTIVE_RUNS",
  REVOCATION_BLOCKED_ACTIVE_RUNS: "REVOCATION_BLOCKED_ACTIVE_RUNS",
  /**
   * A resumed canonical CTO's self-claim waits: a run its dead predecessor generation owns still has
   * a RUNNING worker execution or a candidate pipeline attempt that holds it (the evidence names which,
   * and for an execution `runtimeManaged`). Nothing moves. A daemon-run worker turn or pipeline attempt
   * ends by itself under the generation that started it, and the next claim takes the run over with its
   * result kept. A CTO-reported receipt (`runtimeManaged: false`) does not end by itself. It ends
   * through its owner's task_receipt_submit; or ABANDONED, once the process it recorded at open (pid
   * and OS start) is no longer running, by the doctor repair abandon_dead_executions or the next
   * daemon restart; or, when it recorded no pid, ABANDONED only at the next daemon restart. Until
   * then every claim is refused.
   */
  PREDECESSOR_WORKER_TURN_IN_FLIGHT: "PREDECESSOR_WORKER_TURN_IN_FLIGHT",
  PRODUCER_HISTORY_UNAVAILABLE: "PRODUCER_HISTORY_UNAVAILABLE",
  SESSION_SECRET_STORAGE_UNAVAILABLE: "SESSION_SECRET_STORAGE_UNAVAILABLE",
  SESSION_SECRET_INVALID: "SESSION_SECRET_INVALID",
  SESSION_BUZZ_ACTOR_NOT_AUTHENTICATED: "SESSION_BUZZ_ACTOR_NOT_AUTHENTICATED",
  SESSION_BUZZ_ACTOR_ALREADY_BOUND: "SESSION_BUZZ_ACTOR_ALREADY_BOUND",
  SESSION_BUZZ_ACTOR_IMMUTABLE: "SESSION_BUZZ_ACTOR_IMMUTABLE",
  HANDOFF_ACK_REQUIRED: "HANDOFF_ACK_REQUIRED",
  HANDOFF_ACK_AUTHENTICATION_FAILED: "HANDOFF_ACK_AUTHENTICATION_FAILED",
  /**
   * #246 C1b — a session's credential epoch is not the one the caller expected: a rotation lost a
   * race for it, or a connection authenticated before a rotation made another request after it.
   */
  SESSION_CREDENTIAL_EPOCH_STALE: "SESSION_CREDENTIAL_EPOCH_STALE",
  /**
   * #246 C1b — no headless runtime can drive this provisioned session: none is attached, it has no
   * route to the daemon, the provider adapter cannot run a session turn, or the daemon holds no
   * credential to deliver to it. Nothing is substituted for the runtime that is missing.
   */
  SESSION_RUNTIME_UNAVAILABLE: "SESSION_RUNTIME_UNAVAILABLE",
  /**
   * O4b B' — the raw-Mach launch service that hands a driven turn its credential is not available: the
   * daemon's `bootstrap_check_in` of the launchd-declared service name failed (it is not running under
   * launchd, or the name is already taken), or the addon could not load. A driven turn's credential
   * request is refused under this code and never falls back to AF_UNIX or the interactive id-only path.
   */
  MACH_LAUNCH_SERVICE_UNAVAILABLE: "MACH_LAUNCH_SERVICE_UNAVAILABLE",
  /**
   * O4b B' — a driven turn's per-message Mach admission refused the credential. The specific stage —
   * sender not live, the parent/holder chain, a changed link, a stale instance, a stale secret or
   * incarnation — is recorded in the refusal's audit evidence, never the credential. The entry is kept
   * for a genuine later claim, except where a prior hand-over already consumed it.
   */
  MACH_LAUNCH_ADMISSION_REFUSED: "MACH_LAUNCH_ADMISSION_REFUSED",
  /**
   * O4b B' — a driven entry (one the session runtime offered through the launch channel's driven door,
   * whether or not its turn pin has arrived) was presented on the AF_UNIX launch socket
   * (`cto.launch.sock`). Driven credentials move only over raw Mach; the id-only AF_UNIX path serves
   * interactive spawns alone, so a driven request there is refused rather than served.
   */
  DRIVEN_LAUNCH_ON_AF_UNIX_REFUSED: "DRIVEN_LAUNCH_ON_AF_UNIX_REFUSED",
  /**
   * O4b B' — a driven turn's credential was admitted but its Mach reply send failed, threw or was
   * uncertain (no receiver, timeout, interruption). The entry stays consumed and is never re-offered, and
   * the secret it carried no longer authenticates: it was rotated, or it was already invalid (its epoch
   * had moved, or the session had ended); the evidence's `invalidated` says which. When neither holds,
   * `MACH_LAUNCH_SECRET_NOT_INVALIDATED` is recorded instead. The case is audited, never the credential.
   */
  MACH_LAUNCH_SEND_FAILED: "MACH_LAUNCH_SEND_FAILED",
  /**
   * #1336 — a driven turn's Mach reply send was uncertain and the secret it carried could not be shown
   * invalid: its rotation was refused while it still verified, or the rotation or the check failed. The
   * runtime's held credential for the session is dropped (`custodyReleased`), so no turn of it runs, no
   * launch is offered for it and its secret is refused at socket authentication until recovery rotates and
   * adopts a new one. Where the registry could write it, the session is also marked ERROR (`blocked: true`
   * once the secret is seen to stop verifying); if that write failed (`blocked: false`), continuity's
   * recovery may later resume the session on a newly rotated secret. Never the credential.
   */
  MACH_LAUNCH_SECRET_NOT_INVALIDATED: "MACH_LAUNCH_SECRET_NOT_INVALIDATED",
  /**
   * #246 C1b — a provisioned session's turn ran and the daemon did not receive the authenticated
   * attestation that turn was asked for: the relay never took its credential, never authenticated,
   * or never presented the challenge. Readiness is never inferred from the turn's exit alone.
   */
  SESSION_ATTESTATION_FAILED: "SESSION_ATTESTATION_FAILED",
  /** #246 C1b — a provisioned session's headless turn failed or answered as another conversation. */
  SESSION_TURN_FAILED: "SESSION_TURN_FAILED",
  /** #246 C1b — this trigger already started a turn for the session; it is never run twice. */
  SESSION_TURN_DUPLICATE: "SESSION_TURN_DUPLICATE",
  /**
   * #246 C1b — continuity never constitutes a replacement session for a run's BOOTSTRAP_CTO. Owner
   * loss revokes its authority and pauses the run; the same session is recovered, with a rotated
   * credential, when its fixed runtime can cover it again.
   */
  BOOTSTRAP_CTO_NOT_REPLACEABLE: "BOOTSTRAP_CTO_NOT_REPLACEABLE",
  /** #246 C1b — a bootstrap CTO recovery failed recently; the next restore pass waits out the backoff. */
  BOOTSTRAP_CTO_RECOVERY_BACKOFF: "BOOTSTRAP_CTO_RECOVERY_BACKOFF",
  HANDOFF_PACKAGE_INCOMPLETE: "HANDOFF_PACKAGE_INCOMPLETE",
  RECOVERY_TAKEOVER_REQUIRES_UNREACHABLE_OWNER:
    "RECOVERY_TAKEOVER_REQUIRES_UNREACHABLE_OWNER",
  SESSION_STOP_FAILED: "SESSION_STOP_FAILED",

  // --- buzz delivery -------------------------------------------------------
  /** Configured policy identity is not proven equal to the wrapper's evaluated policy. */
  BUZZ_SEND_POLICY_BINDING_UNVERIFIED: "BUZZ_SEND_POLICY_BINDING_UNVERIFIED",
  /** The local send wrapper refused this signer; roster membership alone cannot release the hold. */
  BUZZ_LOCAL_SEND_POLICY_REFUSED: "BUZZ_LOCAL_SEND_POLICY_REFUSED",
  /** The daemon signing identity is absent from the exact destination room. */
  BUZZ_SIGNER_NOT_REGISTERED: "BUZZ_SIGNER_NOT_REGISTERED",
  BUZZ_SIGNER_MEMBERSHIP_UNVERIFIED: "BUZZ_SIGNER_MEMBERSHIP_UNVERIFIED",
  /**
   * An outbound Buzz message named no recipient, so nobody was addressed by it.
   *
   * `accepted: true` from the relay is a statement about the relay, not about who was
   * notified: a message with no resolved mention lands in the room and wakes no one. This
   * code is raised before the send is attempted, because a message that cannot address
   * anyone has nothing to gain from being transmitted.
   */
  BUZZ_SEND_UNADDRESSED: "BUZZ_SEND_UNADDRESSED",
  /**
   * The relay did not resolve a recipient this message named.
   *
   * The relay reports which mentions it actually resolved; a named pubkey missing from that
   * list was not notified, whatever the send's exit code said. Not retryable: an unresolved
   * mention means the relay does not consider that identity a member of the channel, and
   * repeating the same send cannot change that.
   */
  BUZZ_MENTION_NOT_RESOLVED: "BUZZ_MENTION_NOT_RESOLVED",
  /**
   * The thread already holds the most replies one thread may hold (the owner's rule: 6). Refused
   * before anything is signed; the poster summarizes the thread as a new top-level message.
   */
  BUZZ_THREAD_REPLY_CAP_REACHED: "BUZZ_THREAD_REPLY_CAP_REACHED",
  /**
   * The relay did not finish saying how many replies the thread holds (it refused the question,
   * did not answer in time, or the connection went), so the reply was refused before anything
   * was signed rather than risk exceeding the cap.
   */
  BUZZ_THREAD_REPLY_COUNT_UNAVAILABLE: "BUZZ_THREAD_REPLY_COUNT_UNAVAILABLE",

  // --- registries ----------------------------------------------------------
  MANIFEST_ACTIVATION_GRANT_CONSUMED: "MANIFEST_ACTIVATION_GRANT_CONSUMED",
  /**
   * #246 B2-b — a CONTRACT_CHANGE run has no activation grant: its CEO CONFIRM never issued one. A
   * run that reached a finalization state any other way merges and completes nothing.
   */
  MANIFEST_ACTIVATION_GRANT_MISSING: "MANIFEST_ACTIVATION_GRANT_MISSING",
  /**
   * #246 B2-b — what a grant names no longer holds: the candidate, its PLAN, the manifest that PLAN
   * carries, the published packet, or the base the activation compares-and-sets from.
   */
  MANIFEST_ACTIVATION_TARGET_STALE: "MANIFEST_ACTIVATION_TARGET_STALE",
  /**
   * #246 B2-b — the CEO authority a grant records is not the live CEO binding: the role is held by
   * another actor, by nobody, or by a session that is not live, or the confirming call's
   * authenticated session is not the one it names.
   */
  MANIFEST_ACTIVATION_AUTHORITY_STALE: "MANIFEST_ACTIVATION_AUTHORITY_STALE",
  /** #246 B2-b — a project's active manifest moved by anything but a consumed grant (v44 guard). */
  MANIFEST_ACTIVATION_AUTHORITY_DENIED: "MANIFEST_ACTIVATION_AUTHORITY_DENIED",
  /**
   * #246 B2-b — a workflow the manifest points to does not carry its approved bytes at the exact
   * repository and revision activation reads, or cannot be read there. Nothing is activated.
   */
  MANIFEST_ACTIVATION_WORKFLOW_UNVERIFIED: "MANIFEST_ACTIVATION_WORKFLOW_UNVERIFIED",
  /**
   * #246 B2-b — activation was refused after a merge. The run ends BLOCKED_POST_MERGE naming this,
   * the active manifest does not move, and the recovery is a new CONTRACT_CHANGE run with no
   * repositories carrying the manifest.
   */
  MANIFEST_ACTIVATION_REFUSED: "MANIFEST_ACTIVATION_REFUSED",
  /**
   * #246 B2-b — a CONTRACT_CHANGE whose base (its dispatch pin) is no longer the project's active
   * manifest: it would replace a contract it was not judged against.
   */
  MANIFEST_PIN_SUPERSEDED: "MANIFEST_PIN_SUPERSEDED",
  /** #246 B2-b — another CONTRACT_CHANGE of the project is already confirmed and finalizing. */
  CONTRACT_CHANGE_FINALIZATION_OVERLAP: "CONTRACT_CHANGE_FINALIZATION_OVERLAP",
  /** #246 B2-b — a CONTRACT_CHANGE run completes only in the transaction that activates its grant. */
  CONTRACT_CHANGE_NOT_ACTIVATED: "CONTRACT_CHANGE_NOT_ACTIVATED",
  REPOSITORY_CHECKOUT_ALREADY_REGISTERED: "REPOSITORY_CHECKOUT_ALREADY_REGISTERED",
  REPOSITORY_BINDING_CHANGE_REQUIRES_ACTIVATION:
    "REPOSITORY_BINDING_CHANGE_REQUIRES_ACTIVATION",
  TEMPORARY_REPOSITORY_SCOPE_VIOLATION: "TEMPORARY_REPOSITORY_SCOPE_VIOLATION",
  REGISTERED_SET_GENERATION_MISMATCH: "REGISTERED_SET_GENERATION_MISMATCH",

  // --- resource claim ------------------------------------------------------
  CLAIM_WORKTREE_CONFLICT: "CLAIM_WORKTREE_CONFLICT",
  CLAIM_BRANCH_CONFLICT: "CLAIM_BRANCH_CONFLICT",
  CLAIM_PATH_CONFLICT: "CLAIM_PATH_CONFLICT",
  CLAIM_OWNER_GENERATION_REVOKED: "CLAIM_OWNER_GENERATION_REVOKED",
  CLAIM_NOT_HELD: "CLAIM_NOT_HELD",
  /** #1414 — a claim on a branch the run's frozen candidate merges is not released while the run can still finalize. */
  CLAIM_RELEASE_REFUSED: "CLAIM_RELEASE_REFUSED",
  SEMANTIC_CONFLICT_ADVISORY: "SEMANTIC_CONFLICT_ADVISORY",

  // --- verification --------------------------------------------------------
  VERIFICATION_COMMAND_FAILED: "VERIFICATION_COMMAND_FAILED",
  VERIFICATION_TIMEOUT: "VERIFICATION_TIMEOUT",
  VERIFICATION_INCOMPLETE: "VERIFICATION_INCOMPLETE",
  VERIFICATION_CI_HEAD_MISMATCH: "VERIFICATION_CI_HEAD_MISMATCH",
  VERIFICATION_CI_WORKFLOW_DIGEST_MISMATCH:
    "VERIFICATION_CI_WORKFLOW_DIGEST_MISMATCH",
  VERIFICATION_CI_WORKFLOW_NOT_APPROVED:
    "VERIFICATION_CI_WORKFLOW_NOT_APPROVED",
  /** A trusted CI check finished with a failing conclusion. */
  VERIFICATION_CI_CHECK_FAILED: "VERIFICATION_CI_CHECK_FAILED",
  /** A trusted CI check had no conclusion yet: it had not finished. */
  VERIFICATION_CI_CHECK_PENDING: "VERIFICATION_CI_CHECK_PENDING",
  VERIFICATION_OUTPUT_TRUNCATED: "VERIFICATION_OUTPUT_TRUNCATED",
  SANDBOX_NETWORK_DENIED: "SANDBOX_NETWORK_DENIED",
  SANDBOX_PATH_OUTSIDE_WORKTREE: "SANDBOX_PATH_OUTSIDE_WORKTREE",
  SANDBOX_CHILD_CLEANUP_FAILED: "SANDBOX_CHILD_CLEANUP_FAILED",
  SANDBOX_RESOURCE_LIMIT_UNAVAILABLE: "SANDBOX_RESOURCE_LIMIT_UNAVAILABLE",
  SANDBOX_RESOURCE_LIMIT_EXCEEDED: "SANDBOX_RESOURCE_LIMIT_EXCEEDED",
  VERIFICATION_REPOSITORY_UNTRUSTED: "VERIFICATION_REPOSITORY_UNTRUSTED",

  // --- blind review --------------------------------------------------------
  REVIEW_REQUIRED: "REVIEW_REQUIRED",
  REVIEW_PASS: "REVIEW_PASS",
  REVIEW_REVISE: "REVIEW_REVISE",
  REVIEW_BLOCK: "REVIEW_BLOCK",
  REVIEW_OMITTED_ITEMS_PRESENT: "REVIEW_OMITTED_ITEMS_PRESENT",
  /**
   * A review that named no defect and could not judge the candidate for missing evidence. It is not a judged return:
   * the CTO gets every missing item and one supplement round; a second one in a row stops the run with a CEO escalation.
   */
  REVIEW_EVIDENCE_INSUFFICIENT: "REVIEW_EVIDENCE_INSUFFICIENT",
  REVIEW_MANUAL_INVOCATION_DENIED: "REVIEW_MANUAL_INVOCATION_DENIED",
  /**
   * F1 — a result_submit refused before any verification or review: the same unchanged candidate already went
   * unjudged (method findings alone, or assurance not constituted) the limit number of times in a row. Not a running
   * attempt and not a retryable conflict: the owner escalates to the CEO instead of resubmitting.
   */
  REVIEW_UNJUDGED_LIMIT_REACHED: "REVIEW_UNJUDGED_LIMIT_REACHED",
  /**
   * #1454 — a result_submit refused before anything is frozen: the run's REVISION_LIMIT-th judged return asked for a
   * re-plan, and its PLAN has not changed since. A changed PLAN through plan_submit clears it.
   */
  REVISION_LIMIT_REACHED: "REVISION_LIMIT_REACHED",
  /** #1454 — the run's REVISION_BUDGET-th judged return: no revision was sent, and the run ended FAILED. */
  REVISION_BUDGET_EXHAUSTED: "REVISION_BUDGET_EXHAUSTED",
  /**
   * #1421 — private review evidence staged or attached whose rendered text, repeated in every reviewer prompt of the
   * run, leaves no workable chunk budget under the reviewer context bound. Deterministic: the answer carries the
   * measured size and the limit, and a smaller bundle is the only remedy.
   */
  REVIEW_EVIDENCE_OVER_BUDGET: "REVIEW_EVIDENCE_OVER_BUDGET",

  // --- github kernel -------------------------------------------------------
  PR_BRANCH_CONTRACT_VIOLATION: "PR_BRANCH_CONTRACT_VIOLATION",
  PR_LINKAGE_MISSING: "PR_LINKAGE_MISSING",
  MERGE_GATE_MISSING: "MERGE_GATE_MISSING",
  MERGE_BASE_STALE: "MERGE_BASE_STALE",
  MERGE_HEAD_STALE: "MERGE_HEAD_STALE",
  /** #1269 — the merge is proven, and only its candidate's CommitLore notes are not on the remote yet. */
  MERGE_NOTES_PENDING: "MERGE_NOTES_PENDING",
  MERGE_IDEMPOTENT_REPLAY: "MERGE_IDEMPOTENT_REPLAY",
  GITHUB_RECEIPT_PROTOCOL_VIOLATION: "GITHUB_RECEIPT_PROTOCOL_VIOLATION",
  MERGE_BRANCH_PROFILE_UNSATISFIED: "MERGE_BRANCH_PROFILE_UNSATISFIED",
  MERGE_CLAIM_INVALID: "MERGE_CLAIM_INVALID",
  MERGE_ORDER_VIOLATION: "MERGE_ORDER_VIOLATION",
  // #1189 B5 — GitHub says the pull does not merge cleanly, or a check the pinned manifest declares already
  // failed on the candidate head; both refuse before any merge reservation, and the candidate goes back.
  MERGE_CONFLICT: "MERGE_CONFLICT",
  MERGE_CHECK_FAILED: "MERGE_CHECK_FAILED",
  GATE_EVIDENCE_NOT_BACKED: "GATE_EVIDENCE_NOT_BACKED",
  POST_MERGE_CHECKS_NOT_DECLARED: "POST_MERGE_CHECKS_NOT_DECLARED",
  POST_MERGE_VERIFICATION_FAILED: "POST_MERGE_VERIFICATION_FAILED",
  /**
   * #1189 B13 — the bounded post-merge wait ended with every failing declared check still missing or
   * incomplete: no answer, so no receipt is written and the merge state stays pending. The run ends
   * BLOCKED_POST_MERGE naming this, and the finalizer may retry the lookup on the same merge, within
   * its budget. A check that answered anything but success is POST_MERGE_VERIFICATION_FAILED.
   */
  POST_MERGE_CHECKS_INCOMPLETE: "POST_MERGE_CHECKS_INCOMPLETE",
  /**
   * #1189 B15 — a CONTRACT_CHANGE confirmed without an activation grant was not cancelled: that its
   * approval was never applied could not be confirmed. `evidence.classification` names why: a
   * finalization in flight, an external effect whose outcome is unknown, or a grant record in error.
   */
  CANCEL_NON_APPLICATION_UNCONFIRMED: "CANCEL_NON_APPLICATION_UNCONFIRMED",
  DEPENDENT_MERGE_BLOCKED: "DEPENDENT_MERGE_BLOCKED",
  RELEASE_TAG_SEMVER_MISMATCH: "RELEASE_TAG_SEMVER_MISMATCH",
  RELEASE_TAG_COMMIT_NOT_ACCEPTED: "RELEASE_TAG_COMMIT_NOT_ACCEPTED",
  RELEASE_TAG_DUPLICATE: "RELEASE_TAG_DUPLICATE",
  ISSUE_PROJECTION_UNVERIFIED: "ISSUE_PROJECTION_UNVERIFIED",
  /**
   * #1240 — a Repo Factory project's STANDARD_WORK run has approved work units that GitHub has not
   * been read back to hold as issues linked to the run's goal milestone; none of the run's work is
   * admitted to execution until it has. The evidence names each untracked unit and what is unmet.
   */
  WORK_SCOPE_NOT_TRACKED_ON_GITHUB: "WORK_SCOPE_NOT_TRACKED_ON_GITHUB",
  HOTFIX_PROPAGATION_INCOMPLETE: "HOTFIX_PROPAGATION_INCOMPLETE",

  // --- capacity ------------------------------------------------------------
  CAPACITY_SENSOR_FILE_STALE: "CAPACITY_SENSOR_FILE_STALE",
  CAPACITY_ADMISSION_SUSPENDED: "CAPACITY_ADMISSION_SUSPENDED",
  CAPACITY_UNKNOWN_NOT_ROUTABLE: "CAPACITY_UNKNOWN_NOT_ROUTABLE",
  CAPACITY_OBSERVATION_PROVENANCE_REQUIRED: "CAPACITY_OBSERVATION_PROVENANCE_REQUIRED",

  // --- continuity ----------------------------------------------------------
  COVERAGE_FULL: "COVERAGE_FULL",
  COVERAGE_PARTIAL: "COVERAGE_PARTIAL",
  COVERAGE_NONE: "COVERAGE_NONE",
  CONTINUITY_SURVIVAL_NO_COMPLETION: "CONTINUITY_SURVIVAL_NO_COMPLETION",
  RESTORE_WOULD_PREEMPT_INFLIGHT_OWNER: "RESTORE_WOULD_PREEMPT_INFLIGHT_OWNER",
  HERMES_AGENT_RUN_EXCEPTION: "HERMES_AGENT_RUN_EXCEPTION",

  // --- ingress -------------------------------------------------------------
  INGRESS_ACTOR_NOT_ALLOWLISTED: "INGRESS_ACTOR_NOT_ALLOWLISTED",
  INGRESS_CHAT_NOT_ALLOWLISTED: "INGRESS_CHAT_NOT_ALLOWLISTED",
  INGRESS_SIGNATURE_INVALID: "INGRESS_SIGNATURE_INVALID",
  INGRESS_REPLAY_IGNORED: "INGRESS_REPLAY_IGNORED",
  /**
   * A message whose handler was claimed and whose outcome was never recorded.
   *
   * Deliberately not folded into `INGRESS_REPLAY_IGNORED`. That code means the work was already
   * done and this copy is redundant; this one means nobody knows whether it was done. The two
   * need different responses — the second is a person's to resolve — and one code for both would
   * hide every occurrence of the second inside the first.
   */
  INGRESS_TURN_OUTCOME_UNKNOWN: "INGRESS_TURN_OUTCOME_UNKNOWN",
  /**
   * A fresh message (its own nonce, its own turn id) arrived for a conversation that already has
   * a claimed turn nobody has recorded an outcome for.
   *
   * Distinct from `INGRESS_TURN_OUTCOME_UNKNOWN`: that code is about *this same message* coming
   * back. This one is about a different message — a resend in the owner's own words, or an
   * unrelated new one — landing while the conversation's previous turn is still open. The turn id
   * cannot tell those apart (#641); this code is what a resend gets instead of a second, silently
   * duplicated CEO turn. The message is parked, not dropped: `/again` claims it anyway.
   */
  INGRESS_TURN_UNRESOLVED_CONVERSATION: "INGRESS_TURN_UNRESOLVED_CONVERSATION",
  UNTRUSTED_CONTENT_IS_DATA: "UNTRUSTED_CONTENT_IS_DATA",
  /**
   * Recovery for MCP_REPLAY_UNVERIFIABLE and MCP_MUTATION_OUTCOME_UNKNOWN:
   * recover a completed effect only when durable state proves it matches THIS request
   * (for PLAN, its expected stored digest and tasks); a different or unprovable effect is
   * neither completion nor proof of non-execution. Allow a new request only with proof of
   * non-execution; keep uncertain outcomes refused. An unclear refusal never authorizes a new key.
   * Neither age, a missing response, nor an ordinary thrown error proves non-execution.
   */
  MCP_REPLAY_UNVERIFIABLE: "MCP_REPLAY_UNVERIFIABLE",
  MCP_MUTATION_OUTCOME_UNKNOWN: "MCP_MUTATION_OUTCOME_UNKNOWN",
  /**
   * A replay of a key whose first call is still running in this process, for a mutation that answers
   * so (`result_submit`): nothing ran again, and the same key answers the stored result once it is done.
   */
  MCP_MUTATION_IN_FLIGHT: "MCP_MUTATION_IN_FLIGHT",
  MCP_PEER_UNAUTHENTICATED: "MCP_PEER_UNAUTHENTICATED",
  /**
   * #1037 — a mutation on the adopted CEO's tool channel whose caller provenance is not the owner's
   * own turn.
   *
   * The channel is authenticated; this is about which turn inside it is calling. Refused when the
   * request's `params._meta` provenance is absent, names another Hermes session or lineage, a peer
   * or unknown principal, a scheduled turn, or a subagent — never read from tool arguments.
   */
  MCP_TOOL_PROVENANCE_REFUSED: "MCP_TOOL_PROVENANCE_REFUSED",
  /**
   * #1037 — the connecting conversation's own process holds no active canonical CTO binding.
   *
   * The reattach door's one "not here" answer: no ACTIVE PRIMARY_CTO names this conversation, or
   * the one that does is bound to another process or to an earlier start of this pid. The relay
   * reads it as "claim instead"; every other refusal ends the attach.
   */
  CTO_REATTACH_UNBOUND: "CTO_REATTACH_UNBOUND",
  /**
   * A run's dispatch found its project's PRIMARY_CTO held by an adopted canonical CTO whose
   * runtime is not running — its recorded process is gone, its session row is already terminal, or
   * its binding was released and the role's latest assignment is still that canonical actor's.
   *
   * No provider launched that runtime, so none is asked about it and none replaces it: the role
   * is never given a spawned session, and it recovers when its own conversation claims it again.
   * The run stays QUEUED and nothing but the refusal's audit row is written.
   */
  CANONICAL_CTO_AWAITING_RECLAIM: "CANONICAL_CTO_AWAITING_RECLAIM",
  /**
   * An ordinary handoff named a canonical CTO as its outgoing holder: preparing it, or
   * acknowledging one already prepared (issue #246 C1-05). A canonical CTO is never swapped for a
   * spawned replacement; its own conversation keeps the role. Nothing is spawned, drained or
   * switched, and the original session is not stopped.
   */
  CANONICAL_CTO_NOT_REPLACEABLE: "CANONICAL_CTO_NOT_REPLACEABLE",
  OPERATOR_UNAUTHENTICATED: "OPERATOR_UNAUTHENTICATED",
  OPERATOR_METHOD_NOT_ALLOWED: "OPERATOR_METHOD_NOT_ALLOWED",
  /** An authenticated operator method outlived its execution budget. Not an authentication fact. */
  OPERATOR_REQUEST_TIMEOUT: "OPERATOR_REQUEST_TIMEOUT",
  /** Published; no longer raised (the CTO conversation swap and its hold were removed). */
  CTO_REFRESH_IN_PROGRESS: "CTO_REFRESH_IN_PROGRESS",
  /**
   * A git invocation was killed for exceeding its bound, so git never answered.
   *
   * Distinguished from `INTERNAL_ERROR` on purpose, and it is the whole reason the bound was worth
   * adding: `promisify(execFile)` reports a timed-out child as `{ code: null, signal: "SIGTERM",
   * killed: true }`, and the previous `e.code ?? 1` turned that into exit 1 — the same value git
   * uses to say no. A caller reading `allowFailure` could not tell "the working tree is dirty"
   * from "the check did not run", which is the collapse #859 exists to remove.
   */
  GIT_TIMEOUT: "GIT_TIMEOUT",
  /**
   * A child given input on its stdin did not take it: the write failed (EPIPE, when the child
   * exited without reading) or the stream closed before the input was handed over.
   *
   * A refusal even when the child exited 0. Its answer was computed without the input it was
   * asked about, so an exit status reads as a verdict on something nobody gave it (FIX-EPIPE,
   * where `git fast-import` exiting 0 early would have answered for a branch it never read).
   */
  GIT_INPUT_NOT_DELIVERED: "GIT_INPUT_NOT_DELIVERED",
  /** Ordinary conversation arrived while no CEO peer held an authenticated socket. */
  CEO_CONVERSATION_UNAVAILABLE: "CEO_CONVERSATION_UNAVAILABLE",
  /** The connected CEO peer did not declare the `sampling` capability at handshake. */
  CEO_CONVERSATION_UNSUPPORTED: "CEO_CONVERSATION_UNSUPPORTED",
  /** The CEO peer accepted the turn but did not answer within the conversation budget. */
  CEO_CONVERSATION_TIMEOUT: "CEO_CONVERSATION_TIMEOUT",
  /**
   * The turn never completed a round trip — the socket closed mid-request, or was already gone
   * when it was sent — rather than the daemon's own budget expiring.
   *
   * Distinguished from `CEO_CONVERSATION_TIMEOUT` because a timeout is this daemon giving up on
   * its own clock; this is the transport itself failing, which is a different repair (reconnect)
   * from a different owner (whoever runs the peer process). Folding both into one code was
   * #633: every `createMessage` rejection reported as "did not answer in time" even when the
   * peer was never reachable at all.
   */
  CEO_CONVERSATION_TRANSPORT_FAILED: "CEO_CONVERSATION_TRANSPORT_FAILED",
  /**
   * The turn reached the peer and the peer rejected it with a JSON-RPC error, rather than
   * timing out or the transport failing.
   *
   * The peer's own error code travels as evidence; its message does not — the same reason the
   * timeout path never repeated one (it is written by the CEO runtime and may quote whatever it
   * was handling when it failed).
   */
  CEO_CONVERSATION_PEER_FAILED: "CEO_CONVERSATION_PEER_FAILED",
  /** The CEO peer answered with content this text-only seam cannot deliver. */
  CEO_CONVERSATION_NOT_TEXT: "CEO_CONVERSATION_NOT_TEXT",
  /** The connected peer no longer holds the CEO role its socket was admitted under. */
  CEO_CONVERSATION_STALE: "CEO_CONVERSATION_STALE",
  /**
   * A turn was already open on the CEO's canonical session, so this one was not started.
   *
   * The reply command resumes one conversation by id. Two turns against it interleave in a
   * transcript that is then carried forward as context, and that cannot be unwound.
   */
  CEO_CONVERSATION_BUSY: "CEO_CONVERSATION_BUSY",

  // --- delivery to a role's live peer (#760 Part B) -------------------------
  /**
   * No session is attached for the addressed role, so the message was not delivered.
   *
   * Not a failure. A role is handed between sessions as ordinary operation, and the window where
   * nobody holds it is normal. The event stays queued and the next peer to attach drains it;
   * nothing is spawned to receive it, because spawning a substitute is the fork model `#627`
   * removes and would deliver the message to something that is not the role holder.
   */
  ROLE_PEER_ABSENT: "ROLE_PEER_ABSENT",
  /** The attached peer no longer holds the role its socket was admitted under. */
  ROLE_PEER_STALE: "ROLE_PEER_STALE",
  /** The attached peer never declared the sampling capability delivery travels on. */
  ROLE_PEER_UNSUPPORTED: "ROLE_PEER_UNSUPPORTED",
  /**
   * The peer was reached and did not acknowledge — a timeout, a closed transport, an error, or
   * an answer this text-only route cannot read.
   *
   * One code rather than four because `#760` B5 makes every one of them the same obligation: an
   * unacknowledged delivery is a debt that is redelivered, not a state the caller branches on.
   * The shape is carried in the evidence for whoever is reading the journal.
   */
  ROLE_PEER_FAILED: "ROLE_PEER_FAILED",
  /**
   * A `p` tag named no role this daemon can address, so nothing became a turn.
   *
   * Four different states arrive here and all of them mean the same thing to the sender: the
   * mentioned identity is bound to no live session, is bound to a session that currently holds no
   * role, is not a channel identity at all, or is bound to a session holding *several* roles —
   * which is a legal state (one runtime is the CTO of two projects) and still leaves nobody
   * addressed, because a message has one recipient and this names two.
   *
   * The refusal is raised before the turn is claimed, and that ordering is the substance of the
   * code rather than a detail: an unaddressed event that reached the turn machinery would consume
   * its replay slot and be delivered to whichever role a `find` happened to return first. `#760`
   * B4 asks for the opposite — no turn, no delivery, and one journal row saying which tag could
   * not be resolved, so an unreachable role is visible rather than silent.
   */
  MENTION_TARGET_UNBOUND: "MENTION_TARGET_UNBOUND",
  /**
   * #1038 — a CEO-authored Buzz envelope whose generation proof is not the current one.
   *
   * The proof is what the daemon's own subscriber bound the event to at receipt: the CEO binding
   * generation, the CEO runtime, and the receiving PRIMARY_CTO's generation and session. It is
   * compared against the registry immediately before the admission's first write, and anything
   * else — a proof from before a rotation, or none at all — is refused there, before the replay
   * slot is spent.
   */
  BUZZ_PEER_GENERATION_STALE: "BUZZ_PEER_GENERATION_STALE",
  /**
   * #1038 — a CEO-authored envelope that does not address exactly one bound PRIMARY_CTO.
   *
   * A peer turn has one recipient class. The owner's own CEO conversation, a session holding any
   * other role or several, and a `p` tag that is not one channel identity are all refused rather
   * than narrowed, and refused before admission so nothing is written for them.
   */
  BUZZ_PEER_TARGET_NOT_BOUND_CTO: "BUZZ_PEER_TARGET_NOT_BOUND_CTO",
  /** #1038 — a CEO-authored envelope that arrived on a room other than the addressed CTO's project channel. */
  BUZZ_PEER_CHANNEL_MISMATCH: "BUZZ_PEER_CHANNEL_MISMATCH",
  /**
   * A role-addressed Buzz mention, from the owner or the CEO as a peer, signed before the
   * addressed role's current binding generation was created.
   *
   * The relay's history holds every mention ever sent to a channel identity, and a subscriber
   * opening for the first time — a new identity, a new room — asks for all of it. Such an event
   * was never addressed to this generation, so it is refused, and the refusal is terminal: asking
   * again gives the same answer. Not a staleness code, because nothing re-derived would admit it.
   */
  BUZZ_MENTION_PRECEDES_BINDING: "BUZZ_MENTION_PRECEDES_BINDING",
  /**
   * A CTO session ACP launched with its Buzz channel never got the channel registered, and the launcher
   * pressed nothing to make it: the screen was not the one development-channels warning it may confirm, or
   * the warning was confirmed and the channel did not register. The session may still be running.
   */
  CTO_CHANNEL_STARTUP_REFUSED: "CTO_CHANNEL_STARTUP_REFUSED",
  /**
   * A CTO session ACP would launch with its Buzz channel was not started: the folder Claude Code would start in has no trust
   * record of its own in Claude Code's store. The launcher presses one key on a screen it read a moment before, and a trust
   * dialog is the screen that must not be able to take it, so the launch is refused before Claude exists. ACP never trusts a
   * folder for the owner; the owner records it (`~/.claude/scripts/claude-trust-dir.sh <folder>`) and the next attempt starts.
   */
  CTO_CHANNEL_CWD_NOT_TRUSTED: "CTO_CHANNEL_CWD_NOT_TRUSTED",

  // --- canonical turns -----------------------------------------------------
  /**
   * No verified target binding exists for this actor, so no turn can be claimed for it.
   *
   * This is the activation embargo arriving as an ordinary refusal rather than as a rule someone
   * follows: until an authenticated preflight bind records which conversation an actor owns,
   * there is nothing to serialise against and no honest way to say where an answer would land.
   */
  CONVERSATION_TARGET_UNVERIFIED: "CONVERSATION_TARGET_UNVERIFIED",
  /**
   * The actor's target has a binding but no runtime ever attested it.
   *
   * A binding says which conversation; an attestation says a named runtime generation verified
   * that claim. Admitting on the binding alone trusts an assertion nothing has rechecked since.
   */
  CONVERSATION_TARGET_UNATTESTED: "CONVERSATION_TARGET_UNATTESTED",
  /**
   * An attestation exists for this binding, but none names the actor's current generation.
   *
   * A binding is a lifetime relation; an attestation is scoped to a runtime generation. The most
   * recent attestation by time is not necessarily the current one: the actor may have retired, its
   * runtime session and incarnation may have moved, or the role's active binding generation may
   * have advanced past the one this attestation named. Admitting on the latest timestamp alone
   * trusts a generation nothing has confirmed is still in force.
   */
  CONVERSATION_TARGET_ATTESTATION_STALE: "CONVERSATION_TARGET_ATTESTATION_STALE",
  /**
   * An attestation's own `binding_generation` disagrees with the assignment it names (#666
   * round 5). The two are supposed to always agree — an honest writer reads both off the same
   * `assignments` row — so this is `attestation_generation_matches_assignment` refusing the
   * write, not `claim()` refusing a read: a database-level contradiction caught before it
   * becomes a durable, self-inconsistent record.
   */
  ATTESTATION_GENERATION_MISMATCH: "ATTESTATION_GENERATION_MISMATCH",
  /**
   * `conversational_actors.current_session_incarnation` disagrees with `sessions.incarnation`
   * for the session `current_session_id` names (#666 round 7). The actor's column is a copy;
   * `sessions.incarnation` is the immutable authority. A write that moves one without the other —
   * an insert or an update — is refused by
   * `conversational_actors_incarnation_matches_session_on_insert` /
   * `_on_update` before the copy can drift from what it claims to mirror.
   */
  ACTOR_SESSION_INCARNATION_MISMATCH: "ACTOR_SESSION_INCARNATION_MISMATCH",
  /**
   * A source names a channel and nonce that ingress never admitted.
   *
   * `claim()` used to write whatever channel/nonce a caller supplied straight into
   * `canonical_turn_sources`, with nothing checking it against `inbound_messages`. So a source
   * could name a message nobody admitted, and the retry chain would then reason about attempts of
   * a message with no admission record.
   */
  CONVERSATION_TURN_SOURCE_UNADMITTED: "CONVERSATION_TURN_SOURCE_UNADMITTED",
  /**
   * A source names a channel and nonce ingress admitted, but the payload it carries is not the
   * one `INGRESS_ADMITTED` recorded for that (channel, nonce).
   *
   * The existence check above stops at "did ingress admit *something* under this nonce" — it
   * never compared *what*. So a caller could have ingress admit `{text:"A"}` for a nonce, then
   * claim that same nonce with `{text:"B"}`, and the existence check alone would pass: the row is
   * there, whatever payload names it. `canonical_turn_sources.source_digest` would then record
   * B's digest as what the nonce carried — permanently, since the table is append-only. Read
   * from `INGRESS_ADMITTED`'s own evidence, the one place a payload digest is recorded at
   * admission time, rather than trusting the caller's payload for both "did this happen" and
   * "what happened".
   */
  CONVERSATION_TURN_SOURCE_PAYLOAD_MISMATCH: "CONVERSATION_TURN_SOURCE_PAYLOAD_MISMATCH",
  /** This conversation already holds a turn whose outcome nobody established. */
  CONVERSATION_TURN_IN_DOUBT: "CONVERSATION_TURN_IN_DOUBT",
  /** A retry numbered past its predecessor, which does not exist — nothing says the earlier
   *  attempt ended. */
  CONVERSATION_TURN_ATTEMPT_UNCHAINED: "CONVERSATION_TURN_ATTEMPT_UNCHAINED",
  /**
   * The previous attempt at this message did not end in a way that makes a retry safe.
   *
   * Only two outcomes qualify: nothing ran, or the target proved the old execution can no longer
   * write. A completed one must never run again; one still in doubt must not be raced.
   */
  CONVERSATION_TURN_ATTEMPT_UNSAFE: "CONVERSATION_TURN_ATTEMPT_UNSAFE",
  /**
   * A permit offered to settle a turn was not issued by the coordinator being asked.
   *
   * `TurnPermit` is a structural type, so the shape alone proves nothing; the signature is what
   * separates a permit from an object that looks like one.
   */
  CONVERSATION_TURN_PERMIT_UNISSUED: "CONVERSATION_TURN_PERMIT_UNISSUED",
  /** A genuinely issued permit whose contents disagree with the turn row it names. */
  CONVERSATION_TURN_PERMIT_MISMATCH: "CONVERSATION_TURN_PERMIT_MISMATCH",
  /**
   * An earlier turn on this conversation has observations that disagree, so no new turn starts.
   *
   * The disagreement is about whether that turn ran. Admitting a fresh one against a conversation
   * whose last outcome is disputed turns one dispute into two, and the second is harder to read
   * because the transcript now has both.
   */
  CONVERSATION_ACTOR_QUARANTINED: "CONVERSATION_ACTOR_QUARANTINED",
  /**
   * A receipt id already carries different evidence on this turn.
   *
   * Redelivery of the same receipt is a no-op; the same identity over different content is two
   * claims wearing one name. Accepting it silently returned the first as a confirmation of the
   * second, so a genuine observation could be discarded and reported as landed.
   */
  CONVERSATION_TURN_RECEIPT_REUSED: "CONVERSATION_TURN_RECEIPT_REUSED",
  /**
   * An observation arrived with no receipt id, no evidence digest, or no reason code.
   *
   * The three fields are what make the row a record of something observed rather than a caller's
   * assertion, and an empty one was accepted and stored empty — measured on the merged head. The
   * receipt id is worse than cosmetic: it is half of `(observing_authority, receipt_id)`, so the
   * first blank settlement an authority makes takes that slot and turns every later blank one into
   * a redelivery of it, or into a reuse conflict against evidence that was never produced.
   */
  CONVERSATION_TURN_OBSERVATION_UNEVIDENCED: "CONVERSATION_TURN_OBSERVATION_UNEVIDENCED",
  /**
   * A resolution would record a fence that nothing established.
   *
   * `ABORTED` means the execution can no longer write. An operator resolving a turn whose executor
   * incarnation is still the current one is asserting that without evidence, and the cost lands as
   * a duplicate: attempt 2 is admitted while attempt 1 may still deliver. Refused unless the
   * operator says explicitly that they established it, which the ledger then records as `ASSERTED`
   * rather than `VERIFIED`.
   */
  CONVERSATION_TURN_FENCE_UNPROVEN: "CONVERSATION_TURN_FENCE_UNPROVEN",
  /**
   * A settlement claims a phase the ledger's dispatch record contradicts.
   *
   * `ACP_PRE_DISPATCH` says nothing ran, and a turn with a dispatch row did. The target and
   * owner-fence authorities are the other direction: they report what happened to an execution, and
   * a turn that was never dispatched has none. What makes an authority truthful is when it can be
   * reached, and this is that made checkable — the phase is a row, the outcome is a caller's word.
   */
  CONVERSATION_TURN_PHASE_MISMATCH: "CONVERSATION_TURN_PHASE_MISMATCH",
  /** A turn was dispatched twice, which is the owner's message delivered twice. */
  CONVERSATION_TURN_ALREADY_DISPATCHED: "CONVERSATION_TURN_ALREADY_DISPATCHED",
  /** An adjudication cited only part of the disagreement, or something outside it. */
  CONVERSATION_ADJUDICATION_INCOMPLETE: "CONVERSATION_ADJUDICATION_INCOMPLETE",
  /**
   * A reconciler's receipt names the right turn under the wrong CEO generation.
   *
   * `bindingGeneration` is why a receipt cannot be matched by id alone (#639): a turn claimed
   * under generation N and a receipt minted under N+1 describe two different CEOs' work, even
   * when every other field agrees. Left `IN_DOUBT`, not `CONTRADICTED` — nothing this turn's own
   * observations say disagrees with anything; the receipt is simply not about this claim.
   */
  CONVERSATION_TURN_RECEIPT_WRONG_GENERATION: "CONVERSATION_TURN_RECEIPT_WRONG_GENERATION",
  /**
   * A reconciler's receipt attests to a different turn than the one the sweep asked about.
   *
   * `turnRequestId` is the fourth of contract 1's four fields, and a review found it was the one
   * still taken from the sweep's own query rather than from the receipt's answer: a port that
   * confused two turns sharing the same actor, prompt and generation could otherwise settle the
   * wrong one on a receipt that was never about it. Left `IN_DOUBT`, for the same reason a wrong
   * generation is: the receipt is simply not evidence about this claim, not a contradiction of it.
   */
  CONVERSATION_TURN_RECEIPT_WRONG_TURN: "CONVERSATION_TURN_RECEIPT_WRONG_TURN",
  /**
   * A reconciled receipt says `COMPLETED`, and the reply it obliges has no single place to go.
   *
   * #639's contract 6 pairs the settlement with one owner-reply item in the same transaction
   * (#1036). The item is addressed from the turn's durable ingress record: the channel, the
   * conversation `INGRESS_ADMITTED` recorded, and the message it answers. A turn with no ingress
   * row, no admitted conversation, or sources that disagree on channel or conversation cannot be
   * addressed, so neither write happens and the turn stays where it was.
   */
  CONVERSATION_TURN_REPLY_UNADDRESSABLE: "CONVERSATION_TURN_REPLY_UNADDRESSABLE",
  /**
   * A reconciled `COMPLETED` receipt would create a second owner reply: this turn already has a
   * reply item with different content, or another turn already owes a reply to the same ingress
   * message. Two items would be two answers to one owner message. Refused, and the settlement it
   * belonged to rolls back with it (#1036).
   */
  CONVERSATION_TURN_REPLY_CONFLICT: "CONVERSATION_TURN_REPLY_CONFLICT",
  /**
   * A reconciled `COMPLETED` receipt names a message whose ingress claim a handler in this process
   * still holds open. That handler may yet deliver the answer itself, so creating the owner-reply
   * obligation now could produce a second reply. The settlement waits for the next sweep, by which
   * time the claim records how it ended (#1041 review, R1041-02).
   */
  CONVERSATION_TURN_REPLY_IN_FLIGHT: "CONVERSATION_TURN_REPLY_IN_FLIGHT",
  /**
   * An owner-reply item (#1036) is addressed to a channel this daemon has no reply transport for:
   * any channel but Buzz, or Buzz with no subscriber running. The item stays `PENDING`:
   * it is never dropped, and it is never sent through another channel instead.
   */
  OWNER_REPLY_UNDELIVERABLE_NO_TRANSPORT: "OWNER_REPLY_UNDELIVERABLE_NO_TRANSPORT",
  /**
   * An owner-reply item names no Buzz channel identity this daemon holds, so there is nothing to
   * sign the reply as. The identity is the one the owner's message mentioned. A reply signed by a
   * different identity would answer as a role the owner did not ask.
   */
  OWNER_REPLY_IDENTITY_UNKNOWN: "OWNER_REPLY_IDENTITY_UNKNOWN",
  /** The identity that would sign an owner reply is not subscribed to the room the item names. */
  OWNER_REPLY_WRONG_ROOM: "OWNER_REPLY_WRONG_ROOM",
  /**
   * An owner-reply item carries no reply text, or text whose digest is not the receipt's
   * evidence digest. A reply must be the text the receipt proved, and nothing else.
   */
  OWNER_REPLY_BODY_UNAVAILABLE: "OWNER_REPLY_BODY_UNAVAILABLE",
  /** The relay answered an owner reply's publish with `OK false`. The item stays `PENDING` and retries. */
  OWNER_REPLY_RELAY_REFUSED: "OWNER_REPLY_RELAY_REFUSED",
  /** The relay did not answer an owner reply's publish within its bound. The item stays `PENDING` and retries. */
  OWNER_REPLY_RELAY_TIMEOUT: "OWNER_REPLY_RELAY_TIMEOUT",
  /** The signer's relay connection went away before the relay answered. The item stays `PENDING` and retries. */
  OWNER_REPLY_RELAY_UNAVAILABLE: "OWNER_REPLY_RELAY_UNAVAILABLE",
  /**
   * A Telegram owner reply's delivery evidence, from the turn's own Hermes Gateway receipt, does not
   * prove this item delivered (A3): the state is not Hermes' confirmed token, or the content digest,
   * chat, replied-to message, message ids or obligation id do not match what ACP stored for the turn.
   * The item stays `PENDING`, parked, with one audit row naming the failed check. Nothing produces
   * it since ACP's Telegram ingress was removed (#1444); it stays published.
   */
  OWNER_REPLY_DELIVERY_EVIDENCE_REJECTED: "OWNER_REPLY_DELIVERY_EVIDENCE_REJECTED",
  /**
   * A receipt's Telegram delivery evidence differs from the delivery already recorded for the item
   * (A3). A recorded delivery is never rewritten; the later evidence is refused and audited. Nothing
   * produces it since ACP's Telegram ingress was removed (#1444); it stays published.
   */
  OWNER_REPLY_DELIVERY_EVIDENCE_CONFLICT: "OWNER_REPLY_DELIVERY_EVIDENCE_CONFLICT",
  /**
   * A reconciled receipt names a different target binding than the one this turn was claimed
   * against. Kept apart from the generation/runtime checks because it is a distinct fact: which
   * Hermes conversation this turn belongs to, not which execution of it.
   */
  CONVERSATION_TURN_RECEIPT_WRONG_BINDING: "CONVERSATION_TURN_RECEIPT_WRONG_BINDING",
  /**
   * A reconciled receipt names a different attestation than the one that verified this turn's
   * target at claim time. A stale or replaced attestation is not evidence about a turn claimed
   * under a different one, even when the binding and generation both still agree.
   */
  CONVERSATION_TURN_RECEIPT_WRONG_ATTESTATION: "CONVERSATION_TURN_RECEIPT_WRONG_ATTESTATION",
  /**
   * A reconciled receipt names a different executor session or incarnation than the one this
   * turn was claimed under — the gap `bindingGeneration` alone cannot close.
   *
   * `BindingRegistry.switchTo`'s `SURVIVED` failover moves an actor's live runtime to a new
   * session while deliberately keeping the same `bindingGeneration` ("the binding is not
   * rewritten, which is why `binding_generation` cannot advance here"). So a turn claimed under
   * one runtime can have its actor's session move to another while the turn is still `IN_DOUBT`,
   * and a receipt describing the *new* runtime's work would pass turn, actor, prompt and
   * generation checks alike while being evidence about an execution this turn was never
   * dispatched under. Left `IN_DOUBT`, for the same reason every other identity mismatch is: the
   * receipt is not evidence about this claim, not a contradiction of it.
   */
  CONVERSATION_TURN_RECEIPT_WRONG_RUNTIME: "CONVERSATION_TURN_RECEIPT_WRONG_RUNTIME",
  /**
   * A receipt lookup for an `IN_DOUBT` turn failed, or answered with something this build could
   * not read as a receipt (#1036): any status other than 200 (a 404 included), the wrong media type, an
   * oversized or unparseable body, a timeout, a transport error, or a schema check that refused it.
   * Recorded with the cause, once per turn per cause. Not a not-found, and not evidence about the
   * turn: it stays `IN_DOUBT`. Nothing produces it since the Hermes Gateway receipt port was removed
   * with ACP's Telegram ingress (#1444); it stays published.
   */
  CONVERSATION_TURN_RECEIPT_LOOKUP_FAILED: "CONVERSATION_TURN_RECEIPT_LOOKUP_FAILED",
  // --- disposable acceptance realm ------------------------------------------
  /**
   * A path the acceptance realm would use resolves inside production, or outside its own state
   * directory.
   *
   * Both are the same failure seen from two sides: the first means the realm is production, the
   * second means cleanup could not account for what the realm created.
   */
  ACCEPTANCE_REALM_NOT_ISOLATED: "ACCEPTANCE_REALM_NOT_ISOLATED",
  /** The probe would address the canonical root, which is the one thing the realm exists to avoid. */
  ACCEPTANCE_PROBE_TARGET_IS_CANONICAL: "ACCEPTANCE_PROBE_TARGET_IS_CANONICAL",
  /** Production is not the set of facts it was before the run. */
  ACCEPTANCE_PRODUCTION_CHANGED: "ACCEPTANCE_PRODUCTION_CHANGED",
  /** The realm left files behind, so "disposable" was not observed. */
  ACCEPTANCE_REALM_RESIDUE: "ACCEPTANCE_REALM_RESIDUE",
  /**
   * A realm path could not be resolved for a reason other than not existing yet.
   *
   * A symlink cycle, an unreadable directory, a component that is not a directory. Distinct from
   * `ACCEPTANCE_REALM_NOT_ISOLATED` on purpose: that one says where the path goes, this one says
   * nobody can tell. Both refuse, and an operator's next move differs.
   */
  ACCEPTANCE_REALM_UNRESOLVABLE: "ACCEPTANCE_REALM_UNRESOLVABLE",
  /**
   * The production census could not be taken.
   *
   * A failure to look is not an observation that there is nothing there — and recording it as
   * absence makes two unreadable censuses compare equal, which reports an unchanged production
   * database that was never read.
   */
  ACCEPTANCE_CENSUS_UNOBSERVABLE: "ACCEPTANCE_CENSUS_UNOBSERVABLE",
  /** The synthetic probe did not produce exactly two matched, durable DIRECT round trips. */
  ACCEPTANCE_PROBE_INCOMPLETE: "ACCEPTANCE_PROBE_INCOMPLETE",
  /** A probe side effect may have happened, so another message must not be attempted. */
  ACCEPTANCE_PROBE_INCONCLUSIVE: "ACCEPTANCE_PROBE_INCONCLUSIVE",
  /** The requested evidence sentence claims more than this isolated observation proves. */
  ACCEPTANCE_EVIDENCE_OVERCLAIMED: "ACCEPTANCE_EVIDENCE_OVERCLAIMED",
  /** Cleanup was asked to signal a process whose pid and start time were not both owned. */
  ACCEPTANCE_PROCESS_NOT_OWNED: "ACCEPTANCE_PROCESS_NOT_OWNED",

  // --- outbox --------------------------------------------------------------
  OUTBOX_STALE_GENERATION_REJECTED: "OUTBOX_STALE_GENERATION_REJECTED",
  OUTBOX_RETARGETED: "OUTBOX_RETARGETED",
  OUTBOX_EXPIRED: "OUTBOX_EXPIRED",
  OUTBOX_DUPLICATE_SUPPRESSED: "OUTBOX_DUPLICATE_SUPPRESSED",
  OUTBOX_PAYLOAD_DIGEST_MISMATCH: "OUTBOX_PAYLOAD_DIGEST_MISMATCH",
  OUTBOX_TARGET_NOT_CURRENT: "OUTBOX_TARGET_NOT_CURRENT",
  OUTBOX_DELIVERY_REJECTED: "OUTBOX_DELIVERY_REJECTED",
  OUTBOX_RETRY_POLICY_UNAVAILABLE: "OUTBOX_RETRY_POLICY_UNAVAILABLE",
  /** #1189 — an incident resolved by evidence on its run: no notice is delivered, and a queued one is withdrawn. */
  CEO_INCIDENT_RESOLVED: "CEO_INCIDENT_RESOLVED",
  /** A CEO notice whose exact request an official record concluded: settled, which is not receipt, ACK or delivery. */
  CEO_NOTIFICATION_COVERED: "CEO_NOTIFICATION_COVERED",

  // --- claim admission -----------------------------------------------------
  CLAIM_OWNER_NOT_RUN_OWNER: "CLAIM_OWNER_NOT_RUN_OWNER",

  // --- doctor / repair -----------------------------------------------------
  DOCTOR_HEALTHY: "DOCTOR_HEALTHY",
  DOCTOR_DEGRADED: "DOCTOR_DEGRADED",
  DOCTOR_BLOCKED: "DOCTOR_BLOCKED",
  DOCTOR_ERROR: "DOCTOR_ERROR",
  // #734 — a persisted doctor verdict compared against the clock, and against whether the most
  // recent attempt to refresh it landed at all. Neither is a fifth `DoctorStatus`; both are
  // read at the layer that decides whether the report is still good enough to hand to a reader.
  DOCTOR_HEALTH_STALE: "DOCTOR_HEALTH_STALE",
  DOCTOR_HEALTH_UNKNOWN: "DOCTOR_HEALTH_UNKNOWN",
  CANDIDATE_PIPELINE_ATTEMPT_STALE: "CANDIDATE_PIPELINE_ATTEMPT_STALE",
  REPAIR_NOT_ALLOWLISTED: "REPAIR_NOT_ALLOWLISTED",
  REPAIR_PRECONDITION_UNMET: "REPAIR_PRECONDITION_UNMET",
  REPAIR_REQUIRES_OWNER: "REPAIR_REQUIRES_OWNER",

  // --- bootstrap -----------------------------------------------------------
  PROJECT_PREDECESSOR_NOT_FOUND: "PROJECT_PREDECESSOR_NOT_FOUND",
  PROJECT_PREDECESSOR_NOT_RETIRED: "PROJECT_PREDECESSOR_NOT_RETIRED",
  PROJECT_PREDECESSOR_SELF: "PROJECT_PREDECESSOR_SELF",
  PROJECT_PREDECESSOR_ALREADY_SUPERSEDED: "PROJECT_PREDECESSOR_ALREADY_SUPERSEDED",
  PROJECT_PREDECESSOR_LINK_CONFLICT: "PROJECT_PREDECESSOR_LINK_CONFLICT",
  BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT: "BOOTSTRAP_FACTORY_RESULT_INSUFFICIENT",
  BOOTSTRAP_ACTIVATION_INCOMPLETE: "BOOTSTRAP_ACTIVATION_INCOMPLETE",
  /**
   * A PROJECT_BOOTSTRAP CONFIRM completes only on its durable application record (issue #246 PR-C
   * slice C3) WRITTEN for the candidate it names, which only the Repo Factory runner's full path
   * writes; a decision that reached the gate without it completes nothing.
   */
  BOOTSTRAP_APPLICATION_NOT_AVAILABLE: "BOOTSTRAP_APPLICATION_NOT_AVAILABLE",
  /**
   * #246 C3 — this bootstrap run's application is reserved, so its plan is frozen: `plan_submit` and
   * FINAL_REVISE are refused, and a CONFIRM may only re-apply the same frozen candidate under the
   * same approved write scope.
   */
  BOOTSTRAP_APPLICATION_FROZEN: "BOOTSTRAP_APPLICATION_FROZEN",
  /**
   * #246 C3 — what GitHub holds at this run's target cannot be attributed to this run by evidence it
   * recorded (the attempt ledger's node id or the creation receipt). The reservation and the evidence
   * are kept, nothing is created or adopted, and a person resolves it.
   */
  BOOTSTRAP_APPLICATION_STRANDED: "BOOTSTRAP_APPLICATION_STRANDED",
  /** #246 C3 — another bootstrap run holds the reservation for this project id or repository identity. */
  BOOTSTRAP_APPLICATION_RESERVED: "BOOTSTRAP_APPLICATION_RESERVED",
  /** #246 C3 — an application attempt of this run is already in flight; a concurrent CONFIRM writes nothing. */
  BOOTSTRAP_APPLICATION_IN_PROGRESS: "BOOTSTRAP_APPLICATION_IN_PROGRESS",
  /** #246 C3 — the project a bootstrap's manifest names is already registered. Nothing is written. */
  PROJECT_EXISTS: "PROJECT_EXISTS",
  /** #246 C3 — the repository identity a bootstrap would create is already bound. Nothing is written. */
  IDENTITY_COLLISION: "IDENTITY_COLLISION",
  BOOTSTRAP_CONTRACT_DRIFT: "BOOTSTRAP_CONTRACT_DRIFT",
  /**
   * A project-less bootstrap PLAN review was asked for while the run holds review evidence the CEO
   * attached, or a CEO decision ACP admitted, that the run's current PLAN did not freeze (live
   * run_3884d4fc: a same-key `plan_submit` replayed the earlier PLAN). Nothing is frozen, promoted or
   * reviewed; a fresh-key `plan_submit` of the same bootstrapPlanDigest freezes them, then `result_submit`.
   */
  BOOTSTRAP_PLAN_AUTHORITY_NOT_FROZEN: "BOOTSTRAP_PLAN_AUTHORITY_NOT_FROZEN",
  BOOTSTRAP_RESULT_OVERCLAIMS_ACTIVATION: "BOOTSTRAP_RESULT_OVERCLAIMS_ACTIVATION",
  HERMES_BOOTSTRAP_ALREADY_INITIALIZED: "HERMES_BOOTSTRAP_ALREADY_INITIALIZED",
  HERMES_BOOTSTRAP_PROOF_INVALID: "HERMES_BOOTSTRAP_PROOF_INVALID",
  HERMES_BOOTSTRAP_RUNTIME_FAILED: "HERMES_BOOTSTRAP_RUNTIME_FAILED",
  RESOURCE_COLLISION: "RESOURCE_COLLISION",
  MANIFEST_NOT_PORTABLE: "MANIFEST_NOT_PORTABLE",
  /** #512 S-PUSH — the public-safety scan found a forbidden pattern in something a branch publication would send. Nothing was sent. */
  BRANCH_PUBLISH_CONTENT_REFUSED: "BRANCH_PUBLISH_CONTENT_REFUSED",
  /** #512 S-PUSH — a branch publication would exceed its commit, object, byte or text bounds. Nothing was sent. */
  BRANCH_PUBLISH_LIMIT_EXCEEDED: "BRANCH_PUBLISH_LIMIT_EXCEEDED",
  /** #512 S-PUSH (D1) — an object id GitHub answered, or the fields rendered locally, is not the local object's. No ref is written. */
  BRANCH_PUBLISH_OBJECT_MISMATCH: "BRANCH_PUBLISH_OBJECT_MISMATCH",
  /** #512 S-PUSH (D3, D5) — the candidate or its contract is outside what v1 publishes. Nothing was sent. */
  BRANCH_PUBLISH_UNSUPPORTED: "BRANCH_PUBLISH_UNSUPPORTED",

  // --- daemon --------------------------------------------------------------
  DAEMON_ALREADY_RUNNING: "DAEMON_ALREADY_RUNNING",
  DAEMON_LOCK_LOST: "DAEMON_LOCK_LOST",
  DAEMON_BACKOFF_ACTIVE: "DAEMON_BACKOFF_ACTIVE",
  DAEMON_STARTUP_FAILED: "DAEMON_STARTUP_FAILED",
  DAEMON_BOOTSTRAP_MODE: "DAEMON_BOOTSTRAP_MODE",
  DAEMON_TIMER_FAILED: "DAEMON_TIMER_FAILED",
  /**
   * Opening this database would migrate its schema, and no approval on file names that exact
   * migration. Distinct from INTERNAL_ERROR — which every other schema refusal uses — because
   * the process entry point has to recognise this one to decide its exit code (#738).
   */
  SCHEMA_MIGRATION_NOT_APPROVED: "SCHEMA_MIGRATION_NOT_APPROVED",
  /**
   * SEC-OD1 (FIX-SEC-R3, R1-01). A stored migration receipt from v47 on names a step whose checksum is
   * not the one this build's step computes, such as the unreleased candidate v47's. Refused, read-only,
   * before any backup or write, at an upgrade and at an open; the receipt is never rewritten.
   */
  MIGRATION_RECEIPT_MISMATCH: "MIGRATION_RECEIPT_MISMATCH",
  /**
   * SEC-OD1 (FIX-SEC-R3, R3-02). The database holds an APPROVAL row that claims an owner decision from
   * before the v47 guard existed: the canonical label once normalized, or OWNER_DECISION content under a
   * label other than exactly "service". v47 refuses to install its guard over it; nothing is changed.
   */
  OWNER_DECISION_LABEL_PREDATES_GUARD: "OWNER_DECISION_LABEL_PREDATES_GUARD",
  /**
   * #1551. The database is older than the oldest schema version this build opens (v61). Nothing is
   * changed; there is no upgrade path from it, and the way back is a v61 backup.
   */
  SCHEMA_VERSION_UNSUPPORTED: "SCHEMA_VERSION_UNSUPPORTED",
  FINALIZATION_ATTEMPT_STALE: "FINALIZATION_ATTEMPT_STALE",
  FINALIZATION_COMPENSATION_REQUIRED: "FINALIZATION_COMPENSATION_REQUIRED",
  /**
   * A sealed rollback pair whose database image the live database has moved past, or one sealed
   * before pairs recorded where their image stood (SSOT U5). Applying it would rewind the database
   * to the seal and discard every write since. Staleness, not a fault in the pair: the answer is a
   * fresh pair sealed from the stopped current database, never a repair of this one.
   */
  ROLLBACK_PAIR_STALE_DATABASE: "ROLLBACK_PAIR_STALE_DATABASE",
  /**
   * #1453 — an IRREVERSIBLE candidate whose destructive path change came with other changes. It is returned to its
   * CTO before verification: the reversible part is resubmitted, and the destructive part becomes its own run.
   */
  IRREVERSIBLE_MIXED_CHANGE: "IRREVERSIBLE_MIXED_CHANGE",
} as const;

export type ReasonCode = (typeof ReasonCode)[keyof typeof ReasonCode];

const ALL: ReadonlySet<string> = new Set(Object.values(ReasonCode));

export const isReasonCode = (value: string): value is ReasonCode => ALL.has(value);

/**
 * Reason codes that report a *staleness* verdict rather than a failure.
 *
 * The distinction is the point, not the label. A failure means the thing under test is wrong
 * and should be fixed. A staleness verdict means the two sides of a comparison came from
 * different generations, so nothing was established either way — the answer is re-derived, not
 * repaired.
 *
 * Folding the two costs real time in both directions, and both happened here. A stale trust
 * receipt reported as INVALID sent someone auditing a receipt that was fine. Stale evidence
 * reported as nothing at all let a wrong number read as current. See #448 for the eleven
 * observed cases and `docs/TERMINOLOGY.md` §6 for the rename that blinded a monitor.
 *
 * This is a classification over existing codes, not a new set. Widening `Decision<T>` to carry
 * a third state was measured and rejected: `.allowed` is read 1557 times, 356 of those as
 * `if (!x.allowed)`, so a third state would compile everywhere and silently fold at every one
 * of them — the exact defect the rule exists to prevent, with the compiler unable to help.
 * Asking the question of a code is cheap and changes no call site that does not want it.
 */
export const STALENESS_REASON_CODES: ReadonlySet<ReasonCode> = new Set([
  ReasonCode.BINDING_GENERATION_STALE,
  ReasonCode.BUZZ_PEER_GENERATION_STALE,
  ReasonCode.CANDIDATE_PIPELINE_ATTEMPT_STALE,
  ReasonCode.CAPACITY_SENSOR_FILE_STALE,
  ReasonCode.CEO_CONVERSATION_STALE,
  ReasonCode.CONVERSATION_TARGET_ATTESTATION_STALE,
  ReasonCode.DOCTOR_HEALTH_STALE,
  ReasonCode.EVIDENCE_STALE,
  ReasonCode.FINALIZATION_ATTEMPT_STALE,
  // #246 B2-b — a CONTRACT_CHANGE grant compared with what is current now: its candidate, PLAN, review
  // or packet was replaced, or the CEO binding or the grant's consumer moved on. Re-derived by a new
  // CONFIRM or a current CEO's re-entry, never repaired.
  ReasonCode.MANIFEST_ACTIVATION_AUTHORITY_STALE,
  ReasonCode.MANIFEST_ACTIVATION_TARGET_STALE,
  ReasonCode.MERGE_BASE_STALE,
  ReasonCode.MERGE_HEAD_STALE,
  ReasonCode.OUTBOX_STALE_GENERATION_REJECTED,
  ReasonCode.REGISTERED_SET_GENERATION_MISMATCH,
  ReasonCode.ROLE_PEER_STALE,
  ReasonCode.ROLLBACK_PAIR_STALE_DATABASE,
  ReasonCode.SESSION_CREDENTIAL_EPOCH_STALE,
  ReasonCode.SNAPSHOT_STALE,
  ReasonCode.WRITE_BINDING_GENERATION_STALE,
]);

/**
 * Whether a denial reports staleness. A caller that acts on this must re-derive rather than
 * repair; a caller that ignores it behaves exactly as before.
 */
export const isStalenessReasonCode = (code: ReasonCode): boolean =>
  STALENESS_REASON_CODES.has(code);
