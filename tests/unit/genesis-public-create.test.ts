import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { executablePlanOf } from "../../src/bootstrap/bootstrap-plan.ts";
import { createGitHubApiWritePort, type RepositoryByIdPort } from "../../src/bootstrap/github-write-port.ts";
import type { RepoFactoryPlanFixture } from "../../src/bootstrap/repo-factory-producer.ts";
import { ManualClock } from "../../src/core/clock.ts";
import { readProcessStartToken } from "../../src/core/process-argv.ts";
import { Role, RunKind, SessionLifecycle } from "../../src/domain/types.ts";
import { git } from "../../src/git/git.ts";
import type { GitHubClient } from "../../src/github/github-kernel.ts";
import type { HostProjectProvisioner } from "../../src/runtime/host-project-provisioner.ts";
import { reviewBootstrapPlan } from "../helpers/bootstrap-plan.ts";
import { InitializingGitHub } from "../helpers/bootstrap-runner.ts";
import type { FakeRepository } from "../helpers/fake-github-write-port.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { GenesisGitHub, genesisPlanFixture } from "../helpers/genesis-github.ts";
import { dispatchBootstrapRun, makeHarness } from "../helpers/harness.ts";
import { produceRepoFactoryResult } from "../helpers/repo-factory-produce.ts";

afterAll(cleanupTempDirs);

/**
 * A genesis repository is created public with GitHub's initialization, as the plan says, and with an empty
 * description: the create's marker stays in the local ledger, beside the node id and numeric id the create was
 * answered with. GitHub names the branch it initializes after the owner account's default-branch setting; when that
 * is not `main`, the repository this create made, at that branch's parentless root, has it renamed to `main` by its
 * id and read back by id. Anything else is drift: the run stops, and nothing is deleted.
 */
function genesis(configure: (port: GenesisGitHub) => void = () => {}) {
  const f = genesisPlanFixture();
  const root = tempDir("genesis-public-");
  const port = new GenesisGitHub(root);
  configure(port);
  const workDir = join(root, "work");
  const input = {
    plan: executablePlanOf(f.outputs, f.binding.planDigest),
    workDir,
    approvedFiles: f.outputs.files,
    github: {
      port,
      authority: {
        owner: "acme",
        visibility: "public" as const,
        approvedOperations: f.outputs.githubOperations.map(({ operationId, resourceIdentity, resourceType }) => ({ operationId, resourceIdentity, resourceType })),
      },
    },
  };
  return { port, input, workDir };
}

type Ledger = {
  receipts: Array<{ operationId: string; observed: Record<string, unknown> }>;
  pending: Array<{
    operationId: string;
    marker: string | null;
    respondedNodeId: string | null;
    respondedRepositoryId?: number;
    initialBranchRenameRequested?: { from: string; nodeId: string };
  }>;
};

const ledgerOf = (workDir: string): Ledger => {
  const dir = join(workDir, "github-ledger");
  const [file] = readdirSync(dir);
  return JSON.parse(readFileSync(join(dir, file!), "utf8")) as Ledger;
};

const createIntent = (workDir: string) => ledgerOf(workDir).pending.find((p) => p.operationId === "create-repository");

const rootOf = async (repo: FakeRepository, branch = "main"): Promise<string> =>
  (await git(repo.bare, ["rev-list", "--max-parents=0", `refs/heads/${branch}`])).stdout.trim();

const branchesOf = async (repo: FakeRepository): Promise<string[]> =>
  (await git(repo.bare, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])).stdout.trim().split("\n").filter(Boolean).sort();

/** Someone else's commit on `branch`, on top of its head; returns it. */
const commitOn = async (repo: FakeRepository, branch = "main"): Promise<string> => {
  const head = (await git(repo.bare, ["rev-parse", `refs/heads/${branch}`])).stdout.trim();
  const tree = (await git(repo.bare, ["rev-parse", `${head}^{tree}`])).stdout.trim();
  const child = (await git(repo.bare, ["-c", "user.name=Someone", "-c", "user.email=someone@local", "commit-tree", tree, "-p", head, "-m", "a commit"])).stdout.trim();
  await git(repo.bare, ["update-ref", `refs/heads/${branch}`, child, head]);
  return child;
};

