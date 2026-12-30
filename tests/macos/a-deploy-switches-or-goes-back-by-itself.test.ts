import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { Db } from "../../src/db/database.ts";
import { boundedSpawnSync } from "../helpers/bounded-sync-child.ts";
import { cleanupTempDirs, commitAll, gitSync, makeRepo, tempDir, writeFiles } from "../helpers/fixtures.ts";
import { stableFixtureBinDir } from "../helpers/stable-fixture-executable.ts";

/**
 * scripts/deploy.sh against a stand-in launchd: one job, run from the generation the state folder's `current`
 * names. The generations are real `git archive` builds of a small repository whose daemon writes health.json and
 * listens on the work socket, and whose installer has the commands the script uses.
 */

afterAll(cleanupTempDirs);

const script = fileURLToPath(new URL("../../scripts/deploy.sh", import.meta.url));

const FAKES = stableFixtureBinDir({
  launchctl: `#!/bin/bash
set -euo pipefail
acp="$HOME/.agent-control-plane"; pidfile="$FAKE_LAUNCHD/pid"
alive() { [ -s "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null; }
case "$1" in
  print) if alive; then echo "	pid = $(cat "$pidfile")"; fi ;;
  kickstart)
    alive && exit 0
    gen="$(readlink "$acp/current")"
    "$gen/dist/bin/node" "$gen/dist/daemon/agentcpd.js" </dev/null >>"$acp/agentcpd.out.log" 2>>"$acp/agentcpd.err.log" &
    echo $! > "$pidfile" ;;
  bootout)
    if alive; then pid="$(cat "$pidfile")"; kill "$pid"; while kill -0 "$pid" 2>/dev/null; do /bin/sleep 0.05; done; fi
    rm -f "$pidfile" ;;
esac
`,
  // A hundredth of each wait: the minute's check takes 0.6 s.
  sleep: `#!/bin/bash
exec /bin/sleep "$(awk -v s="$1" 'BEGIN { printf "%.3f", s / 100 }')"
`,
  pnpm: "#!/bin/bash\nexit 0\n",
  gh: `#!/bin/bash
echo '[{"status":"completed","conclusion":"success","workflowName":"project-ci"}]'
`,
});

const INSTALLER = `#!/bin/bash
set -euo pipefail
case "$(command -v launchctl)" in /bin/*|/usr/bin/*|"") echo "the stand-in launchctl is not first on PATH" >&2; exit 3 ;; esac
acp="$HOME/.agent-control-plane"; job="gui/$(id -u)/com.agentcontrolplane.agentcpd"
command=$1; shift; root=; node=; start=1
while [ $# -gt 0 ]; do case $1 in --app-root) root=$2; shift 2 ;; --node) node=$2; shift 2 ;; --no-start) start=0; shift ;; *) exit 2 ;; esac; done
started() {
  for _ in $(seq 1 200); do
    pid=$(launchctl print "$job" | awk '/pid =/ { print $3 }')
    [ -n "$pid" ] || return 1
    [ "$(jq -r .pid "$acp/health.json" 2>/dev/null)" = "$pid" ] && return 0
    /bin/sleep 0.05
  done
  return 1
}
case $command in
  stop) launchctl bootout "$job" ;;
  start) launchctl kickstart "$job"; started ;;
  upgrade)
    launchctl bootout "$job"
    mkdir -p "$root/dist/bin"; ln -sfn "$node" "$root/dist/bin/node"; ln -sfn "$root" "$acp/current"
    if [ "$start" = 1 ]; then launchctl kickstart "$job"; started; fi ;;
esac
`;

/** Holds the database open, as the daemon does, so its WAL sidecars are there while it runs. */
const DAEMON = `import { createServer } from "node:net";
import { rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
process.chdir(process.env.HOME + "/.agent-control-plane");
const db = new DatabaseSync("state.sqlite");
db.prepare("SELECT count(*) FROM assignments").get();
rmSync("agentcpd.work.sock", { force: true });
const server = createServer().listen("agentcpd.work.sock", () => {
  writeFileSync("health.json", JSON.stringify({ pid: process.pid, mode: "NORMAL", blockingFindings: [] }));
  console.log(JSON.stringify({ started: { from: import.meta.url } }));
});
process.on("SIGTERM", () => server.close(() => { db.close(); process.exit(0); }));
`;

