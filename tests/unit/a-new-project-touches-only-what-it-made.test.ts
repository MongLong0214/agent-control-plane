import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it } from "vitest";

import { readBuzzSubscriberConfig } from "../../src/buzz/buzz-mention-subscriber.ts";
import { Db } from "../../src/db/database.ts";
import { parseFlow } from "../../src/flow/flow-file.ts";
import { WorkLedger } from "../../src/flow/ledger.ts";
import { WorkService } from "../../src/flow/work-service.ts";
import { createCto } from "../../src/project/cto-create.ts";
import { createProject } from "../../src/project/github-project.ts";
import { projectFileSchema } from "../../src/project/project-file.ts";
import { exec, type Exec, type ExecResult } from "../../src/project/tools.ts";
import { seedCeo } from "../helpers/ceo-in-ledger.ts";
import { cleanupTempDirs, makeCore, tempDir } from "../helpers/fixtures.ts";
import { writeFakeTools } from "../process/fake-project-tools.ts";

afterAll(cleanupTempDirs);

/**
 * What the review of #1655 found in project and CTO creation, each as the case that showed it: GitHub answered by a
 * script for `project create`, the fake Buzz and Claude of `fake-project-tools.ts` for `cto create`, a real database.
 */

const reply = (body: unknown, status = 200): ExecResult => status === 200
  ? { status: 0, stdout: JSON.stringify(body), stderr: "", failure: null }
  : { status: 1, stdout: JSON.stringify(body), stderr: `gh: ${String((body as { message?: unknown }).message ?? "error")} (HTTP ${status})`, failure: null };

/** A repository this Mac made for project widget, and every GitHub answer that says its parts are there. */
const ours = (answer: (method: string, path: string) => ExecResult | null) => {
  const stateDir = tempDir("acp-project-mark-");
  mkdirSync(join(stateDir, "repositories", "acme"), { recursive: true });
  writeFileSync(join(stateDir, "repositories", "acme", "widget.json"), JSON.stringify({ project: "widget", intentAt: "2026-12-30T00:00:00.000Z", nodeId: "R_1", first: "start" }));
  const writes: Array<[string, string]> = [];
  const run: Exec = (_bin, args) => {
    const [, , method, path] = args as [string, string, string, string];
    const given = answer(method, path);
    if (given !== null) {
      if (method !== "GET") writes.push([method, path]);
      return given;
    }
    if (method !== "GET") {
      writes.push([method, path]);
      return reply({});
    }
    if (path === "repos/acme/widget") return reply({ full_name: "acme/widget", node_id: "R_1", default_branch: "dev", private: false, description: "Widget" });
    if (path.includes("/compare/")) return reply({ status: "ahead" });
    if (path.includes("/git/ref/heads/")) return reply({ object: { sha: "head" } });
    if (path.endsWith("/rulesets/1")) {
      return reply({ enforcement: "active", conditions: { ref_name: { include: ["refs/heads/main", "refs/heads/dev"], exclude: [] } }, rules: [{ type: "deletion" }, { type: "non_fast_forward" }] });
    }
    if (path.includes("/rulesets")) return reply([{ id: 1, name: "No force push or deletion of main and dev" }]);
    return reply([]);
  };
  return { stateDir, run, writes };
};
const file = projectFileSchema.parse({ owner: "acme", name: "widget", visibility: "public", description: "Widget" });
const io = (world: ReturnType<typeof ours>, webhook?: { ok: boolean; detail: string }) => {
  const said: string[] = [];
  return {
    said,
    io: {
      run: world.run, stateDir: world.stateDir, say: (line: string) => said.push(line),
      webhookAddress: () => webhook !== undefined, webhook: async () => webhook ?? { ok: true, detail: "" },
    },
  };
};