/** acme/fixture re-pointed: the repository this operation created is renamed away, and another takes the name. */
const repoint = async (port: GenesisGitHub): Promise<{ ours: FakeRepository; other: FakeRepository }> => {
  const ours = port.repository("acme", "fixture")!;
  port.remove("acme", "fixture");
  ours.name = "fixture-moved";
  const other = await port.seedForeign("acme", "fixture", "public", "another repository");
  return { ours, other };
};

const protects = (port: GenesisGitHub): string[] => port.trace.filter((entry) => entry.startsWith("protect:"));

describe("genesis creates its repository public, with an empty description and the marker only in the ledger", () => {
  it("the create is public and auto-initialized with no description; the ledger keeps the marker beside both ids", async () => {
    const { port, input, workDir } = genesis((p) => { p.fault = "create-repository-readback"; });
    const first = await produceRepoFactoryResult(input);
    expect(first.allowed, "the read of the initialized head fails once").toBe(false);
    const repo = port.repository("acme", "fixture")!;
    expect(port.trace.filter((entry) => entry.startsWith("create:"))).toEqual(["create:public"]);
    expect(repo.visibility).toBe("public");
    expect(repo.description).toBe("");
    const intent = createIntent(workDir)!;
    expect(intent.marker).toMatch(/^repo-factory:/);
    expect(intent).toMatchObject({ respondedNodeId: repo.nodeId, respondedRepositoryId: port.numericId(repo) });
    const second = await produceRepoFactoryResult(input);
    expect(second.allowed, second.allowed ? "" : second.message + JSON.stringify(second.evidence)).toBe(true);
    expect(port.creates).toBe(1);
    expect(repo.description).toBe("");
    // Nothing public carries the create's marker: the description is empty and the genesis PR names its own.
    expect(JSON.stringify(port.pull)).not.toContain(intent.marker!);
    expect(port.marker).not.toContain(intent.marker!);
  });
});

