import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { getPublicKey } from "nostr-tools";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { loadBuzzSubscriberKey, readBuzzSubscriberConfig } from "../../src/buzz/buzz-mention-subscriber.ts";
import { Daemon } from "../../src/daemon/daemon.ts";
import { CanonicalSessionRegistry } from "../../src/registry/canonical-session-registry.ts";
import { retireProject } from "../../src/registry/project-retirement.ts";
import { cleanupTempDirs, gitSync, makeRepo, tempDir } from "../helpers/fixtures.ts";
import { makeHarness, registerFixtureProject } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);
afterEach(() => vi.unstubAllEnvs());

const script = resolve(import.meta.dirname, "../../scripts/host-project-provisioner.mjs");
const projectId = "fixture-project";

/**
 * #1593 — a legacy project (no provisioning row) retired through the real host script: its clone under the resident
 * home, its CTO key and roster route, and the daemon's subscriber config naming that key beside another identity.
 * The attached subscriber does what the daemon's does on every reconcile: it reads the config and opens every key.
 */
const legacyProject = async (options: { receipt: boolean }) => {
  const home = realpathSync(tempDir("acp-1593-home-"));
  const clone = join(home, "projects", "fixture");
  mkdirSync(dirname(clone), { recursive: true });
  renameSync(makeRepo(), clone);
  gitSync(clone, ["remote", "add", "origin", "https://github.com/acme/fixture.git"]);
  const h = makeHarness({ repoPath: clone, residentProvisioner: { script, home } });
  await registerFixtureProject(h, projectId);

  const keys = join(home, ".hermes", "bridge", "keys");
  mkdirSync(keys, { recursive: true });
  const newKey = (name: string): { file: string; pubkey: string } => {
    const secret = randomBytes(32).toString("hex");
    const file = join(keys, `${name}.priv`);
    writeFileSync(file, `${secret}\n`, { mode: 0o600 });
    return { file, pubkey: getPublicKey(Buffer.from(secret, "hex")) };
  };
  const cto = newKey(`cto-${projectId}`);
  const other = newKey("cto-other");
  const roomId = randomUUID();
  new CanonicalSessionRegistry(h.cp.db).grant({ sessionUuid: randomUUID(), projectId, buzzActorId: cto.pubkey, buzzAddress: roomId }, null);
  const roster = join(home, ".hermes", "bridge", "required-mentions.json");
  writeFileSync(roster, JSON.stringify({ version: 2, generation: 1, channels: { [roomId]: {
    relay_name: "production", ceo: { pubkey: randomBytes(32).toString("hex"), handle: "ceo" }, peer: { pubkey: cto.pubkey, handle: `cto-${projectId}` },
    acp_project_id: projectId, status: "active", classification: "project",
  } } }));
  writeFileSync(join(h.root, "buzz-nostr-subscriber.json"), JSON.stringify({ relayUrl: "wss://relay.test", identities: [
    { privateKeyFile: other.file, encoding: "hex", rooms: [randomUUID()] },
    { privateKeyFile: cto.file, encoding: "hex", rooms: [roomId] },
  ] }));
  const receipt = join(h.root, `retired-buzz-room-${projectId}.json`);
  if (options.receipt) writeFileSync(receipt, JSON.stringify({ version: 1, projectId, roomId, archived: true }));

  let failNextReconcile: string | null = null;
  h.cp.residentProjects.attachSubscriber(async () => {
    if (failNextReconcile !== null) {const reason = failNextReconcile;failNextReconcile = null;throw new Error(reason);}
    (readBuzzSubscriberConfig(h.root)?.identities ?? []).forEach((identity, index) => loadBuzzSubscriberKey(identity, `identities[${index}]`));
    return true;
  });
  const retiredAt = (): string | null => h.cp.db.get<{ retired_at: string | null }>(`SELECT retired_at FROM projects WHERE project_id = ?`, [projectId])!.retired_at;
  const subscribed = (): string[] => (readBuzzSubscriberConfig(h.root)?.identities ?? []).map((identity) => identity.privateKeyFile);
  const routeStatus = (): string => (JSON.parse(readFileSync(roster, "utf8")) as { channels: Record<string, { status: string }> }).channels[roomId]!.status;
  return {
    h, home, clone, cto, other, roomId, receipt, retiredAt, subscribed, routeStatus,
    archive: join(home, "projects", ".retired", `fixture-${projectId}`),
    retiredIdentities: join(h.root, "retired-buzz-identities"),
    failReconcileOnce: (reason: string) => {failNextReconcile = reason;},
  };
};

