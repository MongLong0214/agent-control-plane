import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { systemClock } from "../../src/core/clock.ts";
import { AuditLog } from "../../src/db/audit.ts";
import { Db } from "../../src/db/database.ts";
import { runHandler } from "../../src/flow/effects/run.ts";
import { FlowSource } from "../../src/flow/flow-source.ts";
import { WorkLedger } from "../../src/flow/ledger.ts";
import { WorkService } from "../../src/flow/work-service.ts";
import { isWithin, LIVE_STATE_ROOT } from "../helpers/live-state-root.ts";
import { seedCeo } from "../helpers/ceo-in-ledger.ts";
import { seedActor } from "../helpers/fixtures.ts";
import { writeFakeTools } from "./fake-project-tools.ts";

/**
 * docs/prd/FLOW_ENGINE_PRD.md §13.15 for the two commands the project flow runs: `agentctl project create` and `agentctl cto
 * create`, real processes over a real ACP database, with fake `gh`, `buzz`, `claude` and `tmux` first on PATH
 * (`fake-project-tools.ts`). Each command is killed right after every one of its outward steps in turn and run again until
 * it finishes, and then the world holds one of each. Never the real GitHub, a relay, ~/.claude or a real tmux server.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const roots: string[] = [];
const children: ChildProcess[] = [];

const stopFakes = (root: string): void => {
  const panes = join(root, "tmux", "panes.json");
  if (!existsSync(panes)) return;
  for (const pane of JSON.parse(readFileSync(panes, "utf8")) as Array<{ pid: number }>) {
    try {
      // A pane is the launcher's shell and claude under it, in a group of their own.
      process.kill(-pane.pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
};

afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});
afterAll(() => {
  for (const root of roots) {
    stopFakes(root);
    rmSync(root, { recursive: true, force: true });
  }
});

interface World {
  root: string;
  state: string;
  env: NodeJS.ProcessEnv;
  file: string;
}

const PROJECT = `
name: widget
visibility: private
description: A widget that counts words in a text file.
requirements:
  - It prints the number of words in a file it is given.
milestones:
  - title: First
    description: Count words.
issues:
  - title: Count the words of one file
    body: Print the count for a path given on the command line.
    milestone: First
    labels: [feature]
  - title: Say what is wrong with a missing file
    milestone: First
private:
  notes: The owner wants this finished before the holidays.
`;

const world = (project = PROJECT): World => {
  const root = mkdtempSync(join("/tmp", "acp-project-"));
  roots.push(root);
  expect(isWithin(root, LIVE_STATE_ROOT)).toBe(false);
  const state = join(root, ".agent-control-plane");
  mkdirSync(state, { recursive: true });
  const seeded = new Db(join(state, "state.sqlite"));
  seedCeo(seeded, "c".repeat(64));
  seeded.close();
  const bin = join(root, "bin");
  writeFakeTools(bin);
  writeFileSync(join(bin, "package.json"), '{ "type": "module" }\n');
  const keys = join(root, ".hermes", "bridge", "keys");
  mkdirSync(keys, { recursive: true });
  writeFileSync(join(keys, "owner.pub"), `${"a".repeat(64)}\n`);
  writeFileSync(join(keys, "ceo.pub"), `${"c".repeat(64)}\n`);
  writeFileSync(join(root, ".claude.json"), "{}\n");
  writeFileSync(join(root, "gh.json"), JSON.stringify({ viewer: "acme", repos: {} }));
  const file = join(root, "project.yaml");
  writeFileSync(file, project);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    ACP_STATE_DIR: state,
    PATH: `${bin}:/usr/bin:/bin`,
    FAKE_GH_STATE: join(root, "gh.json"),
    FAKE_BUZZ_STATE: join(root, "buzz.json"),
    FAKE_TMUX_DIR: join(root, "tmux"),
    FAKE_CLAUDE_LOG: join(root, "claude.jsonl"),
    FAKE_WRITES: join(root, "writes"),
    ACP_BUZZ_RELAY_URL: "wss://relay.example.invalid/",
    ACP_BUZZ_ADMISSION_COMMAND: JSON.stringify([join(bin, "admit")]),
  };
  for (const name of [
    "CLAUDE_CONFIG_DIR", "ACP_CLAUDE_BINARY", "ACP_RESOLVED_CLAUDE_BINARY", "ACP_BUZZ_BINARY", "ACP_RESOLVED_BUZZ_BINARY", "BUZZ_PRIVATE_KEY",
    "BUZZ_RELAY_URL", "GH_TOKEN", "GITHUB_TOKEN", "ACP_OPERATOR_TOKEN", "ACP_OPERATOR_TOKEN_FILE", "TMUX", "TMUX_PANE",
  ]) delete env[name];
  return { root, state, env, file };
};

interface Run { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }

const agentctl = (w: World, args: string[], more: NodeJS.ProcessEnv = {}): Promise<Run> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "src/cli/agentctl.ts"), ...args], { cwd: ROOT, env: { ...w.env, ...more }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });

/** Every change a fake made, one line each. */
const writes = (w: World): number => (existsSync(join(w.root, "writes")) ? readFileSync(join(w.root, "writes"), "utf8").trim().split("\n").filter(Boolean).length : 0);

/**
 * Runs the command until it finishes, killed once right after each of its outward steps (each change a fake makes that
 * no earlier run made). Answers how many times it was killed.
 */