describe("genesis: GitHub initializes a branch other than main (X-brain's review BLOCKER)", () => {
  it("the initialized branch is renamed to main by the repository's id, read back by id, and genesis completes", async () => {
    const { port, input, workDir } = genesis((p) => { p.autoInitBranch = "master"; });
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed, decision.allowed ? "" : decision.message + JSON.stringify(decision.evidence)).toBe(true);
    const repo = port.repository("acme", "fixture")!;
    const node = repo.nodeId;
    const root = await rootOf(repo);
    expect(port.renamed).toEqual([{ nodeId: node, from: "master", to: "main" }]);
    expect(port.renames).toBe(1);
    const protectAt = port.trace.indexOf("protect:main");
    expect(port.trace.slice(0, protectAt + 1)).toEqual([
      "repository:absent",
      "create:public",
      `repository:${node}:public`, // the create's own reread
      `repository:${node}:public`, // the initialized readback: default master
      `id-branch:master:${root}`, // by id: master's head, then fetched as read and proven parentless
      `rename:${node}:master->main`,
      `id-read:${node}:main`, // by id: the default is main
      `id-branch:main:${root}`, // and main is the same root
      `branch:main:${root}`,
      `repository:${node}:public`, // protect-main's confirmation of the same node
      "protect:main",
    ]);
    expect(await branchesOf(repo)).not.toContain("master");
    expect(port.merges).toBe(1);
    const receipt = ledgerOf(workDir).receipts.find((r) => r.operationId === "create-repository")!;
    expect(receipt.observed).toEqual({ nodeId: node, fullName: "acme/fixture", visibility: "public", defaultBranch: "main", initializedHead: root });
  });

  it.each([
    ["master", "a commit on top of GitHub's root"],
    ["main", "a commit on top of GitHub's root"],
  ] as const)("an initialized %s with %s is drift: the run stops, nothing is renamed, and the repository is kept", async (branch, _case) => {
    const { port, input } = genesis((p) => { p.autoInitBranch = branch; p.autoInitParent = true; });
    for (const drive of [1, 2]) {
      const decision = await produceRepoFactoryResult(input);
      expect(decision.allowed, `drive ${drive}`).toBe(false);
      if (decision.allowed) return;
      expect(decision.evidence["refusal"], `drive ${drive}`).toBe("INITIALIZED_HEAD_HAS_PARENT");
      expect(port.renames).toBe(0);
      expect(port.repository("acme", "fixture")).toBeDefined();
      expect(port.creates).toBe(1);
    }
    expect(protects(port)).toEqual([]);
  });

  it("main moved to a child commit between its read and its fetch: refused, never reset back to the old root", async () => {
    let moved: string | null = null;
    const { port, input } = genesis((p) => {
      const fetch = p.fetchBranch.bind(p);
      p.fetchBranch = async (at, branch, checkout) => {
        if (branch === "main" && moved === null) moved = await commitOn(p.repository("acme", "fixture")!);
        await fetch(at, branch, checkout);
      };
    });
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.evidence["refusal"]).toBe("RESUMED_RESOURCE_DRIFTED");
    expect(decision.evidence["readHead"]).toBe(await rootOf(port.repository("acme", "fixture")!));
    expect(decision.evidence["fetchedHead"]).toBe(moved);
    expect(protects(port)).toEqual([]);
  });

  it("landed, answer lost: the readback by id shows main, it is not sent again, and genesis completes", async () => {
    const { port, input } = genesis((p) => { p.autoInitBranch = "master"; p.renameFault = "response"; });
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed, decision.allowed ? "" : decision.message + JSON.stringify(decision.evidence)).toBe(true);
    expect(port.renameFault, "the injected failure fired").toBeNull();
    expect(port.renames).toBe(1);
    expect(port.merges).toBe(1);
  });

  it("landed, answer and readback lost: the next drive finds main the default and sends no second rename", async () => {
    const { port, input, workDir } = genesis((p) => { p.autoInitBranch = "master"; p.renameFault = "response-and-readback"; });
    expect((await produceRepoFactoryResult(input)).allowed).toBe(false);
    expect(createIntent(workDir)?.initialBranchRenameRequested).toMatchObject({ from: "master", nodeId: port.repository("acme", "fixture")!.nodeId });
    const second = await produceRepoFactoryResult(input);
    expect(second.allowed, second.allowed ? "" : second.message + JSON.stringify(second.evidence)).toBe(true);
    expect(port.renames).toBe(1);
    expect(port.creates).toBe(1);
  });

  it("unknown (master still the default by id): stops in doubt, recorded, and no drive renames again", async () => {
    const { port, input, workDir } = genesis((p) => { p.autoInitBranch = "master"; p.renameFault = "request"; });
    for (const drive of [1, 2]) {
      const decision = await produceRepoFactoryResult(input);
      expect(decision.allowed, `drive ${drive}`).toBe(false);
      if (decision.allowed) return;
      expect(decision.evidence["refusal"], `drive ${drive}`).toBe("INITIAL_BRANCH_RENAME_UNCONFIRMED");
      expect(decision.evidence["indeterminate"]).toBe(true);
      expect(port.renames, `drive ${drive}`).toBe(1);
    }
    expect(createIntent(workDir)?.initialBranchRenameRequested).toMatchObject({ from: "master" });
    expect(port.repository("acme", "fixture")!.defaultBranch).toBe("master");
    expect(protects(port)).toEqual([]);
  });

  it("the default branch moved to another branch at the moment of the rename: drift, the run stops, and nothing is deleted", async () => {
    const { port, input } = genesis((p) => {
      p.autoInitBranch = "master";
      p.beforeIdWrite = async () => {
        const repo = p.created[0]!;
        await git(repo.bare, ["branch", "other", "master"]);
        repo.defaultBranch = "other";
      };
    });
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.evidence["refusal"]).toBe("RESUMED_RESOURCE_DRIFTED");
    expect(decision.evidence["observedDefaultBranch"]).toBe("other");
    expect(port.repository("acme", "fixture")).toBeDefined();
    expect(protects(port)).toEqual([]);
  });
});

