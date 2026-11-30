import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { executablePlanOf } from "../../src/bootstrap/bootstrap-plan.ts";
import { createGitHubApiWritePort, type ObservedRepository, type RepositoryByIdPort } from "../../src/bootstrap/github-write-port.ts";
import type { RepoFactoryPlanFixture } from "../../src/bootstrap/repo-factory-producer.ts";
import { ManualClock } from "../../src/core/clock.ts";
import { readProcessStartToken } from "../../src/core/process-argv.ts";
import { Role, RunKind, SessionLifecycle } from "../../src/domain/types.ts";
import { git } from "../../src/git/git.ts";
import type { GitHubClient } from "../../src/github/github-kernel.ts";
import type { HostProjectProvisioner } from "../../src/runtime/host-project-provisioner.ts";
import { reviewBootstrapPlan } from "../helpers/bootstrap-plan.ts";
import { InitializingGitHub } from "../helpers/bootstrap-runner.ts";
import type { FakeRepository, Target } from "../helpers/fake-github-write-port.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { GenesisGitHub, genesisPlanFixture } from "../helpers/genesis-github.ts";
import { dispatchBootstrapRun, makeHarness } from "../helpers/harness.ts";
import { produceRepoFactoryResult } from "../helpers/repo-factory-produce.ts";

afterAll(cleanupTempDirs);

/**
 * A public genesis creates its repository private with GitHub's initialization and confirms from the readback
 * that it is the node the create named, on `main`, at a parentless head. Then, by that repository's ids only
 * (`repositories/{numericId}` on GitHub), two separate requests in order: the create marker cleared from the
 * description and read back empty, then the visibility made public and read back — every readback by id showing
 * both ids, `main` as the default branch and `main` at the verified root. Any mismatch keeps it unpublished; a
 * write whose answer is lost is recovered by reading the same id back, and is never sent again. A port with no
 * writes by id stops PUBLISH_UNBOUND before the create. The ID-bound cases run on the double: they verify the
 * later steps there, not on GitHub.
 */
