import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { createOperatorClient, dispatch } from "../../src/cli/agentctl.ts";
import { createBootstrapGitHubWritePort } from "../../src/bootstrap/bootstrap-write-guard.ts";
import { acpError } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import type { ProjectManifest } from "../../src/contracts/manifest.ts";
import { Daemon, OPERATOR_METHOD, ProjectBindRepositoryRefusal, type AuthenticatedOperatorPeer } from "../../src/daemon/daemon.ts";
import { startOperatorSocket } from "../../src/daemon/agentcpd.ts";
import { Role, RunKind, SessionLifecycle, roleKeyFor } from "../../src/domain/types.ts";
import type { GitHubClient } from "../../src/github/github-kernel.ts";
import { canonical } from "../../src/guard/workspace-probe.ts";
import { CanonicalSessionRegistry } from "../../src/registry/canonical-session-registry.ts";
import { ContractChangeRefusal, firstActivationEligibility, firstActivationPlanForSubmission } from "../../src/registry/contract-change-plan.ts";
import { firstActivationFactsOf } from "../../src/registry/manifest-activation-grants.ts";
import { retireProject } from "../../src/registry/project-retirement.ts";
import { REPOSITORY_NODE_ID_RECORDED } from "../../src/registry/repository-rename.ts";
import { createRun, firstManifest, firstPlan, revisionsFor, unitTestsWorkflow } from "../helpers/first-activation.ts";
import { cleanupTempDirs, gitSync, makeRepo, tempDir, writeFiles } from "../helpers/fixtures.ts";
import { TEST_MCP_TOKEN, TEST_OPERATOR_TOKEN, TEST_OWNER, bindCeo, makeHarness, registerFixtureProject, type Harness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);
afterEach(() => vi.restoreAllMocks());

/**
 * `agentctl project bind-repository <projectId> <checkoutPath>` — a project registered with
 * `--no-repository` gets its primary repository afterwards, so its CONTRACT_CHANGE first activation can
 * pass E4 (the manifest's (role, remote) set is the project's REGISTERED one). Bound only when the
 * checkout's origin is `github:<owner>/<name>` and the checkout's own `.agent-control-plane/project.json`
 * at HEAD names the requested project and that remote for role primary.
 *
 * GitHub is a fake replaying `GET repos/<owner>/<name>` through the production port; git runs on local
 * repositories in temp directories; the daemon's state is a temp directory.
 */

const PROJECT = "bind-me";
const IDENTITY = "github:acme/bind-me";
const ORIGIN = "https://github.com/acme/bind-me.git";
const PEER: AuthenticatedOperatorPeer = { channel: "cli", peerId: "cli:fixture-operator", actor: "fixture-operator", incarnation: "incarnation-1" };

/** GitHub answering `GET repos/<fullName>` for each repository it knows, with its node id. */
class FakeGitHub implements GitHubClient {
  readonly calls: string[] = [];
  constructor(private readonly nodeIds: Record<string, string>) {}
  async request<T>(method: string, path: string): Promise<T> {
    this.calls.push(`${method} ${path}`);
    const fullName = path.startsWith("repos/") ? path.slice("repos/".length) : null;
    const nodeId = method === "GET" && fullName !== null ? this.nodeIds[fullName] : undefined;
    if (nodeId === undefined) throw acpError(ReasonCode.NOT_FOUND, `gh api ${method} ${path} failed: HTTP 404`, { status: 404, method, path });
    return { node_id: nodeId, full_name: fullName, name: fullName!.split("/")[1], private: true, default_branch: "dev" } as T;
  }
}

/** The manifest a repository commits for `projectId`, naming `remote` as its primary. */
const manifestFor = (projectId: string, remote: string): ProjectManifest =>
  firstManifest(projectId, [unitTestsWorkflow], { repositories: [{ role: "primary", remote, manifestRoot: "." }] });

/** A checkout whose origin is `origin` and whose HEAD commits `manifest` at .agent-control-plane/project.json (none when null). */
const checkout = (origin: string | null, manifest: unknown): string => {
  const repo = makeRepo({
    "README.md": "# fixture\n",
    ...(manifest === null ? {} : { ".agent-control-plane/project.json": typeof manifest === "string" ? manifest : `${JSON.stringify(manifest, null, 2)}\n` }),
  });
  if (origin !== null) gitSync(repo, ["remote", "add", "origin", origin]);
  return repo;
};

interface World {
  h: Harness;
  github: FakeGitHub;
  daemon: Daemon;
  bind(projectId: string, checkoutPath: string): Promise<Awaited<ReturnType<Daemon["handleOperatorRequest"]>>>;
  registerBare(projectId: string): Promise<void>;
}

