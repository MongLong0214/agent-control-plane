import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, afterEach, expect, it } from "vitest";

import { BUZZ_SUBSCRIBER_CONFIG_FILENAME } from "../../src/buzz/buzz-mention-subscriber.ts";
import { signedMention, storingRelay } from "../helpers/buzz-mention-relay.ts";
import { seedCeo } from "../helpers/ceo-in-ledger.ts";
import { isWithin, LIVE_STATE_ROOT } from "../helpers/live-state-root.ts";
import { startWssRelay, type WssRelay } from "../helpers/wss-relay.ts";
import { writeFakeTools } from "../process/fake-project-tools.ts";

/**
 * A daemon that runs, then `agentctl cto create` for a project it has never heard of: the new CTO claims its role through
 * the daemon's own claim socket (kernel peer credentials, so macOS), the daemon's mention subscriber starts listening as
 * its identity from the changed buzz-nostr-subscriber.json, and a message the owner posts in its room reaches its queue.
 * No restart in between. The relay is a TLS WebSocket server on localhost (`wss-relay.ts`); gh, buzz, claude and tmux are
 * the fakes of `fake-project-tools.ts`. Never the live state root, the real relay or GitHub.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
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
      for (const pane of JSON.parse(readFileSync(join(root, "tmux", "panes.json"), "utf8")) as Array<{ pid: number }>) process.kill(pane.pid, "SIGKILL");
    } catch {
      // nothing started, or already gone
    }
    rmSync(root, { recursive: true, force: true });
  }
});

const RUNNER = `
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { main } from ${JSON.stringify(join(ROOT, "src/daemon/agentcpd.ts"))};
import { ControlPlane, defaultConfig } from ${JSON.stringify(join(ROOT, "src/app/control-plane.ts"))};
import { systemClock } from ${JSON.stringify(join(ROOT, "src/core/clock.ts"))};
import { ScriptedAdapter } from ${JSON.stringify(join(ROOT, "tests/helpers/scripted-adapter.ts"))};
import { HeadlessRuntimeDouble } from ${JSON.stringify(join(ROOT, "tests/helpers/headless-runtime.ts"))};
class StartupAdapter extends ScriptedAdapter { isProduction = true; }
const config = {
  ...defaultConfig(process.env.ACP_STATE_DIR),
  adapters: [new HeadlessRuntimeDouble(systemClock, "claude"), new StartupAdapter(systemClock, "gpt")],
  ctoPreference: { provider: "claude", model: "scripted-cto", effort: null },
};
if (process.argv[2] === "seed") {
  // The startup doctor wants the GitHub App credential in place; nothing here reaches GitHub with it.
  const credentials = join(process.env.ACP_STATE_DIR, "credentials");
  mkdirSync(credentials, { recursive: true, mode: 0o700 });
  chmodSync(credentials, 0o700);
  const key = join(credentials, "github-app.private-key.pem");
  writeFileSync(key, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }), { mode: 0o600 });
  writeFileSync(join(credentials, "github-app.env"), ["GITHUB_APP_ID=4586878", "GITHUB_APP_INSTALLATION_ID=153553922", "GITHUB_APP_PRIVATE_KEY_PATH=" + key].join("\\n"), { mode: 0o600 });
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
  const child = spawn(process.execPath, ["--import", "tsx", ...args], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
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

it("a CTO made while the daemon runs claims its role and hears its room, with no restart", async () => {
  const root = mkdtempSync(join("/tmp", "acp-cto-live-"));
  roots.push(root);
  expect(isWithin(root, LIVE_STATE_ROOT)).toBe(false);
  const state = join(root, ".agent-control-plane");
  mkdirSync(state, { recursive: true });
  const bin = join(root, "bin");
  writeFakeTools(bin);
  writeFileSync(join(bin, "package.json"), '{ "type": "module" }\n');
  const runner = join(root, "runner.mts");
  writeFileSync(runner, RUNNER);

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
  writeFileSync(file, PROJECT);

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
    FAKE_CLAUDE_CLAIM: JSON.stringify([process.execPath, "--import", "tsx", join(ROOT, "src/cli/agentctl.ts"), "claim", "canonical-cto"]),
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

  expect((await run([runner, "seed"], env)).code).toBe(0);
  // The CEO the ledger names, whom cto create makes the room's admin.
  const seeding = new Database(join(state, "state.sqlite"));
  seedCeo({ run: (sql, params = []) => seeding.prepare(sql).run(...params) }, readFileSync(join(keys, "ceo.pub"), "utf8").trim());
  seeding.close();
  const daemon = spawn(process.execPath, ["--import", "tsx", runner, "daemon"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(daemon);
  let said = "";
  daemon.stdout.on("data", (chunk: Buffer) => (said += chunk.toString()));
  daemon.stderr.on("data", (chunk: Buffer) => (said += chunk.toString()));
  await until("the daemon start", () => said.includes("daemon ready") || daemon.exitCode !== null, () => said, 120_000);
  expect(said, said).toContain("daemon ready");
  expect(said).toContain("canonical self-claim listener started");

  const made = await run([join(ROOT, "src/cli/agentctl.ts"), "project", "create", file], env);
  expect(made.code, made.stderr).toBe(0);
  const cto = await run([join(ROOT, "src/cli/agentctl.ts"), "cto", "create", file], env);
  expect(cto.code, `${cto.stdout}\n${cto.stderr}`).toBe(0);

  const query = <T>(sql: string, params: unknown[] = []): T[] => {
    const db = new Database(join(state, "state.sqlite"), { readonly: true });
    try {
      return db.prepare(sql).all(...params) as T[];
    } finally {
      db.close();
    }
  };
  const [binding] = query<{ session_uuid: string; buzz_actor_id: string; buzz_address: string }>(
    "SELECT session_uuid, buzz_actor_id, buzz_address FROM canonical_session_entitlements WHERE project_id = 'widget'");
  expect(binding).toBeDefined();
  const log = (): string => (existsSync(join(root, "claude.jsonl")) ? readFileSync(join(root, "claude.jsonl"), "utf8") : "");

  // The CTO's own claim binds the role.
  await until("the claim", () => query("SELECT 1 FROM assignments WHERE role_key = 'PRIMARY_CTO:widget' AND status = 'ACTIVE'").length === 1,
    () => `${log()}\n${said.slice(-4000)}`);
  // The subscriber listens as the new identity in its room.
  await until("the subscription", () => relay.requested.some((one) => one.pubkey === binding!.buzz_actor_id
    && ((one.filter["#h"] as string[] | undefined) ?? []).includes(binding!.buzz_address)), () => `${JSON.stringify(relay.requested)}\n${said.slice(-4000)}`);

  const mention = signedMention({ author: owner, addressedTo: binding!.buzz_actor_id, room: binding!.buzz_address, createdAt: Math.floor(Date.now() / 1000), text: "hello from the owner" });
  relay.publish(mention);
  // The owner's message, admitted from that event, waits in the CTO's queue (its text is kept by the ingress ledger).
  await until("the message in the CTO's queue", () => query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM outbox WHERE role_key = 'PRIMARY_CTO:widget' AND kind = 'OWNER_MESSAGE' AND payload_json LIKE ?", [`%buzz-message:${mention.id}:%`])[0]!.n === 1,
  () => `${JSON.stringify(query("SELECT kind, evidence_json FROM audit_events WHERE kind LIKE '%BUZZ%' OR kind LIKE '%INGRESS%' OR kind LIKE '%MENTION%' ORDER BY event_id DESC LIMIT 15"))}\n${JSON.stringify(query("SELECT role_key, kind, status, substr(payload_json, 1, 300) AS payload FROM outbox ORDER BY rowid DESC LIMIT 5"))}\n${said.slice(-3000)}`);
  expect(daemon.exitCode).toBeNull();
  expect(said.match(/daemon ready/gu)).toHaveLength(1);
}, 300_000);