function genesis(configure: (port: GenesisGitHub) => void = () => {}) {
  const f = genesisPlanFixture();
  const root = tempDir("genesis-private-first-");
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

/** A port with no writes by id. */
const unbound = (port: GenesisGitHub): void => {
  port.repositoryById = undefined;
};

type Ledger = {
  receipts: Array<{ operationId: string; observed: Record<string, unknown> }>;
  pending: Array<{
    operationId: string;
    respondedNodeId: string | null;
    respondedRepositoryId?: number;
    descriptionClearRequested?: { nodeId: string };
    publishRequested?: { nodeId: string };
  }>;
};

const ledgerOf = (workDir: string): Ledger => {
  const dir = join(workDir, "github-ledger");
  const [file] = readdirSync(dir);
  return JSON.parse(readFileSync(join(dir, file!), "utf8")) as Ledger;
};

const createIntent = (workDir: string) => ledgerOf(workDir).pending.find((p) => p.operationId === "create-repository");

const rootCommit = async (repo: FakeRepository): Promise<string> =>
  (await git(repo.bare, ["rev-list", "--max-parents=0", "refs/heads/main"])).stdout.trim();

/** Someone else's commit on `main`, on top of its head; returns it. */
const commitOnMain = async (repo: FakeRepository): Promise<string> => {
  const head = (await git(repo.bare, ["rev-parse", "refs/heads/main"])).stdout.trim();
  const tree = (await git(repo.bare, ["rev-parse", `${head}^{tree}`])).stdout.trim();
  const child = (await git(repo.bare, ["-c", "user.name=Someone", "-c", "user.email=someone@local", "commit-tree", tree, "-p", head, "-m", "a commit on main"])).stdout.trim();
  await git(repo.bare, ["update-ref", "refs/heads/main", child, head]);
  return child;
};

/** acme/fixture re-pointed: the repository this operation created is renamed away, and another takes the name. */
const repoint = async (port: GenesisGitHub): Promise<{ ours: FakeRepository; other: FakeRepository }> => {
  const ours = port.repository("acme", "fixture")!;
  port.remove("acme", "fixture");
  ours.name = "fixture-moved";
  const other = await port.seedForeign("acme", "fixture", "private", "another repository");
  return { ours, other };
};

const protects = (port: GenesisGitHub): string[] => port.trace.filter((entry) => entry.startsWith("protect:"));
const ledgerFiles = (workDir: string): string[] => (existsSync(join(workDir, "github-ledger")) ? readdirSync(join(workDir, "github-ledger")) : []);

/** Reads by id fail after the create: the run stops with the create's answer in the ledger. */
const unreadableById = (port: GenesisGitHub): void => {
  const byId = port.repositoryById!;
  port.repositoryById = { ...byId, observe: async () => { throw new Error("HTTP 502 on the read by id"); } };
};

describe("public genesis: a mismatch on GitHub's initialization keeps the repository private", () => {
  it.each([
    ["a non-main initial branch", (port: GenesisGitHub) => { port.autoInitBranch = "master"; }, "INITIALIZED_BRANCH_MISMATCH"],
    ["an initial main head with a parent", (port: GenesisGitHub) => { port.autoInitParent = true; }, "INITIALIZED_HEAD_HAS_PARENT"],
  ] as const)("%s: created private, never cleared or published, the run stops with the repository's evidence", async (_case, configure, refusal) => {
    const { port, input } = genesis(configure);
    for (const drive of [1, 2]) {
      const decision = await produceRepoFactoryResult(input);
      expect(decision.allowed, `drive ${drive}`).toBe(false);
      if (decision.allowed) return;
      const repo = port.repository("acme", "fixture")!;
      expect(repo.visibility, `drive ${drive}`).toBe("private");
      expect([port.clears, port.publishes], `drive ${drive}`).toEqual([0, 0]);
      expect([port.descriptionChanges, port.visibilityChanges]).toEqual([[], []]);
      expect(decision.evidence["refusal"], `drive ${drive}`).toBe(refusal);
      expect(decision.evidence["failedOperationId"]).toBe("create-repository");
      expect(decision.evidence["repository"]).toMatchObject({ nodeId: repo.nodeId, visibility: "private" });
      expect(port.creates, `drive ${drive}`).toBe(1);
    }
    expect(port.trace.filter((entry) => entry.startsWith("create:"))).toEqual(["create:private"]);
    expect(protects(port)).toEqual([]);
  });

  it("main moved to a child commit between the head's read and its fetch: refused, never reset back to the old root, never published", async () => {
    let moved: string | null = null;
    const { port, input } = genesis((p) => {
      const fetch = p.fetchBranch.bind(p);
      p.fetchBranch = async (at, branch, checkout) => {
        if (branch === "main" && moved === null) moved = await commitOnMain(p.repository("acme", "fixture")!);
        await fetch(at, branch, checkout);
      };
    });
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    const repo = port.repository("acme", "fixture")!;
    expect(decision.evidence["refusal"]).toBe("RESUMED_RESOURCE_DRIFTED");
    expect(decision.evidence["readHead"]).toBe(await rootCommit(repo));
    expect(decision.evidence["fetchedHead"]).toBe(moved);
    expect([port.clears, port.publishes]).toEqual([0, 0]);
    expect(repo.visibility).toBe("private");
  });
});

describe("the production port addresses a repository by its numeric id", () => {
  it("reads and clears at repositories/{numericId} only, never repos/{owner}/{name}, and has no publish", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    let description: string | null = "repo-factory:marker";
    let visibility = "private";
    const client: GitHubClient = {
      async request<T>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T> {
        calls.push(body === undefined ? { method, path } : { method, path, body });
        if (path === "repositories/1477175767/branches/main") return { name: "main", commit: { sha: "a".repeat(40) } } as T;
        if (path !== "repositories/1477175767") throw new Error(`unexpected ${method} ${path}`);
        if (method === "PATCH") {
          const patch = body as { description?: string; visibility?: string };
          if (patch.description !== undefined) description = patch.description === "" ? null : patch.description;
          if (patch.visibility !== undefined) visibility = patch.visibility;
        }
        return { id: 1477175767, node_id: "R_kgDOWAvp1w", full_name: "acme/fixture", visibility, description, default_branch: "main" } as T;
      },
    };
    const byId = createGitHubApiWritePort({ client }).repositoryById!;
    const repository = { nodeId: "R_kgDOWAvp1w", id: 1477175767 };
    expect(await byId.observe(repository)).toMatchObject({ id: 1477175767, nodeId: "R_kgDOWAvp1w", visibility: "private", description: "repo-factory:marker" });
    expect(await byId.observeBranch(repository, "main")).toEqual({ name: "main", headSha: "a".repeat(40) });
    expect(await byId.clearDescription(repository)).toMatchObject({ id: 1477175767, description: null, visibility: "private" });
    // A PATCH of visibility lands on whatever state the repository is in by then: the production port sends none.
    expect(byId.publishIfUnchanged).toBeUndefined();
    expect(calls).toEqual([
      { method: "GET", path: "repositories/1477175767" },
      { method: "GET", path: "repositories/1477175767/branches/main" },
      { method: "PATCH", path: "repositories/1477175767", body: { description: "" } },
    ]);
    expect(calls.some((call) => call.path.startsWith("repos/"))).toBe(false);
  });

  it("refuses to address a repository with no numeric id rather than fall back to its name", async () => {
    const calls: string[] = [];
    const client: GitHubClient = { request: async (method, path) => { calls.push(`${method} ${path}`); throw new Error("no request is expected"); } };
    const byId = createGitHubApiWritePort({ client }).repositoryById!;
    await expect(byId.clearDescription({ nodeId: "R_kgDOWAvp1w", id: Number.NaN })).rejects.toThrow("numeric repository id");
    expect(calls).toEqual([]);
  });

  it("the create's answer carries the numeric id, and a public genesis records it with the node id", async () => {
    const { port, input, workDir } = genesis(unreadableById);
    expect((await produceRepoFactoryResult(input)).allowed).toBe(false);
    const repo = port.repository("acme", "fixture")!;
    expect(createIntent(workDir)).toMatchObject({ respondedNodeId: repo.nodeId, respondedRepositoryId: port.numericId(repo) });
  });
});