const worlds: World[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.daemon.stop();
});

/** A started daemon with `PROJECT` registered the operator's way, `--no-repository`. */
const world = async (): Promise<World> => {
  const github = new FakeGitHub({ "acme/bind-me": "R_kgDOBindMe01", "acme/second": "R_kgDOSecond01" });
  const h = makeHarness({
    repoFactory: { workRoot: tempDir("rf-bind-"), githubPort: createBootstrapGitHubWritePort(github, async () => ({ exitCode: 0, stdout: "", stderr: "" })) },
  });
  h.cp.credentials.install({ token: "test-token", creatorIdentity: "acme-bot" });
  bindCeo(h);
  const daemon = new Daemon(h.cp, { stateDir: tempDir("acp-bind-daemon-") });
  const started = await daemon.start();
  if (!started.allowed) throw new Error(`${started.reasonCode}: ${started.message}`);
  const w: World = {
    h, github, daemon,
    bind: (projectId, checkoutPath) => daemon.handleOperatorRequest({
      requestId: randomUUID(), method: OPERATOR_METHOD.PROJECT_BIND_REPOSITORY, params: { projectId, checkoutPath },
    }, PEER),
    registerBare: async (projectId) => {
      const registered = await daemon.handleOperatorRequest({
        requestId: randomUUID(), method: OPERATOR_METHOD.PROJECT_REGISTER, params: { name: projectId, projectId, withoutRepository: true },
      }, PEER);
      if (!registered.allowed) throw new Error(`${registered.reasonCode}: ${registered.message}`);
    },
  };
  worlds.push(w);
  await w.registerBare(PROJECT);
  return w;
};

/** Every row a bind writes or must leave alone: repositories, projects and the audit rows registration writes. */
const registrationState = (h: Harness): string => JSON.stringify({
  repositories: h.cp.db.all(`SELECT * FROM repositories ORDER BY repository_id`),
  projects: h.cp.db.all(`SELECT * FROM projects ORDER BY project_id`),
  audit: h.cp.db.all(
    `SELECT event_id, kind, project_id, evidence_json FROM audit_events
      WHERE kind IN ('REPOSITORY_REGISTERED', ?, 'PROJECT_REGISTERED') ORDER BY event_id`,
    [REPOSITORY_NODE_ID_RECORDED],
  ),
});

/** The project's PRIMARY_CTO binding, its conversation and runtime, its Buzz room membership and its entitlement. */
const ctoAndRoomRows = (h: Harness, projectId: string): string => {
  const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId });
  return JSON.stringify({
    assignments: h.cp.db.all(`SELECT * FROM assignments WHERE project_id = ? ORDER BY assignment_id`, [projectId]),
    actors: h.cp.db.all(`SELECT * FROM conversational_actors WHERE actor_id IN (SELECT actor_id FROM assignments WHERE project_id = ?) ORDER BY actor_id`, [projectId]),
    targets: h.cp.db.all(`SELECT * FROM actor_target_bindings WHERE target_actor_id IN (SELECT actor_id FROM assignments WHERE project_id = ?) ORDER BY target_binding_id`, [projectId]),
    sessions: h.cp.db.all(`SELECT * FROM sessions WHERE session_id IN (SELECT session_id FROM assignments WHERE project_id = ?) ORDER BY session_id`, [projectId]),
    rooms: h.cp.db.all(`SELECT * FROM role_room_memberships WHERE role_key = ? ORDER BY conversation`, [roleKey]),
    entitlements: h.cp.db.all(`SELECT * FROM canonical_session_entitlements WHERE project_id = ? ORDER BY session_uuid`, [projectId]),
  });
};

/** A PRIMARY_CTO bound for `projectId`, in a Buzz room, entitled as a canonical conversation. */
const bindCto = (h: Harness, projectId: string): void => {
  const session = h.cp.sessions.create({ provider: "scripted", model: "scripted-cto" });
  h.cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "the project's CTO");
  const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId });
  const bound = h.cp.bindings.bind({ roleKey, role: Role.PRIMARY_CTO, sessionId: session.sessionId, projectId });
  if (!bound.allowed) throw new Error(bound.message);
  const room = randomUUID();
  h.cp.db.run(`INSERT INTO role_room_memberships (role_key, conversation, joined_at, session_id) VALUES (?, ?, ?, ?)`, [
    roleKey, room, h.cp.clock.nowIso(), session.sessionId,
  ]);
  new CanonicalSessionRegistry(h.cp.db).grant({ sessionUuid: randomUUID(), projectId, buzzActorId: "e".repeat(64), buzzAddress: room }, null);
};

