import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { readProcessStartToken } from "../../src/core/process-argv.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * 2026-12-30: one dead resident is started whatever the others do. The fleet sweep recovers every resident at the same
 * time and on its own (a request that does not read, a provisioner that hangs or refuses, touches no other), and the host
 * provisioner's lock is one per project that waits, not one for all that fails. Real processes; tmux, should anything ask
 * for it, on a socket of this test's own (TMUX_TMPDIR).
 */

const FLEET_UP = fileURLToPath(new URL("../../scripts/resident-fleet-up.mjs", import.meta.url));
const PROVISIONER = fileURLToPath(new URL("../../scripts/host-project-provisioner.mjs", import.meta.url));

const run = (script: string, env: Record<string, string>, input?: string): Promise<{ code: number | null; stderr: string; ms: number }> => new Promise((done) => {
  const started = Date.now();
  const child = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", script], { env: { PATH: process.env["PATH"] ?? "", ...env }, stdio: ["pipe", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  child.on("exit", (code) => done({ code, stderr, ms: Date.now() - started }));
  child.stdin.end(input ?? "");
});

describe("resident recovery", () => {
  it("starts the resident that can be started while another hangs, another is refused and another's request does not read", async () => {
    const home = tempDir("acp-fleet-up-");
    const state = join(home, "state");
    const fleet = join(home, ".claude", "watchers", "fleet");
    mkdirSync(fleet, { recursive: true });
    mkdirSync(state, { recursive: true });
    for (const project of ["good", "hangs", "refused"]) writeFileSync(join(fleet, `acp-${project}.resident.json`), JSON.stringify({ allocation: { projectId: project }, packet: null }));
    writeFileSync(join(fleet, "acp-broken.resident.json"), "{ not json");
    // The provisioner's stand-in: starts `good`, waits long for `hangs`, refuses `refused`.
    const provisioner = join(home, "provisioner.mjs");
    writeFileSync(provisioner, `
      import { readFileSync, writeFileSync } from "node:fs";
      const req = JSON.parse(readFileSync(0, "utf8"));
      const project = req.allocation.projectId;
      if (project === "hangs") { await new Promise((r) => setTimeout(r, 8000)); process.exit(1); }
      if (project === "refused") { process.stderr.write("host project provisioner refused operation: clone missing\\n"); process.exit(1); }
      if (project === "good") writeFileSync(${JSON.stringify(join(home, "good.started"))}, String(Date.now()));
    `);
    const began = Date.now();
    const result = await run(FLEET_UP, { HOME: home, ACP_STATE_DIR: state, ACP_HOST_PROJECT_PROVISIONER: provisioner, TMUX_TMPDIR: home });
    expect(existsSync(join(home, "good.started"))).toBe(true);
    // Started while the hanging one still hung, not after it.
    expect(Number(readFileSync(join(home, "good.started"), "utf8")) - began).toBeLessThan(6_000);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("resident request unreadable: acp-broken.resident.json");
    for (const name of ["broken", "hangs", "refused"]) expect(result.stderr).toContain(`resident recovery pending: acp-${name}.resident.json`);
    expect(result.stderr).not.toContain("resident recovery pending: acp-good.resident.json");
    // The hanging one held no one up: everything ran beside it.
    expect(result.ms).toBeLessThan(15_000);
  }, 30_000);

  it("the provisioner's lock is the project's own and waits: another project goes on, the same project waits its turn", async () => {
    const home = tempDir("acp-provisioner-lock-");
    const state = join(home, "state");
    mkdirSync(state, { recursive: true });
    const allocation = (project: string) => ({
      projectId: project, repositoryIdentity: `github:acme/${project}`, clonePath: join(home, "projects", project),
      privateKeyFile: join(home, ".hermes", "bridge", "keys", `cto-${project}.priv`), identityName: `cto-${project}`,
      bootPacket: join(home, ".claude", "watchers", "fleet", `acp-${project}.boot.txt`), fleetName: `acp-${project}`,
      socketPath: join(state, `cc-session-${project}.sock`), tmuxName: `acp-${Buffer.from(project).toString("hex")}`,
      sessionUuid: "11111111-1111-4111-8111-111111111111", roomId: "22222222-2222-4222-8222-222222222222", head: "a".repeat(40),
    });
    // Project pa's lock, held by a live process: this test's own.
    const owner = join(state, ".host-provisioner-held");
    mkdirSync(owner);
    writeFileSync(join(owner, "owner.json"), JSON.stringify({ pid: process.pid, start: readProcessStartToken(process.pid) }));
    symlinkSync(owner, join(state, "host-provisioner-pa.lock"));
    const env = { HOME: home, ACP_STATE_DIR: state, TMUX_TMPDIR: home };
    const other = await run(PROVISIONER, env, JSON.stringify({ version: 1, operation: "ensure-resident", allocation: allocation("pb"), packet: null }));
    expect(other.code).toBe(1);
    expect(other.stderr).toContain("clone missing");
    expect(other.stderr).not.toContain("busy");
    const same = run(PROVISIONER, env, JSON.stringify({ version: 1, operation: "ensure-resident", allocation: allocation("pa"), packet: null }));
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    rmSync(join(state, "host-provisioner-pa.lock"));
    const waited = await same;
    expect(waited.ms).toBeGreaterThanOrEqual(1_400);
    expect(waited.stderr).toContain("clone missing");
  }, 30_000);
});