describe("public genesis on the production port: PUBLISH_STATE_UNENFORCED before the create", () => {
  it("the production port itself: not one GitHub request, on every drive", async () => {
    const requests: string[] = [];
    const client: GitHubClient = {
      request: async (method, path) => {
        requests.push(`${method} ${path}`);
        throw new Error("no GitHub request is expected");
      },
    };
    const { input, workDir } = genesis();
    const production = { ...input, github: { ...input.github, port: createGitHubApiWritePort({ client }) } };
    for (const drive of [1, 2]) {
      const decision = await produceRepoFactoryResult(production);
      expect(decision.allowed, `drive ${drive}`).toBe(false);
      if (decision.allowed) return;
      expect(decision.evidence["refusal"], `drive ${drive}`).toBe("PUBLISH_STATE_UNENFORCED");
      expect(decision.evidence["stoppedBefore"]).toBe("create-repository");
      expect(decision.evidence["resumable"]).toBe(false);
      expect(requests, `drive ${drive}`).toEqual([]);
    }
    expect(ledgerFiles(workDir)).toEqual([]);
  });

  it("the production port's shape on the double (writes by id, no conditional publish): 0 writes and reads, no ledger", async () => {
    const { port, input, workDir } = genesis((p) => {
      const { publishIfUnchanged: _unenforced, ...byId } = p.repositoryById!;
      p.repositoryById = byId;
    });
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.evidence["refusal"]).toBe("PUBLISH_STATE_UNENFORCED");
    expect(port.writes).toEqual([]);
    expect(port.trace).toEqual([]);
    expect(port.repository("acme", "fixture")).toBeUndefined();
    expect(ledgerFiles(workDir)).toEqual([]);
  });
});

describe("public genesis on a port with no writes by id: PUBLISH_UNBOUND before the create", () => {
  it("0 GitHub writes and reads, no ledger, on every drive", async () => {
    const { port, input, workDir } = genesis(unbound);
    for (const drive of [1, 2]) {
      const decision = await produceRepoFactoryResult(input);
      expect(decision.allowed, `drive ${drive}`).toBe(false);
      if (decision.allowed) return;
      expect(decision.evidence["refusal"], `drive ${drive}`).toBe("PUBLISH_UNBOUND");
      expect(decision.evidence["stoppedBefore"]).toBe("create-repository");
      expect(decision.evidence["visibility"]).toBe("public");
      expect(decision.evidence["resumable"]).toBe(false);
      expect(port.writes, `drive ${drive}`).toEqual([]);
      expect(port.creates).toBe(0);
      expect(port.trace, `drive ${drive}`).toEqual([]);
      expect(port.repository("acme", "fixture")).toBeUndefined();
    }
    expect(ledgerFiles(workDir)).toEqual([]);
  });
});

