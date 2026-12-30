import { BootstrapBriefRunner } from "../bootstrap/bootstrap-brief-run.ts";
import { ResidentProjectProvisioning } from '../bootstrap/resident-project-provisioning.ts';
import { CanonicalCtoBootstrapAdoptions } from "../bootstrap/canonical-cto-bootstrap-adoption.ts";
import { ExecFileHostProjectProvisioner, type HostProjectProvisioner } from '../runtime/host-project-provisioner.ts';
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

import { type Clock, systemClock } from "../core/clock.ts";
import { manifestDigest, type ProjectManifest } from "../contracts/manifest.ts";
import { CapacityMonitor, type CapacityOptions } from "../capacity/capacity-monitor.ts";
import { ClaimRegistry } from "../claims/claim-registry.ts";
import { ContinuityKernel } from "../continuity/continuity-kernel.ts";
import { CtoLifecycle, type CtoPreference } from "../cto/cto-lifecycle.ts";
import { ProductionGate } from "../ceo/production-gate.ts";
import { AuditLog } from "../db/audit.ts";
import { allow, deny, fail } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { WorkReadiness } from "../core/work-readiness.ts";
import { ArtifactStore, type EvidenceWriterSet } from "../db/artifacts.ts";
import { Db } from "../db/database.ts";
import type { SingleInstanceLock } from "../db/single-instance.ts";
import { ensurePrivateDirectory } from "../db/state-preflight.ts";
import { ArtifactKind, Role, SessionLifecycle, roleKeyFor } from "../domain/types.ts";
import {
  ManagedWriteGuard,
  type BootstrapManifestAuthority,
  type DaemonFinalizerAuthority,
  type RepairWorktreeAuthority,
} from "../guard/managed-write-guard.ts";
import { type WorkspaceProbe, realWorkspaceProbe } from "../guard/workspace-probe.ts";
import type { CandidateSnapshot } from "../domain/candidate-snapshot.ts";
import { Outbox } from "../outbox/outbox.ts";
import { ProjectRegistry, type ManagedManifestWrite } from "../registry/project-registry.ts";
import { ManifestActivationGrants } from "../registry/manifest-activation-grants.ts";
import { RepositoryRegistry } from "../registry/repository-registry.ts";
import { WorkerCheckouts } from "../registry/worker-checkout.ts";
import {
  BlindReviewGate, PROJECT_REVIEWER_FILE, resolveProjectReviewerPreferences, type ProjectReviewerFile, type ReviewerPreference,
} from "../review/blind-review.ts";
import { supersessionBinding } from "../run/candidate-integration.ts";
import { CandidatePipeline } from "../run/candidate-pipeline.ts";
import { type CompletionAuthority, type CompletionAuthoritySet, RunEngine } from "../run/run-engine.ts";
import { TaskGraph } from "../run/task-graph.ts";
import { WorkScopeTracking } from "../run/work-scope-tracking.ts";
import { BOOTSTRAP_CTO_RUNTIME, BootstrapCtoStaffing } from "../run/bootstrap-cto-staffing.ts";
import { WorkerTurnRunner } from "../run/worker-turn.ts";
import { WorkerRetirement } from "../run/worker-retirement.ts";
import { WorkerStaffing } from "../run/worker-staffing.ts";
import { ClaudeCliAdapter, CodexCliAdapter, resolveExecutable, type CliAdapterOptions } from "../runtime/cli-adapters.ts";
import { ClaudeUsageCollector, SharedUsageRead } from "../capacity/usage-collectors.ts";
import {
  GuardedInvocationWriteBroker,
  type ProviderAdapter,
  ProviderRegistry,
  REVIEWER_PROVIDER_ENDPOINTS,
  type ReviewerEgressConfig,
} from "../runtime/provider.ts";
import { BindingRegistry } from "../session/binding-registry.ts";
import { SessionRegistry } from "../session/session-registry.ts";
import { SessionAttestations } from "../session/session-attestations.ts";
import { ProvisionedSessionRuntime } from "../runtime/provisioned-session-runtime.ts";
import { Telemetry } from "../telemetry/telemetry.ts";
import { VerificationEngine } from "../verify/verification-engine.ts";
import { WorktreeManager } from "../verify/worktree.ts";
import { GitHubKernel, type GitHubClient, type GitHubKernelOptions } from "../github/github-kernel.ts";
import { OwnerAuthority, type OwnerIdentity, readOwnerIdentities } from "../ceo/owner-authority.ts";
import { TrustedCredentialStore } from "../github/credential-store.ts";
import { Doctor } from "../doctor/doctor.ts";
import { Watchdog } from "../doctor/watchdog.ts";
import { RepairService } from "../doctor/repair.ts";
import { BootstrapActivation } from "../bootstrap/activation.ts";
import type { GitHubWritePort } from "../bootstrap/github-write-port.ts";
import { createBootstrapGitHubWritePort } from "../bootstrap/bootstrap-write-guard.ts";
import { type CommitLorePort, createCommitLoreCliPort } from "../bootstrap/commitlore-observation.ts";
import { mergeCommitCheck } from "../github/merge-commit-check.ts";
import { releaseCancelledBootstrapReservation } from "../bootstrap/cancelled-reservation-release.ts";
import { RepoFactoryBootstrapRunner } from "../bootstrap/repo-factory-bootstrap-run.ts";
import { RepositoryRenames } from "../registry/repository-rename.ts";
import { BootstrapApplications } from "../bootstrap/bootstrap-applications.ts";
import { Daemon, type DaemonOptions } from "../daemon/daemon.ts";
import { FlowSource } from "../flow/flow-source.ts";
import { GhGitHub, execGh } from "../flow/github-state.ts";
import { WorkLedger } from "../flow/ledger.ts";
import { PrReader } from "../flow/pr-reader.ts";
import { ProjectSettings } from "../flow/project-settings.ts";
import { StepDelivery, currentHolder } from "../flow/step-delivery.ts";
import { WorkService } from "../flow/work-service.ts";
import { LoadService } from "../load/load-service.ts";
import { EngineSettings } from "../flow/engine-settings.ts";
import { OwnerNotices } from "../flow/owner-notices.ts";
import { ghTipReader } from "../flow/pr-reader.ts";
import { ctoActivity, roleActivity, roleProcessGone } from "../flow/session-activity.ts";
import { StallWatch } from "../flow/stall.ts";
import { WebhookServer } from "../flow/webhook.ts";
import { WorkRuns } from "../flow/work-runs.ts";
import { BoardRunner, BoardSource, execBuzz, tellCtoByOutbox } from "../flow/board-canvas.ts";
import { IssueCloser } from "../flow/roadmap.ts";
import { createEngineEffects } from "../flow/effects/engine-effects.ts";
import type { EffectRunner } from "../flow/effects/runner.ts";
import type { DaemonFinalizationAuthorities } from "../daemon/finalizer.ts";

