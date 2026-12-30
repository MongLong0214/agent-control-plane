import Database from "better-sqlite3";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { acpError } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { dispositionForStartupError } from "../../src/daemon/agentcpd.ts";
import { openDb } from "../../src/db/database.ts";
import { SingleInstanceLock } from "../../src/db/single-instance.ts";

/**
 * A daemon start on a database this build refuses as it stands — one older than the oldest schema version
 * it opens (#1551) — run through the **production entry point** in a child process under a disposable
 * `HOME`. The refusal is read-only: the start reports its own code and writes the #738 refusal record.
 *
 * The exit is decided from the refusal this run confirmed, never from a record an earlier start left. Run
 * directly, every start exits 78. Under the rendered launchd plist (`ACP_DAEMON_SUPERVISOR=launchd`)
 * every start, the first included, delivers the #738 stop instead: the record, `agentctl daemon status`,
 * and exit 0, which `KeepAlive { SuccessfulExit = false }` takes as "leave the job stopped". A crash or
 * any other startup failure still exits 1 under that plist, the exit launchd retries.
 */
const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/u, "");
const agentcpd = join(repositoryRoot, "src/daemon/agentcpd.ts");
const agentctl = join(repositoryRoot, "src/cli/agentctl.ts");

const homes: string[] = [];
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

/** A database below v61 (a current one with its version set back to 60), in a fresh `HOME`'s state root. */
const stateBelowV61 = (): { home: string; path: string } => {
  const home = mkdtempSync(join(tmpdir(), "acp-r3-"));
  homes.push(home);
  const root = join(home, ".agent-control-plane");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const path = join(root, "state.sqlite");
  openDb(path).close();
  const raw = new Database(path);
  try {
    raw.pragma("user_version = 60");
  } finally {
    raw.close();
  }
  chmodSync(path, 0o600);
  return { home, path };
};

const sha = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

/**
 * The database image: the main file's bytes and its write-ahead log's, or `null` where none exists. The
 * header's two journal-mode bytes (18, 19) are read out so the image is shown to be a WAL one.
 */
const imageOf = (path: string): { main: string; wal: string | null; header: string } => ({
  main: sha(path),
  wal: existsSync(`${path}-wal`) ? sha(`${path}-wal`) : null,
  header: readFileSync(path).subarray(18, 20).toString("hex"),
});

type Supervisor = "direct" | "launchd";

const runNode = async (
  script: string,
  args: string[],
  home: string,
  supervisor: Supervisor,
): Promise<{ status: number | null; stdout: string; stderr: string; timedOut: boolean }> => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USER: "startup-owner",
    ACP_MCP_TOKEN: "startup-mcp-token",
    ACP_OPERATOR_TOKEN: "startup-operator-token",
    ACP_OPERATOR_ACTOR: "startup-owner",
  };
  delete env["ACP_DAEMON_SUPERVISOR"];
  // A CTO's own session names the live state folder; this one is under `home`.
  delete env["ACP_STATE_DIR"];
  if (supervisor === "launchd") env["ACP_DAEMON_SUPERVISOR"] = "launchd";
  const child = spawn(process.execPath, ["--import", "tsx", script, ...args], {
    cwd: repositoryRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  return await new Promise((resolveResult, rejectResult) => {
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 60_000);
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.once("error", rejectResult);
    child.once("exit", (status) => {
      clearTimeout(timer);
      resolveResult({ status, stdout, stderr, timedOut });
    });
  });
};

const startDaemon = (home: string, supervisor: Supervisor) => runNode(agentcpd, [], home, supervisor);

const recordOf = (home: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(home, ".agent-control-plane", "migration-refusal.json"), "utf8")) as Record<string, unknown>;

const code = "SCHEMA_VERSION_UNSUPPORTED";