describe("public genesis by id: clear the description, read it back empty, then publish, read it back, then protect (on the double)", () => {
  it("sends the clear and the publish as two requests to the created ids, in that order, each read back by id at main's verified root", async () => {
    const atWrite: Array<{ write: string; respondedNodeId: string | null; respondedRepositoryId?: number; description: string | null; visibility: string }> = [];
    const { port, input, workDir } = genesis((p) => {
      p.beforeIdWrite = async () => {
        const repo = p.created[0]!;
        const intent = createIntent(workDir);
        atWrite.push({ write: p.trace.at(-1)!, respondedNodeId: intent?.respondedNodeId ?? null, respondedRepositoryId: intent?.respondedRepositoryId, description: repo.description, visibility: repo.visibility });
      };
    });
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed, decision.allowed ? "" : decision.message + JSON.stringify(decision.evidence)).toBe(true);
    const repo = port.repository("acme", "fixture")!;
    const node = repo.nodeId;
    const head = await rootCommit(repo);
    expect(node).toMatch(/^R_kgDO\d+$/);
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    const protectAt = port.trace.indexOf("protect:main");
    expect(port.trace.slice(0, protectAt + 1)).toEqual([
      "repository:absent",
      "create:private",
      `repository:${node}:private`, // the create's own reread
      `repository:${node}:private`, // the initialized readback: node id, default branch
      `branch:main:${head}`, // its head, then fetched — the fetched tip the same — and proven parentless
      // Each readback by id is one consistent read: the repository, main's head, the repository again.
      `id-read:${node}:private:described`, // still private, the marker in its description
      `id-branch:main:${head}`, // main still at the verified root
      `id-read:${node}:private:described`,
      `clear:${node}`,
      `id-read:${node}:private:empty`, // the clear read back: empty, still private, main the default
      `id-branch:main:${head}`,
      `id-read:${node}:private:empty`, // the readback the publish is sent on
      `publish:${node}`,
      `id-read:${node}:public:empty`, // the publish read back
      `id-branch:main:${head}`,
      `id-read:${node}:public:empty`, // at the verified root: only now the receipt
      `repository:${node}:public`, // protect-main's confirmation of the same node
      "protect:main",
    ]);
    // At the moment of each write: both ids already in the ledger; the clear while private and described, the
    // publish only once the description read empty.
    const ids = { respondedNodeId: node, respondedRepositoryId: port.numericId(repo) };
    expect(atWrite).toEqual([
      { write: `clear:${node}`, ...ids, description: expect.stringMatching(/^repo-factory:/), visibility: "private" },
      { write: `publish:${node}`, ...ids, description: null, visibility: "private" },
    ]);
    expect([port.clears, port.publishes]).toEqual([1, 1]);
    expect(port.descriptionChanges).toEqual([{ nodeId: node, description: "" }]);
    expect(port.visibilityChanges).toEqual([{ nodeId: node, visibility: "public" }]);
    expect(repo.visibility).toBe("public");
    expect(repo.description).toBeNull();
    expect(port.merges).toBe(1);
    const receipt = ledgerOf(workDir).receipts.find((r) => r.operationId === "create-repository")!;
    expect(receipt.observed).toEqual({ nodeId: node, fullName: "acme/fixture", visibility: "public", defaultBranch: "main", initializedHead: head });
  });

  it("an already-empty description is still cleared by its own request before the publish", async () => {
    const { port, input } = genesis((p) => {
      const byId = p.repositoryById!;
      let emptied = false;
      p.repositoryById = {
        ...byId,
        observe: async (repository) => {
          if (!emptied) {
            emptied = true;
            p.created[0]!.description = null;
          }
          return byId.observe(repository);
        },
      };
    });
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed, decision.allowed ? "" : decision.message + JSON.stringify(decision.evidence)).toBe(true);
    const node = port.repository("acme", "fixture")!.nodeId;
    expect(port.trace.filter((entry) => /^(id-read|clear|publish):/.test(entry)).slice(0, 6)).toEqual([
      `id-read:${node}:private:empty`,
      `id-read:${node}:private:empty`,
      `clear:${node}`,
      `id-read:${node}:private:empty`,
      `id-read:${node}:private:empty`,
      `publish:${node}`,
    ]);
    expect([port.clears, port.publishes]).toEqual([1, 1]);
  });

  it.each([
    ["its default branch changed", async (repo: FakeRepository) => { repo.defaultBranch = "trunk"; }, "observedDefaultBranch", "trunk"],
    ["main moved to a child commit", async (repo: FakeRepository) => { await commitOnMain(repo); }, "observedHead", null],
  ] as const)("during the description clear %s: the readback by id refuses, and nothing is published", async (_case, change, field, value) => {
    let changed = false;
    const { port, input } = genesis((p) => {
      p.beforeIdWrite = async () => {
        if (changed) return;
        changed = true;
        await change(p.created[0]!);
      };
    });
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    const repo = port.created[0]!;
    expect(decision.evidence["refusal"]).toBe("RESUMED_RESOURCE_DRIFTED");
    expect(decision.evidence[field]).toBe(value ?? (await git(repo.bare, ["rev-parse", "refs/heads/main"])).stdout.trim());
    expect(decision.evidence["initializedHead"]).toBe(await rootCommit(repo));
    expect([port.clears, port.publishes]).toEqual([1, 0]);
    expect(port.visibilityChanges).toEqual([]);
    expect(repo.visibility).toBe("private");
  });
});

