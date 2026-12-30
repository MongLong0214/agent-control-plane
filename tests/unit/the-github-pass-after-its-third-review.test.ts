import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { runWorkCommand } from "../../src/cli/work-command.ts";
import { Role, roleKeyFor } from "../../src/domain/types.ts";
import { defaultFlowsDir } from "../../src/flow/flow-file.ts";
import { answer } from "../process/fake-gh.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { GREEN, MINUTE, flowWorld, value } from "../helpers/flow-world.ts";

afterAll(cleanupTempDirs);

/**
 * The GitHub pass and the settings' copies after the reviewer read #1656 (packet Q): each finding, over the real ledger,
 * delivery and `gh` parsing with GitHub held in memory. Each of these failed on main before its fix.
 */

describe("1: a merge that came before a changed request", () => {
  it("ends the item for what was asked before it; what the change added becomes an item of its own", async () => {
    const w = await flowWorld();
    const item = w.atBuild("login");
    w.clock.advance(MINUTE);
    w.pull(7, { headRefName: `w${item.id}`, state: "MERGED", mergedAt: w.clock.nowIso(), committedDate: w.clock.nowIso() });
    w.clock.advance(10 * MINUTE);
    const edited = value(w.ledger.edit(item.id, "also fix logout"));
    value(w.ledger.done(edited.open!.id, "one"));
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ state: "done", evidence: "pr:7" });
    expect(w.ledger.list().filter((one) => one.state === "open").map((one) => one.request)).toEqual(["also fix logout"]);
  });

  it("does the same for a pull request that named the item while it had another one", async () => {
    const w = await flowWorld();
    const item = w.atBuild("login");
    w.clock.advance(MINUTE);
    w.pull(7, { headRefName: `feat/w${item.id}`, committedDate: w.clock.nowIso() });
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ node: "ci", pr: 7 });
    w.pull(8, { headRefName: `feat/w${item.id}-again`, committedDate: w.clock.nowIso() });
    await w.pass();
    w.clock.advance(MINUTE);
    w.pull(8, { state: "MERGED", mergedAt: w.clock.nowIso() });
    w.clock.advance(10 * MINUTE);
    const edited = value(w.ledger.edit(item.id, "also fix logout"));
    value(w.ledger.done(edited.open!.id, "one"));
    w.pull(7, { state: "CLOSED" });
    await w.pass();
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ state: "done", evidence: "pr:8" });
    expect(w.ledger.list().filter((one) => one.state === "open").map((one) => one.request)).toEqual(["also fix logout"]);
  });
});

describe("2: a pull request merged before the item existed", () => {
  it("does not end the item whose number it happens to name, even two minutes before", async () => {
    const w = await flowWorld();
    w.pull(7, { headRefName: "feat/w1", state: "MERGED", mergedAt: w.clock.nowIso() });
    w.clock.advance(2 * MINUTE);
    const item = w.atBuild();
    expect(item.id).toBe(1);
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ state: "open", pr: null });
  });
});

describe("3: the head a step started from", () => {
  it("is what the ledger wrote down: the same commit does not end sync, and a new push dated earlier does", async () => {
    const w = await flowWorld();
    const a = w.atBuild("A");
    const b = w.atBuild("B");
    const older = w.clock.nowIso();
    w.clock.advance(MINUTE);
    w.pull(7, { headRefName: `w${a.id}`, committedDate: w.clock.nowIso(), mergeable: "CONFLICTING" });
    w.pull(8, { headRefName: `w${b.id}`, committedDate: w.clock.nowIso(), mergeable: "CONFLICTING" });
    await w.pass();
    const sync = w.item(a.id).open!;
    expect([sync.node, w.item(b.id).node]).toEqual(["sync", "sync"]);
    w.clock.advance(MINUTE);
    w.pull(8, { headRefOid: "different", committedDate: older, mergeable: "MERGEABLE" });
    await w.pass();
    expect([w.item(a.id).open!.id, w.item(b.id).node]).toEqual([sync.id, "ci"]);
  });
});

describe("4: an error in the settings' sub-tree", () => {
  it("does not stop the pull requests of the repository", async () => {
    const w = await flowWorld({ configDir: true });
    const item = w.atBuild();
    w.pull(7, { headRefName: `w${item.id}`, checks: GREEN });
    w.setOverride((args) => {
      if (!args.some((arg) => arg.includes("config: object"))) return undefined;
      const result = answer(w.gh, args);
      const json = JSON.parse(result.stdout) as { data: { repository: Record<string, unknown> }; errors?: unknown[] };
      json.data.repository["config"] = { entries: [{ name: "flows", type: "tree", oid: "a".repeat(40), object: null }] };
      json.errors = [{ message: "tree unavailable", path: ["repository", "config", "entries", 0, "object"] }];
      return { ...result, code: 1, stdout: JSON.stringify(json) };
    });
    await w.pass();
    expect(w.item(item.id).node).toBe("merge");
  });
});

