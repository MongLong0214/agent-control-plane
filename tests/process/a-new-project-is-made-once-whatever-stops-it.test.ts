import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { Db } from "../../src/db/database.ts";
import { isWithin, LIVE_STATE_ROOT } from "../helpers/live-state-root.ts";
import { seedCeo } from "../helpers/ceo-in-ledger.ts";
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

  it("leaves untouched an empty repository somebody reserved, one another project made, and one whose visibility differs", async () => {
    const reserved = world();
    const empty = { owner: "acme", name: "widget", private: true, description: "Reserved", default_branch: "main", node_id: "R_reserved", created_at: new Date().toISOString(), objects: {}, refs: {}, labels: [], milestones: [], issues: [], protection: {}, rulesets: [] };
    writeFileSync(join(reserved.root, "gh.json"), JSON.stringify({ viewer: "acme", repos: { "acme/widget": empty } }));
    const refused = await agentctl(reserved, ["project", "create", reserved.file]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("did not make it");
    expect(gh(reserved).repos["acme/widget"]).toEqual(empty);

    const other = world(PROJECT.replace("name: widget", "name: widget\nproject: first"));
    expect((await agentctl(other, ["project", "create", other.file])).code).toBe(0);
    const made = gh(other);
    writeFileSync(other.file, PROJECT.replace("name: widget", "name: widget\nproject: second").replace("visibility: private", "visibility: public"));
    const second = await agentctl(other, ["project", "create", other.file]);
    expect(second.code).toBe(1);
    expect(second.stderr).toContain("it made it for project first");
    expect(gh(other)).toEqual(made);

    writeFileSync(other.file, PROJECT.replace("name: widget", "name: widget\nproject: first").replace("visibility: private", "visibility: public"));
    const visibility = await agentctl(other, ["project", "create", other.file]);
    expect(visibility.code).toBe(1);
    expect(visibility.stderr).toContain("never changes the visibility");
    expect(gh(other)).toEqual(made);
  }, 120_000);

  it("takes no repository for its own after a create GitHub refused, even one made right after", async () => {
    const w = world();
    const refused = await agentctl(w, ["project", "create", w.file], { FAKE_GH_REFUSE_CREATE: "1" });
    expect(refused.code).toBe(1);
    const theirs = { owner: "acme", name: "widget", private: true, description: "Another team", default_branch: "main", node_id: "R_other", created_at: new Date().toISOString(), objects: { abc: { type: "commit", message: "Team release", tree: { "README.md": "Their docs" }, parents: [] } }, refs: { main: "abc" }, labels: [], milestones: [], issues: [], protection: {}, rulesets: [] };
    writeFileSync(join(w.root, "gh.json"), JSON.stringify({ viewer: "acme", repos: { "acme/widget": theirs } }));
    const run = await agentctl(w, ["project", "create", w.file]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("does not carry that create's token");
    expect(gh(w).repos["acme/widget"]).toEqual(theirs);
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

  it("makes the repository and the CTO of the project item the engine runs them for, whatever the file names", async () => {
    const w = world();
    // `work add --flow project "Word Counter"` registered the item's project under its title.
    const db = new Database(join(w.state, "state.sqlite"));
    db.prepare("INSERT INTO projects (project_id, name, created_at) VALUES ('word-counter', 'Word Counter', ?)").run(new Date().toISOString());
    db.close();
    const item = { ACP_WORK_PROJECT: "word-counter" };
    expect((await agentctl(w, ["project", "create", w.file], item)).code).toBe(0);
    expect(JSON.parse(readFileSync(join(w.state, "repositories", "acme", "widget.json"), "utf8"))).toMatchObject({ project: "word-counter" });
    const run = await agentctl(w, ["cto", "create", w.file], item);
    expect(run.code, run.stderr).toBe(0);
    expect(query(w, "SELECT project_id FROM projects")).toEqual([{ project_id: "word-counter" }]);
    expectOneCto(w, "word-counter", join(w.root, "projects", "widget"));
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