describe("public genesis by id: the default branch changed while main's head is read (on the double)", () => {
  /** The double changes the default branch to `other` during the nth read of main's head by id. */
  const changeDuringBranchRead = (n: number) => (p: GenesisGitHub) => {
    const byId = p.repositoryById as RepositoryByIdPort;
    let reads = 0;
    p.repositoryById = {
      ...byId,
      observeBranch: async (repository, branch) => {
        if (++reads === n) {
          const repo = p.created[0]!;
          await git(repo.bare, ["branch", "other", "main"]);
          repo.defaultBranch = "other";
        }
        return byId.observeBranch(repository, branch);
      },
    };
  };

  it("in the readback the publish is sent on: refused before the publish, the repository private", async () => {
    // Reads of main by id: 1 before the clear, 2 after it — the one right before the publish.
    const { port, input } = genesis(changeDuringBranchRead(2));
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.evidence["refusal"]).toBe("RESUMED_RESOURCE_DRIFTED");
    expect(decision.evidence["observedDefaultBranch"]).toBe("other");
    expect(decision.evidence["published"]).toBe(false);
    expect([port.clears, port.publishes]).toEqual([1, 0]);
    expect(port.visibilityChanges).toEqual([]);
    expect(port.created[0]!.visibility).toBe("private");
  });

  it("at the moment of the publish: the conditional publish does not apply, nothing is published, and the drift is reported", async () => {
    let changed = false;
    const { port, input } = genesis((p) => {
      p.beforeIdWrite = async () => {
        if (changed || p.clears === 0 || !p.trace.at(-1)!.startsWith("publish:")) return;
        changed = true;
        const repo = p.created[0]!;
        await git(repo.bare, ["branch", "other", "main"]);
        repo.defaultBranch = "other";
      };
    });
    const decision = await produceRepoFactoryResult(input);
    expect(changed, "the default branch changed under the publish").toBe(true);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(port.trace).toContain(`publish-refused:${port.created[0]!.nodeId}`);
    expect(port.visibilityChanges).toEqual([]);
    expect(port.created[0]!.visibility).toBe("private");
    expect(decision.evidence["refusal"]).toBe("RESUMED_RESOURCE_DRIFTED");
    expect(decision.evidence["observedDefaultBranch"]).toBe("other");
    expect(decision.evidence["published"]).toBe(false);
  });

  it("in the readback after the publish: reported as published and drifted, the visibility never changed back, and no receipt", async () => {
    const { port, input, workDir } = genesis(changeDuringBranchRead(3));
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.evidence["refusal"]).toBe("RESUMED_RESOURCE_DRIFTED");
    expect(decision.evidence["observedDefaultBranch"]).toBe("other");
    expect(decision.evidence["published"]).toBe(true);
    expect(decision.message).toContain("not changed back");
    expect(port.visibilityChanges).toEqual([{ nodeId: port.created[0]!.nodeId, visibility: "public" }]);
    expect(port.created[0]!.visibility).toBe("public");
    expect(ledgerOf(workDir).receipts.find((r) => r.operationId === "create-repository")).toBeUndefined();
  });
});