describe("5: a cto: removed on the default branch", () => {
  it("takes no work of the pass into the project, which has no CTO", async () => {
    const w = await flowWorld({ configDir: true });
    value(w.core.bindings.revoke(roleKeyFor(Role.PRIMARY_CTO, { projectId: "p1" }), "test: unbound"));
    w.gh.files = { "acme/widget": { "work.yaml": "cto: p2\n" } };
    await w.pass();
    expect(w.reader.repositories().some((repo) => repo.repositoryId === "r1" && !repo.follow)).toBe(true);
    w.gh.files["acme/widget"] = {};
    w.pull(7);
    await w.pass();
    expect(w.ledger.list().find((one) => one.origin === "pr:acme/widget#7")).toBeUndefined();
  });
});

describe("6: the item for a broken setting", () => {
  it("is made at a later pass when making it failed, and once", async () => {
    const w = await flowWorld({ configDir: true });
    w.gh.files = { "acme/widget": { "work.yaml": "ci: [broken" } };
    const failing = vi.spyOn(w.ledger, "add").mockImplementation(() => {
      throw new Error("injected: the ledger is busy");
    });
    await w.pass();
    failing.mockRestore();
    expect(w.ledger.list()).toEqual([]);
    await w.pass();
    await w.pass();
    expect(w.ledger.list().filter((one) => one.origin?.startsWith("broken:"))).toHaveLength(1);
  });
});

describe("7: a brief added or removed alone", () => {
  it("checks its flow again: the flow is used once its brief is there, and stays usable when it goes", async () => {
    const w = await flowWorld({ configDir: true });
    const files: Record<string, string> = {
      "flows/code.yaml": readFileSync(join(defaultFlowsDir(), "code.yaml"), "utf8").replace("briefs/triage.md", "briefs/custom.md"),
    };
    w.gh.files = { "acme/widget": files };
    await w.pass();
    files["flows/briefs/custom.md"] = "Custom triage";
    await w.pass();
    const lookup = w.flows.flowFor("p1", "code");
    expect(lookup.ok && lookup.brief("triage")?.text).toBe("Custom triage");
    files["flows/code.yaml"] += "\n";
    await w.pass();
    delete files["flows/briefs/custom.md"];
    await w.pass();
    const restarted = w.make().flows.flowFor("p1", "code");
    expect(restarted.ok && restarted.brief("triage")?.text).toBe("Custom triage");
    // The branch names a brief it does not have: told once, and the CTO is given it to fix.
    expect(w.problems.filter((problem) => problem.includes("brief briefs/custom.md does not exist"))).toHaveLength(2);
    expect(w.ledger.list().filter((one) => one.origin?.startsWith("broken:acme/widget:flows/code.yaml:"))).toHaveLength(2);
  });
});

describe("8: more merged pull requests than a pass reads", () => {
  it("are read on from where the last pass stopped", async () => {
    const w = await flowWorld();
    const item = w.atBuild();
    w.clock.advance(MINUTE);
    w.pull(7, { headRefName: `w${item.id}`, state: "MERGED", mergedAt: w.clock.nowIso() });
    for (let n = 0; n < 2100; n += 1) {
      w.clock.advance(1000);
      w.pull(100 + n, { state: "MERGED", createdAt: "2026-10-01T00:00:00Z", mergedAt: "2026-11-01T00:00:00Z", updatedAt: w.clock.nowIso(), checks: null });
    }
    await w.pass();
    await w.pass();
    expect(w.item(item.id)).toMatchObject({ state: "done", evidence: "pr:7" });
    expect(w.calls.filter((args) => args.includes("after=m2000"))).toHaveLength(1);
  });
});

describe("9: agentctl work list", () => {
  it("shows the repository and the checkout of an item in another repository", async () => {
    const socketPath = join(tempDir("acp-wl-"), "w.sock");
    const row = { item: "w1", project: "p1", repository: "acme/lib", checkout: "/projects/lib", title: "fix", node: "build", step: "w1.2", waiting: "cto", pr: null };
    const server = createServer((socket) => socket.once("data", () => socket.end(`${JSON.stringify({ allowed: true, value: [row] })}\n`)));
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    let output = "";
    try {
      const code = await runWorkCommand(["list"], { socketPath, stdout: { write: (text: string) => { output += text; } }, stderr: process.stderr, readStdin: async () => "" });
      expect(code).toBe(0);
    } finally {
      server.close();
    }
    expect(output).toContain("acme/lib");
    expect(output).toContain("/projects/lib");
  });
});
