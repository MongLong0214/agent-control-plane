import Database from "better-sqlite3";
import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { Db } from "../../src/db/database.ts";
import { boundedSpawnSync } from "../helpers/bounded-sync-child.ts";
import { cleanupTempDirs, commitAll, gitSync, makeRepo, tempDir, writeFiles } from "../helpers/fixtures.ts";
import { stableFixtureBinDir, stableFixtureExecutable, stableFixtureLink } from "../helpers/stable-fixture-executable.ts";

/**
 * scripts/deploy.sh with the real deploy/install-launchd.sh, against a stand-in launchd and Keychain. The generations
 * are `git archive` builds of a small repository whose daemon holds the database and agentcpd.lock, makes its last
 * write after launchd has let go of it, writes health.json and answers on the work socket.
 */

afterAll(cleanupTempDirs);

const root = fileURLToPath(new URL("../..", import.meta.url));
const script = join(root, "scripts", "deploy.sh");
const SERVICE = "acp-test-service";

const FAKES = stableFixtureBinDir({
  // One job: loaded while $FAKE_LAUNCHD/loaded exists; it runs the generation the launcher names, as that generation's node.
  launchctl: `#!/bin/bash
set -euo pipefail
acp="$HOME/.agent-control-plane"; d="$FAKE_LAUNCHD"
alive() { [ -s "$d/pid" ] && kill -0 "$(cat "$d/pid")" 2>/dev/null; }
run() {
  app=$(sed -n 's/^ACP_APP_ROOT=//p' "$acp/agentcpd-launch.sh")
  (exec -a "$app/dist/bin/node" "$ACP_TEST_NODE" "$app/dist/daemon/agentcpd.js" </dev/null >>"$acp/agentcpd.out.log" 2>>"$acp/agentcpd.err.log") &
  echo $! > "$d/pid"
}
case "$1" in
  print) [ -e "$d/loaded" ] || exit 113; echo "state = running"; if alive; then echo "	pid = $(cat "$d/pid")"; fi ;;
  bootstrap) touch "$d/loaded" ;;
  kickstart) [ -e "$d/loaded" ] || exit 113; if [ "$2" = -k ] && alive; then kill "$(cat "$d/pid")"; fi; alive || run ;;
  bootout)
    rm -f "$d/loaded"; if alive; then kill "$(cat "$d/pid")"; fi; rm -f "$d/pid"
    if [ -n "\${FAKE_SIGNAL_ON_BOOTOUT:-}" ] && [ ! -e "$d/signalled" ]; then touch "$d/signalled"; kill -"$FAKE_SIGNAL_ON_BOOTOUT" "$DEPLOY_PID"; fi
    if [ -n "\${FAKE_BOOTOUT_FAILS:-}" ]; then echo "bootout lost its answer after the job was unregistered" >&2; exit 5; fi ;;
esac
`,
  security: `#!/bin/bash
[ "$1" = find-generic-password ] && [ "$4" = "$ACP_TEST_KEYCHAIN" ] && echo "secret-$6" || exit 44
`,
  // A fiftieth of each wait: the minute's check takes 1.2 s.
  sleep: `#!/bin/bash
exec /bin/sleep "$(awk -v s="$1" 'BEGIN { printf "%.3f", s / 50 }')"
`,
  // The clock runs fifty times as fast, as the waits are a fiftieth: a 90-second deadline comes after 1.8 s.
  date: `#!/bin/bash
if [ "$*" = +%s ]; then exec /usr/bin/perl -MTime::HiRes=time -e 'printf "%d\\n", time() * 50'; fi
exec /bin/date "$@"
`,
  pnpm: `#!/bin/bash
if [ "$1" = build ] && [ -n "\${FAKE_BUILD_FAILS:-}" ]; then echo "copying flows failed"; exit 1; fi
`,
  gh: `#!/bin/bash
echo '[{"status":"completed","conclusion":"success","workflowName":"project-ci"}]'
`,
});
const NODE = stableFixtureExecutable("node", '#!/bin/bash\nexec "$ACP_TEST_NODE" "$@"\n');
const CLAUDE = stableFixtureExecutable("claude", "#!/bin/bash\nexit 0\n");

