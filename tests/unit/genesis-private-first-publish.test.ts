import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { executablePlanOf } from "../../src/bootstrap/bootstrap-plan.ts";
import { createGitHubApiWritePort, type ObservedRepository } from "../../src/bootstrap/github-write-port.ts";
import { git } from "../../src/git/git.ts";
import type { GitHubClient } from "../../src/github/github-kernel.ts";
import type { FakeRepository, Target } from "../helpers/fake-github-write-port.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { GenesisGitHub, genesisPlanFixture } from "../helpers/genesis-github.ts";
import { produceRepoFactoryResult } from "../helpers/repo-factory-produce.ts";

afterAll(cleanupTempDirs);

/**
 * A public genesis creates its repository private with GitHub's initialization and confirms from the
 * readback that it is the node the create named, on `main`, at a parentless head. Then, by that node id
 * only, two separate requests in order: the create marker cleared from the description and read back empty
 * by the id, then the visibility made public and read back by the id. The production port addresses no
 * repository by id (no such GitHub.com write is proven), so production stops PUBLISH_UNBOUND before either,
 * the repository private. Any mismatch keeps it private; a write whose answer is lost is recovered by
 * reading the same id back, and is never sent again.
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

/** The production port's shape: nothing addresses a repository by its id. */
const unbound = (port: GenesisGitHub): void => {
  port.repositoryById = undefined;
};

type Ledger = {
  receipts: Array<{ operationId: string; observed: Record<string, unknown> }>;
  pending: Array<{ operationId: string; respondedNodeId: string | null; descriptionClearRequested?: { nodeId: string }; publishRequested?: { nodeId: string } }>;
};

const ledgerOf = (workDir: string): Ledger => {
  const dir = join(workDir, "github-ledger");
  const [file] = readdirSync(dir);
  return JSON.parse(readFileSync(join(dir, file!), "utf8")) as Ledger;
};

const createIntent = (workDir: string) => ledgerOf(workDir).pending.find((p) => p.operationId === "create-repository");

const rootCommit = async (repo: FakeRepository): Promise<string> =>
  (await git(repo.bare, ["rev-list", "--max-parents=0", "refs/heads/main"])).stdout.trim();

/** acme/fixture re-pointed: the repository this operation created is renamed away, and another takes the name. */
const repoint = async (port: GenesisGitHub): Promise<{ ours: FakeRepository; other: FakeRepository }> => {
  const ours = port.repository("acme", "fixture")!;
  port.remove("acme", "fixture");
  ours.name = "fixture-moved";
  const other = await port.seedForeign("acme", "fixture", "private", "another repository");
  return { ours, other };
};

const protects = (port: GenesisGitHub): string[] => port.trace.filter((entry) => entry.startsWith("protect:"));

