import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { ControlPlane } from "../../src/app/control-plane.ts";
import { allow } from "../../src/core/errors.ts";
import { digestOf } from "../../src/core/digest.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { Db } from "../../src/db/database.ts";
import { Role, SessionLifecycle } from "../../src/domain/types.ts";
import { HERMES_PROVENANCE_META_KEY } from "../../src/mcp/hermes-provenance.ts";
import { createHermesMcpPort, createHermesServer } from "../../src/mcp/hermes-server.ts";
import { cleanupTempDirs, gitSync, tempDir } from "../helpers/fixtures.ts";
import { bindCeo, makeHarness, type Harness } from "../helpers/harness.ts";
import { isWithin, LIVE_STATE_ROOT } from "../helpers/live-state-root.ts";

/**
 * The CEO's four work tools (`src/mcp/ceo-work-tools.ts`) over the real Hermes server and MCP transport, in a peer turn:
 * Buzz and gh are fakes on the PATH that record what they were asked; agentctl is the real one, and in the last test it
 * reaches a real daemon in a temporary state root. Never the live state root, a relay or GitHub.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const lineage = digestOf("ceo work lineage");
type Principal = "owner" | "peer" | null;

let bin = "";
const saved: Record<string, string | undefined> = {};
const children: ChildProcess[] = [];
const roots: string[] = [];

beforeAll(() => {
  bin = tempDir("acp-ceo-bin-");
  // Each fake writes its argv (and for Buzz the signer it would use and its input) to a log beside it.
  writeFileSync(join(bin, "buzz"), `#!/bin/sh
{ printf 'argv:'; for a in "$@"; do printf ' [%s]' "$a"; done; printf '\\n'
  printf 'identity:%s key:%s\\n' "\${BUZZ_IDENTITY:-}" "\${BUZZ_PRIVATE_KEY:+set}"
  printf 'stdin:'; cat; printf '\\n'; } >> "${join(bin, "buzz.log")}"
printf '{"event_id":"evt-1","mention_pubkeys":[]}\\n'
`);
  writeFileSync(join(bin, "gh"), `#!/bin/sh
printf '%s\\n' "$*" >> "${join(bin, "gh.log")}"
case "$1 $2" in
  "pr view") printf '{"title":"fix login"}\\n' ;;
  "run view") head -c 70000 /dev/zero | tr '\\0' x ;;
  *) printf 'ok\\n' ;;
esac
`);
  chmodSync(join(bin, "buzz"), 0o755);
  chmodSync(join(bin, "gh"), 0o755);
  for (const name of ["PATH", "ACP_BUZZ_BINARY", "BUZZ_PRIVATE_KEY", "ACP_STATE_DIR"]) saved[name] = process.env[name];
  process.env["PATH"] = `${bin}:${process.env["PATH"] ?? ""}`;
  delete process.env["ACP_BUZZ_BINARY"];
  delete process.env["ACP_STATE_DIR"];
  // The daemon's own key, which a post signed as the CEO must not carry. Not a real key.
  process.env["BUZZ_PRIVATE_KEY"] = "daemon-key-for-this-test";
});

afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  cleanupTempDirs();
});

const log = (name: "buzz" | "gh"): string => {
  try {
    return readFileSync(join(bin, `${name}.log`), "utf8");
  } catch {
    return "";
  }
};

interface Answer { text: string; isError: boolean; reasonCode: string | undefined }

/** One tool call through a Hermes server over the SDK transport; `principal` null is a server with no provenance anchor. */
const call = async (source: ControlPlane, ceo: string, tool: string, args: Record<string, unknown>, principal: Principal): Promise<Answer> => {
  const server = createHermesServer(createHermesMcpPort(source), () => allow(ReasonCode.OK, {
    actor: ceo, sessionId: ceo, sessionIncarnation: source.sessions.require(ceo).incarnation,
  }), principal === null ? {} : { provenance: { liveHermesSessionId: "ceo-head", lineageRootDigest: lineage } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "ceo-work-test", version: "1" });
  await client.connect(clientTransport);
  try {
    const result = await client.callTool({
      name: tool,
      arguments: args,
      ...(principal === null ? {} : {
        _meta: {
          [HERMES_PROVENANCE_META_KEY]: {
            principal, session_id: "ceo-head", lineage_root_digest: lineage, cron: false, delegation_depth: 0,
            ...(principal === "peer" ? { peer_grant: digestOf("peer grant") } : {}),
          },
        },
      }),
    }, undefined, { timeout: 120_000 });
    const content = result.content as Array<{ type: string; text: string }>;
    const structured = result.structuredContent as { reasonCode?: string } | undefined;
    return { text: content.map((block) => block.text).join("\n"), isError: result.isError === true, reasonCode: structured?.reasonCode };
  } finally {
    await client.close();
    await server.close();
  }
};