describe("agentctl project create", () => {
  it("writes nothing to a repository whose parts are all there, whatever the length of main", async () => {
    const world = ours(() => null);
    await createProject(file, io(world).io);
    expect(world.writes).toEqual([]);
  });

  it("does not take an unread list of rules for none, and changes no protection", async () => {
    const world = ours((method, path) => (path.includes("/rulesets") && method === "GET" ? reply({ message: "Service unavailable" }, 503) : null));
    await expect(createProject(file, io(world).io)).rejects.toThrow(/ruleset .*503/u);
    expect(world.writes).toEqual([]);
  });

  it("fails on a ruleset or a webhook it could not make, and passes only GitHub's own words that the plan has none", async () => {
    const limited = ours((method, path) => (path.includes("/rulesets")
      ? method === "GET" ? reply([]) : reply({ message: "API rate limit exceeded" }, 403) : null));
    await expect(createProject(file, io(limited).io)).rejects.toThrow(/rate limit exceeded/u);

    const free = ours((method, path) => (path.includes("/rulesets")
      ? method === "GET" ? reply([]) : reply({ message: "Upgrade to GitHub Pro or make this repository public to enable this feature." }, 403) : null));
    const told = io(free);
    await createProject(file, told.io);
    expect(told.said.join("\n")).toContain("not on this plan");

    const hook = ours(() => null);
    await expect(createProject(file, io(hook, { ok: false, detail: "GitHub 503" }).io)).rejects.toThrow(/webhook \(GitHub 503\)/u);
  });

  it("takes its ruleset for protection only when it is active, covers both branches and forbids both, and changes it not", async () => {
    const lacking = ours((method, path) => (path.endsWith("/rulesets/7") ? reply({
      enforcement: "evaluate", conditions: { ref_name: { include: ["refs/heads/main"], exclude: [] } }, rules: [{ type: "deletion" }],
    }) : path.includes("/rulesets") && method === "GET" ? reply([{ id: 7, name: "No force push or deletion of main and dev" }]) : null));
    await expect(createProject(file, io(lacking).io)).rejects.toThrow(/it is evaluate, it does not cover refs\/heads\/dev, it does not forbid force pushes; it was left as it is/u);
    expect(lacking.writes).toEqual([]);
  });

  it("takes a ruleset for both branches by what its range covers: ~ALL, refs/heads/* and ~DEFAULT_BRANCH", async () => {
    const ranged = (include: string[], exclude: string[] = []) => ours((method, path) => (path.endsWith("/rulesets/1") ? reply({
      enforcement: "active", conditions: { ref_name: { include, exclude } }, rules: [{ type: "deletion" }, { type: "non_fast_forward" }],
    }) : null));
    for (const include of [["~ALL"], ["refs/heads/*"], ["refs/heads/main", "~DEFAULT_BRANCH"]]) {
      const world = ranged(include);
      await createProject(file, io(world).io);
      expect(world.writes).toEqual([]);
    }
    await expect(createProject(file, io(ranged(["~ALL"], ["~DEFAULT_BRANCH"])).io)).rejects.toThrow(/it does not cover refs\/heads\/dev;/u);
    await expect(createProject(file, io(ranged(["refs/heads/m*"])).io)).rejects.toThrow(/it does not cover refs\/heads\/dev;/u);
    // **/ is zero folders or more; a bracket, brace or backslash is read as excluding and as not covering, never as protection.
    for (const exclude of ["refs/heads/**/dev", "refs/heads/d[a-z]v", "refs/heads/{dev,x}", "refs/heads/d\\ev"]) {
      await expect(createProject(file, io(ranged(["~ALL"], [exclude])).io)).rejects.toThrow(/it does not cover refs\/heads\/dev;/u);
    }
    await expect(createProject(file, io(ranged(["refs/heads/[dm]*"])).io)).rejects.toThrow(/it does not cover refs\/heads\/main, it does not cover refs\/heads\/dev;/u);
  });

  it("keeps the token of a create whose answer was lost through a read that still misses it and a second create refused", async () => {
    const dir = tempDir("acp-project-retry-");
    writeFakeTools(dir);
    const state = join(dir, "gh.json");
    const gh: Exec = (_bin, args, options) => exec(join(dir, "gh"), args, { input: options?.input, env: { FAKE_GH_STATE: state } });
    const create = (run: Exec = gh) => createProject(projectFileSchema.parse({ name: "widget", visibility: "private", description: "Widget" }),
      { run, stateDir: dir, say: () => undefined, webhookAddress: () => false, webhook: async () => ({ ok: true, detail: "" }) });
    await expect(create((bin, args, options) => {
      const answer = gh(bin, args, options);
      return args[2] === "POST" && args[3] === "user/repos" && answer.status === 0 ? { status: 1, stdout: "", stderr: "connection lost", failure: null } : answer;
    })).rejects.toThrow(/connection lost/u);
    const repo = () => (JSON.parse(readFileSync(state, "utf8")) as { repos: Record<string, { node_id: string; default_branch: string }> }).repos["owner/widget"]!;
    const made = repo().node_id;
    await expect(create((bin, args, options) => (args[2] === "GET" && args[3] === "repos/owner/widget"
      ? { status: 1, stdout: "{}", stderr: "gh: Not Found (HTTP 404)", failure: null } : gh(bin, args, options)))).rejects.toThrow(/already exists/u);
    await create();
    expect([repo().node_id, repo().default_branch]).toEqual([made, "dev"]);
  });
});