describe("genesis: the name reused after the create is resolved by the ledger's ids", () => {
  it("the next drive reads the created repository by its ids, reports it, and writes nothing", async () => {
    const { port, input } = genesis((p) => { p.fault = "create-repository-readback"; });
    expect((await produceRepoFactoryResult(input)).allowed).toBe(false);
    const { ours, other } = await repoint(port);
    const writes = port.writes.length;
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.evidence["refusal"]).toBe("WRONG_TARGET");
    expect(decision.evidence["observedNodeId"]).toBe(other.nodeId);
    expect(decision.evidence["recordedRepository"]).toEqual({
      nodeId: ours.nodeId, id: port.numericId(ours), fullName: "acme/fixture-moved", visibility: "public", description: "", defaultBranch: "main",
    });
    expect(port.trace).toContain(`id-read:${ours.nodeId}:main`);
    expect(port.writes.length).toBe(writes);
  });
});

describe("the production port addresses a repository by its numeric id", () => {
  it("reads and renames at repositories/{numericId} only, never repos/{owner}/{name}", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const head = "a".repeat(40);
    const client: GitHubClient = {
      async request<T>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T> {
        calls.push(body === undefined ? { method, path } : { method, path, body });
        if (path === "repositories/1477175767") return { id: 1477175767, node_id: "R_kgDOWAvp1w", full_name: "acme/fixture", visibility: "public", description: null, default_branch: "main" } as T;
        if (path === "repositories/1477175767/branches/main") return { name: "main", commit: { sha: head } } as T;
        if (path === "repositories/1477175767/branches/master/rename") return { name: "main", commit: { sha: head } } as T;
        throw new Error(`unexpected ${method} ${path}`);
      },
    };
    const byId = createGitHubApiWritePort({ client }).repositoryById!;
    const repository = { nodeId: "R_kgDOWAvp1w", id: 1477175767 };
    expect(await byId.observe(repository)).toMatchObject({ id: 1477175767, nodeId: "R_kgDOWAvp1w", defaultBranch: "main" });
    expect(await byId.observeBranch(repository, "main")).toEqual({ name: "main", headSha: head });
    expect(await byId.renameBranch(repository, "master", "main")).toEqual({ name: "main", headSha: head });
    expect(calls).toEqual([
      { method: "GET", path: "repositories/1477175767" },
      { method: "GET", path: "repositories/1477175767/branches/main" },
      { method: "POST", path: "repositories/1477175767/branches/master/rename", body: { new_name: "main" } },
    ]);
    expect(calls.some((call) => call.path.startsWith("repos/"))).toBe(false);
  });

  it("refuses to address a repository with no numeric id rather than fall back to its name", async () => {
    const calls: string[] = [];
    const client: GitHubClient = { request: async (method, path) => { calls.push(`${method} ${path}`); throw new Error("no request is expected"); } };
    const byId = createGitHubApiWritePort({ client }).repositoryById!;
    await expect(byId.renameBranch({ nodeId: "R_kgDOWAvp1w", id: Number.NaN }, "master", "main")).rejects.toThrow("numeric repository id");
    expect(calls).toEqual([]);
  });

  it("the create's answer carries the numeric id", async () => {
    const client: GitHubClient = {
      request: async <T>(method: string, path: string): Promise<T> =>
        (path === "users/acme" ? { type: "Organization" } : { id: 1477175767, node_id: "R_kgDOWAvp1w", full_name: "acme/fixture", visibility: "public", description: null }) as T,
    };
    expect(await createGitHubApiWritePort({ client }).createRepository({ owner: "acme", name: "fixture" }, "public", "", true)).toMatchObject({ id: 1477175767, nodeId: "R_kgDOWAvp1w" });
  });
});