const ACTOR = "a".repeat(64);

/** A harness with a bound CEO and one project, `shop`, whose CTO listens in room `room-shop`. */
const setup = (): { h: Harness; ceo: string; as: (principal: Principal) => (tool: string, args: Record<string, unknown>) => Promise<Answer> } => {
  const h = makeHarness();
  const ceo = bindCeo(h);
  const project = h.cp.projects.register({ name: "shop", projectId: "p-shop" });
  if (!project.allowed) throw new Error(project.message);
  const session = h.cp.sessions.create({ provider: "scripted", model: "scripted-cto" });
  h.cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "test cto");
  const bound = h.cp.bindings.bind({ role: Role.PRIMARY_CTO, projectId: "p-shop", sessionId: session.sessionId });
  if (!bound.allowed) throw new Error(bound.message);
  h.cp.db.run("UPDATE sessions SET buzz_address = ?, buzz_actor_id = ? WHERE session_id = ?", ["room-shop", ACTOR, session.sessionId]);
  return { h, ceo, as: (principal) => (tool, args) => call(h.cp, ceo, tool, args, principal) };
};

describe("the CEO's work tools in a peer turn", () => {
  it("room_send posts signed as the CEO in a registered project's room, by name, id or room, and refuses an unknown room", async () => {
    const { as } = setup();
    const peer = as("peer");

    const byName = await peer("room_send", { room: "shop", text: "please rebase on main" });
    expect(byName, byName.text).toMatchObject({ isError: false });
    expect(byName.text).toBe("posted in shop (p-shop), room room-shop, event evt-1");
    expect(log("buzz")).toContain(`argv: [messages] [send] [--channel] [room-shop] [--content] [-] [--mention] [${ACTOR}]\n`);
    expect(log("buzz")).toContain("identity:ceo key:\nstdin:please rebase on main\n");

    const threaded = await peer("room_send", { room: "p-shop", text: "and run the tests", reply_to: "evt-0" });
    expect(threaded.isError, threaded.text).toBe(false);
    expect(log("buzz")).toContain("[--reply-to] [evt-0]");

    const byRoom = await peer("room_send", { room: "room-shop", text: "third", mention: "b".repeat(64) });
    expect(byRoom.isError, byRoom.text).toBe(false);
    expect(log("buzz")).toContain(`[--channel] [room-shop] [--content] [-] [--mention] [${"b".repeat(64)}]`);

    const before = log("buzz");
    const unknown = await peer("room_send", { room: "room-elsewhere", text: "hello" });
    expect(unknown).toMatchObject({ isError: true, reasonCode: ReasonCode.NOT_FOUND });
    expect(unknown.text).toContain("shop (p-shop)");
    expect(log("buzz")).toBe(before);
  });

  it("github_read runs gh's reads for any repository, cuts a long answer, and refuses gh api -X POST, fields and gh pr merge", async () => {
    const { as } = setup();
    const peer = as("peer");

    const view = await peer("github_read", { args: ["pr", "view", "12", "-R", "someone/else", "--json", "title"] });
    expect(view.isError, view.text).toBe(false);
    expect(view.text).toBe('exit 0\n{"title":"fix login"}');
    const api = await peer("github_read", { args: ["gh", "api", "repos/o/r/pulls/12", "--jq", ".title", "--method=GET"] });
    expect(api.text).toBe("exit 0\nok");
    expect(log("gh")).toBe("pr view 12 -R someone/else --json title\napi repos/o/r/pulls/12 --jq .title --method=GET\n");

    const long = await peer("github_read", { args: ["run", "view", "5", "--log"] });
    expect(long.text.length).toBeLessThan(60_200);
    expect(long.text).toMatch(/\n\[cut at 48000 of 70007 characters; narrow it: /u);

    const before = log("gh");
    for (const args of [
      ["api", "-X", "POST", "repos/o/r/issues/1/comments"],
      ["api", "--method=PATCH", "repos/o/r"],
      ["api", "repos/o/r/issues", "-f", "title=x"],
      ["api", "graphql"],
      ["pr", "merge", "12"],
      ["issue", "create"],
      ["pr", "view", "12", "--web"],
    ]) {
      const refused = await peer("github_read", { args });
      expect(refused, args.join(" ")).toMatchObject({ isError: true, reasonCode: ReasonCode.INVALID_ARGUMENT });
    }
    expect(log("gh")).toBe(before);
  });

  it("file_read reads a checkout, its worktree and ACP's state, in parts, and refuses key files and paths outside", async () => {
    const { h, as } = setup();
    const peer = as("peer");
    const registered = await h.cp.repositories.register({ checkoutPath: h.repoPath, projectId: "p-shop" });
    if (!registered.allowed) throw new Error(registered.message);
    const worktree = join(tempDir("acp-ceo-wt-"), "side");
    gitSync(h.repoPath, ["worktree", "add", "-q", "-b", "side", worktree]);
    writeFileSync(join(worktree, "NOTES.md"), "only in the worktree\n");
    writeFileSync(join(h.repoPath, "big.log"), Array.from({ length: 2_000 }, (_, i) => `line ${i + 1} ${"x".repeat(40)}`).join("\n"));
    writeFileSync(join(h.repoPath, ".env"), "TOKEN=not-real\n");
    const stateDir = h.root;
    writeFileSync(join(stateDir, "agentcpd.err.log"), "first\nsecond\nthird\n");
    mkdirSync(join(stateDir, "credentials"), { recursive: true });
    writeFileSync(join(stateDir, "credentials", "github-app.private-key.pem"), "not a real key\n");
    writeFileSync(join(stateDir, "mcp-token"), "not a real token\n");
    const outside = tempDir("acp-ceo-outside-");
    writeFileSync(join(outside, "elsewhere.txt"), "elsewhere\n");
    symlinkSync(join(outside, "elsewhere.txt"), join(h.repoPath, "escape.txt"));

    const readme = await peer("file_read", { path: join(h.repoPath, "README.md") });
    expect(readme.text).toMatch(/: lines 1-1 of 1\n# fixture project$/u);
    const folder = await peer("file_read", { path: h.repoPath });
    expect(folder.text).toContain("\nf README.md 18\n");
    expect(folder.text).toContain("\nd src/");
    expect((await peer("file_read", { path: join(worktree, "NOTES.md") })).text).toContain("only in the worktree");
    expect((await peer("file_read", { path: join(stateDir, "agentcpd.err.log"), offset: 2, limit: 1 })).text).toMatch(/: lines 2-2 of 3\nsecond$/u);

    const first = await peer("file_read", { path: join(h.repoPath, "big.log") });
    const resume = /call file_read with offset (\d+) for the rest\]$/u.exec(first.text);
    expect(first.text.length).toBeLessThan(48_300);
    expect(resume, first.text.slice(-300)).not.toBeNull();
    const second = await peer("file_read", { path: join(h.repoPath, "big.log"), offset: Number(resume![1]), limit: 500 });
    expect(second.text).toMatch(new RegExp(`: lines ${resume![1]}-${Number(resume![1]) + 499} of 2000\\nline ${resume![1]} x`, "u"));

    for (const path of [join(stateDir, "credentials", "github-app.private-key.pem"), join(stateDir, "mcp-token"), join(h.repoPath, ".env")]) {
      const refused = await peer("file_read", { path });
      expect(refused, path).toMatchObject({ isError: true, reasonCode: ReasonCode.INVALID_ARGUMENT });
      expect(refused.text).toContain("key or token file");
    }
    for (const path of [join(outside, "elsewhere.txt"), join(h.repoPath, "escape.txt")]) {
      const refused = await peer("file_read", { path });
      expect(refused, path).toMatchObject({ isError: true, reasonCode: ReasonCode.INVALID_ARGUMENT });
      expect(refused.text).toContain("outside what file_read reads");
    }
  });

  it("agentctl passes a command through, refuses one not offered, and gives the owner's answer only in the owner's turn", { timeout: 120_000 }, async () => {
    const { as } = setup();

    // No daemon runs in the harness's state root: the command runs and its answer comes back with its exit code.
    const listed = await as("peer")("agentctl", { args: ["agentctl", "work", "list"] });
    expect(listed.isError, listed.text).toBe(false);
    expect(listed.text).toMatch(/^exit 1\nstderr:\nagentcpd is not running or not answering at .*agentcpd\.work\.sock/u);

    const retire = await as("peer")("agentctl", { args: ["cto", "retire", "shop", "--delete-repo"] });
    expect(retire).toMatchObject({ isError: true, reasonCode: ReasonCode.INVALID_ARGUMENT });
    expect(retire.text).toContain("work, board, load, disk, cto list and cto relaunch are");

    for (const principal of ["peer", null] as const) {
      const answered = await as(principal)("agentctl", { args: ["work", "answer", "good", "--note", "ship it"] });
      expect(answered, String(principal)).toMatchObject({ isError: true, reasonCode: ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE });
      expect(answered.text).toContain("only the owner's own message can answer the owner's question");
    }
    // In the owner's own turn nothing stands in the way: this branch's agentctl does not know the subcommand yet.
    const owner = await as("owner")("agentctl", { args: ["work", "answer", "good"] });
    expect(owner.isError, owner.text).toBe(false);
    expect(owner.text).toContain("unknown work subcommand: answer");
  });
});

/** The daemon's composition in a temporary state root, as `tests/process/work-commands-against-a-real-daemon.test.ts` runs it. */
const RUNNER = `
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { main } from ${JSON.stringify(join(ROOT, "src/daemon/agentcpd.ts"))};
import { ControlPlane, defaultConfig } from ${JSON.stringify(join(ROOT, "src/app/control-plane.ts"))};
import { systemClock } from ${JSON.stringify(join(ROOT, "src/core/clock.ts"))};
import { Role, SessionLifecycle } from ${JSON.stringify(join(ROOT, "src/domain/types.ts"))};
import { ScriptedAdapter } from ${JSON.stringify(join(ROOT, "tests/helpers/scripted-adapter.ts"))};
import { HeadlessRuntimeDouble } from ${JSON.stringify(join(ROOT, "tests/helpers/headless-runtime.ts"))};

class StartupAdapter extends ScriptedAdapter { isProduction = true; }
const [mode, root] = process.argv.slice(2);
const stateRoot = join(root, ".agent-control-plane");
const config = {
  ...defaultConfig(stateRoot),
  adapters: [new HeadlessRuntimeDouble(systemClock, "claude"), new StartupAdapter(systemClock, "gpt")],
  ctoPreference: { provider: "claude", model: "scripted-cto", effort: null },
};
if (mode === "seed") {
  const credentials = join(stateRoot, "credentials");
  mkdirSync(credentials, { recursive: true, mode: 0o700 });
  chmodSync(credentials, 0o700);
  const key = join(credentials, "github-app.private-key.pem");
  writeFileSync(key, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }), { mode: 0o600 });
  writeFileSync(join(credentials, "github-app.env"), ["GITHUB_APP_ID=4586878", "GITHUB_APP_INSTALLATION_ID=153553922", "GITHUB_APP_PRIVATE_KEY_PATH=" + key].join("\\n"), { mode: 0o600 });
  const cp = new ControlPlane(config);
  const project = cp.projects.register({ name: "work-test", projectId: "p1" });
  if (!project.allowed) throw new Error(project.message);
  const session = cp.sessions.create({ provider: "claude", model: "scripted-cto", effort: "high" });
  cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "work test cto");
  const bound = cp.bindings.bind({ role: Role.PRIMARY_CTO, projectId: "p1", sessionId: session.sessionId });
  if (!bound.allowed) throw new Error(bound.message);
  cp.close();
  process.stdout.write("seeded\\n");
} else {
  await main({ config, waitForShutdown: async () => { process.stdout.write("ceo-work daemon ready\\n"); await new Promise(() => {}); } });
}
`;

const daemonEnv = (root: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    USER: "ceo-work-owner",
    ACP_MCP_TOKEN: "ceo-work-mcp-token",
    ACP_OPERATOR_TOKEN: "ceo-work-operator-token",
    ACP_OPERATOR_ACTOR: "ceo-work-owner",
    // Nothing here may reach a Buzz relay: the daemon's Buzz CLI is one that does nothing.
    ACP_BUZZ_BINARY: "/usr/bin/false",
  };
  for (const name of [
    "ACP_STATE_DIR", "ACP_BUZZ_INGRESS_SECRET", "ACP_BUZZ_ALLOWED_ACTORS", "BUZZ_PRIVATE_KEY", "ACP_BUZZ_CHANNEL",
    "ACP_CANONICAL_SESSIONS_JSON", "ACP_CANONICAL_CTO_PEER_PROTOCOL", "ACP_CANONICAL_CTO_BUZZ_PURPOSE", "ACP_GITHUB_APP_ENV_FILE",
    "ACP_GITHUB_APP_PRIVATE_KEY_PATH", "ACP_OPERATOR_TOKEN_FILE",
  ]) delete env[name];
  return env;
};