const killedAtEveryStep = async (w: World, args: string[]): Promise<number> => {
  for (let kills = 0; kills < 60; kills += 1) {
    const run = await agentctl(w, args, { FAKE_KILL_SEEN: join(w.root, "killed") });
    if (run.signal === null) {
      expect(run.code, `${run.stdout}\n${run.stderr}`).toBe(0);
      return kills;
    }
    expect(run.signal, `${run.stdout}\n${run.stderr}`).toBe("SIGKILL");
  }
  throw new Error("the command never finished");
};

interface GhRepo {
  default_branch: string;
  private: boolean;
  description: string;
  objects: Record<string, { type: string; message: string; tree: Record<string, string>; parents: string[] }>;
  refs: Record<string, string>;
  labels: Array<{ name: string }>;
  milestones: Array<{ title: string }>;
  issues: Array<{ title: string; body: string; milestone?: number }>;
  rulesets: Array<{ name: string; rules: Array<{ type: string }>; conditions: { ref_name: { include: string[] } } }>;
}
const gh = (w: World): { repos: Record<string, GhRepo> } => JSON.parse(readFileSync(join(w.root, "gh.json"), "utf8")) as { repos: Record<string, GhRepo> };

const expectOneProject = (w: World): void => {
  const repos = gh(w).repos;
  expect(Object.keys(repos)).toEqual(["acme/widget"]);
  const repo = repos["acme/widget"]!;
  // On main the README-only start an empty repository needs, then the first commit with both files; dev beside it and the default.
  const head = repo.objects[repo.refs["main"]!]!;
  expect(head.message).toContain("ACP-Project: acme/widget");
  expect(Object.keys(head.tree).sort()).toEqual(["README.md", "docs/PRD.md"]);
  expect(head.tree["README.md"]).toContain("A widget that counts words");
  expect(head.parents).toHaveLength(1);
  const start = repo.objects[head.parents[0]!]!;
  expect([start.parents, Object.keys(start.tree)]).toEqual([[], ["README.md"]]);
  expect(repo.refs["dev"]).toBe(repo.refs["main"]);
  expect(repo.default_branch).toBe("dev");
  expect(repo.private).toBe(true);
  expect(repo.labels.map((one) => one.name)).toEqual(["feature"]);
  expect(repo.milestones.map((one) => one.title)).toEqual(["First"]);
  expect(repo.issues.map((one) => one.title)).toEqual(["Count the words of one file", "Say what is wrong with a missing file"]);
  expect(repo.issues.every((one) => one.milestone === 1)).toBe(true);
  // One ruleset of its own against force pushes and deletion of both branches; no protection replaced.
  expect(repo.rulesets.map((one) => [one.name, one.rules.map((rule) => rule.type), one.conditions.ref_name.include]))
    .toEqual([["No force push or deletion of main and dev", ["deletion", "non_fast_forward"], ["refs/heads/main", "refs/heads/dev"]]]);
  // Nothing private reached GitHub.
  expect(JSON.stringify(repo)).not.toContain("holidays");
};