type Produced = Awaited<ReturnType<ReturnType<typeof makeHarness>["cp"]["bootstrapProducer"]["produceAndActivateApproved"]>>;

/** A confirmed genesis bootstrap through the composed runner, driven by CONFIRMs the test makes. */
async function throughRunner(
  configure: (port: GenesisGitHub, replaceCeo: () => string) => void,
  verify: (context: { port: GenesisGitHub; drive: () => Promise<Produced>; restoreCeo: () => Promise<void>; phase: () => string | undefined }) => Promise<void>,
): Promise<void> {
  const contract = { goal: "bootstrap", why: "owner request", scope: [], nonGoals: [], acceptance: ["developable"], priority: "NORMAL" as const, humanGate: [], references: [] };
  const root = realpathSync(tempDir("genesis-runner-"));
  const home = join(root, "home");
  mkdirSync(home);
  const port = new GenesisGitHub(root);
  const host: HostProjectProvisioner = { async invoke() { throw new Error("host readiness remains pending"); } };
  const h = makeHarness({ repoFactory: { workRoot: join(root, "factory"), githubPort: port }, residentProvisioner: { home, port: host } });
  try {
    h.cp.residentProjects.attachSubscriber(async () => true);
    // The earlier attempt's writer is a process proven gone, as after a crash.
    const exited = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
    const writer = { pid: exited.pid!, startToken: readProcessStartToken(exited.pid!)!, startedAt: new Date().toISOString(), processGroup: exited.pid! };
    const gone = new Promise((resolve) => exited.once("exit", resolve));
    exited.kill("SIGKILL");
    await gone;
    h.cp.bootstrapProducer.attachWriterLock(() => true, () => writer);
    const run = h.cp.runs.create({ kind: RunKind.PROJECT_BOOTSTRAP, executionMode: "STANDARD", contract });
    if (!run.allowed) throw new Error(run.message);
    await dispatchBootstrapRun(h.cp, h.clock, run.value.runId);
    const f = genesisPlanFixture();
    const reviewed = await reviewBootstrapPlan(h, run.value.runId, { ...f.artifact.content, requestDigest: h.cp.runs.get(run.value.runId)!.contractDigest });
    configure(port, () => {
      const replacement = h.cp.sessions.create({ provider: "scripted", model: "replacement" });
      h.cp.sessions.transition(replacement.sessionId, SessionLifecycle.READY, "replacement");
      const bound = h.cp.bindings.switchTo({ role: Role.CEO, sessionId: replacement.sessionId, reason: "the CEO changed during genesis", conversation: "REPLACED" });
      expect(bound.allowed, JSON.stringify(bound)).toBe(true);
      return replacement.sessionId;
    });
    const drive = async (): Promise<Produced> => {
      h.clock.advance(1000);
      return h.cp.bootstrapProducer.produceAndActivateApproved({ runId: run.value.runId, candidateSnapshotDigest: reviewed.snapshotDigest, ceoSessionId: reviewed.ceoSessionId, rationale: "reviewed" });
    };
    /** The CEO the CONFIRM was reviewed for holds the role again. */
    const restoreCeo = async (): Promise<void> => {
      const bound = h.cp.bindings.switchTo({ role: Role.CEO, sessionId: reviewed.ceoSessionId, reason: "the reviewed CEO holds the role again", conversation: "SURVIVED" });
      expect(bound.allowed, JSON.stringify(bound)).toBe(true);
      await h.cp.continuity.evaluate("the reviewed CEO confirms again");
    };
    await verify({ port, drive, restoreCeo, phase: () => h.cp.bootstrapApplications.get(run.value.runId)?.phase });
  } finally {
    h.cp.close();
  }
}