describe("public genesis by id: the description clear (on the double)", () => {
  it("landed, answer lost: the readback by id shows it empty, it is not sent again, and genesis continues", async () => {
    const { port, input } = genesis((p) => { p.clearFault = "response"; });
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed, decision.allowed ? "" : decision.message + JSON.stringify(decision.evidence)).toBe(true);
    expect(port.clearFault, "the injected failure fired").toBeNull();
    expect([port.clears, port.publishes]).toEqual([1, 1]);
    expect(port.repository("acme", "fixture")!.description).toBeNull();
    expect(port.merges).toBe(1);
  });

  it("landed, answer and readback lost: the next drive reads it empty by id from the ledger's recorded clear and sends no second clear", async () => {
    const { port, input, workDir } = genesis((p) => { p.clearFault = "response-and-readback"; });
    const first = await produceRepoFactoryResult(input);
    expect(first.allowed).toBe(false);
    expect(port.clearFault, "the injected failure fired").toBeNull();
    const node = port.repository("acme", "fixture")!.nodeId;
    expect(createIntent(workDir)?.descriptionClearRequested).toMatchObject({ nodeId: node });
    expect(port.publishes, "nothing is published on an unread clear").toBe(0);
    expect(port.repository("acme", "fixture")!.visibility).toBe("private");
    const second = await produceRepoFactoryResult(input);
    expect(second.allowed, second.allowed ? "" : second.message + JSON.stringify(second.evidence)).toBe(true);
    expect(port.trace.filter((entry) => entry.startsWith("clear:"))).toEqual([`clear:${node}`]);
    expect([port.clears, port.publishes]).toEqual([1, 1]);
    expect(port.creates).toBe(1);
  });

  it("unknown (the description still reads by id): stops in doubt, recorded, no drive clears again and nothing is published", async () => {
    const { port, input, workDir } = genesis((p) => { p.clearFault = "request"; });
    for (const drive of [1, 2]) {
      const decision = await produceRepoFactoryResult(input);
      expect(decision.allowed, `drive ${drive}`).toBe(false);
      if (decision.allowed) return;
      expect(decision.evidence["refusal"], `drive ${drive}`).toBe("DESCRIPTION_CLEAR_UNCONFIRMED");
      expect(decision.evidence["indeterminate"]).toBe(true);
      expect(decision.evidence["resumable"]).toBe(false);
      expect([port.clears, port.publishes], `drive ${drive}`).toEqual([1, 0]);
      expect(port.repository("acme", "fixture")!.visibility, `drive ${drive}`).toBe("private");
    }
    expect(createIntent(workDir)?.descriptionClearRequested).toMatchObject({ nodeId: port.repository("acme", "fixture")!.nodeId });
    expect(port.visibilityChanges).toEqual([]);
    expect(protects(port)).toEqual([]);
  });

  it("answered, and the readback by id is not empty: nothing is published", async () => {
    const { port, input } = genesis((p) => { p.clearFault = "ignored"; });
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.evidence["refusal"]).toBe("DESCRIPTION_CLEAR_UNCONFIRMED");
    expect([port.clears, port.publishes]).toEqual([1, 0]);
    expect(port.visibilityChanges).toEqual([]);
    expect(port.repository("acme", "fixture")!.visibility).toBe("private");
    expect(port.repository("acme", "fixture")!.description).toMatch(/^repo-factory:/);
  });
});

describe("public genesis by id: a publish whose answer is lost (on the double)", () => {
  it("landed, answer lost: the readback by id shows it public and genesis continues with one publish", async () => {
    const { port, input } = genesis((p) => { p.publishFault = "response"; });
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed, decision.allowed ? "" : decision.message + JSON.stringify(decision.evidence)).toBe(true);
    expect(port.publishFault, "the injected failure fired").toBeNull();
    expect([port.clears, port.publishes]).toEqual([1, 1]);
    expect(port.visibilityChanges).toHaveLength(1);
    expect(port.merges).toBe(1);
  });

  it("landed, answer and readback lost: the next drive reads it public from the ledger's recorded publish and sends neither write again", async () => {
    const { port, input, workDir } = genesis((p) => { p.publishFault = "response-and-readback"; });
    const first = await produceRepoFactoryResult(input);
    expect(first.allowed).toBe(false);
    expect(port.publishFault, "the injected failure fired").toBeNull();
    const node = port.repository("acme", "fixture")!.nodeId;
    expect(createIntent(workDir)?.publishRequested).toMatchObject({ nodeId: node });
    expect(protects(port)).toEqual([]);
    const second = await produceRepoFactoryResult(input);
    expect(second.allowed, second.allowed ? "" : second.message + JSON.stringify(second.evidence)).toBe(true);
    expect([port.clears, port.publishes]).toEqual([1, 1]);
    expect(port.trace.filter((entry) => entry.startsWith("publish:"))).toEqual([`publish:${node}`]);
    expect(port.repository("acme", "fixture")!.visibility).toBe("public");
    expect(port.creates).toBe(1);
  });

  it("unknown (the repository still reads private by id): stops in doubt, recorded, and no drive sends the publish again", async () => {
    const { port, input, workDir } = genesis((p) => { p.publishFault = "request"; });
    for (const drive of [1, 2]) {
      const decision = await produceRepoFactoryResult(input);
      expect(decision.allowed, `drive ${drive}`).toBe(false);
      if (decision.allowed) return;
      expect(decision.evidence["refusal"], `drive ${drive}`).toBe("PUBLICATION_UNCONFIRMED");
      expect(decision.evidence["indeterminate"]).toBe(true);
      expect(decision.evidence["resumable"]).toBe(false);
      expect([port.clears, port.publishes], `drive ${drive}`).toEqual([1, 1]);
      expect(port.repository("acme", "fixture")!.visibility, `drive ${drive}`).toBe("private");
    }
    expect(createIntent(workDir)?.publishRequested).toMatchObject({ nodeId: port.repository("acme", "fixture")!.nodeId });
    expect(port.visibilityChanges).toEqual([]);
    expect(protects(port)).toEqual([]);
  });

  it.each([
    ["landed", "response-and-readback", "public"],
    ["not landed", "request", "private"],
  ] as const)("%s, then the name reused: the next drive resolves it by the ledger's ids, not the name, and writes nothing", async (_case, fault, visibility) => {
    const { port, input } = genesis((p) => { p.publishFault = fault; });
    expect((await produceRepoFactoryResult(input)).allowed).toBe(false);
    const { ours, other } = await repoint(port);
    const before = port.trace.length;
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.evidence["refusal"]).toBe("WRONG_TARGET");
    expect(decision.evidence["observedNodeId"]).toBe(other.nodeId);
    expect(decision.evidence["recordedRepository"]).toEqual({
      nodeId: ours.nodeId, id: port.numericId(ours), fullName: "acme/fixture-moved", visibility, description: null, defaultBranch: "main",
    });
    expect(decision.evidence["publishRequested"]).toMatchObject({ nodeId: ours.nodeId });
    expect(port.trace.slice(before)).toContain(`id-read:${ours.nodeId}:${visibility}:empty`);
    expect([port.clears, port.publishes]).toEqual([1, 1]);
    expect([other.visibility, other.description]).toEqual(["private", "another repository"]);
  });
});