const runNode = (args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", ...args], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
  });

const startDaemon = async (runner: string, root: string, env: NodeJS.ProcessEnv): Promise<{ stop(): Promise<void> }> => {
  const child = spawn(process.execPath, ["--import", "tsx", runner, "daemon", root], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let output = "";
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the daemon did not start\n${output}`)), 60_000);
    const read = (chunk: Buffer): void => {
      output += chunk.toString();
      if (output.includes("ceo-work daemon ready")) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    void exited.then(() => {
      clearTimeout(timer);
      reject(new Error(`the daemon exited before it was ready\n${output}`));
    });
  });
  return { stop: async () => { child.kill("SIGTERM"); await exited; } };
};

describe("agentctl through the tool against a real daemon", () => {
  it("adds an item for the project, and keeps a step the owner holds for the owner's own turn", { timeout: 240_000 }, async () => {
    const root = mkdtempSync(join("/tmp", "acp-ceow-"));
    roots.push(root);
    expect(isWithin(root, LIVE_STATE_ROOT)).toBe(false);
    const runner = join(root, "runner.mts");
    writeFileSync(runner, RUNNER);
    const env = daemonEnv(root);
    expect((await runNode([runner, "seed", root], env)).stdout).toContain("seeded");
    const daemon = await startDaemon(runner, root, env);

    const databasePath = join(root, ".agent-control-plane", "state.sqlite");
    const h = makeHarness();
    const ceo = bindCeo(h);
    // The CEO's server as the daemon composes it, its state directory the temporary daemon's.
    const source = Object.create(h.cp, { config: { value: { ...h.cp.config, databasePath } } }) as ControlPlane;
    const as = (principal: Principal) => (args: string[], stdin?: string) =>
      call(source, ceo, "agentctl", { args, ...(stdin === undefined ? {} : { stdin }) }, principal);
    const db = new Db(databasePath);
    try {
      const added = await as("peer")(["work", "add", "login bug", "--project", "work-test", "--request", "-"], "fix the login bug\n");
      expect(added.isError, added.text).toBe(false);
      expect(added.text).toBe("exit 0\nw1 open at triage, open step w1.1");
      expect(db.all("SELECT project_id, title, request FROM work_items")).toEqual([{ project_id: "p1", title: "login bug", request: "fix the login bug" }]);

      // A step the owner holds: what the engine's ask node gives him.
      db.run("UPDATE work_steps SET role_key = 'OWNER' WHERE id = 'w1.1'");
      const refused = await as("peer")(["work", "done", "w1.1", "one", "--note", "looks fine"]);
      expect(refused).toMatchObject({ isError: true, reasonCode: ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE });
      const behindAnOption = await as("peer")(["work", "done", "--written", "2026-12-30T03:00:00Z", "w1.1", "one"]);
      expect(behindAnOption).toMatchObject({ isError: true, reasonCode: ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE });
      expect(db.get<{ ended_at: string | null }>("SELECT ended_at FROM work_steps WHERE id = 'w1.1'")).toEqual({ ended_at: null });

      const answered = await as("owner")(["work", "done", "w1.1", "one", "--note", "looks fine"]);
      expect(answered.isError, answered.text).toBe(false);
      expect(answered.text).toBe("exit 0\nw1 open at build, open step w1.2");

      // A step a CTO holds is the CEO's to move along in any turn.
      const done = await as("peer")(["work", "done", "w1.2", "ok", "--set", "pr=5"]);
      expect(done.isError, done.text).toBe(false);
      expect(done.text).toMatch(/^exit 0\nw1 open at ci/u);
    } finally {
      db.close();
      await daemon.stop();
    }
  });
});