const repositoryIdOf = (decision: unknown): string => (decision as { value: { repository: { repositoryId: string } } }).value.repository.repositoryId;

const refusalOf = (decision: { allowed: boolean; evidence?: Record<string, unknown> }): unknown =>
  decision.allowed ? "ALLOWED" : decision.evidence?.["refusal"];

describe("project.bindRepository: a --no-repository project gets its primary repository", () => {
  it("binds the checkout whose GitHub origin and committed manifest name the project, records its node id, and its first activation then passes E4 with the CTO, room and entitlement untouched", async () => {
    const w = await world();
    const m1 = manifestFor(PROJECT, IDENTITY);
    const repo = checkout(ORIGIN, m1);
    bindCto(w.h, PROJECT);

    // Before the bind the defect: the project's first activation cannot pass E4.
    const run = await createRun(w.h, PROJECT, RunKind.CONTRACT_CHANGE, { dispatch: false });
    const before = firstActivationEligibility(run, m1, firstActivationFactsOf(w.h.cp.db, run)!);
    expect(before).toMatchObject({ allowed: false, evidence: { refusal: ContractChangeRefusal.FIRST_ACTIVATION_REPOSITORIES_MISMATCH } });

    const ctoBefore = ctoAndRoomRows(w.h, PROJECT);
    const bound = await w.bind(PROJECT, repo);
    expect(bound, JSON.stringify(bound)).toMatchObject({
      allowed: true,
      value: {
        project: { projectId: PROJECT, activeManifestDigest: null },
        repository: { identity: IDENTITY, checkoutPath: canonical(repo), projectId: PROJECT, repositoryRole: "primary", registration: "REGISTERED" },
        repositoryNodeId: "R_kgDOBindMe01",
      },
    });
    expect(ctoAndRoomRows(w.h, PROJECT)).toBe(ctoBefore);
    expect(w.github.calls).toEqual(["GET repos/acme/bind-me"]);
    expect(w.h.cp.audit.byKind(REPOSITORY_NODE_ID_RECORDED).map((entry) => entry.evidence)).toEqual([
      { repositoryId: repositoryIdOf(bound), identity: IDENTITY, repositoryNodeId: "R_kgDOBindMe01" },
    ]);

    // E4, through the eligibility function and the whole first-activation PLAN, on facts read now.
    const facts = firstActivationFactsOf(w.h.cp.db, run)!;
    expect(facts.registeredRepositories).toEqual([{ role: "primary", identity: IDENTITY }]);
    expect(firstActivationEligibility(run, m1, facts), JSON.stringify(facts)).toMatchObject({ allowed: true });
    expect(firstActivationPlanForSubmission(run, firstPlan(m1, revisionsFor(m1, "1".repeat(40))), facts)).toMatchObject({ allowed: true });
    expect(ctoAndRoomRows(w.h, PROJECT)).toBe(ctoBefore);
  });

  it("a retry with the same repository succeeds and writes nothing: no second row, no second audit, no second GitHub read", async () => {
    const w = await world();
    const repo = checkout(ORIGIN, manifestFor(PROJECT, IDENTITY));
    const first = await w.bind(PROJECT, repo);
    expect(first.allowed, JSON.stringify(first)).toBe(true);
    const after = registrationState(w.h);
    const calls = w.github.calls.length;

    const again = await w.bind(PROJECT, repo);
    expect(again, JSON.stringify(again)).toMatchObject({
      allowed: true,
      value: { repository: { identity: IDENTITY, repositoryId: repositoryIdOf(first) }, alreadyBound: true },
    });
    expect(registrationState(w.h)).toBe(after);
    expect(w.github.calls).toHaveLength(calls);
    expect(w.h.cp.repositories.byProject(PROJECT)).toHaveLength(1);
  });

  it("refuses, changing nothing, a checkout whose manifest or origin does not name the project's repository", async () => {
    const w = await world();
    const cases: Array<[string, string, string]> = [
      ["another projectId in the manifest", checkout(ORIGIN, manifestFor("someone-else", IDENTITY)), ProjectBindRepositoryRefusal.MANIFEST_PROJECT_MISMATCH],
      ["another remote for primary in the manifest", checkout(ORIGIN, manifestFor(PROJECT, "github:acme/elsewhere")), ProjectBindRepositoryRefusal.MANIFEST_REMOTE_MISMATCH],
      ["an origin other than the manifest's remote", checkout("git@github.com:acme/elsewhere.git", manifestFor(PROJECT, IDENTITY)), ProjectBindRepositoryRefusal.MANIFEST_REMOTE_MISMATCH],
      ["no manifest at HEAD", checkout(ORIGIN, null), ProjectBindRepositoryRefusal.MANIFEST_MISSING],
      ["a manifest that is not JSON", checkout(ORIGIN, "{ not json"), ProjectBindRepositoryRefusal.MANIFEST_UNREADABLE],
      ["an origin that is not GitHub", checkout("https://gitlab.com/acme/bind-me.git", manifestFor(PROJECT, IDENTITY)), ProjectBindRepositoryRefusal.CHECKOUT_NOT_GITHUB],
      ["no origin", checkout(null, manifestFor(PROJECT, IDENTITY)), ProjectBindRepositoryRefusal.CHECKOUT_NOT_GITHUB],
      ["a path that is not a work tree", tempDir("acp-bind-not-a-repo-"), ProjectBindRepositoryRefusal.CHECKOUT_UNREADABLE],
    ];
    const state = registrationState(w.h);
    for (const [label, path, refusal] of cases) {
      const refused = await w.bind(PROJECT, path);
      expect(refusalOf(refused), `${label}: ${JSON.stringify(refused)}`).toBe(refusal);
      expect(registrationState(w.h), label).toBe(state);
    }
    // A manifest committed in the work tree but not at HEAD is not the repository's.
    const uncommitted = checkout(ORIGIN, null);
    writeFiles(uncommitted, { ".agent-control-plane/project.json": JSON.stringify(manifestFor(PROJECT, IDENTITY)) });
    expect(refusalOf(await w.bind(PROJECT, uncommitted))).toBe(ProjectBindRepositoryRefusal.MANIFEST_MISSING);
    expect(registrationState(w.h)).toBe(state);
    expect(w.github.calls).toEqual([]);
  });

  it("refuses a second, different repository once one is bound, and the first stays as it was", async () => {
    const w = await world();
    const first = await w.bind(PROJECT, checkout(ORIGIN, manifestFor(PROJECT, IDENTITY)));
    expect(first.allowed, JSON.stringify(first)).toBe(true);
    const state = registrationState(w.h);
    const second = checkout("https://github.com/acme/second.git", manifestFor(PROJECT, "github:acme/second"));
    const refused = await w.bind(PROJECT, second);
    expect(refused).toMatchObject({ allowed: false, reasonCode: ReasonCode.CONFLICT, evidence: { refusal: ProjectBindRepositoryRefusal.PROJECT_HAS_REPOSITORY } });
    // The same repository at another checkout path is not the binding either.
    const clone = checkout(ORIGIN, manifestFor(PROJECT, IDENTITY));
    expect(refusalOf(await w.bind(PROJECT, clone))).toBe(ProjectBindRepositoryRefusal.PROJECT_HAS_REPOSITORY);
    expect(registrationState(w.h)).toBe(state);
  });

  it("two concurrent binds of different repositories: exactly one row, and the other is refused with no change", async () => {
    const w = await world();
    const ours = checkout(ORIGIN, manifestFor(PROJECT, IDENTITY));
    const theirs = checkout("https://github.com/acme/second.git", manifestFor(PROJECT, "github:acme/second"));
    const results = await Promise.all([w.bind(PROJECT, ours), w.bind(PROJECT, theirs)]);
    const winners = results.filter((result) => result.allowed);
    const losers = results.filter((result) => !result.allowed);
    expect(winners, JSON.stringify(results)).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]).toMatchObject({ allowed: false, reasonCode: ReasonCode.CONFLICT, evidence: { refusal: ProjectBindRepositoryRefusal.PROJECT_HAS_REPOSITORY } });
    const rows = w.h.cp.db.all<{ repository_id: string }>(`SELECT repository_id FROM repositories WHERE project_id = ?`, [PROJECT]);
    expect(rows).toEqual([{ repository_id: repositoryIdOf(winners[0]) }]);
    // The loser wrote nothing: one REPOSITORY_REGISTERED row, the winner's.
    expect(w.h.cp.db.get(`SELECT COUNT(*) AS n FROM audit_events WHERE kind = 'REPOSITORY_REGISTERED' AND project_id = ?`, [PROJECT])).toEqual({ n: 1 });
  });

  it("refuses a project that has a manifest, a bootstrap application, another registration record, is retired or does not exist", async () => {
    const w = await world();
    const state = () => registrationState(w.h);

    // Registered with a manifest (and its repository), the way a fixture or bootstrap registers one.
    await registerFixtureProject(w.h, "has-manifest");
    let before = state();
    expect(refusalOf(await w.bind("has-manifest", checkout("https://github.com/acme/has-manifest.git", manifestFor("has-manifest", "github:acme/has-manifest")))))
      .toBe(ProjectBindRepositoryRefusal.PROJECT_HAS_MANIFEST);
    expect(state()).toBe(before);

    // A bootstrap application names it.
    await w.registerBare("has-bootstrap");
    const other = await createRun(w.h, "has-bootstrap", RunKind.STANDARD_WORK, { dispatch: false });
    w.h.cp.db.run(
      `INSERT INTO bootstrap_applications (run_id, project_id, repository_identity, bootstrap_operation_id, plan_digest, manifest_digest,
         planned_outputs_digest, candidate_snapshot_digest, review_digest, approval_digest, phase, attempts, reserved_at)
       VALUES (?, ?, 'github:acme/bootstrapped', 'op', 'p', 'm', 'o', 'c', 'r', 'a', 'RESERVED', 0, 't')`,
      [other.runId, "has-bootstrap"],
    );
    before = state();
    expect(refusalOf(await w.bind("has-bootstrap", checkout("https://github.com/acme/has-bootstrap.git", manifestFor("has-bootstrap", "github:acme/has-bootstrap")))))
      .toBe(ProjectBindRepositoryRefusal.PROJECT_HAS_BOOTSTRAP_APPLICATION);
    expect(state()).toBe(before);

    // E3's facts: not exactly one PROJECT_REGISTERED row with a null manifest.
    await w.registerBare("registered-twice");
    w.h.cp.audit.record({ kind: "PROJECT_REGISTERED", projectId: "registered-twice", evidence: { name: "registered-twice", activeManifestDigest: null } });
    before = state();
    expect(refusalOf(await w.bind("registered-twice", checkout("https://github.com/acme/registered-twice.git", manifestFor("registered-twice", "github:acme/registered-twice")))))
      .toBe(ProjectBindRepositoryRefusal.PROJECT_NOT_OPERATOR_REGISTERED);
    expect(state()).toBe(before);

    await w.registerBare("retired");
    const retired = await retireProject(w.h.cp, "retired", "test retirement");
    expect(retired.allowed, JSON.stringify(retired)).toBe(true);
    before = state();
    expect(refusalOf(await w.bind("retired", checkout("https://github.com/acme/retired.git", manifestFor("retired", "github:acme/retired")))))
      .toBe(ProjectBindRepositoryRefusal.PROJECT_RETIRED);
    expect(state()).toBe(before);

    before = state();
    expect(refusalOf(await w.bind("never-registered", checkout("https://github.com/acme/never-registered.git", manifestFor("never-registered", "github:acme/never-registered")))))
      .toBe(ProjectBindRepositoryRefusal.PROJECT_NOT_FOUND);
    expect(state()).toBe(before);
    expect(w.github.calls).toEqual([]);
  });

  it("is `agentctl project bind-repository <projectId> <checkoutPath>` over the authenticated socket, and a mutation: the same command again answers the same", async () => {
    const w = await world();
    const repo = checkout(ORIGIN, manifestFor(PROJECT, IDENTITY));
    const stateDir = tempDir("acp-bind-socket-");
    const listener = await startOperatorSocket(w.daemon, stateDir, { token: TEST_OPERATOR_TOKEN, peerId: `cli:${TEST_OWNER.actor}`, actor: TEST_OWNER.actor }, { mcpToken: TEST_MCP_TOKEN });
    const printed: unknown[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { printed.push(JSON.parse(String(chunk))); return true; });
    try {
      expect(await dispatch(createOperatorClient({ socketPath: listener.socketPath }), "project", ["bind-repository", PROJECT, repo], false)).toBe(1);
      expect(printed.pop()).toMatchObject({ allowed: false, reasonCode: ReasonCode.OPERATOR_UNAUTHENTICATED });
      expect(w.h.cp.repositories.byProject(PROJECT)).toEqual([]);

      const client = createOperatorClient({ socketPath: listener.socketPath, token: TEST_OPERATOR_TOKEN });
      expect(await dispatch(client, "project", ["bind-repository", PROJECT, repo], false)).toBe(0);
      const bound = printed.pop();
      expect(bound).toMatchObject({ project: { projectId: PROJECT }, repository: { identity: IDENTITY }, repositoryNodeId: "R_kgDOBindMe01" });
      const state = registrationState(w.h);
      expect(await dispatch(client, "project", ["bind-repository", PROJECT, repo], false)).toBe(0);
      expect(printed.pop()).toEqual(bound);
      expect(registrationState(w.h)).toBe(state);
      await expect(dispatch(client, "project", ["bind-repository", PROJECT], false)).rejects.toThrow(/missing required argument: checkoutPath/);
    } finally {
      vi.restoreAllMocks();
      await listener.close();
    }
  });
});