describe("public genesis: the name re-pointed at another repository", () => {
  it("before the initialized readback: nothing is written, no repository changes, the run stops WRONG_TARGET", async () => {
    let swapped: { ours: FakeRepository; other: FakeRepository } | null = null;
    const { port, input } = genesis((p) => {
      const observe = p.observeRepository.bind(p);
      (p as { observeRepository: (at: Target) => Promise<ObservedRepository | null> }).observeRepository = async (at) => {
        // The second read after the create — the initialized readback — finds the name re-pointed.
        const afterCreate = p.trace.slice(p.trace.indexOf("create:private") + 1).filter((entry) => entry.startsWith("repository:"));
        if (p.creates === 1 && swapped === null && afterCreate.length === 1) swapped = await repoint(p);
        return observe(at);
      };
    });
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed).toBe(false);
    if (decision.allowed || swapped === null) throw new Error("the name was not re-pointed");
    const { ours, other } = swapped as { ours: FakeRepository; other: FakeRepository };
    expect(decision.evidence["refusal"]).toBe("WRONG_TARGET");
    expect(decision.evidence["recordedNodeId"]).toBe(ours.nodeId);
    expect(decision.evidence["observedNodeId"]).toBe(other.nodeId);
    expect([port.clears, port.publishes]).toEqual([0, 0]);
    expect([port.descriptionChanges, port.visibilityChanges]).toEqual([[], []]);
    expect([ours.visibility, other.visibility]).toEqual(["private", "private"]);
    expect(other.description).toBe("another repository");
    expect(protects(port)).toEqual([]);
  });

  it("at the moment of the clear: the write lands on the confirmed ids only, the repository now at the name is never changed, nothing is published, the run stops WRONG_TARGET", async () => {
    let swapped: { ours: FakeRepository; other: FakeRepository } | null = null;
    const { port, input } = genesis((p) => {
      p.beforeIdWrite = async () => {
        if (swapped === null) swapped = await repoint(p);
      };
    });
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed).toBe(false);
    if (decision.allowed || swapped === null) throw new Error("the name was not re-pointed");
    const { ours, other } = swapped as { ours: FakeRepository; other: FakeRepository };
    // The exact target at the moment of change: the ids the readback confirmed, and only that repository.
    expect(port.trace.filter((entry) => entry.startsWith("clear:") || entry.startsWith("publish:"))).toEqual([`clear:${ours.nodeId}`]);
    expect(port.descriptionChanges).toEqual([{ nodeId: ours.nodeId, description: "" }]);
    expect(port.visibilityChanges).toEqual([]);
    expect([other.visibility, other.description]).toEqual(["private", "another repository"]);
    expect(ours.visibility).toBe("private");
    // The readback by id finds the confirmed repository no longer at acme/fixture.
    expect(decision.evidence["refusal"]).toBe("WRONG_TARGET");
    expect(decision.evidence["observed"]).toMatchObject({ nodeId: ours.nodeId, fullName: "acme/fixture-moved" });
    expect(protects(port)).toEqual([]);
  });
});

