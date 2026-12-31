import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import Database from "better-sqlite3";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, afterEach, expect, it } from "vitest";

import { BUZZ_SUBSCRIBER_CONFIG_FILENAME } from "../../src/buzz/buzz-mention-subscriber.ts";
import { signedMention, storingRelay, type StoringRelay } from "../helpers/buzz-mention-relay.ts";
import { seedCeo } from "../helpers/ceo-in-ledger.ts";
import { isWithin, LIVE_STATE_ROOT } from "../helpers/live-state-root.ts";
import { startWssRelay, type WssRelay } from "../helpers/wss-relay.ts";
import { writeFakeTools } from "../process/fake-project-tools.ts";

/**
 * A daemon that runs, then `agentctl cto create` for a project it has never heard of: the new CTO claims its role through
 * the daemon's own claim socket (kernel peer credentials, so macOS), the daemon's mention subscriber starts listening as
 * its identity from the changed buzz-nostr-subscriber.json, and a message the owner posts in its room reaches its queue.
 * No restart in between. And the whole project flow, from `work add --flow project` to the new CTO's first step, with the
 * daemon and the engine's runs killed on the way. The relay is a TLS WebSocket server on localhost (`wss-relay.ts`); gh,
 * buzz, claude and tmux are the fakes of `fake-project-tools.ts`. Never the live state root, the real relay or GitHub.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
/** tsx by its path, so a process the daemon starts elsewhere (the supervisor of a run) loads it too. */
const TSX = pathToFileURL(join(ROOT, "node_modules", "tsx", "dist", "loader.mjs")).href;
const children: ChildProcess[] = [];
const roots: string[] = [];
const relays: WssRelay[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const relay of relays.splice(0)) await relay.close();
});
afterAll(() => {
  for (const root of roots) {
    try {
      // A pane is the launcher's shell and claude under it, in a group of their own.
      for (const pane of JSON.parse(readFileSync(join(root, "tmux", "panes.json"), "utf8")) as Array<{ pid: number }>) process.kill(-pane.pid, "SIGKILL");
    } catch {
      // nothing started, or already gone
    }
    rmSync(root, { recursive: true, force: true });
  }
});

const RUNNER = `
import { main } from ${JSON.stringify(join(ROOT, "src/daemon/agentcpd.ts"))};
import { ControlPlane, defaultConfig } from ${JSON.stringify(join(ROOT, "src/app/control-plane.ts"))};
const config = {
  ...defaultConfig(process.env.ACP_STATE_DIR),
};
if (process.argv[2] === "seed") {
  new ControlPlane(config).close();
  process.stdout.write("seeded\\n");
}
else await main({ config, waitForShutdown: async () => { process.stdout.write("daemon ready\\n"); await new Promise(() => {}); } });
`;

const PROJECT = `
name: widget
owner: acme
visibility: private
description: A widget that counts words.
private:
  notes: Nothing to hide here at all.
`;

interface Run { code: number | null; stdout: string; stderr: string }
const run = (args: string[], env: NodeJS.ProcessEnv): Promise<Run> => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ["--import", TSX, ...args], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  child.once("error", reject);
  child.once("exit", (code) => resolve({ code, stdout, stderr }));
});

const until = async (what: string, check: () => boolean, detail: () => string, timeoutMs = 90_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen in ${timeoutMs / 1000}s\n${detail()}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
};

interface World {
  root: string;
  state: string;
  bin: string;
  file: string;
  env: NodeJS.ProcessEnv;
  owner: Uint8Array;
  relay: StoringRelay;
  query<T>(sql: string, params?: unknown[]): T[];
  claudeLog(): string;
}