describe("a daemon start on a database this build refuses as it stands", () => {
  it("a database below v61, run directly: exits 78 under its own code on every start, record or none; the WAL image is byte-identical", async () => {
    const { home, path } = stateBelowV61();
    const before = imageOf(path);
    expect(before.header, "the fixture is a WAL image").toBe("0202");

    for (const start of ["first, no record on file", "again, its own record on file"]) {
      const run = await startDaemon(home, "direct");
      expect({ start, status: run.status, timedOut: run.timedOut }, `stderr:\n${run.stderr}`).toEqual({ start, status: 78, timedOut: false });
      expect(run.stderr).toContain(`"reasonCode": "${code}"`);
      expect(run.stderr).toContain("Exit 78: this start failed");
      expect(run.stderr).not.toContain("INTERNAL_ERROR");
      expect(run.stderr).toContain("restore from a v63 backup");
      expect(imageOf(path)).toEqual(before);
      const record = recordOf(home);
      expect(record).toMatchObject({ reasonCode: code, supervisor: null, exitCode: 78 });
      expect(record).not.toHaveProperty("standing");
    }
  }, 180_000);

  it("a database below v61, under the launchd plist: every start, the first included, delivers the #738 stop (record, status, exit 0); a direct run after it still exits 78", async () => {
    const { home, path } = stateBelowV61();
    const before = imageOf(path);

    for (const start of ["first, no record on file", "again, its own record on file"]) {
      const run = await startDaemon(home, "launchd");
      expect({ start, status: run.status, timedOut: run.timedOut }, `stderr:\n${run.stderr}`).toEqual({ start, status: 0, timedOut: false });
      expect(run.stderr).toContain(`"reasonCode": "${code}"`);
      expect(run.stderr).toContain("Exit 0 is the launchd stop signal (#738), not a successful start");
      expect(imageOf(path)).toEqual(before);
      expect(recordOf(home)).toMatchObject({ reasonCode: code, supervisor: "launchd", exitCode: 0 });
    }

    // The #738 offline observation: no socket and no doctor survive the refusal, and status still names it.
    const status = await runNode(agentctl, ["daemon", "status"], home, "direct");
    expect(status.status, `stderr:\n${status.stderr}`).toBe(0);
    const reported = JSON.parse(status.stdout) as { migrationRefusal: Record<string, unknown> | null };
    expect(reported.migrationRefusal).toMatchObject({ reasonCode: code, supervisor: "launchd", exitCode: 0 });

    const direct = await startDaemon(home, "direct");
    expect({ status: direct.status, timedOut: direct.timedOut }, `stderr:\n${direct.stderr}`).toEqual({ status: 78, timedOut: false });
    expect(imageOf(path)).toEqual(before);
  }, 240_000);

  it("a start that fails for any other reason under the launchd plist still exits 1, the exit launchd retries", async () => {
    const home = mkdtempSync(join(tmpdir(), "acp-r3-"));
    homes.push(home);
    const root = join(home, ".agent-control-plane");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    const databasePath = join(root, "state.sqlite");
    openDb(databasePath).close();

    // Another process holds agentcpd.lock, so the start is refused before it opens the database: a refusal that
    // is not the database's, here under the plist's variable.
    const holder = new SingleInstanceLock(join(root, "agentcpd.lock"));
    expect(holder.acquire(new Date().toISOString()).allowed).toBe(true);
    let run: Awaited<ReturnType<typeof startDaemon>>;
    try {
      run = await startDaemon(home, "launchd");
    } finally {
      holder.release();
    }
    expect({ status: run.status, timedOut: run.timedOut }, `stderr:\n${run.stderr}`).toEqual({ status: 1, timedOut: false });
    expect(run.stderr).toContain(`"reasonCode": "${ReasonCode.DAEMON_ALREADY_RUNNING}"`);
    expect(existsSync(join(root, "migration-refusal.json"))).toBe(false);

    const launchd = { ACP_DAEMON_SUPERVISOR: "launchd" };
    expect(dispositionForStartupError(new Error("uncaught"), databasePath, launchd)).toMatchObject({ exitCode: 1, reportPath: null });
    expect(dispositionForStartupError(acpError(ReasonCode.INTERNAL_ERROR, "crash"), databasePath, launchd))
      .toMatchObject({ exitCode: 1, reportPath: null });
  }, 120_000);

  it("only the rendered plist sets the variable, and its KeepAlive is unchanged", () => {
    const deploy = join(repositoryRoot, "deploy");
    const output = join(mkdtempSync(join(tmpdir(), "acp-r3-plist-")), "agentcpd.plist");
    homes.push(output.slice(0, output.lastIndexOf("/")));
    const rendered = spawnSync(process.execPath, [
      join(deploy, "render-launchd-plist.mjs"),
      join(deploy, "com.agentcontrolplane.agentcpd.plist.template"),
      output,
      "/Users/operator/.agent-control-plane/agentcpd-launch.sh",
      "/Users/operator/app",
      "/Users/operator/.agent-control-plane/agentcpd.out.log",
      "/Users/operator/.agent-control-plane/agentcpd.err.log",
      "/Users/operator",
      "/usr/bin:/bin",
    ], { encoding: "utf8", timeout: 30_000 });
    expect(rendered.status, rendered.stderr).toBe(0);
    const plutil = (key: string): unknown =>
      JSON.parse(spawnSync("/usr/bin/plutil", ["-extract", key, "json", "-o", "-", output], { encoding: "utf8", timeout: 30_000 }).stdout);
    expect(plutil("EnvironmentVariables")).toMatchObject({ ACP_DAEMON_SUPERVISOR: "launchd" });
    expect(plutil("KeepAlive")).toEqual({ SuccessfulExit: false });
    expect(readFileSync(join(deploy, "install-launchd.sh"), "utf8")).not.toContain("ACP_DAEMON_SUPERVISOR");
  });
});
