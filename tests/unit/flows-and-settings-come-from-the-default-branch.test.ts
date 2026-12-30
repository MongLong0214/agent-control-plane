import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { Role } from "../../src/domain/types.ts";
import { defaultFlowsDir } from "../../src/flow/flow-file.ts";
import type { WorkItem } from "../../src/flow/ledger.ts";
import { copyPath, copyVersion } from "../../src/flow/repo-config.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { bindReady, flowWorld, value } from "../helpers/flow-world.ts";

afterAll(cleanupTempDirs);

/**
 * A GitHub repository's flows and settings come from its default branch (packet J §2): `work.yaml`, `flows/*.yaml` and
 * `flows/briefs/*.md` under `.agent-control-plane/` are read in the pass's query, ids first and contents when an id changed,
 * and kept whole under `<state dir>/repo-config/<repository id>/`, which `FlowSource` and `ProjectSettings` read.
 */

const SHIPPED = readFileSync(join(defaultFlowsDir(), "code.yaml"), "utf8");
/** The shipped code flow with triage's `one` renamed. */
const codeWith = (outcome: string): string => SHIPPED.replace("next: { one: build,", `next: { ${outcome}: build,`);
const down = (args: readonly string[]) =>
  args[1] === "graphql" && !args.some((arg) => arg.includes("defaultBranchRef")) ? { code: 1, stdout: "", stderr: "gh: Bad gateway (HTTP 502)", failure: null } : undefined;

const world = async () => {
  const w = await flowWorld({ configDir: true });
  w.gh.files = { "acme/widget": {}, "acme/other": {} };
  const files = w.gh.files["acme/widget"]!;
  const step = (title: string, outcome: string) => {
    const item = w.add(title);
    return w.ledger.done(item.open!.id, outcome);
  };
  /** What the CTO is shown of the item's open step. */
  const text = (item: WorkItem) => {
    w.delivery.deliverOpenSteps();
    return w.rows(`work-step:${item.open!.id}:`)[0]!.payload.text;
  };
  return { ...w, files, step, text, copy: copyPath(w.configDir!, "r1") };
};