export interface ControlPlaneConfig {
  databasePath: string;
  /** Optional connection policy for callers that may not inherit native temporary-file paths. */
  databaseTemporaryStorage?: "MEMORY";
  /**
   * `agentcpd.lock`, already held by the caller when it opens the database (migrate-before-start). The
   * entry point takes the lock before it judges the start or opens anything, so a second start never
   * writes before it learns another process holds it; a migration this open applies then runs under that
   * lease rather than contending with it. Absent, `Db` takes the lock itself for a migration, as before.
   */
  databaseMigrationLock?: SingleInstanceLock;
  /** The integrity pragma the database open runs (`DbOpenOptions.integrityCheck`); the daemon's start takes `quick_check`. */
  databaseIntegrityCheck?: "integrity_check" | "quick_check";
  /**
   * Identities that may act as the owner (§21). Empty means this deployment has no owner
   * identity, so no human gate can be satisfied — an explicit absence, never an implicit
   * grant.
   */
  ownerIdentities?: readonly OwnerIdentity[];
  /** Fixtures only: unlocks `evidenceWritersForTests`. The daemon never sets it (#352). */
  allowTestEvidenceWriters?: boolean;
  /** Root under which disposable verification worktrees are created. */
  worktreeRoot: string;
  /** Directory holding the structured local capacity files, one per provider. */
  capacityDir: string;
  /** Directory holding the trusted GitHub credential. Daemon-only (CP-HI-05). */
  secretsDir: string;
  /** Owner-provisioned App metadata, parsed rather than sourced by the daemon. */
  githubAppEnvFile?: string;
  /** Launcher-provided path override for the App private key. */
  githubAppPrivateKeyPath?: string;
  /** Neutral, daemon-managed runtime root for CTO/continuity sessions. */
  runtimeRoot?: string;
  /**
   * #1232 — the ACP-owned root a task's imports are staged under, `<importRoot>/<runId>/<taskId>/<sha256
   * hex>`. `defaultConfig()` puts it under the state root; absent, a task that declares imports is refused.
   */
  importRoot?: string;
  /** The serving daemon's own entrypoint, resolved once at startup; a stored observation of it is checked against it. */
  servingEntrypoint?: string;
  ctoPreference?: CtoPreference;
  reviewer?: { preferred: ReviewerPreference; fallbacks: ReviewerPreference[] };
  /**
   * CEO msg_e91da929 — the daemon's per-project preferred Blind Reviewer file, read once at start by
   * `defaultConfig()` (`<stateDir>/reviewer-preferences.json`). No agent-facing tool sets it.
   */
  reviewerPreferencesFile?: ProjectReviewerFile;
  capacity?: CapacityOptions;
  /**
   * Paths for daemon-owned, provider-only blind-review egress. The endpoint policy itself
   * lives in `src/runtime/provider.ts`; this points only at owner-provided infrastructure.
   */
  reviewerEgress?: ReviewerEgressConfig;
  /**
   * Adapters to register, *replacing* the real ones entirely. For test doubles.
   *
   * Prefer `adapterOptions` when the real adapters are wanted with something changed. Replacing
   * them makes every option this class passes the caller's responsibility, and each omission is
   * silent — four were found that way, three of them by a live run failing hundreds of seconds in
   * (#552).
   */
  adapters?: ProviderAdapter[];
  /**
   * Per-provider overrides applied *on top of* the options this class already passes (#552).
   *
   * The difference from `adapters` is the whole point: here the deployment's own configuration is
   * the base, so a caller names only what differs and cannot silently drop the rest. When this
   * class gains an option, every caller gets it.
   */
  adapterOptions?: {
    claude?: Partial<CliAdapterOptions>;
    gpt?: Partial<CliAdapterOptions>;
  };
  /**
   * Permits binding a role to an adapter that fabricates responses. Off by default, so
   * a deterministic test double cannot become a production path by configuration
   * accident. Scenario suites set it explicitly.
   */
  allowNonProductionAdapters?: boolean;
  clock?: Clock;
  workspaceProbe?: WorkspaceProbe;
  /**
   * Explicit roots for independent artifacts. Leaving this empty (the production default)
   * denies every DIRECT mutation, so repository bootstrap cannot be misclassified before
   * Git metadata exists.
   */
  directWriteRoots?: readonly string[];
  /**
   * Bounded post-merge observation controls. Production defaults are deliberately
   * non-zero; fixtures provide a short deterministic seam.
   */
  githubKernelOptions?: GitHubKernelOptions;
  githubClient?: GitHubClient;
  /**
   * Issue #246 — where a PROJECT_BOOTSTRAP run's Repo Factory producer may write its local
   * checkout and GitHub receipt ledger (`<workRoot>/<runId>`). `defaultConfig()` supplies one
   * under the state root; a value given here wins. Absent, the producer refuses every run before
   * any GitHub call. `githubPort` replaces the production `gh` port in tests; `commitlore` replaces
   * the production `commitlore` CLI port that observes a manifest's required CommitLore (#246 B3).
   */
  residentProvisioner?: {port?: HostProjectProvisioner; script?: string; home?: string};
  repoFactory?: { workRoot: string; githubPort?: GitHubWritePort; commitlore?: CommitLorePort };
  /**
   * The owner's `gh`, through which the flow engine reads pull requests (`pr-reader.ts`). Set by `defaultConfig()`, so a
   * directly constructed control plane, a test fixture's included, reads nothing.
   */
  ghProgram?: string;
  /** The `buzz` CLI and home the board writes canvases and statuses with (`board-canvas.ts`); set by `defaultConfig()` alone. */
  boardBuzz?: { program: string; home: string };
  /** The module whose `review` the flow engine's review step calls; `src/flow/review/index` when absent. */
  reviewModule?: string;
  /**
   * #1268 — replaces, in tests, the pinned `commitlore` CLI port a worker turn commits through. Every run that pins a
   * manifest is governed whatever the manifest says (`commitloreRunMode`), so this chooses which CommitLore, never
   * whether there is one.
   */
  commitlore?: CommitLorePort;
}

/**
 * The blind reviewer a deployment gets without naming one: the Codex model at xhigh, with nothing behind it. CEO
 * 2026-12-12: Codex work never falls back to another model; when the Codex reviewer cannot run, the review is blocked.
 */
export const DEFAULT_REVIEWER: { preferred: ReviewerPreference; fallbacks: ReviewerPreference[] } = {
  preferred: { provider: "gpt", model: "gpt-6.3-astra", effort: "xhigh" },
  fallbacks: [],
};

export const defaultConfig = (root = join(homedir(), ".agent-control-plane")): ControlPlaneConfig => ({
  databasePath: join(root, "state.sqlite"),
  worktreeRoot: join(root, "worktrees"),
  capacityDir: join(root, "capacity"),
  secretsDir: join(root, "secrets"),
  reviewerEgress: {
    profilePath: join(root, "egress", "reviewer.sb"),
    proxyPath: join(root, "egress", "allowlist-proxy.py"),
    runtimeDir: join(root, "egress", "runs"),
    port: 18_443,
  },
  githubAppEnvFile: process.env["ACP_GITHUB_APP_ENV_FILE"] ?? join(root, "credentials", "github-app.env"),
  // The env file is the source of the key path. launchd supplies this override only to
  // bind production to its fixed owner-provisioned credential file.
  ...(process.env["ACP_GITHUB_APP_PRIVATE_KEY_PATH"]
    ? { githubAppPrivateKeyPath: process.env["ACP_GITHUB_APP_PRIVATE_KEY_PATH"] }
    : {}),
  runtimeRoot: join(root, "runtime"),
  importRoot: join(root, "imports"),
  // Issue #246 — the Repo Factory work root, beside the other state directories. It is set here
  // rather than as a constructor fallback: a fallback would hand every directly constructed
  // control plane, test fixtures included, a work root beside the production `gh` port. The
  // runner applies the state-path rule to it before each run (`ensurePrivateDirectory`).
  repoFactory: { workRoot: join(root, "repo-factory") },
  // The flow engine reads GitHub through the owner's `gh` on the daemon's PATH.
  ghProgram: "gh",
  boardBuzz: { program: process.env["ACP_BUZZ_BINARY"] ?? "buzz", home: homedir() },
  // §21 — owner identities are declared out of band, one per line as `channel:actor` in
  // `<root>/owner-identities`. An absent or empty file means this deployment has no owner,
  // so no human gate can be satisfied; that is the safe reading, not a permissive one.
  ownerIdentities: readOwnerIdentities(join(root, "owner-identities")),
  reviewerPreferencesFile: readProjectReviewerFile(join(root, PROJECT_REVIEWER_FILE)),
});