/** `cto create` up to the launch, with the fake Buzz and Claude; tmux refuses, so the run stops there. */
const ctoWorld = (ceo: string | null = "b".repeat(64), onClone: () => void = () => undefined) => {
  const home = tempDir("acp-cto-review-");
  const databasePath = join(home, "state.sqlite");
  const seeded = new Db(databasePath);
  if (ceo !== null) seedCeo(seeded, ceo);
  seeded.close();
  writeFakeTools(home);
  writeFileSync(join(home, "package.json"), '{ "type": "module" }\n');
  const keys = join(home, ".hermes", "bridge", "keys");
  mkdirSync(keys, { recursive: true });
  writeFileSync(join(keys, "owner.pub"), "a".repeat(64));
  writeFileSync(join(keys, "ceo.pub"), "c".repeat(64));
  writeFileSync(join(home, ".claude.json"), "{}\n");
  const env: NodeJS.ProcessEnv = {
    HOME: home, PATH: home, FAKE_BUZZ_STATE: join(home, "buzz.json"), ACP_BUZZ_ADMISSION_COMMAND: JSON.stringify([join(home, "admit")]),
    ACP_BUZZ_RELAY_URL: "wss://relay.example.invalid/",
  };
  const run: Exec = (bin, args, options) => {
    if (bin === "gh" && args[0] === "api") return reply({ full_name: "acme/widget" });
    if (bin === "git") return { status: 0, stdout: "https://github.com/acme/widget.git\n", stderr: "", failure: null };
    if (bin === "gh") {
      mkdirSync(args[3]!, { recursive: true });
      onClone();
      return reply("");
    }
    if (bin === "ps") return { status: 0, stdout: "", stderr: "", failure: null };
    if (bin === "tmux") return { status: 1, stdout: "", stderr: "stop before launch", failure: null };
    return exec(bin, args, { env, ...options });
  };
  const create = (more: Record<string, unknown> = {}) =>
    createCto(projectFileSchema.parse({ owner: "acme", name: "widget", visibility: "private", description: "Widget", ...more }), "", {
      home, stateDir: home, databasePath, env, run, say: () => undefined,
    });
  const json = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  return { home, keys, databasePath, env, create, json };
};