describe("flows and settings from the default branch", () => {
  it("uses a change merged on the default branch at the next step opened, and not the checkout", async () => {
    const w = await world();
    // The checkout says something else: it is not read for a GitHub repository.
    mkdirSync(join(w.checkouts["r1"]!, ".agent-control-plane", "flows"), { recursive: true });
    writeFileSync(join(w.checkouts["r1"]!, ".agent-control-plane", "flows", "code.yaml"), codeWith("from-the-checkout"));
    w.files["flows/code.yaml"] = codeWith("straight");
    w.files["flows/briefs/triage.md"] = "목표\nTriage as the default branch says.\n";
    await w.pass();
    const item = w.add("by the branch");
    expect(w.text(item)).toContain("Triage as the default branch says.");
    expect(value(w.ledger.done(item.open!.id, "straight"))).toMatchObject({ node: "build" });
    expect(w.step("not the checkout", "from-the-checkout")).toMatchObject({ allowed: false });

    w.files["flows/code.yaml"] = codeWith("onward");
    await w.pass();
    expect(w.step("after the merge", "straight")).toMatchObject({ allowed: false });
    expect(value(w.step("after the merge", "onward"))).toMatchObject({ node: "build" });

    // Settings too.
    w.files["work.yaml"] = "ci: none\n";
    await w.pass();
    const built = value(w.step("no CI", "onward"));
    w.pull(7, { headRefName: `feat/w${built.id}`, checks: null });
    await w.pass();
    expect(w.item(built.id).node).toBe("landing");
  });

  it("keeps the copy while GitHub cannot be read, and with none yet uses the shipped flow, the first step saying so once", async () => {
    const w = await world();
    w.files["flows/code.yaml"] = codeWith("straight");
    w.files["work.yaml"] = "ci: none\n";
    await w.pass();
    w.setOverride(down);
    w.files["flows/code.yaml"] = codeWith("onward");
    await w.pass();
    expect(value(w.step("GitHub is down", "straight"))).toMatchObject({ node: "build" });
    w.setOverride(null);

    // A repository read for the first time while GitHub is down has no copy: the shipped flow, said once.
    const other = await world();
    rmSync(other.copy, { force: true });
    other.setOverride(down);
    other.files["flows/code.yaml"] = codeWith("straight");
    await other.pass();
    const first = other.add("first");
    const line = "acme/widget's own flows have not been read from GitHub yet, so this step follows ACP's shipped code flow.";
    expect(other.text(first)).toContain(line);
    const second = other.add("second");
    expect(other.text(second)).not.toContain(line);
    const built = value(other.ledger.done(first.open!.id, "one"));
    expect(other.text(built)).not.toContain(line);
    other.setOverride(null);
    await other.pass();
    expect(value(other.step("read now", "straight"))).toMatchObject({ node: "build" });
  });

  it("keeps the last good version of a broken file, reports it once and gives the CTO one item, across a restart", async () => {
    const w = await world();
    w.files["flows/code.yaml"] = codeWith("straight");
    w.files["work.yaml"] = "ci: none\n";
    await w.pass();
    w.files["flows/code.yaml"] = "flow: code\nnodes: [broken";
    w.files["work.yaml"] = "ci: [x\n";
    await w.pass();
    await w.pass();
    const restarted = w.make();
    await restarted.reader.start();
    await restarted.reader.readNow("acme/widget");
    expect(value(w.step("last good flow", "straight"))).toMatchObject({ node: "build" });
    const reports = w.problems.filter((problem) => problem.includes("does not read"));
    expect(reports).toHaveLength(2);
    expect(reports.every((problem) => problem.includes("its last good version stays in use"))).toBe(true);
    const items = w.ledger.list().filter((one) => one.origin?.startsWith("broken:"));
    expect(items.map((one) => [one.title, one.projectId, one.node])).toEqual([
      [".agent-control-plane/flows/code.yaml of acme/widget does not read", "p1", "triage"],
      [".agent-control-plane/work.yaml of acme/widget does not read", "p1", "triage"],
    ]);
    // The last good settings stay too: a PR with no checks passes.
    const built = value(w.step("ci none stays", "straight"));
    w.pull(7, { headRefName: `feat/w${built.id}`, checks: null });
    await w.pass();
    expect(w.item(built.id).node).toBe("landing");
    // Fixed on the branch: used again, nothing more said.
    w.files["flows/code.yaml"] = codeWith("onward");
    await w.pass();
    expect(value(w.step("fixed", "onward"))).toMatchObject({ node: "build" });
    expect(w.ledger.list().filter((one) => one.origin?.startsWith("broken:"))).toHaveLength(2);
  });

  it("drops from the copy a file deleted on the default branch", async () => {
    const w = await world();
    w.files["flows/code.yaml"] = codeWith("straight");
    w.files["flows/briefs/triage.md"] = "목표\nThe branch's triage.\n";
    await w.pass();
    expect(value(w.step("while it is there", "straight"))).toMatchObject({ node: "build" });
    delete w.files["flows/code.yaml"];
    delete w.files["flows/briefs/triage.md"];
    await w.pass();
    expect(existsSync(join(w.copy, "flows", "code.yaml"))).toBe(false);
    const item = w.add("shipped again");
    expect(w.text(item)).not.toContain("The branch's triage.");
    expect(w.ledger.done(item.open!.id, "straight")).toMatchObject({ allowed: false });
    expect(value(w.ledger.done(item.open!.id, "one"))).toMatchObject({ node: "build" });
  });

  it("reads a repository with 40 briefs in one query of contents, and then only what changed", async () => {
    const w = await world();
    for (let n = 0; n < 40; n += 1) w.files[`flows/briefs/b${n}.md`] = `brief ${n}\n`;
    w.files["flows/code.yaml"] = codeWith("straight");
    const contents = () => w.calls.filter((call) => call.some((arg) => arg.startsWith("query=") && arg.includes("object(oid:")));
    await w.pass();
    expect(contents()).toHaveLength(1);
    expect(readdirSync(join(w.copy, "flows", "briefs"))).toHaveLength(40);
    await w.pass();
    expect(contents()).toHaveLength(1);
    w.files["flows/briefs/b7.md"] = "brief 7, changed\n";
    await w.pass();
    expect(contents()).toHaveLength(2);
    expect(contents()[1]!.find((arg) => arg.startsWith("query="))!.match(/object\(oid:/gu)).toHaveLength(1);
    expect(readFileSync(join(w.copy, "flows", "briefs", "b7.md"), "utf8")).toBe("brief 7, changed\n");
  });

  it("swaps the copy whole, and clears what a kill in the middle of a write left", async () => {
    const w = await world();
    w.files["flows/code.yaml"] = codeWith("straight");
    await w.pass();
    const versions = join(w.configDir!, ".versions");
    mkdirSync(join(versions, "r1.0-dead"), { recursive: true });
    writeFileSync(join(versions, "r1.0-dead", "work.yaml"), "half written\n");
    w.files["work.yaml"] = "ci: none\n";
    await w.pass();
    expect(readdirSync(versions).filter((name) => name.startsWith("r1."))).toEqual([copyVersion(w.configDir!, "r1")!.split("/").pop()]);
    expect(readFileSync(join(w.copy, "work.yaml"), "utf8")).toBe("ci: none\n");
  });

  it("reads the flows of a repository not on GitHub from its checkout", async () => {
    const w = await world();
    const local = tempDir("acp-flow-local-");
    w.db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('p3', 'p3', ?)", [w.clock.nowIso()]);
    w.db.run("INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r3', 'git:example.com/acme/local', ?, 'p3', 'primary', ?)", [local, w.clock.nowIso()]);
    mkdirSync(join(local, ".agent-control-plane", "flows"), { recursive: true });
    writeFileSync(join(local, ".agent-control-plane", "flows", "code.yaml"), codeWith("local"));
    const item = value(w.ledger.add({ projectId: "p3", title: "local", request: "local" }));
    expect(value(w.ledger.done(item.open!.id, "local"))).toMatchObject({ node: "build" });
  });

  it("reads the settings of a primary repository nobody works on yet, so a cto: merged there is seen", async () => {
    const w = await world();
    w.db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('p3', 'p3', ?)", [w.clock.nowIso()]);
    w.db.run("INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r3', 'github:acme/third', ?, 'p3', 'primary', ?)", [tempDir("acp-flow-third-"), w.clock.nowIso()]);
    w.gh.repositories["acme/third"] = [];
    w.gh.files!["acme/third"] = {};
    await w.reader.readAll();
    expect(w.reader.repositories().map((repo) => repo.repositoryId)).toEqual(["r1", "r2"]);
    w.gh.files!["acme/third"]["work.yaml"] = "cto: p1\n";
    await w.reader.readAll();
    expect(w.reader.repositories().map((repo) => repo.repositoryId)).toEqual(["r1", "r2", "r3"]);
    w.clock.advance(60_000);
    w.pull(5, { headRefName: "plain", title: "Third fix" }, "acme/third");
    await w.reader.readNow("acme/third");
    expect(w.ledger.list().find((one) => one.origin === "pr:acme/third#5")).toMatchObject({ projectId: "p1", repositoryId: "r3" });
    // A CTO of its own later: read for its PRs as any other.
    bindReady(w.core, Role.PRIMARY_CTO, "p3");
    expect(w.reader.repositories().map((repo) => repo.repositoryId)).toContain("r3");
  });
});