describe("genesis through the bootstrap runner", () => {
  it("the CEO replaced right before the rename by id: it is not sent and not recorded as sent, and an authorized CONFIRM renames once and completes", async () => {
    let replaced = false;
    await throughRunner((p, replaceCeo) => {
      p.autoInitBranch = "master";
      const byId = p.repositoryById as RepositoryByIdPort;
      p.repositoryById = {
        ...byId,
        observeBranch: async (repository, branch) => {
          // The by-id read of master right before the rename is where the CEO changes.
          if (!replaced && branch === "master") {
            replaced = true;
            replaceCeo();
          }
          return byId.observeBranch(repository, branch);
        },
      };
    }, async ({ port, drive, restoreCeo, phase }) => {
      const first = await drive();
      expect(replaced, "the CEO was replaced at the read by id").toBe(true);
      expect(first).toMatchObject({ allowed: false, evidence: { refusal: "CEO_ADMISSION_LOST" } });
      expect(port.renames).toBe(0);
      await restoreCeo();
      const second = await drive();
      expect(JSON.stringify(second)).not.toMatch(/_UNCONFIRMED|CONFLICT/);
      expect(port.renamed).toEqual([{ nodeId: port.created[0]!.nodeId, from: "master", to: "main" }]);
      expect(port.creates).toBe(1);
      expect(phase()).toBe("WRITTEN");
    });
  });

  it("the name reused after the create: the next CONFIRM reads the created repository by the ledger's ids and reports it", async () => {
    await throughRunner((p) => { p.fault = "create-repository-readback"; }, async ({ port, drive, phase }) => {
      const first = await drive();
      expect(first.allowed).toBe(false);
      const { ours, other } = await repoint(port);
      const second = await drive();
      expect(second).toMatchObject({ allowed: false, evidence: { refusal: "BOOTSTRAP_APPLICATION_STRANDED" } });
      if (second.allowed) return;
      expect((second.evidence["evidence"] as Record<string, unknown>)["recordedRepository"]).toEqual({
        nodeId: ours.nodeId, id: port.numericId(ours), fullName: "acme/fixture-moved", visibility: "public", description: "", defaultBranch: "main",
      });
      expect(other.description).toBe("another repository");
      expect(phase()).toBe("STRANDED");
    });
  });
});

describe("a non-genesis create-only plan is unchanged", () => {
  it("completes with a port that fetches into a local ref without writing FETCH_HEAD", async () => {
    const root = tempDir("create-only-no-fetch-head-");
    const github = new InitializingGitHub(root);
    vi.spyOn(github, "fetchBranch").mockImplementation(async (target, branch, checkoutPath) => {
      const repository = github.repository(target.owner, target.name)!;
      await git(checkoutPath, ["fetch", "-q", "--no-write-fetch-head", repository.bare, `refs/heads/${branch}:refs/remotes/source/${branch}`]);
    });
    const ops = [{ operationId: "create-repository:fixture", resourceType: "repository", resourceIdentity: "github:acme/fixture", desiredState: { visibility: "public", autoInit: true } }];
    const decision = await produceRepoFactoryResult({
      plan: {
        runId: "run_create_only_no_fetch_head",
        bootstrapOperationId: "bootstrap_create_only",
        requestDigest: "sha256:" + "a".repeat(64),
        planDigest: "sha256:" + "b".repeat(64),
        projectManifestDigest: "sha256:" + "c".repeat(64),
        repositoryRole: "primary",
        defaultBranch: "main",
        verificationCommandId: "clean-tree",
        verificationKind: "CLEAN_TREE",
        githubOperations: ops,
      } as unknown as RepoFactoryPlanFixture,
      workDir: join(root, "workdir"),
      clock: new ManualClock("2026-10-10T00:00:00.000Z"),
      github: {
        port: github,
        authority: { owner: "acme", visibility: "public", approvedOperations: ops.map(({ operationId, resourceType, resourceIdentity }) => ({ operationId, resourceType, resourceIdentity })) },
      },
    } as Parameters<typeof produceRepoFactoryResult>[0]);
    expect(decision.allowed, JSON.stringify(decision)).toBe(true);
    // Its create still carries the marker, as it always has: only genesis keeps it to the ledger.
    expect(github.repository("acme", "fixture")!.description).toMatch(/^repo-factory:/);
  });
});