/** Rows written to the ledger as another command (`work add`, `cto create`) would have written them. */
const write = (w: World, ...rows: Array<[string, unknown[]]>): void => {
  const db = new Database(join(w.state, "state.sqlite"));
  try {
    for (const [sql, params] of rows) db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
};

const query = <T>(w: World, sql: string, params: unknown[] = []): T[] => {
  const db = new Database(join(w.state, "state.sqlite"), { readonly: true });
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
};

interface Buzz { users: Record<string, string>; channels: Array<{ channel_id: string; name: string; members: Array<{ pubkey: string; role: string }> }>; admitted: string[] }
const buzz = (w: World): Buzz => JSON.parse(readFileSync(join(w.root, "buzz.json"), "utf8")) as Buzz;
const launches = (w: World): Array<{ uuid: string; mode: string; prompt: string }> =>
  existsSync(join(w.root, "claude.jsonl")) ? readFileSync(join(w.root, "claude.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { uuid: string; mode: string; prompt: string }) : [];

const expectOneCto = (w: World, projectId: string, checkout: string): void => {
  const entitlements = query<{ session_uuid: string; buzz_actor_id: string; buzz_address: string }>(w, "SELECT * FROM canonical_session_entitlements WHERE project_id = ?", [projectId]);
  expect(entitlements).toHaveLength(1);
  const [binding] = entitlements;
  expect(query(w, "SELECT 1 FROM repositories WHERE identity = 'github:acme/widget' AND project_id = ? AND checkout_path = ?", [projectId, checkout])).toHaveLength(1);
  expect(existsSync(join(checkout, ".git"))).toBe(true);
  const b = buzz(w);
  expect(new Set(b.admitted)).toEqual(new Set([binding!.buzz_actor_id]));
  expect(b.users[binding!.buzz_actor_id]).toBe(`cto-${projectId}`);
  expect(b.channels).toHaveLength(1);
  expect(b.channels[0]!.channel_id).toBe(binding!.buzz_address);
  expect(new Map(b.channels[0]!.members.map((m) => [m.pubkey, m.role]))).toEqual(new Map([[binding!.buzz_actor_id, "owner"], ["a".repeat(64), "owner"], ["c".repeat(64), "admin"]]));
  const key = join(w.root, ".hermes", "bridge", "keys", `cto-${projectId}.priv`);
  expect(statSync(key).mode & 0o777).toBe(0o600);
  const roster = JSON.parse(readFileSync(join(w.root, ".hermes", "bridge", "required-mentions.json"), "utf8")) as { channels: Record<string, { acp_project_id: string; peer: { pubkey: string } }> };
  expect(Object.keys(roster.channels)).toEqual([binding!.buzz_address]);
  expect(roster.channels[binding!.buzz_address]).toMatchObject({ acp_project_id: projectId, peer: { pubkey: binding!.buzz_actor_id } });
  // One conversation, started new with the channel and the first prompt, and trusted beforehand.
  const started = launches(w);
  expect(new Set(started.map((one) => one.uuid))).toEqual(new Set([binding!.session_uuid]));
  expect(started.filter((one) => one.mode === "new")).toHaveLength(started.length);
  expect(started[0]!.prompt).toContain(`CTO of ${projectId}`);
  expect(started[0]!.prompt).toContain(join(w.state, "projects", projectId, "private-notes.md"));
  const config = JSON.parse(readFileSync(join(w.root, ".claude.json"), "utf8")) as { projects: Record<string, { hasTrustDialogAccepted?: boolean; mcpServers?: Record<string, { args: string[] }> }> };
  const folder = realpathSync(checkout);
  expect(config.projects[folder]?.hasTrustDialogAccepted).toBe(true);
  expect(config.projects[folder]?.mcpServers?.["acp-cto"]?.args).toContain(binding!.session_uuid);
  expect(readFileSync(join(w.state, "projects", projectId, "private-notes.md"), "utf8")).toContain("holidays");
  const receipts = readFileSync(join(w.state, "buzz-channel", `${projectId}.receipts.jsonl`), "utf8");
  expect(receipts).toContain("registered");
};

describe("agentctl project create", () => {
  it("killed right after each outward step, the next run finishes, and there is one of each; another run makes nothing", async () => {
    const w = world();
    const kills = await killedAtEveryStep(w, ["project", "create", w.file]);
    expect(kills).toBeGreaterThanOrEqual(12);
    expectOneProject(w);
    const before = writes(w);
    const again = await agentctl(w, ["project", "create", w.file]);
    expect(again.code, again.stderr).toBe(0);
    expect(writes(w)).toBe(before);
    expectOneProject(w);
  }, 300_000);

  it("goes on after GitHub could not be reached", async () => {
    const w = world();
    const down = await agentctl(w, ["project", "create", w.file], { FAKE_GH_DOWN: "1" });
    expect(down.code).toBe(1);
    expect(down.stderr).toContain("error connecting");
    const up = await agentctl(w, ["project", "create", w.file]);
    expect(up.code, up.stderr).toBe(0);
    expectOneProject(w);
  }, 120_000);

  it("refuses a name taken by a repository this file did not make, and touches it not", async () => {
    const w = world();
    const theirs = { owner: "acme", name: "widget", private: false, description: "theirs", default_branch: "main", node_id: "R_x", objects: { c1: { type: "commit", message: "Initial commit", tree: { "a.txt": "x" }, parents: [] } }, refs: { main: "c1" }, labels: [], milestones: [], issues: [], protection: {} };
    writeFileSync(join(w.root, "gh.json"), JSON.stringify({ viewer: "acme", repos: { "acme/widget": theirs } }));
    const run = await agentctl(w, ["project", "create", w.file]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("did not make it");
    expect(gh(w).repos["acme/widget"]).toEqual(theirs);
  }, 60_000);

  it("leaves untouched an empty repository somebody reserved, one registered with another project, and one whose visibility differs", async () => {
    const reserved = world();
    const empty = { owner: "acme", name: "widget", private: true, description: "Reserved", default_branch: "main", node_id: "R_reserved", created_at: new Date().toISOString(), objects: {}, refs: {}, labels: [], milestones: [], issues: [], protection: {}, rulesets: [] };
    writeFileSync(join(reserved.root, "gh.json"), JSON.stringify({ viewer: "acme", repos: { "acme/widget": empty } }));
    const refused = await agentctl(reserved, ["project", "create", reserved.file]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("did not make it");
    expect(gh(reserved).repos["acme/widget"]).toEqual(empty);

    const other = world(PROJECT.replace("name: widget", "name: widget\nproject: first"));
    expect((await agentctl(other, ["project", "create", other.file])).code).toBe(0);
    // Its CTO registered it with project first; this Mac's mark of the create does not make it second's.
    write(other, ["INSERT INTO projects (project_id, name, created_at) VALUES ('first', 'first', 't'), ('second', 'second', 't')", []],
      ["INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r1', 'github:acme/widget', '/nowhere', 'first', 'primary', 't')", []]);
    const made = gh(other);
    writeFileSync(other.file, PROJECT.replace("name: widget", "name: widget\nproject: second").replace("visibility: private", "visibility: public"));
    for (const item of [{}, { ACP_WORK_PROJECT: "second" }]) {
      const second = await agentctl(other, ["project", "create", other.file], item);
      expect(second.code).toBe(1);
      expect(second.stderr).toContain("registered with project first");
      expect(gh(other)).toEqual(made);
    }

    writeFileSync(other.file, PROJECT.replace("name: widget", "name: widget\nproject: first").replace("visibility: private", "visibility: public"));
    const visibility = await agentctl(other, ["project", "create", other.file]);
    expect(visibility.code).toBe(1);
    expect(visibility.stderr).toContain("never changes the visibility");
    expect(gh(other)).toEqual(made);
  }, 120_000);

  it("leaves the name to nobody after a create GitHub refused, and takes no repository made right after one it did not answer", async () => {
    // Refused: nothing was made, and the name holds no project; another project makes it once the first is retired.
    const w = world();
    write(w, ["INSERT INTO projects (project_id, name, created_at) VALUES ('old', 'Old', 't'), ('new', 'New', 't')", []]);
    const markFile = join(w.state, "repositories", "acme", "widget.json");
    const refused = await agentctl(w, ["project", "create", w.file], { ACP_WORK_PROJECT: "old", FAKE_GH_REFUSE_CREATE: "1" });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("GitHub answered 403");
    expect(existsSync(markFile)).toBe(false);
    write(w, ["UPDATE projects SET retired_at = 'u' WHERE project_id = 'old'", []]);
    const next = await agentctl(w, ["project", "create", w.file], { ACP_WORK_PROJECT: "new" });
    expect(next.code, next.stderr).toBe(0);
    expectOneProject(w);

    // A 5xx: what GitHub did is not known, so the create's token stays, and a repository somebody made after is not ours.
    const u = world();
    const unknown = await agentctl(u, ["project", "create", u.file], { FAKE_GH_REFUSE_CREATE: "502" });
    expect(unknown.code).toBe(1);
    expect(JSON.parse(readFileSync(join(u.state, "repositories", "acme", "widget.json"), "utf8"))).toMatchObject({ nodeId: null, token: expect.stringMatching(/^acp-create-/u) });
    const theirs = { owner: "acme", name: "widget", private: true, description: "Another team", default_branch: "main", node_id: "R_other", created_at: new Date().toISOString(), objects: { abc: { type: "commit", message: "Team release", tree: { "README.md": "Their docs" }, parents: [] } }, refs: { main: "abc" }, labels: [], milestones: [], issues: [], protection: {}, rulesets: [] };
    writeFileSync(join(u.root, "gh.json"), JSON.stringify({ viewer: "acme", repos: { "acme/widget": theirs } }));
    const run = await agentctl(u, ["project", "create", u.file]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("does not carry that create's token");
    expect(gh(u).repos["acme/widget"]).toEqual(theirs);
  }, 120_000);

  it("fails, and changes nothing, when its ruleset was disabled", async () => {
    const w = world();
    expect((await agentctl(w, ["project", "create", w.file])).code).toBe(0);
    const state = gh(w);
    (state.repos["acme/widget"]!.rulesets[0] as unknown as { enforcement: string }).enforcement = "disabled";
    writeFileSync(join(w.root, "gh.json"), JSON.stringify(state));
    const again = await agentctl(w, ["project", "create", w.file]);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("it is disabled");
    expect(gh(w)).toEqual(state);
  }, 120_000);

  it("writes the first documents once: a main that is the first commit is there, and an unanswered comparison stops", async () => {
    const w = world();
    expect((await agentctl(w, ["project", "create", w.file])).code).toBe(0);
    writeFileSync(w.file, `${PROJECT}readme: A changed draft.\n`);
    const before = gh(w);
    const same = await agentctl(w, ["project", "create", w.file], { FAKE_GH_COMPARE_404: "1" });
    expect(same.code, same.stderr).toBe(0);
    expect(gh(w).repos["acme/widget"]!.refs["main"]).toBe(before.repos["acme/widget"]!.refs["main"]);
    // A commit on main since: the comparison is needed, and GitHub does not answer it.
    const state = gh(w);
    const repo = state.repos["acme/widget"]!;
    repo.objects["d".repeat(40)] = { type: "commit", message: "Later", tree: repo.objects[repo.refs["main"]!]!.tree, parents: [repo.refs["main"]!] };
    repo.refs["main"] = "d".repeat(40);
    writeFileSync(join(w.root, "gh.json"), JSON.stringify(state));
    const unsure = await agentctl(w, ["project", "create", w.file], { FAKE_GH_COMPARE_404: "1" });
    expect(unsure.code).toBe(1);
    expect(unsure.stderr).toContain("could not be told");
    expect(gh(w)).toEqual(state);
  }, 120_000);

  it("leaves a long main as it is and only moves branches forward", async () => {
    const w = world();
    expect((await agentctl(w, ["project", "create", w.file])).code).toBe(0);
    // A hundred and one commits on main since: the first commit is far down, and still an ancestor.
    const state = gh(w);
    const repo = state.repos["acme/widget"]!;
    let head = repo.refs["main"]!;
    for (let n = 1; n <= 101; n += 1) {
      const id = `c${String(n).padStart(39, "0")}`;
      repo.objects[id] = { type: "commit", message: `Release ${n}`, tree: repo.objects[head]!.tree, parents: [head] };
      head = id;
    }
    repo.refs["main"] = head;
    writeFileSync(join(w.root, "gh.json"), JSON.stringify(state));
    const before = writes(w);
    const again = await agentctl(w, ["project", "create", w.file]);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toContain("first commit: there");
    expect(writes(w)).toBe(before);
    expect(gh(w).repos["acme/widget"]!.refs["main"]).toBe(head);
  }, 120_000);

  it("refuses private text in the public part, and says each mistake of a broken file at once", async () => {
    const leaked = world(PROJECT.replace("Print the count for a path given on the command line.", "The owner wants this finished before the holidays."));
    const run = await agentctl(leaked, ["project", "create", leaked.file]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("The owner wants this finished before the holidays.");
    expect(run.stderr).toContain("issues[0].body");
    expect(existsSync(join(leaked.root, "gh.json.calls"))).toBe(false);

    const broken = world(PROJECT.replace("visibility: private", "visibility: secret").replace(/^description: .*$/mu, "").replace("milestone: First\n    labels", "milestone: Second\n    labels"));
    const bad = await agentctl(broken, ["project", "create", broken.file]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("visibility");
    expect(bad.stderr).toContain("description");
    expect(bad.stderr).toContain("issues[0].milestone: Second");
    expect(existsSync(join(broken.root, "gh.json.calls"))).toBe(false);
  }, 60_000);
});

describe("agentctl cto create", () => {
  it("killed right after each outward step, the next run finishes with one checkout, identity, room, conversation and binding", async () => {
    const w = world();
    expect((await agentctl(w, ["project", "create", w.file])).code).toBe(0);
    const kills = await killedAtEveryStep(w, ["cto", "create", w.file]);
    expect(kills).toBeGreaterThanOrEqual(8);
    const checkout = join(w.root, "projects", "widget");
    expectOneCto(w, "widget", checkout);
    const before = { writes: writes(w), launches: launches(w).length };
    const again = await agentctl(w, ["cto", "create", w.file]);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toContain("runs with its channel");
    expect(writes(w)).toBe(before.writes);
    expect(launches(w)).toHaveLength(before.launches);
    expectOneCto(w, "widget", checkout);
  }, 300_000);

  it("goes on after the relay was down and after claude was missing", async () => {
    const w = world();
    expect((await agentctl(w, ["project", "create", w.file])).code).toBe(0);
    const down = await agentctl(w, ["cto", "create", w.file], { FAKE_BUZZ_DOWN: "1" });
    expect(down.code).toBe(1);
    expect(down.stderr).toContain("relay");
    const noClaude = await agentctl(w, ["cto", "create", w.file], { ACP_CLAUDE_BINARY: join(w.root, "no-such-claude") });
    expect(noClaude.code).toBe(1);
    expect(noClaude.stderr).toContain("no-such-claude");
    const up = await agentctl(w, ["cto", "create", w.file]);
    expect(up.code, up.stderr).toBe(0);
    expectOneCto(w, "widget", join(w.root, "projects", "widget"));
  }, 180_000);

  it("resumes the conversation it started, not a new one, when the folder's name has a dot or an underscore", async () => {
    const w = world(PROJECT.replace("name: widget", "name: wid_get.app"));
    expect((await agentctl(w, ["project", "create", w.file])).code).toBe(0);
    expect((await agentctl(w, ["cto", "create", w.file])).code).toBe(0);
    // The conversation stops, as after a crash; its transcript stays where Claude Code keeps it.
    stopFakes(w.root);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const again = await agentctl(w, ["cto", "create", w.file]);
    expect(again.code, again.stderr).toBe(0);
    const started = launches(w);
    expect(started.map((one) => one.mode)).toEqual(["new", "resume"]);
    expect(new Set(started.map((one) => one.uuid)).size).toBe(1);
  }, 120_000);

  it("makes the repository and the CTO of the project item the engine runs them for, by its id alone, whatever the file names", async () => {
    const w = world(PROJECT.replace("name: widget", "name: widget\nproject: Word Counter"));
    // `work add --flow project "Word Counter"` registered the item's project under its title; another project is named
    // like that id.
    write(w, ["INSERT INTO projects (project_id, name, created_at) VALUES ('word-counter', 'Word Counter', 't'), ('old', 'word-counter', 't')", []]);
    const item = { ACP_WORK_PROJECT: "word-counter" };
    expect((await agentctl(w, ["project", "create", w.file], item)).code).toBe(0);
    expect(JSON.parse(readFileSync(join(w.state, "repositories", "acme", "widget.json"), "utf8"))).toMatchObject({ project: "word-counter" });
    const run = await agentctl(w, ["cto", "create", w.file], item);
    expect(run.code, run.stderr).toBe(0);
    expect(query(w, "SELECT project_id FROM projects ORDER BY project_id")).toEqual([{ project_id: "old" }, { project_id: "word-counter" }]);
    expectOneCto(w, "word-counter", join(w.root, "projects", "widget"));
  }, 120_000);

  it("makes nothing for a project item whose project is not there or was retired, and takes no project of that name", async () => {
    const w = world();
    write(w, ["INSERT INTO projects (project_id, name, created_at, retired_at) VALUES ('books', 'Books', 't', 'u'), ('other', 'books', 't', NULL)", []]);
    const refused = async (command: string, item: string): Promise<void> => {
      const run = await agentctl(w, [command, "create", w.file], { ACP_WORK_PROJECT: item });
      expect(run.code).toBe(1);
      expect(run.stderr).toContain(`project ${item}, whose item this run is for, is not there or was retired; nothing was changed`);
    };
    await refused("project", "books");
    await refused("project", "nobody");
    expect(gh(w).repos).toEqual({});
    // The repository made by hand meanwhile: the CTO of a retired project is not made either, nor one of its name.
    expect((await agentctl(w, ["project", "create", w.file])).code).toBe(0);
    await refused("cto", "books");
    expect(query(w, "SELECT 1 FROM repositories UNION ALL SELECT 1 FROM canonical_session_entitlements")).toEqual([]);
    expect(existsSync(join(w.root, "buzz.json"))).toBe(false);
  }, 120_000);

  it("goes on with the repository its create made, by the create's token, when the mark names the project by its name and has no id", async () => {
    const w = world(PROJECT.replace("name: widget", "name: widget\nproject: Books"));
    write(w, ["INSERT INTO projects (project_id, name, created_at) VALUES ('books', 'Books', 't')", []]);
    // A build that marked the project by its name, killed right after GitHub made the repository.
    const killed = await agentctl(w, ["project", "create", w.file], { FAKE_KILL_SEEN: join(w.root, "killed") });
    expect(killed.signal).toBe("SIGKILL");
    // As the previous build wrote it: the project by its name, and no id.
    const markFile = join(w.state, "repositories", "acme", "widget.json");
    const { projectId: _id, ...older } = JSON.parse(readFileSync(markFile, "utf8")) as Record<string, unknown>;
    expect(older).toMatchObject({ project: "Books", nodeId: null });
    writeFileSync(markFile, JSON.stringify(older));
    const again = await agentctl(w, ["project", "create", w.file], { ACP_WORK_PROJECT: "books" });
    expect(again.code, again.stderr).toBe(0);
    expectOneProject(w);
  }, 120_000);

  it("refuses the repository of another project item that chose the same name, between that one's create and its CTO", async () => {
    const w = world();
    write(w, ["INSERT INTO projects (project_id, name, created_at) VALUES ('first', '첫째', 't'), ('second', '둘째', 't')", []]);
    const first = { ACP_WORK_PROJECT: "first" };
    expect((await agentctl(w, ["project", "create", w.file], first)).code).toBe(0);
    const markFile = join(w.state, "repositories", "acme", "widget.json");
    expect(JSON.parse(readFileSync(markFile, "utf8"))).toMatchObject({ projectId: "first" });
    const before = { gh: gh(w), mark: readFileSync(markFile, "utf8") };
    const secondFile = join(w.root, "second.yaml");
    writeFileSync(secondFile, PROJECT.replace("A widget that counts words in a text file.", "A widget that counts lines.").replace("Count the words of one file", "Count the lines of one file"));
    for (const second of [{ ACP_WORK_PROJECT: "second" }, {}]) {
      const run = await agentctl(w, ["project", "create", secondFile], second);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("is project first's");
    }
    expect({ gh: gh(w), mark: readFileSync(markFile, "utf8") }).toEqual(before);
    // The first goes on to its end.
    const cto = await agentctl(w, ["cto", "create", w.file], first);
    expect(cto.code, cto.stderr).toBe(0);
    expectOneProject(w);
    expectOneCto(w, "first", join(w.root, "projects", "widget"));
  }, 120_000);

  it("gives a repository made by hand before its project was registered to that project alone, by its name or its id, before and after its CTO", async () => {
    const w = world(PROJECT.replace("name: widget", "name: widget\nproject: Books"));
    // By hand, before the ledger has a project Books: the mark names it as the file did, and has no id.
    expect((await agentctl(w, ["project", "create", w.file])).code).toBe(0);
    expect(JSON.parse(readFileSync(join(w.state, "repositories", "acme", "widget.json"), "utf8"))).not.toHaveProperty("projectId");
    write(w, ["INSERT INTO projects (project_id, name, created_at) VALUES ('cars', 'Cars', 't')", []]);
    const cars = join(w.root, "cars.yaml");
    writeFileSync(cars, PROJECT.replace("name: widget", "name: widget\nproject: Cars").replace("A widget that counts words in a text file.", "A widget that sells cars.")
      .replace("Count the words of one file", "Add a price list"));
    const refusedToCars = async (why: string): Promise<void> => {
      const before = gh(w);
      for (const item of [{ ACP_WORK_PROJECT: "cars" }, {}]) {
        const run = await agentctl(w, ["project", "create", cars], item);
        expect(run.code).toBe(1);
        expect(run.stderr).toContain(why);
      }
      expect(gh(w)).toEqual(before);
    };
    await refusedToCars("is project Books's");
    // Books goes on by its name; once the ledger has it, as work add registers it, by its id too, before its CTO and after.
    const byId = join(w.root, "by-id.yaml");
    writeFileSync(byId, PROJECT.replace("name: widget", "name: widget\nproject: books"));
    expect((await agentctl(w, ["project", "create", w.file])).code).toBe(0);
    write(w, ["INSERT INTO projects (project_id, name, created_at) VALUES ('books', 'Books', 't')", []]);
    const before = await agentctl(w, ["project", "create", byId]);
    expect(before.code, before.stderr).toBe(0);
    await refusedToCars("is project books's");
    const cto = await agentctl(w, ["cto", "create", w.file]);
    expect(cto.code, cto.stderr).toBe(0);
    for (const [file, item] of [[w.file, {}], [byId, {}], [byId, { ACP_WORK_PROJECT: "books" }]] as const) {
      const after = await agentctl(w, ["project", "create", file], item);
      expect(after.code, after.stderr).toBe(0);
    }
    await refusedToCars("registered with project books");
    expectOneProject(w);
    expectOneCto(w, "books", join(w.root, "projects", "widget"));
  }, 180_000);

  it("gives a project that has a repository no second one: project create and cto create refuse before they make or register anything", async () => {
    const w = world();
    write(w, ["INSERT INTO projects (project_id, name, created_at) VALUES ('counter', 'Counter', 't')", []],
      ["INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r1', 'github:acme/count-words', '/nowhere', 'counter', 'primary', 't')", []]);
    const item = { ACP_WORK_PROJECT: "counter" };
    const repo = await agentctl(w, ["project", "create", w.file], item);
    expect(repo.code).toBe(1);
    expect(repo.stderr).toContain("project counter has its repository acme/count-words already");
    expect(gh(w).repos).toEqual({});
    expect(existsSync(join(w.state, "repositories", "acme", "widget.json"))).toBe(false);
    // Made all the same, by hand or by a second item's create before the first one's CTO registered its own.
    expect((await agentctl(w, ["project", "create", w.file])).code).toBe(0);
    const cto = await agentctl(w, ["cto", "create", w.file], item);
    expect(cto.code).toBe(1);
    expect(cto.stderr).toContain("project counter has its repository acme/count-words already");
    expect(query(w, "SELECT repository_id FROM repositories")).toEqual([{ repository_id: "r1" }]);
    expect(existsSync(join(w.root, "projects", "widget"))).toBe(false);
    expect(existsSync(join(w.root, "buzz.json"))).toBe(false);
  }, 120_000);

  it("never replaces the private notes of a CTO that is there", async () => {
    const w = world();
    expect((await agentctl(w, ["project", "create", w.file])).code).toBe(0);
    expect((await agentctl(w, ["cto", "create", w.file])).code).toBe(0);
    const notes = join(w.state, "projects", "widget", "private-notes.md");
    const held = readFileSync(notes, "utf8");
    writeFileSync(w.file, PROJECT.replace("The owner wants this finished before the holidays.", "Only for the new team."));
    const again = await agentctl(w, ["cto", "create", w.file]);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("never replaced");
    expect(readFileSync(notes, "utf8")).toBe(held);
  }, 120_000);

  it("takes the room its key already holds under the project's id before it makes one named after the repository", async () => {
    const id = "prj_123456789012345678901234";
    const w = world(PROJECT.replace("name: widget", `name: widget\nproject: ${id}`));
    write(w, ["INSERT INTO projects (project_id, name, created_at) VALUES (?, '단어 세기', 't')", [id]]);
    expect((await agentctl(w, ["project", "create", w.file])).code).toBe(0);
    // An earlier build made the room under the id and stopped before the binding.
    const secret = generateSecretKey();
    const pubkey = getPublicKey(secret);
    writeFileSync(join(w.root, ".hermes", "bridge", "keys", `cto-${id}.priv`), Buffer.from(secret).toString("hex"), { mode: 0o600 });
    writeFileSync(join(w.root, "buzz.json"), JSON.stringify({ admitted: [pubkey], users: { [pubkey]: `cto-${id}` }, channels: [{ channel_id: "original", name: id, members: [{ pubkey, role: "owner" }] }] }));
    const run = await agentctl(w, ["cto", "create", w.file]);
    expect(run.code, run.stderr).toBe(0);
    expect(buzz(w).channels.map((one) => one.channel_id)).toEqual(["original"]);
    expect(query(w, "SELECT buzz_address FROM canonical_session_entitlements")).toEqual([{ buzz_address: "original" }]);
  }, 120_000);

  it("gives a CTO to a project whose repository is there and that has none, in the checkout it already has", async () => {
    const w = world();
    expect((await agentctl(w, ["project", "create", w.file])).code).toBe(0);
    const checkout = join(w.root, "elsewhere", "widget");
    mkdirSync(checkout, { recursive: true });
    for (const args of [["init", "-q", checkout], ["-C", checkout, "remote", "add", "origin", "git@github.com:acme/widget.git"]]) {
      await new Promise((resolve) => spawn("git", args).once("exit", resolve));
    }
    const db = new Database(join(w.state, "state.sqlite"));
    db.prepare("INSERT INTO projects (project_id, name, created_at) VALUES ('old-widget', 'widget', ?)").run(new Date().toISOString());
    db.prepare("INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r-old', 'github:acme/widget', ?, 'old-widget', 'primary', ?)").run(checkout, new Date().toISOString());
    db.close();
    const run = await agentctl(w, ["cto", "create", w.file]);
    expect(run.code, run.stderr).toBe(0);
    expect(query(w, "SELECT project_id FROM projects")).toEqual([{ project_id: "old-widget" }]);
    expect(query(w, "SELECT repository_id FROM repositories")).toEqual([{ repository_id: "r-old" }]);
    expectOneCto(w, "old-widget", checkout);
  }, 120_000);
});

describe("a project item in the engine", () => {
  const engine = () => {
    const dir = mkdtempSync(join("/tmp", "acp-project-item-"));
    roots.push(dir);
    const db = new Db(join(dir, "state.sqlite"));
    const ledger = new WorkLedger({ db, clock: systemClock, audit: new AuditLog(db, systemClock), flows: new FlowSource({ db }) });
    const service = new WorkService({ db, ledger, delivery: { deliverOpenSteps: () => ({ enqueued: [], withdrawn: [] }) } });
    return { dir, db, ledger, service };
  };

  it("is refused at once for a project that has a repository or a CTO, and takes one an earlier try registered with neither", () => {
    const { db, service } = engine();
    try {
      db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('counter', 'Counter', 't'), ('clock', 'clock', 't'), ('fresh', 'Fresh', 't')");
      db.run("INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r1', 'github:acme/counter', '/nowhere', 'counter', 'primary', 't')");
      db.run("INSERT INTO canonical_session_entitlements (session_uuid, project_id, buzz_actor_id, buzz_address) VALUES ('11111111-1111-4111-8111-111111111111', 'clock', ?, 'room')", ["b".repeat(64)]);
      for (const [title, id] of [["Counter", "counter"], ["clock", "clock"]]) {
        const added = service.handle("work.add", { title, flow: "project", request: "a separate project" });
        expect(added).toMatchObject({ allowed: false, reasonCode: "CONFLICT" });
        expect((added as { message: string }).message).toContain(`project ${title} (${id}) is there already`);
        expect((added as { message: string }).message).toContain(`work add --project ${id}`);
      }
      expect(service.handle("work.add", { title: "Fresh", flow: "project", request: "again" }).allowed).toBe(true);
      expect(db.all("SELECT project_id FROM work_items")).toEqual([{ project_id: "fresh" }]);
      expect(db.all("SELECT project_id FROM projects ORDER BY project_id")).toEqual([{ project_id: "clock" }, { project_id: "counter" }, { project_id: "fresh" }]);
    } finally {
      db.close();
    }
  });

  it("has one item making a project at a time: a second is refused where it would open, and the same add again is answered with the first", () => {
    const { db, ledger, service } = engine();
    try {
      const add = (request: string): unknown => service.handle("work.add", { title: "Counter", flow: "project", request });
      const first = add("count words") as { allowed: boolean; value: { id: number; projectId: string } };
      expect(first).toMatchObject({ allowed: true, value: { projectId: "counter" } });
      const id = first.value.id;
      // A caller that lost the answer sends the same add again.
      expect(add("count words")).toMatchObject({ allowed: true, value: { id } });
      const refused = (answer: unknown): void => {
        expect(answer).toMatchObject({ allowed: false, reasonCode: "CONFLICT" });
        expect((answer as { message: string }).message).toContain(`w${id} is making project counter`);
      };
      refused(add("count lines"));
      // On the roadmap it waits: started by hand it is refused, and the engine, with a CTO free, passes it over.
      const planned = service.handle("work.plan", { title: "Counter", flow: "project", project: "counter", request: "count pages" }) as { allowed: boolean; value: { id: number } };
      expect(planned.allowed).toBe(true);
      const later = planned.value.id;
      refused(service.handle("work.start", { item: `w${later}` }));
      db.run("INSERT INTO sessions (session_id, incarnation, provider, model, lifecycle, created_at, updated_at) VALUES ('s1', 'inc-1', 'claude', 'claude-cli', 'READY', 't', 't')");
      db.run(`INSERT INTO assignments (assignment_id, role_key, role, project_id, actor_id, session_id, session_incarnation, binding_generation, mode, status, created_at)
              VALUES ('asg-1', 'PRIMARY_CTO:counter', 'PRIMARY_CTO', 'counter', ?, 's1', 'inc-1', 1, 'PREFERRED', 'ACTIVE', 't')`, [seedActor(db, "PRIMARY_CTO", "s1")]);
      expect(ledger.takeNext()).toEqual(expect.objectContaining({ allowed: true, value: [] }));
      expect(db.all("SELECT id, state FROM work_items ORDER BY id")).toEqual([{ id, state: "open" }, { id: later, state: "planned" }]);
      // Once the first is dropped, the next one makes the project.
      expect(ledger.drop(`w${id}`, "made by hand").allowed).toBe(true);
      expect(db.get("SELECT state FROM work_items WHERE id = ?", [later])).toEqual({ state: "open" });
      // The same origin twice is the one item, whatever the second says.
      const once = ledger.add({ flow: "project", projectId: "Clock", title: "Clock", request: "tell the time", origin: "ask:1" });
      expect(ledger.add({ flow: "project", projectId: "Clock", title: "Clock", request: "tell it again", origin: "ask:1" }))
        .toMatchObject({ allowed: true, value: { id: once.allowed ? once.value.id : -1 } });
    } finally {
      db.close();
    }
  });

  it("names the item's project to the runs of the project flow alone; another flow's run is left to its file", async () => {
    const { dir, db, ledger } = engine();
    try {
      db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('factory', 'Factory', 't')");
      db.run("INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r1', 'local:factory', ?, 'factory', 'primary', 't')", [dir]);
      mkdirSync(join(dir, ".agent-control-plane", "flows"), { recursive: true });
      writeFileSync(join(dir, ".agent-control-plane", "flows", "provision.yaml"), `flow: provision
start: write
nodes:
  write: { kind: task, to: cto, brief: briefs/project.md, in: [request], sets: [file, answer], next: { ok: go } }
  go: { kind: run, with: agentctl project create, in: [file], next: { ok: done, fail: ceo } }
  done: { kind: end, evidence: answer }
`);
      const project = ledger.add({ flow: "project", projectId: "단어 세기", title: "단어 세기", request: "a word counter" });
      const other = ledger.add({ flow: "provision", projectId: "factory", title: "Provision a client", request: "set it up" });
      if (!project.allowed || !other.allowed) throw new Error("not added");
      expect(ledger.done(project.value.open!.id, "ok", { set: { project_file: join(dir, "widget.yaml") } }).allowed).toBe(true);
      expect(ledger.done(other.value.open!.id, "ok", { set: { file: join(dir, "client.yaml"), answer: "made" } }).allowed).toBe(true);
      const told = new Map<string, string | undefined>();
      const handler = runHandler({ db, stateDir: dir, start: async (input) => {
        told.set(input.step, input.env?.["ACP_WORK_PROJECT"]);
        return { id: input.id ?? "run", log: join(dir, "log") };
      } });
      for (const effect of ledger.engineEffects().filter((one) => one.kind === "run")) {
        ledger.startEffect(effect.id);
        await handler.run(effect, new AbortController().signal);
      }
      expect(Object.fromEntries(told)).toEqual({ [`w${project.value.id}.2`]: project.value.projectId, [`w${other.value.id}.2`]: undefined });
      expect(project.value.projectId).toMatch(/^prj_/u);
    } finally {
      db.close();
    }
  });
});