describe("#1593: a retirement stopped part-way resumes", () => {
  it("finishes the remaining host steps on a rerun, names every stop's reason and sets retired_at", async () => {
    const p = await legacyProject({ receipt: true });
    // The identity cannot be moved aside: the host step stops after the room, the route and the clone.
    mkdirSync(p.retiredIdentities, { mode: 0o500 });
    const first = await retireProject(p.h.cp, projectId, "owner order");
    expect(first.allowed).toBe(false);
    expect(first.allowed ? null : first.message).toMatch(/^host retirement stopped after changing the host: host step failed \(EACCES\);/);
    expect(p.retiredAt()).toBeNull();
    expect(existsSync(p.clone)).toBe(false);
    expect(existsSync(p.archive)).toBe(true);
    expect(p.routeStatus()).toBe("retired");
    expect(existsSync(p.cto.file)).toBe(true);
    // The config let go of the identity before its key was to move: a daemon start now opens only keys at their paths.
    expect(p.subscribed()).toEqual([p.other.file]);

    chmodSync(p.retiredIdentities, 0o700);
    // The host finishes; the daemon's subscriber then fails, and the stop says so rather than nothing.
    p.failReconcileOnce("identities[1] key file could not be opened");
    const second = await retireProject(p.h.cp, projectId, "owner order");
    expect(second.allowed).toBe(false);
    expect(second.allowed ? null : second.message).toContain(`the Buzz subscriber could not drop cto-${projectId}: identities[1] key file could not be opened`);
    expect(second.evidence).toMatchObject({ refusal: expect.stringContaining("could not drop") });
    expect(existsSync(p.cto.file)).toBe(false);
    expect(p.retiredAt()).toBeNull();

    const third = await retireProject(p.h.cp, projectId, "owner order");
    expect(third.allowed, JSON.stringify(third)).toBe(true);
    expect(p.retiredAt()).not.toBeNull();
    expect(readdirSync(p.retiredIdentities).filter((name) => name.startsWith(`cto-${projectId}.`))).toHaveLength(1);
  });

  it("finishes a half-retired project whose key already moved while the subscriber config still names it", async () => {
    const p = await legacyProject({ receipt: true });
    // The live state of hermes-migration: clone moved, route retired, key moved aside, the room's receipt written.
    mkdirSync(dirname(p.archive), { recursive: true });
    renameSync(p.clone, p.archive);
    const roster = join(p.home, ".hermes", "bridge", "required-mentions.json");
    const live = JSON.parse(readFileSync(roster, "utf8")) as { generation: number; channels: Record<string, { status: string }> };
    live.channels[p.roomId]!.status = "retired";
    live.generation += 1;
    writeFileSync(roster, JSON.stringify(live));
    const moved = join(p.retiredIdentities, `cto-${projectId}.earlier`);
    mkdirSync(moved, { recursive: true });
    renameSync(p.cto.file, join(moved, `cto-${projectId}.priv`));
    expect(p.subscribed()).toContain(p.cto.file);

    const retired = await retireProject(p.h.cp, projectId, "owner order");
    expect(retired.allowed, JSON.stringify(retired)).toBe(true);
    expect(p.retiredAt()).not.toBeNull();
    expect(p.subscribed()).toEqual([p.other.file]);
  });

  it("records a room gone from the relay as gone and retires, dropping the identity from the subscriber config", async () => {
    const p = await legacyProject({ receipt: false });
    // A relay that no longer has the room: not readable as this identity, not found by a search.
    const bin = tempDir("acp-1593-buzz-");
    const buzz = join(bin, "buzz");
    writeFileSync(buzz, `#!/bin/sh\ncase "$2" in get) echo null;; search) echo '[]';; *) exit 3;; esac\n`);
    chmodSync(buzz, 0o755);
    vi.stubEnv("ACP_BUZZ_BINARY", buzz);

    const retired = await retireProject(p.h.cp, projectId, "owner order");
    expect(retired.allowed, JSON.stringify(retired)).toBe(true);
    expect(p.retiredAt()).not.toBeNull();
    expect(JSON.parse(readFileSync(p.receipt, "utf8"))).toEqual({ version: 1, projectId, roomId: p.roomId, gone: true });
    expect(existsSync(p.cto.file)).toBe(false);
    expect(p.subscribed()).toEqual([p.other.file]);
  });
});

describe("a retirement a stop interrupted", () => {
  it("is finished after the daemon serves: a host that does not answer delays no start", async () => {
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let verifying: () => void = () => undefined;
    const asked = new Promise<void>((resolve) => { verifying = resolve; });
    const port = {
      invoke: async (op: string) => {
        if (op !== "verify-retire") return { retired: true };
        verifying();
        await released;
        return { retirementVerified: true as const };
      },
    };
    const h = makeHarness({ residentProvisioner: { port, home: tempDir("acp-retire-start-home-") } });
    const daemon = new Daemon(h.cp, { stateDir: tempDir("acp-retire-start-") });
    try {
      h.cp.projects.register({ projectId: "slow", name: "slow" });
      h.cp.projects.setSuspended("slow", true, true);
      h.cp.db.run(`INSERT INTO resident_project_provisioning (run_id, project_id, binding_json, allocation_json, confirmation_json, status, updated_at)
        VALUES ('r', 'slow', '{}', '{"sessionUuid":"s","projectId":"slow"}', '{}', 'RETIRING', ?)`, [h.clock.nowIso()]);
      h.cp.db.run("INSERT INTO project_retirements (project_id, requested_at, reason) VALUES ('slow', ?, 'retire')", [h.clock.nowIso()]);

      expect((await daemon.start()).allowed).toBe(true);
      await asked;
      release();
      await daemon.startupChecksSettled();
    } finally {
      release();
      await daemon.stop();
      h.cp.close();
    }
  });
});