/** A state root with a CEO in its ledger, the fakes first on PATH, `agentctl` among them, and a relay the daemon listens to. */
const world = async (project = PROJECT): Promise<World> => {
  const root = mkdtempSync(join("/tmp", "acp-cto-live-"));
  roots.push(root);
  expect(isWithin(root, LIVE_STATE_ROOT)).toBe(false);
  const state = join(root, ".agent-control-plane");
  mkdirSync(state, { recursive: true });
  const bin = join(root, "bin");
  writeFakeTools(bin);
  writeFileSync(join(bin, "package.json"), '{ "type": "module" }\n');
  writeFileSync(join(bin, "agentctl"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --import ${JSON.stringify(TSX)} ${JSON.stringify(join(ROOT, "src/cli/agentctl.ts"))} "$@"\n`);
  chmodSync(join(bin, "agentctl"), 0o755);
  writeFileSync(join(root, "runner.mts"), RUNNER);

  // Keys: the owner signs the message, the daemon signs its own Buzz calls, another CTO keeps the subscriber's file non-empty.
  const keys = join(root, ".hermes", "bridge", "keys");
  mkdirSync(keys, { recursive: true });
  const owner = generateSecretKey();
  writeFileSync(join(keys, "owner.pub"), `${getPublicKey(owner)}\n`);
  writeFileSync(join(keys, "ceo.pub"), `${getPublicKey(generateSecretKey())}\n`);
  const other = generateSecretKey();
  writeFileSync(join(keys, "cto-other.priv"), `${Buffer.from(other).toString("hex")}\n`, { mode: 0o600 });
  const OTHER_ROOM = "11111111-1111-4111-8111-111111111111";
  writeFileSync(join(root, "buzz.json"), JSON.stringify({ users: {}, admitted: [], channels: [{ channel_id: OTHER_ROOM, name: "other", channel_type: "stream", visibility: "private", members: [{ pubkey: getPublicKey(other), role: "owner" }] }] }));
  writeFileSync(join(root, ".claude.json"), "{}\n");
  writeFileSync(join(root, "gh.json"), JSON.stringify({ viewer: "acme", repos: {} }));
  const file = join(root, "project.yaml");
  writeFileSync(file, project);

  const relay = storingRelay();
  const wss = await startWssRelay(root, relay.factory);
  relays.push(wss);
  writeFileSync(join(state, BUZZ_SUBSCRIBER_CONFIG_FILENAME), JSON.stringify({
    relayUrl: wss.url, identities: [{ privateKeyFile: join(keys, "cto-other.priv"), encoding: "hex", rooms: [OTHER_ROOM] }],
  }));
  writeFileSync(join(state, "owner-identities"), `buzz:${getPublicKey(owner)}\n`);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    ACP_STATE_DIR: state,
    PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
    NODE_EXTRA_CA_CERTS: wss.cert,
    FAKE_GH_STATE: join(root, "gh.json"),
    FAKE_BUZZ_STATE: join(root, "buzz.json"),
    FAKE_TMUX_DIR: join(root, "tmux"),
    FAKE_CLAUDE_LOG: join(root, "claude.jsonl"),
    FAKE_WRITES: join(root, "writes"),
    FAKE_CLAUDE_CLAIM: JSON.stringify([process.execPath, "--import", TSX, join(ROOT, "src/cli/agentctl.ts"), "claim", "canonical-cto"]),
    FAKE_CLAUDE_CLAIM_CWD: ROOT,
    ACP_BUZZ_ADMISSION_COMMAND: JSON.stringify([join(bin, "admit")]),
    ACP_BUZZ_BINARY: join(bin, "buzz"),
    BUZZ_PRIVATE_KEY: Buffer.from(generateSecretKey()).toString("hex"),
    ACP_BUZZ_CHANNEL: OTHER_ROOM,
    ACP_BUZZ_INGRESS_SECRET: "a".repeat(64),
    ACP_BUZZ_ALLOWED_ACTORS: getPublicKey(owner),
    ACP_CANONICAL_SESSIONS_JSON: "[]",
    ACP_CANONICAL_CTO_PEER_PROTOCOL: "mcp/2025-06-18",
    ACP_CANONICAL_CTO_BUZZ_PURPOSE: "cto",
    ACP_MCP_TOKEN: "live-test-mcp-token",
    ACP_OPERATOR_TOKEN: "live-test-operator-token",
    ACP_OPERATOR_ACTOR: "live-test-owner",
  };
  for (const name of ["CLAUDE_CONFIG_DIR", "ACP_CLAUDE_BINARY", "ACP_RESOLVED_CLAUDE_BINARY", "ACP_RESOLVED_BUZZ_BINARY", "BUZZ_RELAY_URL", "ACP_BUZZ_RELAY_URL",
    "GH_TOKEN", "GITHUB_TOKEN", "ACP_OPERATOR_TOKEN_FILE", "TMUX", "TMUX_PANE", "ACP_GITHUB_APP_ENV_FILE", "ACP_GITHUB_APP_PRIVATE_KEY_PATH"]) delete env[name];

  expect((await run([join(root, "runner.mts"), "seed"], env)).code).toBe(0);
  // The CEO the ledger names, whom cto create makes the room's admin.
  const seeding = new Database(join(state, "state.sqlite"));
  seedCeo({ run: (sql, params = []) => seeding.prepare(sql).run(...params) }, readFileSync(join(keys, "ceo.pub"), "utf8").trim());
  seeding.close();
  return {
    root, state, bin, file, env, owner, relay,
    query: <T>(sql: string, params: unknown[] = []): T[] => {
      const db = new Database(join(state, "state.sqlite"), { readonly: true });
      try {
        return db.prepare(sql).all(...params) as T[];
      } finally {
        db.close();
      }
    },
    claudeLog: () => (existsSync(join(root, "claude.jsonl")) ? readFileSync(join(root, "claude.jsonl"), "utf8") : ""),
  };
};

interface Daemon { child: ChildProcess; said(): string; kill(): Promise<void> }
const startDaemon = async (w: World, more: NodeJS.ProcessEnv = {}): Promise<Daemon> => {
  const child = spawn(process.execPath, ["--import", TSX, join(w.root, "runner.mts"), "daemon"], { cwd: ROOT, env: { ...w.env, ...more }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let said = "";
  child.stdout!.on("data", (chunk: Buffer) => (said += chunk.toString()));
  child.stderr!.on("data", (chunk: Buffer) => (said += chunk.toString()));
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await until("the daemon start", () => said.includes("daemon ready") || child.exitCode !== null, () => said, 120_000);
  expect(said, said).toContain("daemon ready");
  return {
    child,
    said: () => said,
    kill: async () => {
      child.kill("SIGKILL");
      await exited;
    },
  };
};

it("a CTO made while the daemon runs claims its role and hears its room, with no restart", async () => {
  const w = await world();
  const daemon = await startDaemon(w);
  expect(daemon.said()).toContain("canonical self-claim listener started");

  const made = await run([join(ROOT, "src/cli/agentctl.ts"), "project", "create", w.file], w.env);
  expect(made.code, made.stderr).toBe(0);
  const cto = await run([join(ROOT, "src/cli/agentctl.ts"), "cto", "create", w.file], w.env);
  expect(cto.code, `${cto.stdout}\n${cto.stderr}`).toBe(0);

  const [binding] = w.query<{ session_uuid: string; buzz_actor_id: string; buzz_address: string }>(
    "SELECT session_uuid, buzz_actor_id, buzz_address FROM canonical_session_entitlements WHERE project_id = 'widget'");
  expect(binding).toBeDefined();

  // The CTO's own claim binds the role.
  await until("the claim", () => w.query("SELECT 1 FROM assignments WHERE role_key = 'PRIMARY_CTO:widget' AND status = 'ACTIVE'").length === 1,
    () => `${w.claudeLog()}\n${daemon.said().slice(-4000)}`);
  // The subscriber listens as the new identity in its room.
  await until("the subscription", () => w.relay.requested.some((one) => one.pubkey === binding!.buzz_actor_id
    && ((one.filter["#h"] as string[] | undefined) ?? []).includes(binding!.buzz_address)), () => `${JSON.stringify(w.relay.requested)}\n${daemon.said().slice(-4000)}`);

  const mention = signedMention({ author: w.owner, addressedTo: binding!.buzz_actor_id, room: binding!.buzz_address, createdAt: Math.floor(Date.now() / 1000), text: "hello from the owner" });
  w.relay.publish(mention);
  // The owner's message, admitted from that event, waits in the CTO's queue (its text is kept by the ingress ledger).
  await until("the message in the CTO's queue", () => w.query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM outbox WHERE role_key = 'PRIMARY_CTO:widget' AND kind = 'OWNER_MESSAGE' AND payload_json LIKE ?", [`%buzz-message:${mention.id}:%`])[0]!.n === 1,
  () => `${JSON.stringify(w.query("SELECT kind, evidence_json FROM audit_events WHERE kind LIKE '%BUZZ%' OR kind LIKE '%INGRESS%' OR kind LIKE '%MENTION%' ORDER BY event_id DESC LIMIT 15"))}\n${JSON.stringify(w.query("SELECT role_key, kind, status, substr(payload_json, 1, 300) AS payload FROM outbox ORDER BY rowid DESC LIMIT 5"))}\n${daemon.said().slice(-3000)}`);
  expect(daemon.child.exitCode).toBeNull();
  expect(daemon.said().match(/daemon ready/gu)).toHaveLength(1);
}, 300_000);

it("a project goes from work add to its CTO's first step with the daemon and every outward step of its runs killed, and is made once", async () => {
  const w = await world(`${PROJECT}milestones:
  - title: First
issues:
  - title: Count the words of one file
    milestone: First
    labels: [feature]
`);
  // Every outward step of the engine's runs kills the run's whole process group once; the engine runs it again.
  const killing = { FAKE_KILL_SEEN: join(w.root, "killed"), FAKE_KILL_RUN: "1" };
  const killed = (): number => (existsSync(killing.FAKE_KILL_SEEN) ? readFileSync(killing.FAKE_KILL_SEEN, "utf8").trim().split("\n").length : 0);
  const cliEnv = { ...w.env };
  delete cliEnv["ACP_OPERATOR_TOKEN"];
  const work = (args: string[]) => run([join(ROOT, "src/cli/agentctl.ts"), "work", ...args], cliEnv);
  const item = () => w.query<{ node: string; state: string; repository_id: string | null }>("SELECT node, state, repository_id FROM work_items WHERE id = 1")[0];
  const steps = () => w.query<{ id: string; node: string; outcome: string | null }>("SELECT id, node, outcome FROM work_steps WHERE item_id = 1 ORDER BY rowid");
  const openStep = () => steps().find((one) => one.outcome === null)?.id;
  let daemon = await startDaemon(w, killing);
  const detail = (): string => [
    JSON.stringify(steps()), JSON.stringify(w.query("SELECT step_id, kind, state, input_json FROM work_effects")),
    readFileSync(join(w.root, "writes"), "utf8").slice(-3000), w.claudeLog(), daemon.said().slice(-4000),
  ].join("\n");
  const restart = async (): Promise<void> => {
    await daemon.kill();
    daemon = await startDaemon(w, killing);
  };

  const added = await work(["add", "단어 세기", "--flow", "project", "--request", "a word counter"]);
  expect(added.stdout, added.stderr).toContain("w1 open at brief");
  // The item's title is the owner's own words; the file names the repository. One project all the same: the item's.
  const [{ project_id: project }] = w.query<{ project_id: string }>("SELECT project_id FROM projects") as [{ project_id: string }];
  await restart();
  // The CEO writes the project file.
  const brief = await work(["done", openStep()!, "ok", "--set", `project_file=${w.file}`]);
  expect(brief.stdout, brief.stderr).toContain("w1 open at repo");
  // Killed in the middle of the repository's run, and again once it is made.
  await until("a run of project create killed twice", () => killed() >= 2, detail, 120_000);
  await restart();
  await until("w1 at cto", () => item()?.node === "cto", detail, 300_000);
  await restart();
  await until("w1 at base", () => item()?.node === "base", detail, 300_000);
  await restart();
  const first = (): Array<{ target_session_id: string; step: string }> => w.query(`SELECT target_session_id, json_extract(payload_json, '$.workStep') AS step FROM outbox WHERE role_key = 'PRIMARY_CTO:${project}' AND kind = 'WORK_STEP'`);
  await until("the CTO's first step", () => first().length > 0, detail, 120_000);

  // One repository, one CTO, one room, the first step told to that CTO, and nothing made twice.
  expect(killed()).toBeGreaterThanOrEqual(12);
  expect(steps().map((one) => [one.node, one.outcome])).toEqual([["brief", "ok"], ["repo", "ok"], ["cto", "ok"], ["base", null]]);
  const gh = JSON.parse(readFileSync(join(w.root, "gh.json"), "utf8")) as { repos: Record<string, { labels: unknown[]; milestones: unknown[]; issues: unknown[]; rulesets: unknown[]; default_branch: string }> };
  expect(Object.keys(gh.repos)).toEqual(["acme/widget"]);
  const repo = gh.repos["acme/widget"]!;
  expect([repo.labels.length, repo.milestones.length, repo.issues.length, repo.rulesets.length, repo.default_branch]).toEqual([1, 1, 1, 1, "dev"]);
  expect(w.query("SELECT project_id FROM projects")).toEqual([{ project_id: project }]);
  const [repository] = w.query<{ repository_id: string }>(`SELECT repository_id FROM repositories WHERE project_id = '${project}'`);
  expect(w.query("SELECT 1 FROM repositories")).toHaveLength(1);
  expect(item()).toEqual({ node: "base", state: "open", repository_id: repository!.repository_id });
  const bindings = w.query<{ session_uuid: string; buzz_actor_id: string; buzz_address: string }>("SELECT session_uuid, buzz_actor_id, buzz_address FROM canonical_session_entitlements");
  expect(bindings).toHaveLength(1);
  const cto = w.query<{ session_id: string }>(`SELECT session_id FROM assignments WHERE role_key = 'PRIMARY_CTO:${project}' AND status = 'ACTIVE'`);
  expect(cto).toHaveLength(1);
  const buzz = JSON.parse(readFileSync(join(w.root, "buzz.json"), "utf8")) as { channels: Array<{ channel_id: string; name: string }>; admitted: string[] };
  expect(buzz.channels.filter((one) => one.name === "widget").map((one) => one.channel_id)).toEqual([bindings[0]!.buzz_address]);
  expect(new Set(buzz.admitted)).toEqual(new Set([bindings[0]!.buzz_actor_id]));
  const launches = w.claudeLog().trim().split("\n").map((line) => JSON.parse(line) as { uuid?: string; mode?: string }).filter((one) => one.mode !== undefined);
  expect(launches.map((one) => [one.uuid, one.mode])).toEqual([[bindings[0]!.session_uuid, "new"]]);
  expect(first()).toEqual([{ target_session_id: cto[0]!.session_id, step: openStep() }]);
  const writes = readFileSync(join(w.root, "writes"), "utf8").trim().split("\n");
  for (const made of ["api --method POST user/repos", "channels create", "new-session"]) expect(writes.filter((one) => one.includes(made)), made).toHaveLength(1);
}, 900_000);