/** The per-project reviewer file's text, null when it does not exist; what failed when it cannot be read. */
export const readProjectReviewerFile = (path: string): ProjectReviewerFile => {
  try {
    return { path, text: readFileSync(path, "utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path, text: null };
    return { path, text: null, unreadable: (error as NodeJS.ErrnoException).code ?? "read failed" };
  }
};

/**
 * What a verification command may not write below: the daemon's state root (its database, sockets,
 * secrets, backups and rollback pairs) and Hermes's home. A run's worktree and scratch inside the
 * state root stay writable (`verificationProfile`, verify/run-command.ts).
 */
export const verificationProtectedRoots = (config: Pick<ControlPlaneConfig, "databasePath">): string[] => [
  dirname(config.databasePath),
  join(homedir(), ".hermes"),
];

/**
 * Composition root.
 *
 * Several services legitimately need each other — the run engine asks the CTO
 * lifecycle to provision, the CTO lifecycle asks the run engine about active runs — so
 * the cycles are closed here with narrow `attach` ports rather than by merging the
 * services into one object with unclear authority.
 */
/**
 * An adapter and, when it has one, the roles it serves. No `roles` means one identity for every
 * caller, which is what a provider with no role-specific credential scope has.
 */
interface RegisteredAdapter {
  adapter: ProviderAdapter;
  roles?: readonly Role[];
}

/** Roles that act as the deployment itself, under the ambient OAuth subscription identity. */
const CTO_ROLES: readonly Role[] = [Role.CEO, Role.BOOTSTRAP_CTO, Role.PRIMARY_CTO, Role.WORKER];

/** Roles that must not read the producer's transcript store, and carry their own scope. */
const REVIEWER_ROLES: readonly Role[] = [Role.BLIND_REVIEWER, Role.OPTIONAL_ADVERSARIAL_REVIEWER];

export class ControlPlane {
  readonly db: Db;
  readonly clock: Clock;
  readonly audit: AuditLog;
  readonly artifacts: ArtifactStore;
  readonly telemetry: Telemetry;
  readonly outbox: Outbox;
  readonly projects: ProjectRegistry;
  /** #246 B2-b — the CONTRACT_CHANGE activation grants: issued by the CEO CONFIRM, consumed by the finalizer. */
  readonly manifestGrants: ManifestActivationGrants;
  readonly repositories: RepositoryRegistry;
  readonly sessions: SessionRegistry;
  readonly bindings: BindingRegistry;
  readonly claims: ClaimRegistry;
  readonly providers: ProviderRegistry;
  readonly worktrees: WorktreeManager;
  readonly guard: ManagedWriteGuard;
  /** Whether a repository may take work: a serving daemon sets it from its checks; the guard and dispatch ask it. */
  readonly workReadiness = new WorkReadiness(() => this.db.integrityVerified);
  readonly tasks: TaskGraph;
  /** #512 — runs one worker turn for a task the CTO chose, and owns its receipts and evidence. */
  readonly workerTurns: WorkerTurnRunner;
  /** #1456 — the CommitLore `contract_get` reads a run's constraints with, as worker turns read theirs. */
  readonly commitlore: CommitLorePort;
  /** #512 — the production path that mints a task's first WORKER binding. */
  readonly workers: WorkerStaffing;
  /** #512 — revokes a run's WORKER bindings when it ends, and stops their sessions. */
  readonly workerRetirement: WorkerRetirement;
  /** #246 — staffs a project-less bootstrap run's BOOTSTRAP_CTO at dispatch, and reclaims it. */
  readonly bootstrapCtos: BootstrapCtoStaffing;
  /** #246 C1b — the challenges a provisioned session answers over its authenticated connection. */
  readonly sessionAttestations: SessionAttestations;
  /**
   * #246 C1b — the real headless runtime of provisioned CTO sessions: their credential custody,
   * their serialized turns and their authenticated readiness. The daemon attaches its launch
   * channel and socket paths; until it does, no such session can run a turn.
   */
  readonly sessionRuntime: ProvisionedSessionRuntime;
  readonly runs: RunEngine;
  readonly verification: VerificationEngine;
  readonly review: BlindReviewGate;
  readonly capacity: CapacityMonitor;
  readonly continuity: ContinuityKernel;
  readonly ownerAuthority: OwnerAuthority;
  readonly cto: CtoLifecycle;
  readonly ceo: ProductionGate;
  readonly pipeline: CandidatePipeline;
  readonly credentials: TrustedCredentialStore;
  readonly github: GitHubKernel;
  readonly doctor: Doctor;
  readonly watchdog: Watchdog;
  readonly repair: RepairService;
  readonly hostProjectProvisioner: HostProjectProvisioner | null;
  readonly residentProjects: ResidentProjectProvisioning;
  /** #1227 — moves each resident project's worker turns off the resident's clone, into their own checkout. */
  readonly workerCheckouts: WorkerCheckouts;
  /** v61 — adopts GitHub's new name for the same repository (operator only). */
  readonly repositoryRenames: RepositoryRenames;
  /** The explicit canonical-CTO adoption of a PROJECT_BOOTSTRAP run: one validator for every door. */
  readonly bootstrapAdoptions: CanonicalCtoBootstrapAdoptions;
  readonly bootstrap: BootstrapActivation;
  /** Issue #246 — performs a bootstrap plan's GitHub writes, then hands the result to `bootstrap`. */
  readonly bootstrapProducer: RepoFactoryBootstrapRunner;
  /** A new project from the CEO's brief: ACP plans the bootstrap run itself (`bootstrap-brief-run.ts`). */
  readonly bootstrapBrief: BootstrapBriefRunner = new BootstrapBriefRunner(this);
  /** Issue #246 PR-C slice C3 — the durable record of each bootstrap run's application. */
  readonly bootstrapApplications: BootstrapApplications;
  /** The flow engine (docs/prd/FLOW_ENGINE_PRD.md): flow files, the ledger, delivery of open steps, `agentctl work`. */
  readonly flows: FlowSource;
  readonly workSettings: ProjectSettings;
  readonly work: WorkLedger;
  readonly stepDelivery: StepDelivery;
  /** Moves items on what GitHub shows; reads only once the daemon starts it. */
  readonly prReader: PrReader;
  readonly workService: WorkService;
  /** `heavy` jobs: which start now (PRD §9.3); samples the machine only once the daemon starts it. */
  readonly loadService: LoadService;
  /** This machine's settings (`settings.json`), the `work run`s, quiet steps, owner notices and the webhook (FLOW_ENGINE_PRD §9). */
  readonly engineSettings: EngineSettings;
  readonly workRuns: WorkRuns;
  readonly stall: StallWatch;
  readonly ownerNotices: OwnerNotices;
  readonly webhook: WebhookServer;
  /** The board (§9.1): drawn from the ledger, shown on Buzz, and the issues of finished items closed. */
  readonly board: BoardSource;
  readonly boardRunner: BoardRunner;
  readonly issueCloser: IssueCloser;
  /** The flow engine's own steps: ask, merge, review, run. */
  readonly workEffects: EffectRunner;

  /**
   * The evidence writer capabilities, minted here and nowhere else. Kept in a `#private`
   * field so holding a `ControlPlane` — or the artifact store it exposes — does not confer
   * the authority to write evidence (#70). Each is handed to the single engine that owns
   * its kind at construction; the two still awaiting the constructor change are held here
   * unspent, which is why those engines' writes are refused rather than name-authenticated.
   */
  /**
   * The evidence-writing capabilities, claimed once at construction (#70).
   *
   * Private, because the earlier justification for exposing it was wrong: the MCP servers
   * receive the whole composition root, so a public field put the capabilities one property
   * access away from a tool handler (#352). A test that must write evidence directly asks
   * for them through `evidenceWritersForTests`, which the daemon's own configuration never
   * unlocks.
   */
  readonly #evidenceWriters: EvidenceWriterSet;
  /** #371 — completion is a capability; the gate and bootstrap activation each hold one. */
  readonly #completionAuthorities: CompletionAuthoritySet;
  /** The daemon's one non-forgeable admission to post-CEO GitHub writes. */
  readonly #daemonFinalizerAuthority: DaemonFinalizerAuthority;
  readonly #repairWorktreeAuthority: RepairWorktreeAuthority;
  readonly #bootstrapManifestAuthority: BootstrapManifestAuthority;

  /**
   * The capabilities, for a caller that constructed this control plane *as a fixture*.
   *
   * Gated by construction, not by convention: `allowTestEvidenceWriters` is a constructor
   * input, so a request path that gets hold of this object later cannot turn it on. The
   * daemon never sets it, which is what makes the gate meaningful rather than decorative.
   */
  /**
   * The completion capabilities, for a caller that built this control plane *as a fixture* —
   * gated by the same constructor input as `evidenceWritersForTests`, which the daemon never
   * sets. A test that completed a run by passing the string "production-gate" was performing
   * the forgery #371 describes.
   */
  completionAuthoritiesForTests(): CompletionAuthoritySet {
    if (!this.config.allowTestEvidenceWriters) {
      fail(ReasonCode.COMPLETION_AUTHORITY_DENIED, "completion authorities are not available to this deployment", {});
    }
    return this.#completionAuthorities;
  }

  evidenceWritersForTests(): EvidenceWriterSet {
    if (!this.config.allowTestEvidenceWriters) {
      fail(
        ReasonCode.COMPLETION_AUTHORITY_DENIED,
        "evidence writer capabilities are not available to this deployment",
        {},
      );
    }
    return this.#evidenceWriters;
  }

  /** Fixture-only proof for the initial manifest before a managed bootstrap run exists. */
  manifestAuthorizationForTests(manifest: ProjectManifest): ManagedManifestWrite {
    if (!this.config.allowTestEvidenceWriters) {
      fail(ReasonCode.WRITE_REQUIRES_MANAGED_RUN, "bootstrap manifest authorization is not available to this deployment", {});
    }
    return {
      projectId: manifest.projectId,
      runId: null,
      sessionId: null,
      bindingGeneration: null,
      expectedManifestDigest: manifestDigest(manifest),
      bootstrapManifestAuthority: this.#bootstrapManifestAuthority,
    };
  }

  /**
   * Narrow daemon-only composition input. MCP ports receive function-only surfaces and never
   * this capability; a raw actor string is deliberately insufficient at the guard boundary.
   */
  daemonFinalizationAuthorities(): {
    readonly write: DaemonFinalizerAuthority;
    readonly completion: CompletionAuthority;
  } {
    if (!this.config.allowTestEvidenceWriters) {
      fail(
        ReasonCode.COMPLETION_AUTHORITY_DENIED,
        "daemon finalization authorities are only exposed to an explicitly unlocked fixture",
        {},
      );
    }
    return Object.freeze({
      write: this.#daemonFinalizerAuthority,
      completion: this.#completionAuthorities.daemonFinalizer,
    });
  }

  /**
   * Production daemon construction is the only non-test path that receives the private
   * finalization capabilities. The returned Daemon owns the lock that gates their use; no
   * request-facing object receives the bundle.
   */
  createDaemon(options: DaemonOptions): Daemon {
    const authorities: DaemonFinalizationAuthorities = {
      write: this.#daemonFinalizerAuthority,
      completion: this.#completionAuthorities.daemonFinalizer,
    };
    return new Daemon(this, options, authorities);
  }

  constructor(readonly config: ControlPlaneConfig) {
    this.clock = config.clock ?? systemClock;
    // These roots are trusted before any service is constructed. Db and WorktreeManager
    // independently verify their own paths too; keeping the composition root explicit
    // closes direct credential/capacity entry points before they can create a permissive dir.
    ensurePrivateDirectory(config.secretsDir);
    ensurePrivateDirectory(config.capacityDir);
    this.credentials = new TrustedCredentialStore(config.secretsDir, {
      ...(config.githubAppEnvFile ? { appEnvFile: config.githubAppEnvFile } : {}),
      ...(config.githubAppPrivateKeyPath ? { privateKeyPath: config.githubAppPrivateKeyPath } : {}),
    });
    const runtimeRoot = config.runtimeRoot ?? join(dirname(config.databasePath), "runtime");
    ensurePrivateDirectory(runtimeRoot);
    this.db = new Db(config.databasePath, {
      ...(config.databaseTemporaryStorage === undefined ? {} : { temporaryStorage: config.databaseTemporaryStorage }),
      ...(config.databaseMigrationLock === undefined ? {} : { migrationLock: config.databaseMigrationLock }),
      ...(config.databaseIntegrityCheck === undefined ? {} : { integrityCheck: config.databaseIntegrityCheck }),
    });
    // Everything after the database handle exists, wrapped because the coordinator below claims
    // the materialization capability and this constructor can still throw afterwards — rejecting
    // a non-production adapter, for one. A throw leaves no value for the caller to close, so the
    // slot stayed held by a control plane that does not exist and an in-process retry with
    // corrected configuration was refused for the life of the process. Closing the handle here
    // hands back exactly what this attempt took.
    try {
      // The locations this configuration computes, which a stored location ACP made is checked against.
      const residentHome = config.residentProvisioner?.home ?? homedir();
      const locations = { stateRoot: dirname(config.databasePath), residentHome, repoFactoryWorkRoot: config.repoFactory?.workRoot ?? null,
        servingEntrypoint: config.servingEntrypoint ?? null };
      this.audit = new AuditLog(this.db, this.clock, locations);
      this.artifacts = new ArtifactStore(this.db, this.clock, locations);
      // Claimed immediately: issuance succeeds once per database, so claiming here is what
      // makes every later claim — by any component that reaches this store — fail.
      this.#evidenceWriters = this.artifacts.issueEvidenceWriters();
      this.telemetry = new Telemetry(this.db, this.clock);
      // An ESCALATION_REPLY is held for an owner's renewal only while bootstrap CTO recovery can still renew it.
      this.outbox = new Outbox(this.db, this.clock, this.audit, (roleKey, generation) => this.bootstrapCtos.renewalPossible(roleKey, generation));

      // Construct this before the default runtime adapters. A writable CLI process is never
      // handed an unconstrained checkout: the adapters receive this exact guard-backed broker
      // and invoke it immediately around process launch (CP-HI-01).
      this.guard = new ManagedWriteGuard(
        this.db,
        config.workspaceProbe ?? realWorkspaceProbe,
        this.audit,
        this.clock,
        { directWriteRoots: config.directWriteRoots, workReadiness: this.workReadiness },
      );
      // Claim before any request-facing service is assembled. A second component cannot mint
      // itself a daemon identity after it has obtained the composition root.
      this.#daemonFinalizerAuthority = this.guard.claimDaemonFinalizerAuthority();
      this.#repairWorktreeAuthority = this.guard.claimRepairWorktreeAuthority();
      this.#bootstrapManifestAuthority = this.guard.claimBootstrapManifestAuthority();

      this.projects = new ProjectRegistry(this.db, this.clock, this.audit, this.guard);
      this.repositories = new RepositoryRegistry(this.db, this.clock, this.audit, this.projects);
      this.sessions = new SessionRegistry(this.db, this.clock, this.audit);
      this.bindings = new BindingRegistry(this.db, this.clock, this.audit, this.sessions, this.outbox);
      // S2 — a run's claim on its checkout passes to its next claim only when the runner says nothing
      // a turn of that run started can still write the checkout.
      this.claims = new ClaimRegistry(this.db, this.clock, this.audit, this.bindings, {
        checkoutWriter: (runId, worktreeId) => this.workerTurns.checkoutWriter(runId, worktreeId),
        candidateBranches: (runId) => this.candidateBranches(runId, config.workspaceProbe ?? realWorkspaceProbe),
      });

      this.providers = new ProviderRegistry();
      const registrations: RegisteredAdapter[] = config.adapters
        ? config.adapters.map((adapter) => ({ adapter }))
        : this.defaultAdapters();
      for (const { adapter, roles } of registrations) {
        if (!adapter.isProduction) {
          if (!config.allowNonProductionAdapters) {
            throw new Error(`adapter '${adapter.provider}' fabricates responses; it is test-only`);
          }
          this.providers.registerTestAdapter(adapter);
          continue;
        }
        if (roles) for (const role of roles) this.providers.registerForRole(adapter, role);
        else this.providers.register(adapter);
      }

      this.worktrees = new WorktreeManager(config.worktreeRoot);
      this.tasks = new TaskGraph(this.db, this.clock, this.audit, this.telemetry, {
        capacity: {
          refreshForWorkerFanout: (target) => this.capacity.refreshForWorkerFanout(target),
          workerReserveDemand: (provider, role) => this.capacity.workerReserveDemand(provider, role),
          hasRoleScoped: (provider) => this.providers.hasRoleScoped(provider),
        },
        workerBindings: {
          hasLiveWorkerBinding: (taskId, sessionId) => {
            const binding = this.bindings.active(roleKeyFor(Role.WORKER, { taskId }));
            const session = this.sessions.get(sessionId);
            return Boolean(
              binding &&
                binding.role === Role.WORKER &&
                binding.taskId === taskId &&
                binding.sessionId === sessionId &&
                session?.lifecycle === SessionLifecycle.READY,
            );
          },
        },
        // CEO msg_8f666e55 — a SUCCEEDED task's correction is bound to the receipts the freeze reads.
        supersession: (runId, originalTaskId, correctionTaskId) => supersessionBinding(this.db, runId, originalTaskId, correctionTaskId),
      });
      this.bindings.attach({ tasks: this.tasks });
      this.bootstrapAdoptions = new CanonicalCtoBootstrapAdoptions({
        db: this.db, bindings: this.bindings, sessions: this.sessions, projects: this.projects,
      });
      this.workerRetirement = new WorkerRetirement(this.db, this.audit, {
        bindings: this.bindings,
        sessions: this.sessions,
        providers: this.providers,
      });
      // The services built after the engine are reached through closures, so their cycles close here.
      this.runs = new RunEngine(
        this.db, this.clock, this.audit, this.artifacts, this.outbox,
        this.projects, this.repositories, this.tasks, this.claims, this.telemetry,
        {
          cto: {
            ensurePrimaryCto: (projectId, runId) => this.cto.ensurePrimaryCto(projectId, runId),
            isDraining: (projectId) => this.cto.isDraining(projectId),
            replacesFailedPrimaryCto: (projectId, sessionId, generation) => this.cto.replacesFailedPrimaryCto(projectId, sessionId, generation),
            plannedProvider: (projectId) => this.cto.plannedProvider(projectId),
          },
          bootstrapCto: {
            provider: BOOTSTRAP_CTO_RUNTIME.provider,
            admit: (run) => this.bootstrapCtos.admit(run),
            ensure: (runId) => this.bootstrapCtos.ensure(runId),
            bindForDispatch: (runId, staffed) => this.bootstrapCtos.bindForDispatch(runId, staffed),
            discard: (staffed, reason) => this.bootstrapCtos.discard(staffed, reason),
            release: (runId, reason) => this.bootstrapCtos.release(runId, reason),
          },
          bootstrapAdoption: this.bootstrapAdoptions,
          workerRetirement: this.workerRetirement,
          // #1189 B14 — a bootstrap at CEO review is not cancelled while its CONFIRM's application runs, and a
          // cancelled one's reservation is released once its cancel commits, by that same proof.
          cancelSettlement: {
            applicationInFlight: (runId) => this.bootstrapProducer.applicationInFlight(runId),
            afterBootstrapCancel: (runId) => {
              releaseCancelledBootstrapReservation(
                { runner: this.bootstrapProducer, applications: this.bootstrapApplications, audit: this.audit },
                runId,
              );
            },
          },
          // The target has to survive the port: dropping it here is what made every dispatch
          // ask "is any provider healthy?" instead of "is the one this run will use healthy?".
          capacity: { refreshForDispatch: (target) => this.capacity.refreshForDispatch(target) },
          // A run continuity paused at CEO review goes back to it only with its human gate satisfied.
          ceoReview: { humanGateStatus: (runId) => this.ceo.humanGateStatus(runId) },
          workReadiness: this.workReadiness,
        },
        { hasRoleScoped: (provider) => this.providers.hasRoleScoped(provider) },
      );
      this.#completionAuthorities = this.runs.issueCompletionAuthorities();
      this.manifestGrants = new ManifestActivationGrants(this.db, this.clock, this.artifacts, this.runs, this.bindings);
      this.projects.attachManifestGrants(this.manifestGrants);
      const githubKernelOptions = config.githubKernelOptions ?? (config.githubClient
        ? {}
        : {
            // A successful merge starts GitHub Actions asynchronously. Fifteen minutes is
            // enough for dispatch and a normal project-ci job, while remaining bounded.
            postMergePollAttempts: 60,
            postMergePollIntervalMs: 15_000,
          });
      this.github = new GitHubKernel(
        this.db, this.clock, this.audit, this.artifacts, this.credentials,
        this.repositories, this.runs, this.projects, this.guard,
        // FIX-FINALIZER-DIGEST — the GitHub kernel compares its payload with the production gate's one
        // human-gate resolution: the status and the binding the daemon finalizer names, resolved again at
        // publish and at merge. It never reinterprets APPROVAL artifacts or ingress receipts itself.
        { humanGateStatus: (runId) => this.ceo.humanGateBinding(runId) },
        config.githubClient,
        // #1268 — the merge commit GitHub creates is checked by the same CommitLore a worker turn commits through.
        { checkMergeCommit: mergeCommitCheck(config.commitlore ?? createCommitLoreCliPort()), ...githubKernelOptions },
      );
      this.verification = new VerificationEngine(
        this.db, this.clock, this.audit, this.artifacts, this.#evidenceWriters.VERIFICATION,
        this.repositories, this.worktrees, this.claims, this.guard, this.telemetry,
        {
          ci: this.github.ciEvidenceSource(),
          manifests: (digest) => this.projects.manifest(digest),
          runs: (runId) => this.runs.get(runId),
        },
      );
      // CEO msg_e91da929 — the per-project reviewers apply only when the file is readable and well formed;
      // otherwise none applies and the refusal is recorded and reported. An entry naming a provider that is
      // not registered for BLIND_REVIEWER with an adapter that can isolate a reviewer refuses that project's
      // reviews, recorded and reported per project, and never sends them to the global reviewer.
      const reviewerFile = config.reviewerPreferencesFile ?? { path: PROJECT_REVIEWER_FILE, text: null };
      const projectReviewers = resolveProjectReviewerPreferences(
        reviewerFile,
        (provider) => {
          try {
            return this.providers.requireForRole(provider, Role.BLIND_REVIEWER).supportsReviewerIsolation !== false;
          } catch {
            return false;
          }
        },
      );
      if (projectReviewers.refused) {
        this.audit.record({
          kind: "REVIEWER_PREFERENCES_REFUSED",
          reasonCode: ReasonCode.REVIEWER_PREFERENCES_INVALID,
          evidence: projectReviewers.refused,
        });
      }
      const refusedProjectReviewers = [...projectReviewers.refusedProjects].map(([projectId, refused]) => ({
        path: reviewerFile.path,
        projectId,
        ...refused,
      }));
      for (const evidence of refusedProjectReviewers) {
        this.audit.record({
          kind: "REVIEWER_PREFERENCES_REFUSED",
          reasonCode: ReasonCode.REVIEWER_PREFERENCES_INVALID,
          evidence,
        });
      }
      // An entry naming a reviewer other than gpt-6.3-astra is ignored, not refused: its project reviews on
      // the global preferred reviewer. Recorded, so the file that still names it can be fixed.
      const globalReviewer = (config.reviewer ?? DEFAULT_REVIEWER).preferred;
      for (const [projectId, ignored] of projectReviewers.ignored ?? []) {
        this.audit.record({
          kind: "REVIEWER_PREFERENCES_REFUSED",
          reasonCode: ReasonCode.REVIEWER_PREFERENCES_INVALID,
          evidence: { path: reviewerFile.path, projectId, ...ignored, reviewerModel: globalReviewer.model },
        });
      }
      // The shared packet-reviewer predicate, read from the raw reviewer adapter (the registry hands
      // out only wrapped ones): the gate may pass over its preferred reviewer only when this says
      // UNCONFIGURED. Only the Codex adapter has such a scope.
      const reviewerAdapters = registrations
        .filter(({ roles }) => roles === undefined || roles.includes(Role.BLIND_REVIEWER))
        .map(({ adapter }) => adapter);
      this.review = new BlindReviewGate(
        this.clock, this.db, this.audit, this.artifacts, this.#evidenceWriters.BLIND_REVIEW,
        this.sessions, this.bindings, this.providers, this.repositories, this.telemetry,
        {
          ...(config.reviewer ?? DEFAULT_REVIEWER),
          // Absent unless an entry applies, so the default preferences are exactly what they were.
          ...(projectReviewers.byProject.size === 0 ? {} : { projects: projectReviewers.byProject }),
          ...(projectReviewers.refusedProjects.size === 0 ? {} : { refusedProjects: projectReviewers.refusedProjects }),
        },
        {
          capacity: { refreshForBlindReview: (target) => this.capacity.refreshForBlindReview(target) },
          packetReviewerScope: (provider) => {
            const adapter = reviewerAdapters.find((candidate) => candidate.provider === provider);
            return adapter instanceof CodexCliAdapter ? adapter.packetReviewerScope() : null;
          },
        },
        config.reviewerEgress?.providerEndpoints ?? REVIEWER_PROVIDER_ENDPOINTS,
      );
      this.capacity = new CapacityMonitor(
        this.db, this.clock, this.audit, this.providers, this.telemetry,
        { providerFailureContinuity: { evaluate: (reason) => this.continuity.evaluate(reason) } },
        config.capacity,
      );
      // Provider operations must observe capacity through the same monitor that dispatch
      // uses; otherwise the runtime wrapper is present but no production adapter reaches it.
      this.providers.attachCapacity(this.capacity);
      this.commitlore = config.commitlore ?? createCommitLoreCliPort();
      // #512 — the worker turn launches through the WORKER role's adapter, whose writable invocation
      // passes the same guard-backed broker as every other runtime write.
      this.workerTurns = new WorkerTurnRunner({
        db: this.db,
        clock: this.clock,
        audit: this.audit,
        tasks: this.tasks,
        guard: this.guard,
        workerAdapter: (provider: string) => this.providers.requireForRole(provider, Role.WORKER),
        // #1242 — a dependent task's base, when its target is first recorded at its run; the pipeline is built below.
        predecessorBase: (input) => this.pipeline.predecessorBase(input),
      }, { ...(config.importRoot === undefined ? {} : { importRoot: config.importRoot }), ...(config.commitlore === undefined ? {} : { commitlore: config.commitlore }) });
      this.continuity = new ContinuityKernel(
        this.db, this.clock, this.audit, this.capacity, this.providers,
        this.projects, this.runs, this.sessions, this.bindings, this.telemetry,
        {
          readiness: { checkSession: (id) => this.doctor.sessionReadiness(id) },
          bootstrapRecovery: {
            recover: (roleKey) => this.bootstrapCtos.recover(roleKey),
            backingOff: (roleKey) => this.bootstrapCtos.backingOff(roleKey),
          },
        },
        runtimeRoot,
      );
      this.ownerAuthority = new OwnerAuthority(this.db, config.ownerIdentities ?? [], this.clock);
      this.sessionAttestations = new SessionAttestations(this.sessions, this.audit);
      this.sessionRuntime = new ProvisionedSessionRuntime({
        providers: this.providers,
        sessions: this.sessions,
        bindings: this.bindings,
        attestations: this.sessionAttestations,
        audit: this.audit,
        outbox: this.outbox,
        runs: this.runs,
      });
      this.cto = new CtoLifecycle(
        this.db, this.clock, this.audit, this.projects, this.sessions, this.bindings,
        this.providers, this.outbox, this.runs,
        config.ctoPreference ?? { provider: "claude", model: "opus", effort: null },
        {
          readiness: { checkSession: (id) => this.doctor.sessionReadiness(id) },
          ownerAuthority: this.ownerAuthority,
          // §10.1's recipient is intentionally unbound until this acknowledgement switches
          // generations. The session secret is therefore the authentication proof here; the
          // lifecycle validates the delivered envelope and incarnation before it switches.
          handoffAuthentication: {
            verifyHandoffAcknowledgement: (acknowledgement) => {
              const session = this.sessions.verifySecret(
                acknowledgement.sessionId,
                acknowledgement.sessionSecret,
              );
              if (!session.allowed) {
                return deny(
                  ReasonCode.HANDOFF_ACK_AUTHENTICATION_FAILED,
                  "handoff acknowledgement session secret did not authenticate its recipient",
                  { sessionId: acknowledgement.sessionId, authenticationReason: session.reasonCode },
                );
              }
              if (session.value.incarnation !== acknowledgement.sessionIncarnation) {
                return deny(
                  ReasonCode.HANDOFF_ACK_AUTHENTICATION_FAILED,
                  "handoff acknowledgement belongs to a stale session incarnation",
                  {
                    sessionId: acknowledgement.sessionId,
                    acknowledgementIncarnation: acknowledgement.sessionIncarnation,
                    currentIncarnation: session.value.incarnation,
                  },
                );
              }
              return allow(ReasonCode.OK, undefined);
            },
          },
          sessionRuntime: this.sessionRuntime,
        },
        runtimeRoot,
      );
      this.bootstrapApplications = new BootstrapApplications(this.db, this.clock, this.audit);
      this.ceo = new ProductionGate(
        this.db, this.clock, this.audit, this.artifacts,
        this.#evidenceWriters.PRODUCTION_READY_PACKET,
        this.#completionAuthorities,
        this.runs, this.tasks, this.bindings, this.outbox, this.telemetry,
        {
          continuity: this.continuity,
          ownerAuthority: this.ownerAuthority,
          bootstrapActivation: {
            finalizeBootstrapActivationConfirm: (input) => this.bootstrap.finalizeBootstrapActivationConfirm(input),
          },
          bootstrapApplications: this.bootstrapApplications,
          // #246 C3, review 1076-R1-02 — the chain the CEO decision completes on; its finalizer asks too.
          bootstrapCompletionChain: {
            verifyCompletionChain: (runId, digest) => this.bootstrapProducer.verifyCompletionChain(runId, digest),
          },
          // S10 (#246 b), S10-R1-01 — the predicate a human-gate item linked to the owner's T3 approval is judged on.
          sourceReadLeases: this.guard,
          // #246 B2-b — a CONTRACT_CHANGE CONFIRM admits against and issues its activation grant here.
          manifestGrants: this.manifestGrants,
        },
      );

      this.pipeline = new CandidatePipeline(
        this.db, this.clock, this.audit, this.artifacts, this.runs, this.tasks, this.projects,
        this.repositories, this.verification, this.review, this.review.controlPlaneInvoker(), this.ceo, this.bindings, this.outbox,
        this.telemetry, this.guard,
        { continuity: this.continuity, commitlore: this.commitlore },
      );

      this.verification.setProtectedRoots(verificationProtectedRoots(config));
      this.workerCheckouts = new WorkerCheckouts(this.db, this.clock, this.audit, this.guard, this.#repairWorktreeAuthority, (worktree) => this.workerTurns.holdForMaintenance(worktree));
      this.doctor = new Doctor(
        this.db, this.clock, this.audit, this.projects, this.repositories, this.sessions,
        this.bindings, this.runs, this.tasks, this.claims, this.capacity, this.providers, this.continuity,
        this.outbox, this.github, this.worktrees, {
          databasePath: config.databasePath,
          worktreeRoot: config.worktreeRoot,
          secretsDir: config.secretsDir,
          capacityDir: config.capacityDir,
        },
        projectReviewers.refused,
        refusedProjectReviewers,
      );
      // An attempt the watchdog releases has its reviewer and verification children stopped, and its run's owner CTO
      // is told (#1344 C1). A restart's reconcile releases only the attempts this process does not run.
      this.watchdog = new Watchdog(this.db, this.clock, this.audit, this.doctor, this.outbox, {
        attemptReleased: (attemptId) => this.pipeline.abortAttempt(attemptId),
        attemptRunsHere: (attemptId) => this.pipeline.runsAttempt(attemptId),
        ownerNotice: (released) => this.pipeline.noticeAttemptReleased(released),
      });
      const hostScript = config.residentProvisioner?.script ?? process.env["ACP_HOST_PROJECT_PROVISIONER"];
      this.hostProjectProvisioner = config.residentProvisioner?.port ?? (hostScript
        ? new ExecFileHostProjectProvisioner(hostScript,residentHome,dirname(config.databasePath),120_000,config.databasePath) : null);
      this.residentProjects = new ResidentProjectProvisioning(this.db,this.clock,
        this.hostProjectProvisioner,residentHome,locations.stateRoot,this.audit);
      this.bootstrap = new BootstrapActivation(
        this.db, this.clock, this.audit, this.artifacts, this.projects, this.repositories,
        this.runs, this.bindings, this.sessions, this.cto, this.doctor, this.ceo, this.outbox,
        this.bootstrapAdoptions,
        // #246 C3, review 1076-R1-02 — the activation finalizer completes only on the chain the runner verifies.
        { verifyCompletionChain: (runId, digest) => this.bootstrapProducer.verifyCompletionChain(runId, digest) },
        this.residentProjects, !config.allowTestEvidenceWriters,
      );

      this.bootstrapCtos = new BootstrapCtoStaffing(this.db, this.audit, {
        bindings: this.bindings,
        sessions: this.sessions,
        lifecycle: this.cto,
        runs: this.runs,
        // #246 C1b — a revoked bootstrap CTO is recovered on its own session, from continuity's
        // restore pass only: capacity, a resume probe, rotation, delivery, attestation, then its run.
        recovery: {
          clock: this.clock,
          capacity: this.capacity,
          providerScope: { hasRoleScoped: (provider) => this.providers.hasRoleScoped(provider) },
          runtime: this.sessionRuntime,
          sessions: this.sessions,
          bindings: this.bindings,
          runs: this.runs,
          outbox: this.outbox,
        },
      });

      // #246 C3, review 1076-R2 — the production port asks the attempt's authority at the moment each
      // write request starts, after any read the port method makes first. #1240 — a Repo Factory
      // project's STANDARD_WORK issues go through the same port, under their own write guard.
      const repoFactoryGitHub = config.repoFactory?.githubPort ?? createBootstrapGitHubWritePort();
      this.repositoryRenames = new RepositoryRenames({ db: this.db, clock: this.clock, audit: this.audit, github: repoFactoryGitHub });
      this.tasks.attach({
        workScope: new WorkScopeTracking({ db: this.db, audit: this.audit, artifacts: this.artifacts, runs: this.runs, tasks: this.tasks, github: repoFactoryGitHub }),
      });
      this.bootstrapProducer = new RepoFactoryBootstrapRunner({
        residentProjects: this.residentProjects,
        runs: this.runs,
        artifacts: this.artifacts,
        bootstrap: this.bootstrap,
        githubPort: repoFactoryGitHub,
        workRoot: config.repoFactory?.workRoot ?? null,
        protectedRoots: verificationProtectedRoots(config),
        clock: this.clock,
        // #246 C3 — the application record and the pre-write checks' sources.
        db: this.db,
        applications: this.bootstrapApplications,
        ceo: this.ceo,
        bindings: this.bindings,
        projects: this.projects,
        repositories: this.repositories,
        adoptions: this.bootstrapAdoptions,
        // #246 B3 — runs only for a manifest whose CommitLore mode is required.
        commitlore: config.repoFactory?.commitlore ?? createCommitLoreCliPort(),
      });
      // #246 C3 — the reservation release is a repair the bootstrap runner verifies and performs.
      this.repair = new RepairService(
        this.db, this.clock, this.audit, this.artifacts, this.claims, this.worktrees,
        this.repositories, this.guard, this.#repairWorktreeAuthority,
        { ownerAuthority: this.ownerAuthority, bootstrapRecovery: this.bootstrapProducer },
      );
      this.workers = new WorkerStaffing(this.db, this.clock, this.audit, {
        runs: this.runs,
        tasks: this.tasks,
        bindings: this.bindings,
        sessions: this.sessions,
        providers: this.providers,
        readiness: { checkSession: (id) => this.doctor.sessionReadiness(id) },
      }, runtimeRoot);
      this.flows = new FlowSource({ db: this.db });
      this.workSettings = new ProjectSettings({ db: this.db });
      this.work = new WorkLedger({
        db: this.db,
        clock: this.clock,
        audit: this.audit,
        flows: this.flows,
        holder: (roleKey) => {
          const holder = currentHolder(this.db, roleKey);
          return holder === null ? null : { model: holder.model, effort: holder.effort };
        },
      });
      this.stepDelivery = new StepDelivery({ db: this.db, clock: this.clock, outbox: this.outbox, ledger: this.work, flows: this.flows });
      // After a write the owner's notice and a problem's message it made go out at once, not at the next tick.
      const afterWrite = {
        deliverOpenSteps: () => {
          const pass = this.stepDelivery.deliverOpenSteps();
          try {
            this.stall.tellProblems();
          } catch {
            // The next tick tells it.
          }
          void this.ownerNotices.run().catch(() => undefined);
          return pass;
        },
      };
      this.prReader = new PrReader({
        db: this.db,
        clock: this.clock,
        audit: this.audit,
        ledger: this.work,
        flows: this.flows,
        settings: (repositoryId) => this.workSettings.forRepository(repositoryId),
        delivery: afterWrite,
        github: config.ghProgram === undefined ? null : new GhGitHub(execGh(config.ghProgram)),
        tips: config.ghProgram === undefined ? null : ghTipReader(execGh(config.ghProgram)),
      });
      const stateDir = dirname(config.databasePath);
      this.engineSettings = new EngineSettings({ stateDir });
      this.workRuns = new WorkRuns({ stateDir, db: this.db, clock: this.clock, outbox: this.outbox, ledger: this.work });
      this.stall = new StallWatch({
        db: this.db, clock: this.clock, outbox: this.outbox, ledger: this.work, delivery: this.stepDelivery, runs: this.workRuns,
        settings: () => this.engineSettings.current(),
        activity: (roleKey) => roleActivity(this.db, roleKey),
        gone: (roleKey) => roleProcessGone(this.db, roleKey),
      });
      this.ownerNotices = new OwnerNotices({ db: this.db, clock: this.clock, ledger: this.work, program: () => this.engineSettings.current().hermes });
      this.webhook = new WebhookServer({ stateDir, readNow: (repository) => this.prReader.readNow(repository) });
      this.board = new BoardSource({
        db: this.db, clock: this.clock, flows: this.flows, activity: (projectId) => ctoActivity(this.db, projectId), stuck: () => this.stall.stuck(),
      });
      this.workService = new WorkService({
        db: this.db, audit: this.audit, ledger: this.work, delivery: afterWrite, reader: this.prReader, runs: this.workRuns, board: this.board,
      });
      this.boardRunner = new BoardRunner({
        db: this.db, clock: this.clock, source: this.board, takeNext: () => this.work.takeNext(), deliver: () => this.stepDelivery.deliverOpenSteps(),
        buzz: config.boardBuzz === undefined ? null : { exec: execBuzz(config.boardBuzz.program), home: config.boardBuzz.home },
        tell: tellCtoByOutbox(this.db, this.outbox, this.clock),
      });
      this.issueCloser = new IssueCloser({ ledger: this.work, gh: config.ghProgram === undefined ? null : execGh(config.ghProgram) });
      this.loadService = new LoadService({ db: this.db, clock: this.clock, ledger: this.work, delivery: this.stepDelivery });
      this.workEffects = createEngineEffects({
        db: this.db, ledger: this.work, settings: (repositoryId) => this.workSettings.forRepository(repositoryId), stateDir,
        ghProgram: config.ghProgram, hermesProgram: () => this.engineSettings.current().hermes, reviewer: config.reviewModule, outbox: this.outbox,
        afterSettle: (steps) => {
          afterWrite.deliverOpenSteps();
          this.prReader.stepsOpened(steps);
        },
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /**
   * #1414 — per repository, the branch the run's current frozen candidate merges, resolved as finalization
   * does (`ApprovedRunFinalizer.reconfirmAndPlan`): the run's recorded work branch, else the one its checkout
   * stands on. Nothing without a current candidate, and no repository the candidate does not hold.
   */
  private candidateBranches(runId: string, probe: WorkspaceProbe): ReadonlyMap<string, readonly string[]> {
    const branches = new Map<string, readonly string[]>();
    const current = this.runs.currentCandidate(runId);
    const snapshot = current
      ? this.artifacts.latestForSnapshot<CandidateSnapshot>(runId, ArtifactKind.CANDIDATE_SNAPSHOT, current)
      : null;
    if (!snapshot || snapshot.superseded) return branches;
    for (const participant of this.runs.repositoriesOf(runId)) {
      if (!snapshot.content.repositories.some((entry) => entry.identity === participant.identity)) continue;
      const branch = participant.workBranch ?? probe.currentBranch(participant.checkoutPath);
      if (branch) branches.set(participant.identity, [branch]);
    }
    return branches;
  }

  private defaultAdapters(): RegisteredAdapter[] {
    const credentialDenyPaths = this.credentials.sensitivePaths();
    const managedWriteBroker = new GuardedInvocationWriteBroker(this.guard);
    // Spread after the defaults so an override wins for the keys it names and only those. The
    // base is this deployment's configuration, which is what makes the caller unable to lose an
    // option it never mentioned.
    const overrides = this.config.adapterOptions ?? {};
    // Both Claude adapters run the same binary against the same keychain login (the usage probe
    // ignores `providerCredentialDir`), so they share one usage read rather than one per role. An
    // override's own `usageCollector` still wins through the spread below.
    const sharedClaudeUsage = overrides.claude?.usageCollector ?? new SharedUsageRead(this.clock, new ClaudeUsageCollector({
      clock: this.clock,
      binary: resolveExecutable(overrides.claude?.binary ?? process.env["ACP_CLAUDE_BINARY"] ?? "claude"),
    }));
    // Each adapter's `binary` is the absolute path the launcher resolved for that provider at
    // install time (#785). The daemon's PATH is a fixed set of directories that a provider CLI
    // need not be installed in, and `resolveExecutable` has nowhere else to look, so this
    // environment value is the only channel by which such a CLI is reachable. Read before the
    // spread, so a configured override still wins, and left `undefined` when the variable is
    // unset — which the adapter already reads as "search PATH", the behaviour without a pin.
    return [
      // Claude is built twice, and the difference is the credential scope (#512).
      //
      // `ACP_CLAUDE_REVIEWER_CONFIG_DIR` is the blind reviewer's, and it exists so a review runs
      // under an identity that cannot read `~/.claude` — the producer's transcript store. One
      // instance carrying it served every role, so the probe asking whether the *CTO* session was
      // alive authenticated as the reviewer: measured, the CLI exits 1 with `duration_api_ms: 0`,
      // no API call at all, and the dispatch reading that refused with `SESSION_NOT_READY` —
      // naming the session for a failure about identity.
      //
      // The CTO instance carries **no** `providerCredentialDir`. That is not a fallback and not an
      // absent setting: this deployment authenticates providers through OAuth subscription
      // accounts, never an API key, and that identity lives in the keychain `HOME` reaches. Naming
      // a directory here would be choosing some other identity for the CTO, which is the fault
      // being removed. An override may still name one, for a deployment that has a CTO-scoped
      // directory; the default is the ambient OAuth identity because that is the only one there is.
      {
        adapter: new ClaudeCliAdapter({
          clock: this.clock,
          capacityFile: join(this.config.capacityDir, "claude.json"),
          environmentAllowlist: [],
          denyReadPaths: [this.config.databasePath, this.config.secretsDir, this.config.capacityDir, ...credentialDenyPaths],
          managedWriteBroker,
          reviewerEgress: this.config.reviewerEgress,
          binary: process.env["ACP_CLAUDE_BINARY"],
          usageCollector: sharedClaudeUsage,
                ...overrides.claude,
        }),
        roles: CTO_ROLES,
      },
      {
        adapter: new ClaudeCliAdapter({
          clock: this.clock,
          capacityFile: join(this.config.capacityDir, "claude.json"),
          environmentAllowlist: [],
          denyReadPaths: [this.config.databasePath, this.config.secretsDir, this.config.capacityDir, ...credentialDenyPaths],
          managedWriteBroker,
          providerCredentialDir: process.env["ACP_CLAUDE_REVIEWER_CONFIG_DIR"],
          reviewerEgress: this.config.reviewerEgress,
          binary: process.env["ACP_CLAUDE_BINARY"],
          usageCollector: sharedClaudeUsage,
                ...overrides.claude,
        }),
        roles: REVIEWER_ROLES,
      },
      { adapter: new CodexCliAdapter({
        clock: this.clock,
        capacityFile: join(this.config.capacityDir, "gpt.json"),
        environmentAllowlist: [],
        denyReadPaths: [this.config.databasePath, this.config.secretsDir, this.config.capacityDir, ...credentialDenyPaths],
        managedWriteBroker,
        // Optional private override. Unset, the packet reviewer reuses this user's own
        // authenticated Codex home (`packetReviewerScope`), so no review needs a login.
        reviewerCodexHome: process.env["ACP_REVIEWER_CODEX_HOME"],
        reviewerEgress: this.config.reviewerEgress,
        binary: process.env["ACP_CODEX_BINARY"],
              ...overrides.gpt,
      }) },
    ];
  }

  /**
   * The flow engine's tick (FLOW_ENGINE_PRD §9, §12): the `work run`s read, late items noted, quiet steps asked, the webhook
   * listening as the settings say, and the owner's notices sent.
   */
  async workTick(): Promise<void> {
    const settings = this.engineSettings.current();
    this.workRuns.scan();
    this.work.recordLate();
    this.stall.pass();
    await this.webhook.apply(settings.webhook);
    await this.ownerNotices.run();
  }

  close(): void {
    this.db.close();
  }
}