describe("public genesis: a mismatch on GitHub's initialization keeps the repository private", () => {
  it.each([
    ["a non-main initial branch", (port: GenesisGitHub) => { port.autoInitBranch = "master"; }, "INITIALIZED_BRANCH_MISMATCH"],
    ["an initial main head with a parent", (port: GenesisGitHub) => { port.autoInitParent = true; }, "INITIALIZED_HEAD_HAS_PARENT"],
  ] as const)("%s: created private, never cleared or published even by an ID-bound port, the run stops with the repository's evidence", async (_case, configure, refusal) => {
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
});

describe("public genesis on the production port: verified private, then PUBLISH_UNBOUND before any write", () => {
  it("the production GitHub port addresses no repository by id, and has no visibility or description write", () => {
    const client: GitHubClient = { request: async () => { throw new Error("no request is expected"); } };
    const port = createGitHubApiWritePort({ client });
    expect(port.repositoryById).toBeUndefined();
    expect(Object.keys(port).filter((key) => /publish|visibility|description|byid/i.test(key))).toEqual([]);
  });

  it("creates private, confirms node, main and its parentless head, clears and publishes nothing, and stops private with that evidence on every drive", async () => {
    const { port, input, workDir } = genesis(unbound);
    for (const drive of [1, 2]) {
      const decision = await produceRepoFactoryResult(input);
      expect(decision.allowed, `drive ${drive}`).toBe(false);
      if (decision.allowed) return;
      const repo = port.repository("acme", "fixture")!;
      const head = await rootCommit(repo);
      expect(decision.evidence["refusal"], `drive ${drive}`).toBe("PUBLISH_UNBOUND");
      expect(decision.evidence["stoppedBefore"]).toBe("clear-description");
      expect(decision.evidence["failedOperationId"]).toBe("create-repository");
      expect(decision.evidence["resumable"]).toBe(false);
      expect(decision.evidence["repository"]).toEqual({ nodeId: repo.nodeId, fullName: "acme/fixture", visibility: "private" });
      expect(decision.evidence["defaultBranch"]).toBe("main");
      expect(decision.evidence["initializedHead"]).toBe(head);
      expect([port.clears, port.publishes], `drive ${drive}`).toEqual([0, 0]);
      expect([port.descriptionChanges, port.visibilityChanges]).toEqual([[], []]);
      expect(repo.visibility).toBe("private");
      // The create's marker stays where the create put it: clearing it would be a write by name.
      expect(repo.description).toMatch(/^repo-factory:/);
      expect(port.creates).toBe(1);
      expect(port.writes.map((write) => `${write.method} ${write.target}`)).toEqual(["createRepository acme/fixture"]);
      // The node id is in the ledger: the create's answer, recorded before anything after it.
      expect(createIntent(workDir)?.respondedNodeId).toBe(repo.nodeId);
    }
    const node = port.repository("acme", "fixture")!.nodeId;
    const head = await rootCommit(port.repository("acme", "fixture")!);
    // Drive 1, then drive 2 adopting the create by the node id it was answered with: no write on drive 2.
    expect(port.trace).toEqual([
      "repository:absent",
      "create:private",
      `repository:${node}:private`,
      `repository:${node}:private`,
      `branch:main:${head}`,
      `repository:${node}:private`,
      `repository:${node}:private`,
      `branch:main:${head}`,
    ]);
  });
});

describe("public genesis with an ID-bound port: clear the description, read it back empty, then publish, read it back, then protect", () => {
  it("sends the clear and the publish as two requests to the created node id, in that order, each read back by that id", async () => {
    const atWrite: Array<{ write: string; respondedNodeId: string | null; description: string | null; visibility: string }> = [];
    const { port, input, workDir } = genesis((p) => {
      p.beforeIdWrite = async () => {
        const repo = p.created[0]!;
        atWrite.push({ write: p.trace.at(-1)!, respondedNodeId: createIntent(workDir)?.respondedNodeId ?? null, description: repo.description, visibility: repo.visibility });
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
      `branch:main:${head}`, // its head, then fetched and proven parentless
      `id-read:${node}:private:described`, // by the id: still private, the marker in its description
      `clear:${node}`,
      `id-read:${node}:private:empty`, // the clear read back by the id: empty, still private
      `publish:${node}`,
      `id-read:${node}:public:empty`, // the publish read back by the id
      `repository:${node}:public`, // protect-main's confirmation of the same node
      "protect:main",
    ]);
    // At the moment of each write: the node id already in the ledger; the clear while private and described,
    // the publish only once the description was empty.
    expect(atWrite).toEqual([
      { write: `clear:${node}`, respondedNodeId: node, description: expect.stringMatching(/^repo-factory:/), visibility: "private" },
      { write: `publish:${node}`, respondedNodeId: node, description: "", visibility: "private" },
    ]);
    expect([port.clears, port.publishes]).toEqual([1, 1]);
    expect(port.descriptionChanges).toEqual([{ nodeId: node, description: "" }]);
    expect(port.visibilityChanges).toEqual([{ nodeId: node, visibility: "public" }]);
    expect(repo.visibility).toBe("public");
    expect(repo.description).toBe("");
    expect(port.merges).toBe(1);
    const receipt = ledgerOf(workDir).receipts.find((r) => r.operationId === "create-repository")!;
    expect(receipt.observed).toEqual({ nodeId: node, fullName: "acme/fixture", visibility: "public", defaultBranch: "main", initializedHead: head });
  });
});

describe("public genesis with an ID-bound port: the description clear", () => {
  it("landed, answer lost: the readback by the id shows it empty, it is not sent again, and genesis continues", async () => {
    const { port, input } = genesis((p) => { p.clearFault = "response"; });
    const decision = await produceRepoFactoryResult(input);
    expect(decision.allowed, decision.allowed ? "" : decision.message + JSON.stringify(decision.evidence)).toBe(true);
    expect(port.clearFault, "the injected failure fired").toBeNull();
    expect([port.clears, port.publishes]).toEqual([1, 1]);
    expect(port.repository("acme", "fixture")!.description).toBe("");
    expect(port.merges).toBe(1);
  });

  it("landed, answer and readback lost: the next drive reads it empty by the id from the ledger's recorded clear and sends no second clear", async () => {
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

  it("unknown (the description still reads by the id): stops in doubt, recorded, no drive clears again and nothing is published", async () => {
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

  it("answered, and the readback by the id is not empty: nothing is published", async () => {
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

describe("public genesis with an ID-bound port: a publish whose answer is lost", () => {
  it("landed, answer lost: the readback by the id shows it public and genesis continues with one publish", async () => {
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

  it("unknown (the repository still reads private by the id): stops in doubt, recorded, and no drive sends the publish again", async () => {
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

  it("at the moment of the clear: the write lands on the confirmed node id only, the repository now at the name is never changed, nothing is published, the run stops WRONG_TARGET", async () => {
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
    // The exact target at the moment of change: the node id the readback confirmed, and only that node.
    expect(port.trace.filter((entry) => entry.startsWith("clear:") || entry.startsWith("publish:"))).toEqual([`clear:${ours.nodeId}`]);
    expect(port.descriptionChanges).toEqual([{ nodeId: ours.nodeId, description: "" }]);
    expect(port.visibilityChanges).toEqual([]);
    expect([other.visibility, other.description]).toEqual(["private", "another repository"]);
    expect(ours.visibility).toBe("private");
    // The readback by the id finds the confirmed node no longer at acme/fixture.
    expect(decision.evidence["refusal"]).toBe("WRONG_TARGET");
    expect(decision.evidence["observed"]).toMatchObject({ nodeId: ours.nodeId, fullName: "acme/fixture-moved" });
    expect(protects(port)).toEqual([]);
  });
});