const DAEMON = `import { createServer } from "node:net";
import { rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
process.chdir(process.env.HOME + "/.agent-control-plane");
writeFileSync("agentcpd.lock", String(process.pid));
const db = new DatabaseSync("state.sqlite");
db.prepare("SELECT count(*) FROM assignments").get();
rmSync("agentcpd.work.sock", { force: true });
const server = createServer((c) => c.once("data", () => c.end('{"allowed":true,"value":[]}\\n'))).listen("agentcpd.work.sock", () => {
  writeFileSync("health.json", JSON.stringify({ pid: process.pid, mode: "NORMAL", blockingFindings: [], startStall: null, work: { integrityVerified: true } }));
  console.log(JSON.stringify({ started: { pid: process.pid } }));
});
// launchd has let go of the job when this runs; the last write and the lock's release come after.
process.on("SIGTERM", () => setTimeout(() => {
  db.prepare("INSERT INTO stops (pid) VALUES (?)").run(process.pid);
  db.close();
  server.close();
  rmSync("agentcpd.lock");
  process.exit(0);
}, 150));
`;

// A generation named in FAKE_WORK_HANGS gets no answer and waits for ever, its pid in $HOME/hung.
const AGENTCTL = `import { connect } from "node:net";
import { appendFileSync } from "node:fs";
const generation = /\\/generation-([0-9a-f]{8})\\//.exec(import.meta.url)?.[1];
if ((process.env.FAKE_WORK_HANGS ?? "").split(" ").includes(generation)) {
  appendFileSync(process.env.HOME + "/hung", process.pid + "\\n");
  setInterval(() => {}, 60000);
} else {
  process.chdir(process.env.HOME + "/.agent-control-plane");
  const c = connect("agentcpd.work.sock");
  c.on("connect", () => c.write('{"method":"work.list","params":{}}\\n'));
  c.on("data", (d) => process.exit(JSON.parse(String(d)).allowed ? 0 : 1));
  c.on("error", () => process.exit(1));
  setTimeout(() => process.exit(1), 5000);
}
`;

const FILES = {
  "src/db/schema.sql": "CREATE TABLE t (x);\n",
  "src/db/migrations.ts": "export const SCHEMA_VERSION = 64;\n",
  "dist/daemon/agentcpd.js": DAEMON,
  "dist/db/state-admin.js": "",
  "dist/cli/agentctl.js": AGENTCTL,
  ...Object.fromEntries(["install-launchd.sh", "render-launchd-plist.mjs", "com.agentcontrolplane.agentcpd.plist.template"]
    .map((name) => [`deploy/${name}`, readFileSync(join(root, "deploy", name), "utf8")])),
};

interface Machine {
  acp: string;
  source: string;
  upstream: string;
  launchd: string;
  old: string;
  next: string;
  env: NodeJS.ProcessEnv;
  /** Where the installer it was installed with found its CLIs: in front of its PATH. */
  cli: string;
}

const machines: Machine[] = [];

const livePid = (machine: Machine): number | null => {
  const pidfile = join(machine.launchd, "pid");
  if (!existsSync(pidfile)) return null;
  const pid = Number(readFileSync(pidfile, "utf8").trim());
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
};

afterEach(() => {
  // Only the daemons these tests started, by the pid the stand-in launchd recorded.
  for (const machine of machines.splice(0)) {
    const pid = livePid(machine);
    if (pid !== null) process.kill(pid, "SIGTERM");
  }
});

const generation = (machine: Machine, sha: string): string => join(machine.acp, "runtime", `generation-${sha.slice(0, 8)}`);