type Produced = Awaited<ReturnType<ReturnType<typeof makeHarness>["cp"]["bootstrapProducer"]["produceAndActivateApproved"]>>;

/** A confirmed genesis bootstrap through the composed runner, driven by CONFIRMs the test makes. */
async function throughRunner(
  configure: (port: GenesisGitHub, replaceCeo: () => string) => void,
  verify: (context: { port: GenesisGitHub; drive: (ceoSessionId?: string) => Promise<Produced>; restoreCeo: () => Promise<void>; phase: () => string | undefined }) => Promise<void>,
): Promise<void> {
  const contract = { goal: "bootstrap", why: "owner request", scope: [], nonGoals: [], acceptance: ["developable"], priority: "NORMAL" as const, humanGate: [], references: [] };
  const root = realpathSync(tempDir("genesis-by-id-runner-"));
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
      const bound = h.cp.bindings.switchTo({ role: Role.CEO, sessionId: replacement.sessionId, reason: "the CEO changed during the publication", conversation: "REPLACED" });
      expect(bound.allowed, JSON.stringify(bound)).toBe(true);
      return replacement.sessionId;
    });
    const drive = async (ceoSessionId = reviewed.ceoSessionId): Promise<Produced> => {
      if (ceoSessionId !== reviewed.ceoSessionId) await h.cp.continuity.evaluate("the replacement CEO confirms");
      h.clock.advance(1000);
      return h.cp.bootstrapProducer.produceAndActivateApproved({ runId: run.value.runId, candidateSnapshotDigest: reviewed.snapshotDigest, ceoSessionId, rationale: "reviewed" });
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

describe("public genesis through the bootstrap runner", () => {
  it.each([
    ["clear", (p: GenesisGitHub) => p.clears === 0],
    ["publish", (p: GenesisGitHub) => p.clears === 1],
  ] as const)("the CEO replaced right before the %s: it is not sent and not recorded as sent, and an authorized CONFIRM sends it once and publishes", async (which, before) => {
    let replacement: string | undefined;
    await throughRunner((p, replaceCeo) => {
      const byId = p.repositoryById as RepositoryByIdPort;
      p.repositoryById = {
        ...byId,
        observe: async (repository) => {
          // The by-id read right before the write is where the CEO changes.
          if (replacement === undefined && before(p)) replacement = replaceCeo();
          return byId.observe(repository);
        },
      };
    }, async ({ port, drive, restoreCeo, phase }) => {
      const first = await drive();
      expect(replacement, "the CEO was replaced at the read by id").toBeDefined();
      expect(first).toMatchObject({ allowed: false, evidence: { refusal: "CEO_ADMISSION_LOST" } });
      expect([port.clears, port.publishes]).toEqual(which === "clear" ? [0, 0] : [1, 0]);
      expect(port.visibilityChanges).toEqual([]);
      expect(port.repository("acme", "fixture")!.visibility).toBe("private");
      await restoreCeo();
      const second = await drive();
      expect(JSON.stringify(second)).not.toMatch(/_UNCONFIRMED|CONFLICT/);
      expect([port.clears, port.publishes]).toEqual([1, 1]);
      expect(port.repository("acme", "fixture")!.visibility).toBe("public");
      expect(port.creates).toBe(1);
      expect(phase()).toBe("WRITTEN");
    });
  });

  it("a publish that landed with its answer and readback lost, then the name reused: the next CONFIRM reads the original by the ledger's ids and reports it public", async () => {
    await throughRunner((p) => { p.publishFault = "response-and-readback"; }, async ({ port, drive, phase }) => {
      const first = await drive();
      expect(first).toMatchObject({ allowed: false, evidence: { refusal: "REMOTE_REFUSED" } });
      const { ours, other } = await repoint(port);
      const before = port.trace.length;
      const second = await drive();
      expect(second).toMatchObject({ allowed: false, evidence: { refusal: "BOOTSTRAP_APPLICATION_STRANDED" } });
      if (second.allowed) return;
      expect((second.evidence["evidence"] as Record<string, unknown>)["recordedRepository"]).toEqual({
        nodeId: ours.nodeId, id: port.numericId(ours), fullName: "acme/fixture-moved", visibility: "public", description: null, defaultBranch: "main",
      });
      expect(port.trace.slice(before)).toContain(`id-read:${ours.nodeId}:public:empty`);
      expect([port.clears, port.publishes]).toEqual([1, 1]);
      expect([other.visibility, other.description]).toEqual(["private", "another repository"]);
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
    expect(github.repository("acme", "fixture")!.visibility).toBe("public");
  });
});