interface Machine {
  home: string;
  acp: string;
  source: string;
  launchd: string;
  old: string;
  env: NodeJS.ProcessEnv;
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

const launchctl = (machine: Machine, ...args: string[]): void => {
  const result = boundedSpawnSync(join(FAKES, "launchctl"), args, { env: machine.env, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
};

/** A machine serving the first commit of a repository whose next commit is `change`. */
const machineServing = (change: Record<string, string>): Machine & { next: string } => {
  const upstream = makeRepo({
    "src/db/schema.sql": "CREATE TABLE t (x);\n",
    "src/db/migrations.ts": "export const SCHEMA_VERSION = 64;\n",
    "deploy/install-launchd.sh": INSTALLER,
    "dist/daemon/agentcpd.js": DAEMON,
    "dist/db/state-admin.js": "",
    "dist/cli/agentctl.js": "",
  }, "main");
  const oldSha = gitSync(upstream, ["rev-parse", "HEAD"]);
  writeFiles(upstream, change);
  const next = commitAll(upstream, "next");
  const home = tempDir("acp-deploy-home-");
  const source = join(tempDir("acp-deploy-source-"), "checkout");
  gitSync(home, ["clone", "-q", upstream, source]);
  const acp = join(home, ".agent-control-plane");
  mkdirSync(acp, { mode: 0o700 });
  chmodSync(acp, 0o700);
  const launchd = tempDir("acp-deploy-launchd-");
  const machine = {
    home, acp, source, launchd, next, old: "",
    env: {
      ...process.env,
      HOME: home,
      PATH: `${FAKES}:${process.env["PATH"]}`,
      FAKE_LAUNCHD: launchd,
      ACP_DEPLOY_SOURCE: source,
      ACP_DEPLOY_KEEP: undefined,
      ACP_NODE_PATH: process.execPath,
    },
  };
  machines.push(machine);
  machine.old = generation(machine, oldSha);
  mkdirSync(join(machine.old, "dist", "bin"), { recursive: true });
  boundedSpawnSync("/bin/bash", ["-c", `git -C "$1" archive "$2" | tar -x -C "$3"`, "-", source, oldSha, machine.old], { encoding: "utf8" });
  symlinkSync(process.execPath, join(machine.old, "dist", "bin", "node"));
  symlinkSync(machine.old, join(acp, "current"));
  new Db(join(acp, "state.sqlite")).close();
  launchctl(machine, "kickstart", `gui/${process.getuid!()}/com.agentcontrolplane.agentcpd`);
  for (let i = 0; i < 200 && !servedBy(machine, machine.old); i++) boundedSpawnSync("/bin/sleep", ["0.05"]);
  expect(servedBy(machine, machine.old)).toBe(true);
  return machine;
};

/** The daemon launchd runs is the given generation's, and health.json is that process's. */
const servedBy = (machine: Machine, generationRoot: string): boolean => {
  const pid = livePid(machine);
  if (pid === null || !existsSync(join(machine.acp, "health.json"))) return false;
  const command = boundedSpawnSync("/bin/ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
  return command.startsWith(`${generationRoot}/dist/bin/node `) &&
    (JSON.parse(readFileSync(join(machine.acp, "health.json"), "utf8")) as { pid: number }).pid === pid;
};

const deploy = (machine: Machine, mode: "prepare" | "switch", sha: string) =>
  boundedSpawnSync("/bin/bash", [script, mode, sha], { env: machine.env, encoding: "utf8", timeout: 50_000 });

describe("scripts/deploy.sh", () => {
  it("prepares and switches to the new generation, and keeps the stopped database", () => {
    const machine = machineServing({ "README.md": "the next one\n" });
    const prepared = deploy(machine, "prepare", machine.next);
    expect(prepared.status, prepared.stdout + prepared.stderr).toBe(0);
    expect(servedBy(machine, machine.old)).toBe(true);

    const switched = deploy(machine, "switch", machine.next);

    expect(switched.status, switched.stdout + switched.stderr).toBe(0);
    expect(switched.stdout).toContain(`DEPLOYED ${machine.next.slice(0, 8)}`);
    expect(readlinkSync(join(machine.acp, "current"))).toBe(generation(machine, machine.next));
    expect(servedBy(machine, generation(machine, machine.next))).toBe(true);
    expect(existsSync(join(machine.acp, "deploys", machine.next.slice(0, 8), "stopped", "state.sqlite"))).toBe(true);
  });

  it("starts the old generation again by itself when the new one does not start", () => {
    const machine = machineServing({ "dist/daemon/agentcpd.js": 'console.error("the new build does not start"); process.exit(1);\n' });
    expect(deploy(machine, "prepare", machine.next).status).toBe(0);

    const switched = deploy(machine, "switch", machine.next);

    expect(switched.status, switched.stdout + switched.stderr).toBe(1);
    expect(switched.stdout).toContain("BACK TO");
    expect(switched.stdout).toContain("the new build does not start");
    expect(readlinkSync(join(machine.acp, "current"))).toBe(machine.old);
    expect(servedBy(machine, machine.old)).toBe(true);
    expect(existsSync(join(machine.acp, "deploys", machine.next.slice(0, 8), "stopped", "state.sqlite"))).toBe(true);
  });

  it("refuses a change of the database's structure before anything stops", () => {
    const machine = machineServing({ "src/db/schema.sql": "CREATE TABLE t (x, y);\n" });
    const before = livePid(machine);

    const prepared = deploy(machine, "prepare", machine.next);

    expect(prepared.status).toBe(1);
    expect(prepared.stdout).toContain("the database's structure changed");
    expect(livePid(machine)).toBe(before);
    expect(servedBy(machine, machine.old)).toBe(true);
    expect(existsSync(generation(machine, machine.next))).toBe(false);
  });
});
