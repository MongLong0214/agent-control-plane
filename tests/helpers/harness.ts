import { passingCommitLore, settlingCommitLore } from "./commitlore-attempt.ts";
import { WorkerTurnEvent } from "../../src/run/worker-turn.ts";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { type Clock, ManualClock } from "../../src/core/clock.ts";
import { ControlPlane, type ControlPlaneConfig } from "../../src/app/control-plane.ts";
import { PROJECT_MANIFEST_SCHEMA_ID, manifestDigest, type ProjectManifest } from "../../src/contracts/manifest.ts";
import { ExecutionMode, Role, RunKind, RunState, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import { Daemon, type AuthenticatedOperatorPeer } from "../../src/daemon/daemon.ts";
import { startOperatorSocket } from "../../src/daemon/agentcpd.ts";
import type { ScriptedAdapter } from "../../src/runtime/scripted-adapter.ts";
import { REVIEWER_PROVIDER_ENDPOINTS } from "../../src/runtime/provider.ts";
import { BuzzAdapter, InMemoryBuzzTransport, type BuzzTransport } from "../../src/buzz/buzz-adapter.ts";
import { TestProductionAdapter } from "./production-adapter.ts";
import { HeadlessRuntimeDouble, inProcessLaunchChannel } from "./headless-runtime.ts";
import type { GitHubClient, GitHubKernelOptions } from "../../src/github/github-kernel.ts";
import type { OwnerIdentity } from "../../src/ceo/owner-authority.ts";
import type { BaselineHarnessInput } from "../../src/export/baseline-contract.ts";
import type { TaskContract } from "../../src/run/run-engine.ts";
import type { RunRow } from "../../src/domain/types.ts";
import { IngressGuard, ownerApprovalPayload } from "../../src/ingress/ingress-guard.ts";
import { digestOf } from "../../src/core/digest.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import type { HermesReceiptPortOptions } from "../../src/runtime/hermes-receipt-port.ts";
import { createCtoMcpPort } from "../../src/mcp/cto-server.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHermesMcpPort, createHermesServer } from "../../src/mcp/hermes-server.ts";
import { type Decision, allow } from "../../src/core/errors.ts";
import type { CeoDecision } from "../../src/domain/types.ts";
import { commitAll, gitSync, makeRepo, tempDir, writeFiles } from "./fixtures.ts";

/** The single allowlisted owner identity of the fixture deployment. */
export const TEST_OWNER = { channel: "cli", actor: "test-owner" } as const;
export const TEST_OPERATOR_TOKEN = "operator-token";
export const TEST_MCP_TOKEN = "mcp-token";

export interface Harness {
  cp: ControlPlane;
  clock: ManualClock;
  scripted: ScriptedAdapter;
  repoPath: string;
  root: string;
  buzz: InMemoryBuzzTransport;
  /** The adapter the control plane is wired to, whichever transport it holds. */
  buzzAdapter: BuzzAdapter;
}

/**
 * A control plane wired to the deterministic adapter, a real git repository and a real
 * verification command. Only the model runtime is scripted — the database, the sandbox,
 * git and every gate are the production implementations.
 */
export const makeHarness = (
  options: {
    githubClient?: GitHubClient;
    githubKernelOptions?: GitHubKernelOptions;
    /** A caller-owned checkout, used only by live acceptance captures. */
    repoPath?: string;
    /** Owner-provisioned App credential paths for a live acceptance capture. */
    githubAppEnvFile?: string;
    githubAppPrivateKeyPath?: string;
    ownerIdentities?: readonly OwnerIdentity[];
    /** Uses the production Hermes receipt adapter with a test-owned executor seam. */
    hermesReceipt?: HermesReceiptPortOptions;
    allowTestEvidenceWriters?: boolean;
    /**
     * Replaces the in-memory route. Live acceptance captures pass the real CLI transport so
     * "connected" means a channel on the relay rather than an entry in an array.
     */
    buzzTransport?: BuzzTransport;
    /**
     * Live acceptance captures pass the system clock. A capture writes to a real remote,
     * and evidence stamped from a deterministic clock disagrees with the timestamps that
     * remote records — see the P1-01 finding on the P0-14 gate canary.
     */
    clock?: ManualClock;
    /** The integrity pragma the database open runs; `quick_check` is the daemon start's (`ControlPlaneConfig`). */
    databaseIntegrityCheck?: ControlPlaneConfig["databaseIntegrityCheck"];
    /**
     * Opens an existing fixture root instead of minting a new one.
     *
     * A restart is the only reason to want this: the second process has to reach the *same*
     * database file the first one wrote, and a fresh `tempDir` is a different deployment that
     * cannot lose anything the first one had.
     */
    root?: string;
    /** Issue #246 — the Repo Factory work root and GitHub double the composed runner uses. */
    repoFactory?: ControlPlaneConfig["repoFactory"];
    residentProvisioner?: ControlPlaneConfig["residentProvisioner"];
    /** The blind reviewer's preference and fallbacks; the scripted reviewer alone when omitted. */
    reviewer?: ControlPlaneConfig["reviewer"];
    /** The daemon's per-project reviewer file, as read at start; none when omitted. */
    reviewerPreferencesFile?: ControlPlaneConfig["reviewerPreferencesFile"];
    /**
     * #1268 — false for a witness that seeds each worker receipt itself (see `a-governed-freeze-holds-only-commits-
     * commitlore-saw`): `finishExecution` then writes none.
     */
    commitloreReceipts?: boolean;
    /** #1456 — the CommitLore the control plane is composed with; `settlingCommitLore()` when omitted. */
    commitlore?: ControlPlaneConfig["commitlore"];
  } = {},
): Harness => {
  const root = options.root ?? tempDir("acp-harness-");
  const clock = options.clock ?? new ManualClock("2026-08-12T00:00:00.000Z");
  const scripted = new TestProductionAdapter(clock);

  const repoPath = options.repoPath ?? makeRepo({
    "README.md": "# fixture project\n",
    "src/app.js": "module.exports = () => 1;\n",
    // The verification command is a real process the sandbox actually executes.
    "verify.js": `const app = require('./src/app.js');
if (app() !== 2) { console.error('expected app() === 2'); process.exit(1); }
console.log('verification ok');`,
  });

  const cp = new ControlPlane({
    databasePath: join(root, "state.sqlite"),
    worktreeRoot: join(root, "worktrees"),
    capacityDir: join(root, "capacity"),
    secretsDir: join(root, "secrets"),
    clock,
    adapters: [scripted],
    allowNonProductionAdapters: true,
    // Test-only adapters do no I/O, but their deterministic egress evidence still has to
    // be checked against a policy the same way a real provider record is.
    reviewerEgress: {
      profilePath: join(root, "test-reviewer.sb"),
      proxyPath: join(root, "test-allowlist-proxy.py"),
      runtimeDir: join(root, "test-egress-runs"),
      providerEndpoints: {
        ...REVIEWER_PROVIDER_ENDPOINTS,
        scripted: ["scripted.provider.test"],
      },
    },
    // §21 — the fixture deployment has exactly one owner identity.
    ownerIdentities: options.ownerIdentities ?? [TEST_OWNER],
    ...(options.hermesReceipt ? { hermesReceipt: options.hermesReceipt } : {}),
    // A fixture writes evidence directly in a few places; the daemon never unlocks this.
    allowTestEvidenceWriters: options.allowTestEvidenceWriters ?? true,
    ctoPreference: { provider: "scripted", model: "scripted-cto", effort: null },
    reviewer: options.reviewer ?? {
      preferred: { provider: "scripted", model: "scripted-reviewer", effort: "xhigh" },
      fallbacks: [],
    },
    commitlore: options.commitlore ?? settlingCommitLore(),
    ...(options.githubClient ? { githubClient: options.githubClient } : {}),
    ...(options.databaseIntegrityCheck ? { databaseIntegrityCheck: options.databaseIntegrityCheck } : {}),
    ...(options.githubKernelOptions ? { githubKernelOptions: options.githubKernelOptions } : {}),
    ...(options.githubAppEnvFile ? { githubAppEnvFile: options.githubAppEnvFile } : {}),
    ...(options.githubAppPrivateKeyPath ? { githubAppPrivateKeyPath: options.githubAppPrivateKeyPath } : {}),
    // #1268 — a new project requires CommitLore; without a port of the test's own, a passing double.
    ...(options.repoFactory ? { repoFactory: { commitlore: passingCommitLore(), ...options.repoFactory } } : {}),
    ...(options.residentProvisioner ? {residentProvisioner:options.residentProvisioner} : {}),
    ...(options.reviewerPreferencesFile ? { reviewerPreferencesFile: options.reviewerPreferencesFile } : {}),
  });

  // A route for the roles the control plane binds. The daemon wires the real CLI
  // transport; the fixture wires an in-memory one so "connected" means something.
  const buzz = new InMemoryBuzzTransport();
  const adapter = new BuzzAdapter(
    cp.db, cp.clock, cp.audit, cp.sessions, cp.bindings, cp.outbox, options.buzzTransport ?? buzz, cp.hostProjectProvisioner,
  );
  cp.cto.attach({
    buzz: {
      connect: (sessionId, purpose) => adapter.connect(sessionId, purpose),
      disconnect: (sessionId) => adapter.disconnect(sessionId),
    },
  });
  cp.continuity.attach({
    buzz: { connect: (sessionId, purpose) => adapter.connect(sessionId, purpose) },
  });

  // #1268 — every run's contract requires CommitLore, so a candidate holds only commits a worker receipt accounts for,
  // and its merge commits get CommitLore's check. A fixture that commits with plain git stands in for a CommitLore-settled
  // turn: finishing an execution SUCCEEDED at a commit writes the receipt such a turn writes, which carries no record.
  if (options.commitloreReceipts !== false) {
    const finishExecution = cp.tasks.finishExecution.bind(cp.tasks);
    Object.defineProperty(cp.tasks, "finishExecution", {
      configurable: true,
      writable: true,
      value: (...args: Parameters<typeof finishExecution>) => {
        const finished = finishExecution(...args);
        const head = /^sha256:([0-9a-f]{40,64})$/.exec(args[1].resultDigest ?? "")?.[1];
        // A result digest that names a commit of the repository the execution ran in; a witness that seeds its own receipt, under
        // a digest of its own, is not given a second.
        const checkout = finished.allowed
          ? cp.db.get<{ checkout_path: string }>(
              `SELECT r.checkout_path FROM task_executions e JOIN repositories r ON r.repository_id = e.repository_id WHERE e.execution_id = ?`,
              [finished.value.executionId],
            )?.checkout_path ?? repoPath
          : repoPath;
        const names = head !== undefined && (() => { try { return execFileSync("git", ["cat-file", "-t", head], { cwd: checkout, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 }).trim() === "commit"; } catch { return false; } })();
        const receipted = finished.allowed && cp.audit.byKind(WorkerTurnEvent.SUCCEEDED).some((row) => row.evidence["executionId"] === finished.value.executionId);
        if (finished.allowed && args[1].status === "SUCCEEDED" && head !== undefined && names && !receipted) {
          cp.audit.record({
            kind: WorkerTurnEvent.SUCCEEDED,
            runId: finished.value.runId,
            sessionId: finished.value.workerSessionId,
            evidence: {
              executionId: finished.value.executionId,
              resultDigest: args[1].resultDigest,
              taskId: finished.value.taskId,
              commitHead: head,
              commitlore: { outcome: "empty", recordIds: [], nonce: null },
            },
          });
        }
        return finished;
      },
    });
  }

  if (options.commitloreReceipts !== false) {
    // A fixture that commits again after its worker's turn, with plain git, stands in for a worker's further turn: the
    // freeze names the first commit no receipt accounts for, and the fixture's worker turn that made it is recorded.
    const freeze = cp.pipeline.freeze.bind(cp.pipeline);
    Object.defineProperty(cp.pipeline, "freeze", {
      configurable: true,
      writable: true,
      value: async (...args: Parameters<typeof freeze>): ReturnType<typeof freeze> => {
        for (let turns = 0; ; turns += 1) {
          const frozen = await freeze(...args);
          const named = frozen.allowed ? null : (frozen.evidence as { commit?: unknown; refusal?: unknown; repositoryIdentity?: unknown });
          if (
            frozen.allowed ||
            frozen.reasonCode !== ReasonCode.CANDIDATE_FOREIGN_COMMIT ||
            (named?.refusal !== "NOT_A_RUN_WORKER_COMMIT" && named?.refusal !== "MERGE_NOT_CHECKED") ||
            typeof named.commit !== "string" ||
            typeof named.repositoryIdentity !== "string" ||
            turns >= 8
          ) {
            return frozen;
          }
          const [runId] = args;
          const run = cp.runs.get(runId);
          const repository = cp.db.get<{ repository_id: string }>(`SELECT repository_id FROM repositories WHERE identity = ?`, [named.repositoryIdentity]);
          const submitted = cp.tasks.submit(runId, [{ key: `fixture-turn-${turns}-${named.commit.slice(0, 8)}`, title: "a further fixture worker turn", category: "implementation" }]);
          if (run === null || run === undefined || repository === undefined) return frozen;
          if (!submitted.allowed) {
            // The run takes no more tasks (its review is done): the fixture's further turn is one more attempt of a task that
            // has one, a copy of its last SUCCEEDED execution that names this commit.
            const last = cp.db.get<Record<string, unknown>>(
              `SELECT * FROM task_executions WHERE run_id = ? AND status = 'SUCCEEDED' AND repository_id = ? ORDER BY started_at DESC, attempt DESC LIMIT 1`,
              [runId, repository.repository_id],
            );
            if (last === undefined) return frozen;
            const attempt = cp.db.get<{ next: number }>(`SELECT MAX(attempt) + 1 AS next FROM task_executions WHERE task_id = ?`, [last["task_id"]])!.next;
            const executionId = `${String(last["execution_id"]).replace(/#\d+$/, "")}#${attempt}`;
            const resultDigest = `sha256:${named.commit}`;
            const copy: Record<string, unknown> = { ...last, execution_id: executionId, attempt, result_digest: resultDigest };
            const columns = Object.keys(copy);
            cp.db.run(`INSERT INTO task_executions (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, columns.map((column) => copy[column]));
            cp.audit.record({
              kind: WorkerTurnEvent.SUCCEEDED,
              runId,
              sessionId: String(last["worker_session_id"]),
              evidence: {
                executionId, resultDigest, taskId: last["task_id"], commitHead: named.commit,
                commitlore: { outcome: "empty", recordIds: [], nonce: null },
              },
            });
            continue;
          }
          const task = submitted.value[0]!;
          const execution = cp.tasks.startExecution({
            runId,
            taskId: task.taskId,
            ownerBindingGeneration: run.ownerBindingGeneration!,
            workerSessionId: bindWorkerForTask(cp, task.taskId),
            provider: "scripted",
            model: "scripted-worker",
            repositoryId: repository.repository_id,
          });
          if (!execution.allowed) return frozen;
          cp.tasks.finishExecution(execution.value.executionId, { status: "SUCCEEDED", resultDigest: `sha256:${named.commit}` });
        }
      },
    });
  }

  return { cp, clock, scripted, repoPath, root, buzz, buzzAdapter: adapter };
};

export const fixtureManifest = (
  projectId: string,
  overrides: Partial<ProjectManifest> = {},
): ProjectManifest => ({
  schema: PROJECT_MANIFEST_SCHEMA_ID,
  projectId,
  repositories: [{ role: "primary", remote: "github:acme/fixture", manifestRoot: "." }],
  branchProfile: {
    longLived: ["main", "dev"],
    defaultBranch: "dev",
    updateStrategy: "rebase_before_review",
    mergeStrategy: "merge_commit",
    releaseTagPolicy: "semver",
    releaseBranchCleanup: "keep",
  },
  verificationProfiles: { simple: ["verify"], standard: ["verify"], guarded: ["verify"] },
  verificationCommands: [
    {
      id: "verify",
      argv: ["node", "verify.js"],
      repositoryRole: "primary",
      cwd: ".",
      timeoutSeconds: 120,
      envAllowlist: ["CI"],
      network: "deny",
      networkAllowlist: [],
      required: true,
      evidenceMode: "LOCAL_COMMAND",
      maxOutputBytes: 1_048_576,
      maxMemoryMb: 2048,
    },
  ],
  postMergeCommands: [],
  ciWorkflows: [],
  commitlore: { mode: "preferred" },
  ...overrides,
});

/** Register a real project and repository the way an owner would, with no Repo Factory. */
export const registerFixtureProject = async (
  harness: Harness,
  projectId = "fixture-project",
  manifestOverrides: Partial<ProjectManifest> = {},
  options: { identity?: string } = {},
): Promise<{ projectId: string; repositoryId: string; identity: string }> => {
  const manifest = fixtureManifest(projectId, manifestOverrides);
  const project = harness.cp.projects.register({
    projectId,
    name: "fixture",
    manifest,
    authorization: harness.cp.manifestAuthorizationForTests(manifest),
  });
  if (!project.allowed) throw new Error(`project registration failed: ${project.message}`);

  const repository = await harness.cp.repositories.register({
    checkoutPath: harness.repoPath,
    projectId,
    repositoryRole: "primary",
    activeManifestDigest: project.value.activeManifestDigest,
    identity: options.identity ?? "github:acme/fixture",
  });
  if (!repository.allowed) throw new Error(`repository registration failed: ${repository.message}`);

  return {
    projectId,
    repositoryId: repository.value.repositoryId,
    identity: repository.value.identity,
  };
};

/** Bind a CEO session so production-ready notifications have somewhere to land. */
export const bindCeo = (harness: Harness): string => {
  const session = harness.cp.sessions.create({ provider: "scripted", model: "scripted-ceo" });
  harness.cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "test");
  const bound = harness.cp.bindings.bind({
    roleKey: roleKeyFor(Role.CEO),
    role: Role.CEO,
    sessionId: session.sessionId,
  });
  if (!bound.allowed) throw new Error(`CEO binding failed: ${bound.message}`);
  return session.sessionId;
};

export interface StartedOperator {
  harness: Harness;
  daemon: Daemon;
  socketPath: string;
  peer: AuthenticatedOperatorPeer;
  close(): Promise<void>;
}

/** Starts the same authenticated in-process operator surface used by socket integration tests. */
export const makeStartedOperator = async (options: {
  operatorToken?: string;
  operatorActor?: string;
} = {}): Promise<StartedOperator> => {
  const harness = makeHarness();
  harness.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
  bindCeo(harness);
  const stateDir = tempDir("acp-operator-daemon-");
  const daemon = new Daemon(harness.cp, { stateDir });
  const started = await daemon.start();
  if (!started.allowed) throw new Error(`${started.reasonCode}: ${started.message}`);
  // A started operator is a settled one: the start's deferred checks (their DOCTOR_REPORT among them) have run.
  await daemon.startupChecksSettled();
  const operatorToken = options.operatorToken ?? TEST_OPERATOR_TOKEN;
  const operatorActor = options.operatorActor ?? TEST_OWNER.actor;
  const peer: AuthenticatedOperatorPeer = {
    channel: "cli",
    peerId: `cli:${operatorActor}`,
    actor: operatorActor,
    // This value is only used for direct daemon calls; the listener supplies its live value.
    incarnation: "test-live-incarnation",
  };
  const listener = await startOperatorSocket(
    daemon,
    stateDir,
    { token: operatorToken, peerId: peer.peerId, actor: peer.actor },
    { mcpToken: TEST_MCP_TOKEN },
  );
  return {
    harness,
    daemon,
    socketPath: listener.socketPath,
    peer,
    close: async () => {
      await listener.close();
      await daemon.stop();
    },
  };
};

const BOOTSTRAP_CTO_DOUBLES = new WeakMap<ControlPlane, HeadlessRuntimeDouble>();

/**
 * Issue #246 — the Claude double a run's BOOTSTRAP_CTO is staffed on, registered for that role and,
 * since C4, for the PRIMARY_CTO its activation provisions driven on the same runtime: both are fixed
 * to Claude (Opus), so a fixture supplies a Claude adapter rather than pointing staffing at the
 * scripted one. An interactive PRIMARY_CTO keeps the CTO preference. Registered once per control plane.
 *
 * C1b: a bootstrap CTO runs on the headless runtime, whose readiness is an authenticated
 * attestation. A fixture with no sockets gets the in-process form of that runtime's two transports
 * — a take-once launch channel and the attestation registry the `session_attest` tool calls — so
 * the spawn still has to deliver the credential and the double still has to present it.
 */
export const bootstrapCtoProvider = (cp: ControlPlane, clock: Clock): HeadlessRuntimeDouble => {
  const existing = BOOTSTRAP_CTO_DOUBLES.get(cp);
  if (existing) return existing;
  const launch = inProcessLaunchChannel();
  const claude = new HeadlessRuntimeDouble(clock, "claude").useInProcess({
    launch,
  });
  cp.providers.registerForRole(claude, Role.BOOTSTRAP_CTO);
  cp.providers.registerForRole(claude, Role.PRIMARY_CTO);
  cp.sessionRuntime.attach({
    delivery: launch,
    route: { launchSocketPath: "in-process:launch", mcpSocketPath: "in-process:cto" },
  });
  BOOTSTRAP_CTO_DOUBLES.set(cp, claude);
  return claude;
};

/**
 * A project-less PROJECT_BOOTSTRAP run dispatched the way production dispatches it: dispatch
 * staffs and pins its BOOTSTRAP_CTO. Replaces the deleted test-only `bindBootstrapCto`.
 */
export const dispatchBootstrapRun = async (cp: ControlPlane, clock: Clock, runId: string): Promise<RunRow> => {
  bootstrapCtoProvider(cp, clock);
  const dispatched = await cp.runs.dispatch(runId);
  if (!dispatched.allowed) throw new Error(`bootstrap dispatch refused: ${dispatched.reasonCode}: ${dispatched.message}`);
  return dispatched.value;
};

/**
 * Issue #246 slice C3 reopened the bootstrap CONFIRM through the Repo Factory runner's full path, and
 * the gate completes a bootstrap only on the WRITTEN application record that path writes. A fixture
 * that activates a bootstrap without the runner (`BootstrapActivation.activate` directly) has no such
 * record, so its CONFIRM is refused `BOOTSTRAP_APPLICATION_NOT_AVAILABLE`; one that needs the run
 * COMPLETED does what that CONFIRM's transaction does — `finalizeBootstrapActivationConfirm`, then
 * COMPLETED under the bootstrap-activation authority — in one transaction, and names itself.
 */
export const completeBootstrapRunUntilC3 = (
  cp: ControlPlane,
  input: { runId: string; candidateSnapshotDigest: string; ceoSessionId: string },
) => {
  // Such a fixture has no runner, so no anchored approval and no attempt ledger: the finalizer's
  // completion chain (#246 C3, review 1076-R1-02) is stood in for, by name and for this call only.
  const production = cp.bootstrap.attachCompletionChain({
    verifyCompletionChain: () => ({ allowed: true, reasonCode: ReasonCode.OK, evidence: {}, value: undefined }),
  });
  try {
    return cp.db.txDecision(() => {
      const finalized = cp.bootstrap.finalizeBootstrapActivationConfirm({ ...input, confirmedAt: cp.clock.nowIso() });
      if (!finalized.allowed) return finalized;
      return cp.runs.transition(
        input.runId,
        RunState.COMPLETED,
        "CEO CONFIRM (fixture, until C3)",
        { candidateSnapshotDigest: input.candidateSnapshotDigest },
        cp.completionAuthoritiesForTests().bootstrapActivation,
      );
    });
  } finally {
    cp.bootstrap.attachCompletionChain(production);
  }
};

/**
 * Fixtures model a real worker as its own READY session with the task-scoped binding that
 * execution admission persists. Reusing the CTO session here would hide CP-HI-04 gaps.
 */
export const bindWorkerForTask = (
  controlPlane: Pick<ControlPlane, "sessions" | "bindings">,
  taskId: string,
  /** The worker session's own provider and model, which a worker receipt is admitted under. */
  identity: { provider: string; model: string } = { provider: "scripted", model: "scripted-worker" },
): string => {
  const session = controlPlane.sessions.create(identity);
  const ready = controlPlane.sessions.transition(session.sessionId, SessionLifecycle.READY, "test worker");
  if (!ready.allowed) throw new Error(`worker session readiness failed: ${ready.message}`);
  const bound = controlPlane.bindings.bind({
    role: Role.WORKER,
    sessionId: session.sessionId,
    taskId,
  });
  if (!bound.allowed) throw new Error(`worker binding failed: ${bound.message}`);
  return session.sessionId;
};

export const bindWorker = (
  harness: Harness,
  taskId: string,
  identity?: { provider: string; model: string },
): string => bindWorkerForTask(harness.cp, taskId, identity);

/**
 * Work happens on a task branch cut from the base, exactly as the branch contract
 * requires — committing straight onto the base branch would make base and candidate the
 * same commit and produce an empty diff.
 */
export const startWorkBranch = (repoPath: string, branch: string = "task/T1-app"): string => {
  const current = gitSync(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (current !== branch) gitSync(repoPath, ["checkout", "-q", "-b", branch]);
  return branch;
};

/** The change that makes `verify.js` pass. */
export const applyPassingChange = (repoPath: string, branch?: string, message = "make app() return 2"): string => {
  startWorkBranch(repoPath, branch);
  writeFiles(repoPath, { "src/app.js": "module.exports = () => 2;\n" });
  return commitAll(repoPath, message);
};

/** A change that leaves `verify.js` failing. */
export const applyFailingChange = (repoPath: string, branch?: string): string => {
  startWorkBranch(repoPath, branch);
  writeFiles(repoPath, { "src/app.js": "module.exports = () => 3;\n" });
  return commitAll(repoPath, "make app() return 3");
};

export const reviewerPass = (coveredFiles: string[]): string =>
  JSON.stringify({
    verdict: "PASS",
    coveredFiles,
    omittedItems: [],
    findings: [],
  });

export const reviewerRevise = (coveredFiles: string[], summary: string): string =>
  JSON.stringify({
    verdict: "REVISE",
    coveredFiles,
    omittedItems: [],
    findings: [
      {
        category: "correctness",
        severity: "MAJOR",
        repository: "github:acme/fixture",
        path: "src/app.js",
        line: 1,
        summary,
        detail: summary,
        evidence: summary,
      },
    ],
  });

/**
 * Drives one real run to *evidence*: task graph, worker change, a frozen candidate,
 * deterministic verification and a fresh scripted blind review — stopping short of the
 * CEO packet so the run is still ACTIVE and can perform managed writes.
 *
 * The GitHub kernel scenarios need this because a gate payload is only publishable when
 * the evidence it names actually exists (§24.4), and a merge is a managed write that only
 * an active run may make.
 */
export const driveToReviewedCandidate = async (
  harness: Harness,
  options: {
    projectId?: string;
    workBranch?: string;
    /** Lets GitHub regressions exercise release/hotfix targets without bypassing the run path. */
    baseBranch?: string;
    /** Lets GitHub regressions exercise the real durable human-gate contract. */
    humanGate?: readonly string[];
    /** Extra candidate-relative paths the scripted blind reviewer must attest to. */
    reviewedPaths?: readonly string[];
    /** Findings the scripted blind reviewer returns with its PASS. */
    reviewerFindings?: ReadonlyArray<Record<string, unknown>>;
    /** Explicit GitHub identity for a disposable live repository. */
    repositoryIdentity?: string;
    /** A project whose repository was registered by the bootstrap activation path. */
    registeredProject?: { projectId: string; repositoryId: string; identity: string };
    manifestOverrides?: Partial<ProjectManifest>;
    /**
     * #1268 — a record the candidate's commit carries (its `Record-Id` and the trailers of its block), which its worker
     * receipt then names, for a witness of what a governed run does with the note that mirrors it.
     */
    commitRecord?: { id: string; trailers: string };
  } = {},
): Promise<{
  projectId: string;
  repositoryId: string;
  identity: string;
  runId: string;
  ownerSessionId: string;
  ownerBindingGeneration: number;
  candidateSnapshotDigest: string;
  verificationDigest: string;
  blindReviewDigest: string;
  contractDigest: string;
  candidateHead: string;
  baseHead: string;
  workBranch: string;
}> => {
  const workBranch = options.workBranch ?? "feature/F1-thing";
  const { projectId, repositoryId, identity } = options.registeredProject ?? await registerFixtureProject(
    harness,
    options.projectId ?? "fixture-project",
    options.manifestOverrides ?? {},
    ...(options.repositoryIdentity ? [{ identity: options.repositoryIdentity }] : []),
  );
  if (!harness.cp.bindings.active(roleKeyFor(Role.CEO))) bindCeo(harness);

  const contract: TaskContract = {
    goal: "make app() return 2",
    why: "downstream callers expect 2",
    scope: ["src/app.js"],
    nonGoals: [],
    acceptance: ["verify.js exits 0"],
    priority: "NORMAL",
    humanGate: [...(options.humanGate ?? [])],
    references: [],
  };

  const created = harness.cp.runs.create({
    projectId,
    executionMode: ExecutionMode.STANDARD,
    contract,
    repositories: [{ repositoryId, repositoryRole: "primary", baseBranch: options.baseBranch ?? "dev" }],
  });
  if (!created.allowed) throw new Error(created.message);
  const runId = created.value.runId;

  const dispatched = await harness.cp.runs.dispatch(runId);
  if (!dispatched.allowed) throw new Error(`${dispatched.reasonCode}: ${dispatched.message}`);
  const run = dispatched.value;

  const tasks = harness.cp.tasks.submit(runId, [
    { key: "impl", title: "change app()", category: "implementation" },
  ]);
  if (!tasks.allowed) throw new Error(tasks.message);
  const impl = harness.cp.tasks.ready(runId)[0]!;
  const workerSessionId = bindWorker(harness, impl.taskId);
  const execution = harness.cp.tasks.startExecution({
    runId,
    taskId: impl.taskId,
    ownerBindingGeneration: run.ownerBindingGeneration!,
    workerSessionId,
    provider: "scripted",
    model: "scripted-worker",
    repositoryId,
  });
  if (!execution.allowed) throw new Error(execution.message);

  const head = applyPassingChange(
    harness.repoPath,
    workBranch,
    options.commitRecord === undefined ? undefined : `make app() return 2\n\n${options.commitRecord.trailers}\nRecord-Id: ${options.commitRecord.id}`,
  );
  if (options.commitRecord !== undefined) {
    harness.cp.audit.record({
      kind: WorkerTurnEvent.SUCCEEDED,
      runId,
      sessionId: workerSessionId,
      evidence: {
        executionId: execution.value.executionId,
        resultDigest: `sha256:${head}`,
        taskId: impl.taskId,
        commitHead: head,
        commitlore: { outcome: "recorded", recordIds: [options.commitRecord.id], nonce: "capture-nonce" },
      },
    });
  }
  harness.cp.tasks.finishExecution(execution.value.executionId, {
    status: "SUCCEEDED",
    resultDigest: `sha256:${head}`,
  });
  // #1268 — the head's own turn is receipted by `finishExecution` unless the witness seeds its receipts itself
  // (`commitloreReceipts: false`), when the receipt a CommitLore-settled turn writes for this head is written here.
  if (!harness.cp.audit.byKind(WorkerTurnEvent.SUCCEEDED).some((row) => row.evidence["executionId"] === execution.value.executionId)) {
    harness.cp.audit.record({
      kind: WorkerTurnEvent.SUCCEEDED,
      runId,
      sessionId: workerSessionId,
      evidence: {
        executionId: execution.value.executionId,
        resultDigest: `sha256:${head}`,
        taskId: impl.taskId,
        commitHead: head,
        commitlore: { outcome: "empty", recordIds: [], nonce: null },
      },
    });
  }

  const frozen = await harness.cp.pipeline.freeze(runId);
  if (!frozen.allowed) throw new Error(`${frozen.reasonCode}: ${frozen.message}`);
  const snapshot = frozen.value;
  const manifest = harness.cp.projects.activeManifest(projectId)!.manifest;

  const verified = await harness.cp.verification.verify({
    runId,
    snapshot,
    commands: manifest.verificationCommands,
    contractDigest: snapshot.contractDigest,
  });
  if (!verified.allowed) throw new Error(`${verified.reasonCode}: ${verified.message}`);

  const reviewedFiles = (options.reviewedPaths ?? ["src/app.js"]).map((path) => `${identity}:${path}`);
  harness.scripted.script({
    match: /Candidate review/,
    text: options.reviewerFindings === undefined
      ? reviewerPass(reviewedFiles)
      : JSON.stringify({ verdict: "PASS", coveredFiles: reviewedFiles, omittedItems: [], findings: options.reviewerFindings }),
  });
  const reviewed = await harness.cp.review.controlPlaneInvoker()({
    runId,
    projectId,
    executionMode: run.executionMode,
    snapshot,
    contract,
    contractDigest: snapshot.contractDigest,
    verification: verified.value,
  });
  if (!reviewed.allowed) throw new Error(`${reviewed.reasonCode}: ${reviewed.message}`);

  const candidateSnapshotDigest = harness.cp.runs.currentCandidate(runId)!;
  const repository = snapshot.repositories.find((r) => r.identity === identity)!;
  const verification = harness.cp.artifacts.latestForSnapshot(
    runId,
    "VERIFICATION",
    candidateSnapshotDigest,
  )!;
  const review = harness.cp.artifacts.latestForSnapshot(
    runId,
    "BLIND_REVIEW",
    candidateSnapshotDigest,
  )!;

  return {
    projectId,
    repositoryId,
    identity,
    runId,
    ownerSessionId: run.ownerSessionId!,
    ownerBindingGeneration: run.ownerBindingGeneration!,
    candidateSnapshotDigest,
    verificationDigest: verification.digest,
    blindReviewDigest: review.digest,
    contractDigest: run.contractDigest,
    candidateHead: repository.candidateHead,
    baseHead: repository.baseHead,
    workBranch,
  };
};

/**
 * Move a real reviewed candidate through the same packet and CEO-confirmation path that
 * production uses before the daemon receives authority to perform GitHub finalization.
 *
 * Keeping this separate from `driveToReviewedCandidate` matters: source-work tests still
 * need a genuinely ACTIVE run, while GitHub-write tests must not quietly exercise the
 * superseded "ACTIVE may merge" contract.
 */
export const approveReviewedCandidateForFinalization = async (
  harness: Harness,
  driven: Awaited<ReturnType<typeof driveToReviewedCandidate>>,
  options: { bypassCeoConfirmation?: boolean } = {},
): Promise<void> => {
  await harness.cp.continuity.evaluate("test finalization packet");
  const packet = harness.cp.ceo.buildPacket({
    runId: driven.runId,
    candidateSnapshotDigest: driven.candidateSnapshotDigest,
    approval: {
      runId: driven.runId,
      candidateSnapshotDigest: driven.candidateSnapshotDigest,
      resultSummary: "candidate verified",
      recommendation: "merge",
      residualRisk: [],
      approvedBySessionId: driven.ownerSessionId,
      approvedByGeneration: driven.ownerBindingGeneration,
      approvedAt: harness.clock.nowIso(),
    },
  });
  if (!packet.allowed) throw new Error(`${packet.reasonCode}: ${packet.message}`);

  if (options.bypassCeoConfirmation) {
    // Low-level GitHub boundary fixtures need a CEO-approved state while the durable human
    // gate is deliberately unsatisfied. ProductionGate correctly refuses CONFIRM in that
    // situation; this state-only fixture keeps the test focused on the kernel's own re-check
    // without making the production path capable of bypassing that predicate.
    const staged = harness.cp.runs.transition(
      driven.runId,
      RunState.CEO_APPROVED,
      "synthetic finalization state for GitHub boundary fixture",
      { candidateSnapshotDigest: driven.candidateSnapshotDigest },
    );
    if (!staged.allowed) throw new Error(`${staged.reasonCode}: ${staged.message}`);
    return;
  }

  const ceo = harness.cp.bindings.active(roleKeyFor(Role.CEO));
  if (!ceo) throw new Error("fixture CEO binding missing");
  const confirmed = harness.cp.ceo.submitCeoDecision({
    runId: driven.runId,
    decision: "CONFIRM",
    candidateSnapshotDigest: driven.candidateSnapshotDigest,
    ceoSessionId: ceo.sessionId,
    rationale: "test finalization approval",
  });
  if (!confirmed.allowed) throw new Error(`${confirmed.reasonCode}: ${confirmed.message}`);
};

/**
 * Test-only adapter for low-level kernel cases. It models calls made by the daemon, rather
 * than making a CLI or source worker capable of possessing the opaque finalizer token.
 */
export const installDaemonFinalizerGitHubFixture = (harness: Harness): void => {
  const kernel = harness.cp.github;
  const authority = harness.cp.daemonFinalizationAuthorities().write;
  const daemonKernel = new Proxy(kernel, {
    get(target, property, receiver) {
      if (property === "prPrepare") {
        return (input: Parameters<typeof kernel.prPrepare>[0]) =>
          target.prPrepare({ ...input, daemonFinalizerAuthority: authority });
      }
      if (property === "gatePublish") {
        return (
          payload: Parameters<typeof kernel.gatePublish>[0],
          repositoryIdentity: Parameters<typeof kernel.gatePublish>[1],
        ) => target.gatePublish(payload, repositoryIdentity, authority);
      }
      if (property === "mergeExecute") {
        return (input: Parameters<typeof kernel.mergeExecute>[0]) =>
          target.mergeExecute({ ...input, daemonFinalizerAuthority: authority });
      }
      if (property === "postMergeVerify") {
        return (...input: Parameters<typeof kernel.postMergeVerify>) =>
          target.postMergeVerify(input[0], input[1], input[2], input[3], authority);
      }
      if (property === "releaseTag") {
        return (...input: Parameters<typeof kernel.releaseTag>) =>
          target.releaseTag(input[0], input[1], input[2], input[3], {
            ...input[4],
            daemonFinalizerAuthority: authority,
          });
      }
      if (property === "issueProject") {
        return (...input: Parameters<typeof kernel.issueProject>) =>
          target.issueProject(input[0], input[1], input[2], {
            ...input[3],
            daemonFinalizerAuthority: authority,
          });
      }
      return Reflect.get(target, property, receiver);
    },
  });
  Object.defineProperty(harness.cp, "github", {
    configurable: true,
    enumerable: true,
    value: daemonKernel,
    writable: false,
  });
};

/**
 * A manifest that asks strictly more than `active`: the CommitLore mode raised to `required`, or,
 * when it already is, one more post-merge command. A CONTRACT_CHANGE PLAN may not carry its base.
 */
export const stricterManifest = (active: ProjectManifest): ProjectManifest =>
  active.commitlore.mode !== "required"
    ? { ...active, commitlore: { mode: "required" } }
    : { ...active, postMergeCommands: [...active.postMergeCommands, `contract-change-${active.postMergeCommands.length}`] };

/**
 * #246 B2-a — a dispatched CONTRACT_CHANGE run's PLAN, carrying `manifest` (by default one stricter
 * than the run's pinned manifest), submitted through the CTO MCP port's own routing, and a scripted
 * blind-review PASS that covers the manifest. Returns the manifest carried.
 */
export const carryContractChange = (
  harness: Harness,
  runId: string,
  manifest?: ProjectManifest,
): ProjectManifest => {
  const run = harness.cp.runs.require(runId);
  const pinned = run.pinnedManifestDigest ? harness.cp.projects.manifest(run.pinnedManifestDigest) : null;
  if (!run.projectId || !pinned) throw new Error("a CONTRACT_CHANGE fixture needs a dispatched project run");
  const carried = manifest ?? stricterManifest(pinned);
  const submitted = createCtoMcpPort(harness.cp).submitPlan(runId, {
    summary: "change the project contract",
    projectManifestDigest: manifestDigest(carried),
    projectManifest: carried,
  });
  if (!submitted.allowed) throw new Error(`${submitted.reasonCode}: ${submitted.message}`);
  harness.scripted.script({
    match: /Contract change review/,
    text: reviewerPass([`${run.projectId}:#manifest/${manifestDigest(carried)}`]),
  });
  return carried;
};

/**
 * #246 B2-b — a CEO decision the way an MCP door submits it: a Hermes server over an in-memory
 * transport whose peer is `sessionId` (by default the session the call names, else the live CEO), the
 * call running under its own idempotency reservation. A CONTRACT_CHANGE CONFIRM issues a grant only
 * through such an entry; an in-process `submitCeoDecision` issues none.
 */
let hermesDecisionKeys = 0;
export const decideThroughHermes = async (
  harness: Harness,
  input: {
    runId: string;
    decision?: CeoDecision;
    candidateSnapshotDigest: string;
    ceoSessionId?: string;
    rationale?: string;
  },
  options: {
    /** The session the door authenticates; defaults to the one the call names. */
    peerSessionId?: string;
    idempotencyKey?: string;
    onCeoApproved?: (runId: string) => void | Promise<unknown>;
  } = {},
): Promise<Decision<{ state: RunState }>> => {
  const ceoSessionId = input.ceoSessionId ?? harness.cp.bindings.active(roleKeyFor(Role.CEO))!.sessionId;
  const peerSessionId = options.peerSessionId ?? ceoSessionId;
  const peer = {
    actor: peerSessionId,
    sessionId: peerSessionId,
    sessionIncarnation: harness.cp.sessions.require(peerSessionId).incarnation,
  };
  const server = createHermesServer(
    createHermesMcpPort(harness.cp, options.onCeoApproved ? { onCeoApproved: options.onCeoApproved } : {}),
    () => allow(ReasonCode.OK, peer),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-ceo-door", version: "1" });
  await client.connect(clientTransport);
  try {
    hermesDecisionKeys += 1;
    const result = await client.callTool({
      name: "ceo_decision_submit",
      arguments: {
        idempotencyKey: options.idempotencyKey ?? `test-ceo-decision-${hermesDecisionKeys}`,
        runId: input.runId,
        decision: input.decision ?? "CONFIRM",
        candidateSnapshotDigest: input.candidateSnapshotDigest,
        ceoSessionId,
        rationale: input.rationale ?? "test decision through the Hermes door",
      },
    });
    const body = result.structuredContent as {
      ok: boolean;
      reasonCode: ReasonCode;
      message?: string;
      evidence?: Record<string, unknown>;
      value?: { state: RunState };
    };
    return body.ok
      ? { allowed: true, reasonCode: body.reasonCode, evidence: body.evidence ?? {}, value: body.value! }
      : { allowed: false, reasonCode: body.reasonCode, evidence: body.evidence ?? {}, message: body.message ?? "" };
  } finally {
    await client.close();
  }
};

/**
 * Drives an empty participation set through the production candidate packet, CEO confirmation,
 * and lock-held daemon finalizer. The registry tests use this instead of manually advancing
 * the state machine with a completion capability. Since #246 B2-a the run's PLAN carries the
 * manifest it proposes (`options.manifest`, by default a stricter one) and its review covers it.
 */
export const finalizeNoRepositoryRun = async (
  harness: Harness,
  projectId: string,
  contract: TaskContract,
  /** Baseline exports only count a run whose harness identity attests production evidence. */
  options: { baselineHarness?: BaselineHarnessInput; manifest?: ProjectManifest } = {},
): Promise<{ runId: string; candidateSnapshotDigest: string }> => {
  bindCeo(harness);
  harness.cp.credentials.install({ token: "test-token", creatorIdentity: "acp-trusted-app" });
  const created = harness.cp.runs.create({
    projectId,
    kind: RunKind.CONTRACT_CHANGE,
    // These registry fixtures declare no human-gate item. Keep that contract honest while
    // exercising the real packet/CEO/daemon path; guarded runs still fail closed when they
    // omit their required owner item.
    executionMode: ExecutionMode.STANDARD,
    contract,
    ...(options.baselineHarness ? { baselineHarness: options.baselineHarness } : {}),
  });
  if (!created.allowed) throw new Error(created.message);
  const dispatched = await harness.cp.runs.dispatch(created.value.runId);
  if (!dispatched.allowed) throw new Error(dispatched.message);
  carryContractChange(harness, created.value.runId, options.manifest);
  await harness.cp.continuity.evaluate("empty run candidate packet");
  const submitted = await harness.cp.pipeline.submitResult({
    runId: created.value.runId,
    ownerSessionId: dispatched.value.ownerSessionId!,
    ownerBindingGeneration: dispatched.value.ownerBindingGeneration!,
    resultSummary: "no participating repositories",
    recommendation: "complete administrative contract change",
    residualRisk: [],
  });
  if (!submitted.allowed) throw new Error(`${submitted.reasonCode}: ${submitted.message}`);
  const candidateSnapshotDigest = harness.cp.runs.currentCandidate(created.value.runId);
  if (!candidateSnapshotDigest) throw new Error("empty run did not produce a candidate snapshot");
  await harness.cp.continuity.evaluate("empty run finalization");
  const ceo = harness.cp.bindings.active(roleKeyFor(Role.CEO));
  if (!ceo) throw new Error("fixture CEO binding missing");
  // #246 B2-b — through the Hermes door: a CONTRACT_CHANGE CONFIRM issues its grant only there.
  const confirmed = await decideThroughHermes(harness, {
    runId: created.value.runId,
    decision: "CONFIRM",
    candidateSnapshotDigest,
    ceoSessionId: ceo.sessionId,
    rationale: "nothing participates in this administrative finalization",
  });
  if (!confirmed.allowed) throw new Error(`${confirmed.reasonCode}: ${confirmed.message}`);

  const daemon = new Daemon(harness.cp, { stateDir: tempDir("acp-empty-finalization-") });
  const started = await daemon.start();
  if (!started.allowed) throw new Error(`${started.reasonCode}: ${started.message}`);
  // The start finalizes approved runs once its deferred checks have released the work.
  await daemon.startupChecksSettled();
  await daemon.stop();
  if (harness.cp.runs.require(created.value.runId).state !== "COMPLETED") {
    throw new Error("empty finalization did not complete through the daemon");
  }
  return { runId: created.value.runId, candidateSnapshotDigest };
};

/**
 * Mints the operation-bound owner proof that the production gate verifies (#102).
 *
 * An allowlisted *name* stopped being authority: the gate takes a receipt the ingress guard
 * admitted for this exact run, operation and parameters, so a caller that merely knows the
 * owner's identity cannot approve anything.
 */
export const ownerDecisionReceipt = (
  harness: Harness,
  runId: string,
  item: string,
  approved: boolean,
  note: string,
  actor: string = TEST_OWNER.actor,
  channel: "cli" | "telegram" | "buzz" | "mcp" = "cli",
) => {
  const guard = new IngressGuard(harness.cp.db, harness.cp.clock, harness.cp.audit, {
    [channel]: {
      allowedActors: [actor],
      ...(channel === "telegram" ? { allowedConversations: ["owner"] } : {}),
    },
  });
  const approval = {
    runId,
    candidateSnapshotDigest: harness.cp.runs.currentCandidate(runId),
    operation: "owner_decision_submit",
    parameters: { item, approved, note },
    idempotencyKey: `owner-decision:${digestOf({ runId, item, approved, note, actor })}`,
    approved,
  };
  const admitted = guard.admitOwnerApproval(
    { channel, actor, nonce: `owner-decision:${digestOf(approval)}`, payload: ownerApprovalPayload(approval) },
    approval,
  );
  if (!admitted.allowed) throw new Error(admitted.message);
  return admitted.value;
};

/**
 * Admits one message through the real ingress path, so a `TurnSource` a fixture builds names a
 * payload `claim()` can verify against `INGRESS_ADMITTED`'s own record — not one only the fixture
 * typed into `inbound_messages` by hand.
 *
 * `claim()` used to check only that a `(channel, nonce)` row existed, so a fixture's raw `INSERT`
 * and a fixture's independently-constructed `TurnSource.payload` were never the same claim a real
 * caller has to make — the fixture built exactly the counterexample the admission check exists to
 * refuse (a source whose payload nothing ties to what was admitted), and every positive test in
 * the file passed anyway because nothing compared the two. Going through `IngressGuard.admit`
 * closes that: the row and the `INGRESS_ADMITTED` audit event it writes are the one durable
 * record of what this nonce carries, and a fixture that later builds a `TurnSource` for the same
 * nonce has to supply that same payload or `claim()` refuses it, same as production.
 *
 * Idempotent by design, not by an `INSERT OR IGNORE`: a retry (`attempt > 1`) names the same
 * nonce, and re-admitting it is a no-op the same way a genuine replay is.
 */
export const admitInbound = (
  harness: Harness,
  input: {
    nonce: string;
    payload: unknown;
    channel?: "telegram" | "buzz" | "mcp" | "cli";
    actor?: string;
    conversation?: string;
  },
): void => {
  const channel = input.channel ?? "telegram";
  const already = harness.cp.db.get<{ 1: number }>(
    `SELECT 1 FROM inbound_messages WHERE channel = ? AND nonce = ?`,
    [channel, input.nonce],
  );
  if (already) return;
  const actor = input.actor ?? "owner";
  const conversation = input.conversation ?? "convo";
  const guard = new IngressGuard(harness.cp.db, harness.cp.clock, harness.cp.audit, {
    [channel]: { allowedActors: [actor], allowedConversations: [conversation] },
  });
  const admitted = guard.admit({ channel, actor, conversation, nonce: input.nonce, payload: input.payload });
  if (!admitted.allowed) {
    throw new Error(`fixture could not admit ${channel}:${input.nonce}: ${admitted.reasonCode}`);
  }
};