describe("agentctl cto create", () => {
  it("puts the CEO the ledger names now in the room and the roster, and repairs the room on the next run", async () => {
    // ceo.pub names "c…"; the ledger's CEO, "b…", is the one invited.
    const ceo = "b".repeat(64);
    const w = ctoWorld(ceo);
    await expect(w.create()).rejects.toThrow(/stop before launch/u);
    const buzz = w.json(join(w.home, "buzz.json")) as { channels: Array<{ channel_id: string; members: Array<{ pubkey: string; role: string }> }> };
    const room = buzz.channels[0]!;
    const roster = w.json(join(w.home, ".hermes", "bridge", "required-mentions.json")) as { channels: Record<string, { ceo: { pubkey: string } }> };
    expect([room.members.find((m) => m.role === "admin")?.pubkey, roster.channels[room.channel_id]!.ceo.pubkey]).toEqual([ceo, ceo]);
    // The CEO's place taken from the room: the next run, with the binding there, puts it back.
    room.members = room.members.filter((m) => m.role !== "admin");
    writeFileSync(join(w.home, "buzz.json"), JSON.stringify(buzz));
    await expect(w.create()).rejects.toThrow(/stop before launch/u);
    expect((w.json(join(w.home, "buzz.json")) as typeof buzz).channels[0]!.members.find((m) => m.role === "admin")?.pubkey).toBe(ceo);
  });

  it("invites and writes down the CEO the ledger names after the clone, not one dismissed while it ran", async () => {
    const [old, next] = ["b".repeat(64), "d".repeat(64)];
    const w = ctoWorld(old, () => {
      const db = new Db(w.databasePath);
      db.run("UPDATE assignments SET status = 'REVOKED', revoked_at = 'u', revoked_reason = 'operator release' WHERE role_key = 'CEO'");
      db.run("INSERT INTO sessions (session_id, incarnation, provider, model, lifecycle, buzz_actor_id, created_at, updated_at) VALUES ('s2', 'i2', 'gpt', 'm', 'READY', ?, 'u', 'u')", [next]);
      db.run("INSERT INTO conversational_actors (actor_id, kind, current_session_id, current_session_incarnation, created_at) VALUES ('a2', 'CEO', 's2', 'i2', 'u')");
      db.run(`INSERT INTO assignments (assignment_id, role_key, role, actor_id, session_id, session_incarnation, binding_generation, mode, status, created_at)
              VALUES ('b2', 'CEO', 'CEO', 'a2', 's2', 'i2', 2, 'PREFERRED', 'ACTIVE', 'u')`);
      db.close();
    });
    await expect(w.create()).rejects.toThrow(/stop before launch/u);
    const room = (w.json(join(w.home, "buzz.json")) as { channels: Array<{ channel_id: string; members: Array<{ pubkey: string; role: string }> }> }).channels[0]!;
    const roster = w.json(join(w.home, ".hermes", "bridge", "required-mentions.json")) as { channels: Record<string, { ceo: { pubkey: string } }> };
    expect(room.members.some((m) => m.pubkey === old)).toBe(false);
    expect([room.members.find((m) => m.role === "admin")?.pubkey, roster.channels[room.channel_id]!.ceo.pubkey]).toEqual([next, next]);
  });

  it("makes the subscriber's file for the first CTO, and the public key of a key pair half written", async () => {
    const w = ctoWorld();
    const secret = generateSecretKey();
    writeFileSync(join(w.keys, "cto-widget.priv"), Buffer.from(secret).toString("hex"), { mode: 0o600 });
    await expect(w.create()).rejects.toThrow(/stop before launch/u);
    const room = (w.json(join(w.home, "buzz.json")) as { channels: Array<{ channel_id: string }> }).channels[0]!.channel_id;
    expect(readBuzzSubscriberConfig(w.home)?.identities.some((one) => one.rooms.includes(room) && one.privateKeyFile === join(w.keys, "cto-widget.priv"))).toBe(true);
    expect(readFileSync(join(w.keys, "cto-widget.pub"), "utf8").trim()).toBe(getPublicKey(secret));
  });

  it("invites no CEO the operator dismissed, and makes nothing while nobody stands", async () => {
    const w = ctoWorld(null);
    const db = new Db(w.databasePath);
    seedCeo(db, "b".repeat(64));
    db.run("UPDATE assignments SET status = 'REVOKED', revoked_at = 'u', revoked_reason = 'operator release' WHERE role_key = 'CEO'");
    db.close();
    await expect(w.create()).rejects.toThrow(/no CEO stands in the ledger now \(the last one was dismissed\)/u);
    expect(existsSync(join(w.home, "buzz.json"))).toBe(false);
    expect(existsSync(join(w.keys, "cto-widget.priv"))).toBe(false);
    const after = new Db(w.databasePath);
    expect(after.all("SELECT project_id FROM projects")).toEqual([]);
    after.close();
  });

  it("refuses a key that is not the identity the ledger holds before it writes its public half or registers anything", async () => {
    const w = ctoWorld();
    const original = getPublicKey(generateSecretKey());
    const db = new Db(w.databasePath);
    db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('widget', 'widget', 't')");
    db.run("INSERT INTO canonical_session_entitlements (session_uuid, project_id, buzz_actor_id, buzz_address) VALUES ('11111111-1111-4111-8111-111111111111', 'widget', ?, 'room')", [original]);
    db.close();
    writeFileSync(join(w.keys, "cto-widget.pub"), original);
    writeFileSync(join(w.keys, "cto-widget.priv"), Buffer.from(generateSecretKey()).toString("hex"), { mode: 0o600 });
    await expect(w.create()).rejects.toThrow(/but widget's CTO identity is .*nothing was changed/u);
    expect(readFileSync(join(w.keys, "cto-widget.pub"), "utf8").trim()).toBe(original);
    const after = new Db(w.databasePath);
    expect(after.all("SELECT repository_id FROM repositories")).toEqual([]);
    after.close();
  });

  it("writes only a subscriber file the daemon takes, and repairs one it would refuse", async () => {
    const plain = ctoWorld();
    plain.env["ACP_BUZZ_RELAY_URL"] = "ws://relay.example.invalid/";
    await expect(plain.create()).rejects.toThrow(/stop before launch/u);
    expect(existsSync(join(plain.home, "buzz-nostr-subscriber.json"))).toBe(false);

    const broken = ctoWorld();
    writeFileSync(join(broken.home, "buzz-nostr-subscriber.json"), JSON.stringify({ relayUrl: "ws://relay.example.invalid/", identities: [] }));
    await expect(broken.create()).rejects.toThrow(/stop before launch/u);
    expect(readBuzzSubscriberConfig(broken.home)?.relayUrl).toBe("wss://relay.example.invalid/");
  });

  it("refuses a repository registered with another project before it registers anything", async () => {
    const w = ctoWorld();
    const db = new Db(w.databasePath);
    db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('old', 'Counting', 't')");
    db.run("INSERT INTO repositories (repository_id, identity, project_id, checkout_path, repository_role, created_at) VALUES ('r', 'github:acme/widget', 'old', ?, 'primary', 't')", [w.home]);
    db.close();
    await expect(w.create({ project: "Typo" })).rejects.toThrow(/registered with project old/u);
    const after = new Db(w.databasePath);
    expect(after.all("SELECT project_id FROM projects")).toEqual([{ project_id: "old" }]);
    after.close();
    expect(existsSync(join(w.keys, "cto-Typo.priv"))).toBe(false);
  });
});

describe("the project item", () => {
  const STAND_IN = parseFlow(`flow: project
start: brief
nodes:
  brief: {kind: task, to: ceo, brief: briefs/project.md, in: [request], sets: [project_file], next: {ok: end}}
  end: {kind: end, evidence: answer}`);
  const make = () => {
    if (!STAND_IN.ok) throw new Error(STAND_IN.problems.join("\n"));
    const flow = STAND_IN.flow;
    const { db, clock, audit } = makeCore();
    const ledger = new WorkLedger({ db, clock, audit, flows: { flowFor: () => ({ ok: true, flow, digest: "stub", brief: () => null }) } });
    const service = new WorkService({ db, audit, ledger, delivery: { deliverOpenSteps: () => ({ enqueued: [], withdrawn: [] }) } });
    return { db, ledger, service };
  };

  it("goes to the live project of that name, not a retired one whose id is the name", () => {
    const { db, service } = make();
    db.run("INSERT INTO projects (project_id, name, created_at, retired_at) VALUES ('widget', 'Old widget', '2025', '2026')");
    db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('new-id', 'widget', '2026')");
    expect(service.handle("work.add", { title: "widget", flow: "project" }).allowed).toBe(true);
    expect(db.all("SELECT project_id FROM work_items")).toEqual([{ project_id: "new-id" }]);
  });

  it("names, when dropped, the conversation and room a handover moved its CTO to", () => {
    const { db, ledger, service } = make();
    const added = service.handle("work.add", { title: "widget", flow: "project" }) as { allowed: true; value: { id: number } };
    db.run("INSERT INTO canonical_session_entitlements (session_uuid, project_id, buzz_actor_id, buzz_address) VALUES ('first', 'widget', 'actor', 'room')");
    db.run(`INSERT INTO canonical_entitlement_transfers (transfer_id, project_id, from_session_uuid, to_session_uuid, buzz_actor_id, buzz_address,
            expected_binding_generation, requested_by, created_at) VALUES ('t', 'widget', 'first', 'successor', 'actor', 'room', 1, 'owner', 'a')`);
    db.run("UPDATE canonical_session_entitlements SET revoked_at = 'b', revision = 2");
    db.run("UPDATE canonical_entitlement_transfers SET claimed_at = 'b', claimed_binding_generation = 2, revision = 2");
    expect(ledger.drop(`w${added.value.id}`, "stop").allowed).toBe(true);
    expect(db.get<{ input_json: string }>("SELECT input_json FROM work_effects WHERE kind = 'tell_dropped'")!.input_json).toMatch(/successor/u);
  });
});