const installer = (machine: Machine, gen: string, ...args: string[]): void => {
  const result = boundedSpawnSync("/bin/bash", [join(gen, "deploy", "install-launchd.sh"), ...args, "--app-root", gen, "--keychain-service", SERVICE], {
    // As it was installed: the Buzz Keychain from the environment, the CLIs found on PATH.
    env: { ...machine.env, PATH: `${machine.cli}:${machine.env["PATH"]}`, ACP_BUZZ_KEYCHAIN_SERVICE: "acp-test-buzz" },
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
};

const archive = (machine: Machine, sha: string): string => {
  const gen = generation(machine, sha);
  mkdirSync(gen, { recursive: true });
  boundedSpawnSync("/bin/bash", ["-c", `git -C "$1" archive "$2" | tar -x -C "$3"`, "-", machine.source, sha, gen], { encoding: "utf8" });
  return gen;
};

/** The daemon launchd runs is the given generation's node, and health.json is that process's. */
const servedBy = (machine: Machine, gen: string): boolean => {
  const pid = livePid(machine);
  if (pid === null || !existsSync(join(machine.acp, "health.json"))) return false;
  const command = boundedSpawnSync("/bin/ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
  return command.startsWith(`${gen}/dist/bin/node `) &&
    (JSON.parse(readFileSync(join(machine.acp, "health.json"), "utf8")) as { pid: number }).pid === pid;
};

/**
 * A machine whose job serves the first commit of a repository, installed by its own installer with `cli` in front of
 * PATH; `change` is the next commit.
 */
const machineServing = (change: Record<string, string>, cli = dirname(CLAUDE)): Machine => {
  const upstream = makeRepo(FILES, "main");
  const oldSha = gitSync(upstream, ["rev-parse", "HEAD"]);
  writeFiles(upstream, change);
  const next = commitAll(upstream, "next");
  const home = realpathSync(tempDir("acp-deploy-home-"));
  const source = join(realpathSync(tempDir("acp-deploy-source-")), "checkout");
  gitSync(home, ["clone", "-q", upstream, source]);
  const acp = join(home, ".agent-control-plane");
  mkdirSync(acp, { mode: 0o700 });
  const launchd = tempDir("acp-deploy-launchd-");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    // No CLI of this machine is found: the installer pins only the stand-in claude, when its directory is on PATH.
    PATH: `${FAKES}:/usr/bin:/bin:/usr/sbin:/sbin`,
    FAKE_LAUNCHD: launchd,
    ACP_TEST_NODE: process.execPath,
    ACP_TEST_KEYCHAIN: SERVICE,
    ACP_DEPLOY_SOURCE: source,
    ACP_DEPLOY_KEEP: undefined,
    ACP_NODE_PATH: undefined,
    ACP_BUZZ_KEYCHAIN_SERVICE: undefined,
    ACP_BUZZ_KEYCHAIN_ACCOUNT: undefined,
    ACP_BUZZ_KEYCHAIN_IDENTITY: undefined,
  };
  // The installer acts on launchd's job of this name: it must only ever reach the stand-ins.
  const resolved = boundedSpawnSync("/bin/bash", ["-c", "command -v launchctl security sleep"], { env, encoding: "utf8" }).stdout.trim().split("\n");
  expect(resolved).toEqual(["launchctl", "security", "sleep"].map((name) => join(FAKES, name)));
  const machine: Machine = { acp, source, upstream, launchd, next, old: "", env, cli };
  machines.push(machine);
  new Db(join(acp, "state.sqlite")).close();
  const raw = new Database(join(acp, "state.sqlite"));
  raw.exec("CREATE TABLE stops (pid INTEGER)");
  raw.close();
  machine.old = archive(machine, oldSha);
  installer(machine, machine.old, "install", "--node", NODE);
  expect(servedBy(machine, machine.old)).toBe(true);
  return machine;
};

const deploy = (machine: Machine, mode: "prepare" | "switch", sha: string, env: NodeJS.ProcessEnv = {}) =>
  boundedSpawnSync("/bin/bash", ["-c", 'export DEPLOY_PID=$$; exec /bin/bash "$0" "$1" "$2"', script, mode, sha], {
    env: { ...machine.env, ...env },
    encoding: "utf8",
    timeout: 150_000,
  });

const prepared = (machine: Machine): Machine => {
  const result = deploy(machine, "prepare", machine.next);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return machine;
};

const stopped = (machine: Machine): string => join(machine.acp, "deploys", machine.next.slice(0, 8), "stopped", "state.sqlite");
const launcher = (machine: Machine): string => readFileSync(join(machine.acp, "agentcpd-launch.sh"), "utf8");

// 2 to 15 s each on a Mac; a slow runner takes several times that.
describe("scripts/deploy.sh", { timeout: 180_000 }, () => {
  it("switches to the new generation, and keeps the database as the old daemon left it, its last write included", () => {
    const machine = prepared(machineServing({ "README.md": "the next one\n" }));
    const oldPid = livePid(machine);

    const switched = deploy(machine, "switch", machine.next);

    expect(switched.status, switched.stdout + switched.stderr).toBe(0);
    expect(switched.stdout).toContain(`DEPLOYED ${machine.next.slice(0, 8)}`);
    expect(readlinkSync(join(machine.acp, "current"))).toBe(generation(machine, machine.next));
    expect(servedBy(machine, generation(machine, machine.next))).toBe(true);
    const copy = new Database(stopped(machine), { readonly: true });
    try {
      expect(copy.prepare("SELECT pid FROM stops").all()).toEqual([{ pid: oldPid }]);
    } finally {
      copy.close();
    }
  });

  it("installs the new generation with the job's own settings: its Keychain service, its Buzz Keychain, its pinned CLIs", () => {
    const machine = prepared(machineServing({ "README.md": "the next one\n" }));
    const before = launcher(machine);

    const switched = deploy(machine, "switch", machine.next);

    expect(switched.status, switched.stdout + switched.stderr).toBe(0);
    const after = launcher(machine);
    for (const line of [`ACP_KEYCHAIN_SERVICE=${SERVICE}`, "ACP_BUZZ_KEYCHAIN_SERVICE=acp-test-buzz", `ACP_RESOLVED_CLAUDE_BINARY=${CLAUDE}`]) {
      expect(before).toContain(line);
      expect(after).toContain(line);
    }
  });

  it("refuses before anything stops when the job's launcher does not say how it is set up", () => {
    const machine = prepared(machineServing({ "README.md": "the next one\n" }));
    const path = join(machine.acp, "agentcpd-launch.sh");
    writeFileSync(path, launcher(machine).replace(/^ACP_KEYCHAIN_SERVICE=.*\n/m, ""));
    const before = livePid(machine);

    const switched = deploy(machine, "switch", machine.next);

    expect(switched.status).toBe(1);
    expect(switched.stdout).toContain("does not say ACP_KEYCHAIN_SERVICE; nothing was stopped");
    expect(livePid(machine)).toBe(before);
  });

  it("starts the old generation again by itself when the new one does not start", () => {
    const machine = prepared(machineServing({ "dist/daemon/agentcpd.js": 'console.error("the new build does not start"); process.exit(1);\n' }));

    const switched = deploy(machine, "switch", machine.next);

    expect(switched.status, switched.stdout + switched.stderr).toBe(1);
    expect(switched.stdout).toContain("BACK TO");
    expect(switched.stdout).toContain("the new build does not start");
    expect(readlinkSync(join(machine.acp, "current"))).toBe(machine.old);
    expect(servedBy(machine, machine.old)).toBe(true);
    expect(existsSync(stopped(machine))).toBe(true);
  });

  it("goes back from a database that failed its integrity check, and exits 2 when the old generation does not hold", () => {
    const run = boundedSpawnSync("/bin/bash", ["tests/macos/deploy-readiness.sh"], { cwd: root, encoding: "utf8", timeout: 120_000 });

    expect(run.status, run.stdout + run.stderr).toBe(0);
  });

  it.each(["TERM", "INT", "HUP"])("goes back on SIG%s between the stop and the end", (signal) => {
    const machine = prepared(machineServing({ "README.md": "the next one\n" }));

    const switched = deploy(machine, "switch", machine.next, { FAKE_SIGNAL_ON_BOOTOUT: signal });

    expect(switched.status, switched.stdout + switched.stderr).toBe(1);
    expect(switched.stdout).toContain(`stopped by SIG${signal}`);
    expect(servedBy(machine, machine.old)).toBe(true);
  });

  it("goes back by itself when the stop fails after launchd has let go of the job", () => {
    const machine = prepared(machineServing({ "README.md": "the next one\n" }));

    const switched = deploy(machine, "switch", machine.next, { FAKE_BOOTOUT_FAILS: "1" });

    expect(switched.status, switched.stdout + switched.stderr).toBe(1);
    expect(switched.stdout).toContain("BACK TO");
    expect(servedBy(machine, machine.old)).toBe(true);
  });

  it.each([
    ["the new generation's", 1, "serving again"],
    ["both generations'", 2, "THE OLD GENERATION DOES NOT SERVE"],
  ] as const)("ends %s work call that is still out when 90 s have passed by the clock, and exits %i", (_, status, said) => {
    const machine = prepared(machineServing({ "README.md": "the next one\n" }));
    const hung = join(machine.env["HOME"]!, "hung");
    const generations = [machine.next.slice(0, 8), ...(status === 2 ? [basename(machine.old).slice("generation-".length)] : [])];
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const calls = (): number[] => existsSync(hung) ? readFileSync(hung, "utf8").trim().split("\n").map(Number) : [];
    try {
      const switched = deploy(machine, "switch", machine.next, { FAKE_WORK_HANGS: generations.join(" ") });

      expect(switched.status, switched.stdout + switched.stderr).toBe(status);
      expect(switched.stdout).toContain("BACK TO");
      expect(switched.stdout).toContain(said);
      expect(calls().length).toBeGreaterThanOrEqual(status);
      expect(calls().filter(alive)).toEqual([]);
    } finally {
      // Only the calls this test made, by the pid each recorded.
      for (const pid of calls().filter(alive)) process.kill(pid, "SIGKILL");
    }
  });

  it.each(["switches", "goes back"])("keeps the CLIs the job pinned when it %s, though another folder of the pins has one of the same name", (way) => {
    const clis = realpathSync(tempDir("acp-deploy-clis-"));
    for (const path of ["custom/claude", "shared/claude", "shared/codex"]) {
      mkdirSync(dirname(join(clis, path)), { recursive: true });
      stableFixtureLink(join(clis, path), "#!/bin/bash\nexit 0\n");
    }
    const change: Record<string, string> = way === "switches" ? { "README.md": "the next one\n" } : { "dist/daemon/agentcpd.js": "process.exit(1);\n" };
    const machine = prepared(machineServing(change, `${clis}/custom:${clis}/shared`));
    const pins = (): string[] => launcher(machine).match(/^ACP_RESOLVED_\w+_BINARY=.*$/gm) ?? [];
    const installed = [`ACP_RESOLVED_CLAUDE_BINARY=${clis}/custom/claude`, `ACP_RESOLVED_CODEX_BINARY=${clis}/shared/codex`];
    expect(pins()).toEqual(installed);

    const switched = deploy(machine, "switch", machine.next);

    expect(switched.status, switched.stdout + switched.stderr).toBe(way === "switches" ? 0 : 1);
    expect(pins()).toEqual(installed);
  });

  it("takes up only a generation whose build finished", () => {
    const machine = machineServing({ "README.md": "the next one\n" });

    for (let attempt = 0; attempt < 2; attempt++) {
      const result = deploy(machine, "prepare", machine.next, { FAKE_BUILD_FAILS: "1" });
      expect(result.status, result.stdout).toBe(1);
      expect(result.stdout).toContain("the build failed");
    }
    expect(existsSync(generation(machine, machine.next))).toBe(false);
  });

  it("refuses a switch prepared while another generation served, before anything stops", () => {
    const machine = prepared(machineServing({ "README.md": "the next one\n" }));
    // Another update went out in between.
    writeFiles(machine.upstream, { "README.md": "another one\n" });
    const other = commitAll(machine.upstream, "another");
    gitSync(machine.source, ["fetch", "-q", "origin"]);
    const serving = archive(machine, other);
    installer(machine, serving, "upgrade", "--node", NODE);
    const before = livePid(machine);

    const switched = deploy(machine, "switch", machine.next);

    expect(switched.status).toBe(1);
    expect(switched.stdout).toContain("was not prepared while");
    expect(livePid(machine)).toBe(before);
    expect(servedBy(machine, serving)).toBe(true);
  });

  it("refuses a change of the database's structure before anything stops", () => {
    const machine = machineServing({ "src/db/schema.sql": "CREATE TABLE t (x, y);\n" });
    const before = livePid(machine);

    const result = deploy(machine, "prepare", machine.next);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("the database's structure changed");
    expect(livePid(machine)).toBe(before);
    expect(existsSync(generation(machine, machine.next))).toBe(false);
  });
});
