import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { Db } from "../../src/db/database.ts";
import { parseLauncherBinding, sealRollbackPair, type SealedRollbackPair } from "../../src/deploy/rollback-pair.ts";
import { boundedExecFileSync, boundedSpawnSync } from "../helpers/bounded-sync-child.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { stableFixtureBinDir, stableFixtureExecutable, stableFixtureLink } from "../helpers/stable-fixture-executable.ts";

afterAll(cleanupTempDirs);

const root = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const deploy = join(root, "deploy");
const installer = join(deploy, "install-launchd.sh");
const template = join(deploy, "com.agentcontrolplane.agentcpd.plist.template");
const label = "com.agentcontrolplane.agentcpd";
/**
 * What `install-launchd.sh` provisions and the generated launcher forwards and then unsets — the
 * installer's list, which this suite pins field by field. It is the daemon's own activation group
 * (`agentcpd.ts` `CANONICAL_ACTIVATION_VARS`).
 */
const CANONICAL_ACTIVATION_VARIABLES = [
  "ACP_CANONICAL_SESSIONS_JSON",
  "ACP_CANONICAL_CTO_PEER_PROTOCOL",
  "ACP_CANONICAL_CTO_BUZZ_PURPOSE",
] as const;
const HERMES_ADOPTION_VARIABLES = [
  "ACP_HERMES_LINEAGE_ROOT_DIGEST", "ACP_HERMES_EXECUTABLE", "ACP_HERMES_PROFILE",
  "ACP_HERMES_HOME", "ACP_HERMES_EXECUTOR_RUNTIME_IDENTITY", "ACP_HERMES_GATEWAY_API_KEY",
] as const;

interface InstallerHarness {
  home: string;
  bin: string;
  launchLog: string;
  securityLog: string;
  launcherEnvLog: string;
  stateAdminLog: string;
  loaded: string;
  lock: string;
  node: string;
  env: NodeJS.ProcessEnv;
}

interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Overrides one PATH-resolved name for a single test by prepending a stable, content-hashed
 * shim directory ahead of the harness's own (also stable, shared-across-tests) `bin`. `bin`
 * itself must never be written into after `makeHarness` creates it — it is shared by every test
 * that calls `makeHarness`, so two tests wanting different content for the same name (e.g. a
 * `sleep` that exits immediately instead of the default short delay) need their own directory,
 * not a rewrite of the shared one.
 */
const overridePath = (harness: InstallerHarness, name: string, script: string): void => {
  const shimDirectory = dirname(stableFixtureExecutable(name, script));
  harness.env["PATH"] = `${shimDirectory}:${harness.env["PATH"]}`;
};

const makeHarness = (): InstallerHarness => {
  const home = tempDir("acp-launchd-home-");
  // `bin` is a stable, content-hashed directory shared across every call to `makeHarness`, not a
  // fresh `fake-bin` subdirectory of `home`: the scripts below are constant text (every per-run
  // value they need travels through an env var the harness sets, never through the script
  // itself), so writing a fresh copy into a fresh tempDir on every test only minted a new
  // executable inode per test for syspolicyd's provenance table, which cannot be pruned. See
  // tests/helpers/stable-fixture-executable.ts.
  const launchctlScript = `#!/bin/bash
set -euo pipefail
printf '%s\\n' "$*" >> "$ACP_LAUNCHCTL_LOG"
case "\${1:-}" in
  print)
    if [[ -e "$ACP_LAUNCHD_BOOTOUT_PENDING" ]]; then
      remaining="$(cat "$ACP_LAUNCHD_BOOTOUT_PENDING")"
      if [[ "$remaining" -eq 0 ]]; then
        rm -f "$ACP_LAUNCHD_BOOTOUT_PENDING" "$ACP_LAUNCHD_LOADED"
      else
        printf '%s\\n' "$((remaining - 1))" > "$ACP_LAUNCHD_BOOTOUT_PENDING"
      fi
    fi
    [[ -e "$ACP_LAUNCHD_LOADED" ]] || exit 1
    if [[ -n "\${ACP_FAKE_START_AFTER_PRINTS:-}" && -e "$ACP_FAKE_START_PRINTS" ]]; then
      prints="$(cat "$ACP_FAKE_START_PRINTS")"
      prints="$((prints + 1))"
      printf '%s\\n' "$prints" > "$ACP_FAKE_START_PRINTS"
      if [[ "$prints" -eq "$ACP_FAKE_START_AFTER_PRINTS" ]]; then
        mkdir -p "$(dirname "$ACP_FAKE_STDOUT_LOG")"
        printf '  "started": {\\n' >> "$ACP_FAKE_STDOUT_LOG"
      fi
    fi
    if [[ "\${ACP_FAKE_PID_MODE:-running}" == "running" ]]; then
      printf '    pid = 4242\\n'
    elif [[ "\${ACP_FAKE_PID_MODE:-running}" == "none" ]]; then
      printf '    last exit code = 0\\n'
    elif [[ "\${ACP_FAKE_PID_MODE:-running}" == "recovers" ]]; then
      prints="$(cat "$ACP_FAKE_RECOVERY_PRINTS")"
      prints="$((prints + 1))"
      printf '%s\\n' "$prints" > "$ACP_FAKE_RECOVERY_PRINTS"
      if [[ "$prints" -ge 60 ]]; then printf '    pid = 4242\\n'; fi
    elif [[ "\${ACP_FAKE_PID_MODE:-running}" == "disappears" ]]; then
      remaining="$(cat "$ACP_FAKE_PID_PRINTS_REMAINING")"
      if [[ "$remaining" -gt 0 ]]; then
        printf '    pid = 4242\\n'
        printf '%s\\n' "$((remaining - 1))" > "$ACP_FAKE_PID_PRINTS_REMAINING"
      fi
    fi
    ;;
  bootstrap)
    touch "$ACP_LAUNCHD_LOADED"
    ;;
  bootout)
    if [[ -n "\${ACP_BOOTOUT_PRINT_LAG:-}" ]]; then
      printf '%s\\n' "$ACP_BOOTOUT_PRINT_LAG" > "$ACP_LAUNCHD_BOOTOUT_PENDING"
    else
      rm -f "$ACP_LAUNCHD_LOADED"
    fi
  if [[ -n "\${ACP_STOP_DELAY:-}" && -n "\${ACP_LOCK_PATH:-}" ]]; then
      (/bin/sleep "$ACP_STOP_DELAY"; rm -f "$ACP_LOCK_PATH") >/dev/null 2>&1 &
    fi
    ;;
  kickstart)
    if [[ "\${ACP_KICKSTART_UNLOAD:-0}" == "1" ]]; then rm -f "$ACP_LAUNCHD_LOADED"; fi
    if [[ "\${ACP_FAKE_PID_MODE:-running}" == "disappears" ]]; then
      printf '3\\n' > "$ACP_FAKE_PID_PRINTS_REMAINING"
    elif [[ "\${ACP_FAKE_PID_MODE:-running}" == "recovers" ]]; then
      printf '0\\n' > "$ACP_FAKE_RECOVERY_PRINTS"
    fi
    if [[ "\${ACP_FAKE_START_MARKER:-1}" == "1" ]]; then
      mkdir -p "$(dirname "$ACP_FAKE_STDOUT_LOG")"
      printf '  "started": {\\n' >> "$ACP_FAKE_STDOUT_LOG"
    fi
    if [[ -n "\${ACP_FAKE_START_AFTER_PRINTS:-}" ]]; then
      printf '0\\n' > "$ACP_FAKE_START_PRINTS"
    fi
    ;;
  *)
    exit 64
    ;;
esac
`;
  // Shorten start_job's one-second polls while leaving the two-second stop-lock fake observable.
  const sleepScript = "#!/bin/bash\n/bin/sleep 0.1\n";
  const securityScript = `#!/bin/bash
set -euo pipefail
printf '%s\\n' "$*" >> "$ACP_SECURITY_LOG"
# What the real \`security find-generic-password -w\` prints, as the CTO observed it with /usr/bin/security
# against a throwaway keychain (PR #1152 round 3): a stored value that contains a newline comes back as
# its lowercase hex ("/usr/bin/true\\n" as 2f7573722f62696e2f747275650a), any other value as itself, and
# either one is followed by a single newline security appends. Only that observed rule is reproduced.
answer() {
  local value="$1"
  if [[ "$value" == *$'\\n'* ]]; then
    printf '%s' "$value" | od -An -v -tx1 | tr -d ' \\n'
    printf '\\n'
  else
    printf '%s\\n' "$value"
  fi
}
[[ "\${1:-}" == "find-generic-password" ]] || exit 64
account="\${6:-}"
case "$account" in
  ACP_MCP_TOKEN) printf 'mcp-provisioned-token\\n' ;;
  ACP_OPERATOR_TOKEN) printf 'operator-provisioned-token\\n' ;;
  # A host where the Buzz desktop app owns the relay identity has no dedicated
  # BUZZ_PRIVATE_KEY item at all — the lookup fails, exactly as it does live.
  BUZZ_PRIVATE_KEY) [[ "\${ACP_FAKE_BUZZ_ITEM_MISSING:-0}" == "1" ]] && exit 44
                    printf 'fake-keychain-value\\n' ;;
  secrets) printf '%s\\n' "\${ACP_FAKE_BUZZ_SECRETS_JSON:-}" ;;
  # A host that installed buzz under a user-local bin has no Keychain item for its path, and
  # the launcher is supposed to fall back to the value resolved at install time. The catch-all
  # below answered for this account too, so it returned a Keychain value and the resolved path
  # was never exercised — the fake was masking the property the test is named for.
  ACP_BUZZ_BINARY) [[ "\${ACP_FAKE_BUZZ_BINARY_ITEM:-0}" == "1" ]] || exit 44
                   printf 'keychain-provided-buzz\\n' ;;
  # The packet reviewer's private Codex home override is optional: no item unless a row stores one.
  ACP_REVIEWER_CODEX_HOME) [[ -n "\${ACP_FAKE_REVIEWER_CODEX_HOME:-}" ]] || exit 44
                           printf '%s\\n' "$ACP_FAKE_REVIEWER_CODEX_HOME" ;;
  # CommitLore's pin (#246 B3) is optional: no item unless a row stores one, so the catch-all cannot
  # answer for it, and a row can make the lookup itself fail with a status other than 44.
  ACP_COMMITLORE_BINARY)
    [[ -z "\${ACP_FAKE_COMMITLORE_LOOKUP_STATUS:-}" ]] || exit "$ACP_FAKE_COMMITLORE_LOOKUP_STATUS"
    # An item that exists and holds nothing: the lookup succeeds and answers an empty line, which is
    # not the "no item" of exit 44.
    [[ "\${ACP_FAKE_COMMITLORE_EMPTY_ITEM:-0}" != "1" ]] || { printf '\\n'; exit 0; }
    [[ -n "\${ACP_FAKE_COMMITLORE_BINARY_ITEM:-}" ]] || exit 44
    answer "$ACP_FAKE_COMMITLORE_BINARY_ITEM" ;;
  # The resident host provisioner's override and its Buzz admission argv (v52) are optional: no item
  # unless a row stores one, so the catch-all cannot answer for either.
  ACP_HOST_PROJECT_PROVISIONER) [[ -n "\${ACP_FAKE_HOST_PROJECT_PROVISIONER_ITEM:-}" ]] || exit 44
                                answer "$ACP_FAKE_HOST_PROJECT_PROVISIONER_ITEM" ;;
  ACP_BUZZ_ADMISSION_COMMAND) [[ -n "\${ACP_FAKE_BUZZ_ADMISSION_COMMAND_ITEM:-}" ]] || exit 44
                              answer "$ACP_FAKE_BUZZ_ADMISSION_COMMAND_ITEM" ;;
  ACP_CANONICAL_*)
    case ",\${ACP_CANONICAL_KEYCHAIN_ACCOUNTS:-}," in
      *,"$account",*) ;;
      *) exit 44 ;;
    esac
    printf 'keychain-%s\\n' "$account"
    ;;
  ACP_HERMES_*)
    case ",\${ACP_HERMES_KEYCHAIN_ACCOUNTS:-}," in
      *,"$account",*) ;;
      *) exit 44 ;;
    esac
    printf 'keychain-%s\\n' "$account"
    ;;
  ACP_TELEGRAM_*)
    case ",\${ACP_TELEGRAM_KEYCHAIN_ACCOUNTS:-}," in
      *,"$account",*) ;;
      *) exit 44 ;;
    esac
    printf 'keychain-%s\\n' "$account"
    ;;
  *) printf 'fake-keychain-value\\n' ;;
esac
`;
  const nodeWrapperScript = `#!/bin/bash
set -euo pipefail
target="\${1:-}"
if [[ "$target" == *"state-admin.js" ]]; then
  [[ ! -e "\${ACP_LOCK_PATH:-}" ]] || exit 89
  printf '%s\\n' "$*" >> "$ACP_STATE_ADMIN_LOG"
  exit 0
fi
if [[ "$target" == *"rollback-pair.js" ]]; then
  # The real built validator, not a stub. A stub that exited 0 would make every rollback row
  # here pass for a pair it never looked at, which is the shape of defect these rows exist for.
  exec "$ACP_REAL_NODE" "$@"
fi
if [[ "$target" == *"render-launchd-plist.mjs" ]]; then
  if [[ "\${ACP_RENDER_REQUIRES_STOPPED:-0}" == "1" && -e "\${ACP_LOCK_PATH:-}" ]]; then
    exit 88
  fi
  exec "$ACP_REAL_NODE" "$@"
fi
if [[ "$target" == "-e" ]]; then
  exec "$ACP_REAL_NODE" "$@"
fi
if [[ "$target" == *"/acp-provider-cli"* ]]; then
  # A provider CLI fixture whose shebang resolves its interpreter through the environment arrives
  # here: env finds this stub on the launcher's PATH and hands it the script. It is executed for
  # real, because a stub that answered without executing would report a CLI as started on a
  # launcher whose PATH could not reach an interpreter at all.
  #
  # This stub is the copy the installer places in the runtime closure, so the witness below is
  # only set when the shebang resolved to *that* interpreter. Without it the row is satisfied by
  # any interpreter the fixed directories happen to hold, and asserts nothing about the closure.
  export ACP_INTERPRETER_WITNESS=acp-runtime-node
  exec "$ACP_REAL_NODE" "$@"
fi
if [[ "$target" == *"agentcpd.js" ]]; then
  started_of() {
    local candidate="\${1:-}"
    [[ -n "$candidate" ]] || { printf 'unpinned'; return 0; }
    "$candidate" --version >/dev/null 2>&1 && printf 'started' || printf 'failed'
  }
  # Whether the daemon's own PATH reaches the tool a canonical self-claim resolves an executing
  # image with. lsofEntries (src/registry/canonical-self-claim.ts) spawns the bare name lsof and
  # consults no environment, so PATH is the only channel by which that call is reachable. The
  # report is the parsed scan rather than an exit status: an lsof that runs and reports no txt
  # record resolves no image either, and the claim is refused just the same.
  lsof_scan() {
    local out=""
    out="$(lsof -p $$ -FfptDin 2>/dev/null)" || { printf 'unrunnable'; return 0; }
    printf '%s' "$out" | grep -q '^ftxt$' && printf 'txt-reported' || printf 'no-txt'
  }
  # Fields are appended, never inserted: field position is the contract between this stub and its
  # readers. The order is: the eight leading observations (0-7), what the daemon was handed, what
  # its own PATH can find, whether the handed path runs, which interpreter its PATH resolves,
  # whether an unrelated executable sitting beside a provider CLI is reachable, then the atomic
  # canonical activation group, then where the bare name lsof resolves and what a real scan through
  # it reports, then the optional Hermes adoption group, then the reviewer's Codex home override, then
  # the resident host provisioner and its Buzz admission argv (v52).
  # These are separate observations and a launcher can satisfy any of them without the others. The
  # CommitLore pin is recorded below, in a file of its own.
  #
  # The positions of the last three are deliberately NOT written here. They are derived in
  # launcherObservations from the activation groups own lengths, and the numbers this comment used
  # to carry had already gone stale twice: it said the canonical group ran 17-24 when it runs 17-22,
  # put lsof at 25-26 when it is 23-24, and gave Hermes an overlapping 26-33. A comment restating a
  # derived position is the second authority the derivation was introduced to remove.
  printf '%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s\\n' "$ACP_MCP_TOKEN" "$ACP_OPERATOR_TOKEN" \\
    "\${ACP_TELEGRAM_EXTERNAL_SECRET-}" "\${ACP_TELEGRAM_BOT_TOKEN-}" \\
    "\${ACP_TELEGRAM_OWNER_ID-}" "\${ACP_TELEGRAM_CHAT_ID-}" \\
    "\${BUZZ_PRIVATE_KEY:-<unset>}" "\${ACP_BUZZ_BINARY:-<unset>}" \\
    "\${ACP_CLAUDE_BINARY:-<unset>}" "\${ACP_CODEX_BINARY:-<unset>}" \\
    "$(command -v claude || printf '<unresolvable>')" \\
    "$(command -v codex || printf '<unresolvable>')" \\
    "$(started_of "\${ACP_CLAUDE_BINARY:-}"),$(started_of "\${ACP_CODEX_BINARY:-}")" \\
    "$(command -v node || printf '<unresolvable>')" \\
    "$(command -v acp-sibling-probe || printf '<unresolvable>')" \\
    "\${ACP_CANONICAL_SESSIONS_JSON-}" "\${ACP_CANONICAL_CTO_PEER_PROTOCOL-}" "\${ACP_CANONICAL_CTO_BUZZ_PURPOSE-}" \\
    "$(command -v lsof || printf '<unresolvable>')" "$(lsof_scan)" \\
    "\${ACP_HERMES_LINEAGE_ROOT_DIGEST-}" "\${ACP_HERMES_EXECUTABLE-}" \\
    "\${ACP_HERMES_PROFILE-}" "\${ACP_HERMES_HOME-}" \\
    "\${ACP_HERMES_EXECUTOR_RUNTIME_IDENTITY-}" "\${ACP_HERMES_GATEWAY_API_KEY-}" \\
    "\${ACP_REVIEWER_CODEX_HOME:-<unset>}" \\
    "\${ACP_HOST_PROJECT_PROVISIONER:-<unset>}" "\${ACP_BUZZ_ADMISSION_COMMAND:-<unset>}" >> "$ACP_LAUNCHER_ENV_LOG"
  printf '%s' "\${ACP_BUZZ_SEND_POLICY_FILE-}" > "$ACP_LAUNCHER_POLICY_RAW"
  # The CommitLore pin (#246 B3), byte for byte. Its reader trims and splits the line above, which would
  # erase the difference between the newline security appends and a newline in the stored value. No
  # file means the variable was not exported.
  if [[ -n "\${ACP_COMMITLORE_BINARY+set}" ]]; then
    printf '%s' "$ACP_COMMITLORE_BINARY" > "$ACP_LAUNCHER_COMMITLORE_RAW"
  else
    rm -f "$ACP_LAUNCHER_COMMITLORE_RAW"
  fi
  # Mirrors the real precondition in src/daemon/agentcpd.ts: a Buzz credential without the
  # ingress pair is a startup error, not a degraded mode. Without this, a launcher that
  # exported the key too eagerly would look fine here and put the real daemon in a launchd
  # restart loop.
  if [[ -n "\${BUZZ_PRIVATE_KEY:-}" && ( -z "\${ACP_BUZZ_INGRESS_SECRET:-}" || -z "\${ACP_BUZZ_ALLOWED_ACTORS:-}" ) ]]; then
    echo "Buzz transport requires ACP_BUZZ_INGRESS_SECRET and ACP_BUZZ_ALLOWED_ACTORS" >&2
    exit 70
  fi
  exit 0
fi
exit 90
`;
  const bin = stableFixtureBinDir({
    launchctl: launchctlScript,
    security: securityScript,
    "node-wrapper": nodeWrapperScript,
    sleep: sleepScript,
  });
  const node = join(bin, "node-wrapper");

  const launchLog = join(home, "launchctl.log");
  const securityLog = join(home, "security.log");
  const launcherEnvLog = join(home, "launcher-env.log");
  const stateAdminLog = join(home, "state-admin.log");
  const loaded = join(home, "launchd.loaded");
  const stdoutLog = join(home, ".agent-control-plane", "agentcpd.out.log");
  const lock = join(home, ".agent-control-plane", "agentcpd.lock");

  const policyFile = join(home, "required-mentions.json");
  writeFileSync(policyFile, "{}");
  return {
    home,
    bin,
    launchLog,
    securityLog,
    launcherEnvLog,
    stateAdminLog,
    loaded,
    lock,
    node,
    env: {
      ...process.env,
      HOME: home,
      ACP_BUZZ_SEND_POLICY_FILE: policyFile,
      PATH: `${bin}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
      ACP_LAUNCHCTL_LOG: launchLog,
      ACP_SECURITY_LOG: securityLog,
      ACP_LAUNCHER_ENV_LOG: launcherEnvLog,
      ACP_LAUNCHER_COMMITLORE_RAW: join(home, "launcher-commitlore.raw"),
      ACP_LAUNCHER_POLICY_RAW: join(home, "launcher-policy.raw"),
      ACP_STATE_ADMIN_LOG: stateAdminLog,
      ACP_LAUNCHD_LOADED: loaded,
      ACP_LAUNCHD_BOOTOUT_PENDING: join(home, "launchd.bootout-pending"),
      ACP_FAKE_PID_PRINTS_REMAINING: join(home, "launchd.pid-prints-remaining"),
      ACP_FAKE_RECOVERY_PRINTS: join(home, "launchd.recovery-prints"),
      ACP_FAKE_START_PRINTS: join(home, "launchd.start-prints"),
      ACP_FAKE_STDOUT_LOG: stdoutLog,
      ACP_LOCK_PATH: lock,
      ACP_STOP_DELAY: "2",
      ACP_REAL_NODE: process.execPath,
    },
  };
};

const runInstaller = (
  command: string,
  args: readonly string[],
  harness: InstallerHarness,
  // A relative PATH entry only means anything relative to a working directory. Rows that measure
  // what the installer does with a relative answer have to run it from the directory that answer
  // is relative to, or the shell resolves nothing and the row measures absence instead.
  cwd?: string,
): CommandResult => {
  // `detached: true` so a timeout group-kills this subtree instead of leaving it behind: orphaned
  // `install-launchd.sh install` and `fake-bin/security` processes with PPID 1 were observed
  // outliving a timed-out test here by more than an hour. `boundedSpawnSync` does this only when
  // asked; its `terminateGroup` docstring says why this site stays synchronous.
  const result = boundedSpawnSync("bash", [command, ...args], {
    encoding: "utf8",
    env: harness.env,
    detached: true,
    ...(cwd ? { cwd } : {}),
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};

const subcommands = (log: string): string[] =>
  readFileSync(log, "utf8")
    .split("\n")
    .map((line) => line.trim().split(/\s+/, 1)[0])
    .filter((entry): entry is string => entry !== undefined && entry.length > 0);

const plistPath = (harness: InstallerHarness): string =>
  join(harness.home, "Library", "LaunchAgents", `${label}.plist`);

const launcherPath = (harness: InstallerHarness): string =>
  join(harness.home, ".agent-control-plane", "agentcpd-launch.sh");

/** The stable address external consumers (Hermes' mcp_servers, etc.) resolve the CLI through. */
const currentLinkPath = (harness: InstallerHarness): string =>
  join(harness.home, ".agent-control-plane", "current");

/**
 * The launcher's PATH, as a single literal.
 *
 * Asserted whole rather than searched: a provider directory added anywhere in it would satisfy
 * every "the CLI resolves" assertion in this file while making every unrelated executable beside
 * that CLI resolvable to the daemon too.
 */
const EXPECTED_LAUNCHER_PATH_LINE =
  'export PATH="${ACP_NODE_PATH%/*}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin"';

/** A PATH holding nothing a provider could be found in, so a row measures the pin and not the host. */
const isolatedInstallerPath = (harness: InstallerHarness, ...extra: string[]): string =>
  [harness.bin, ...extra, "/usr/bin", "/bin"].join(":");

/**
 * An executable at exactly `path`, as a hard link to a cached entry rather than bytes written for
 * this run: these are executed (through `started_of`, by a launcher run, by the installer), and a
 * fresh file per run is a fresh executable inode per run for syspolicyd. The link keeps what the
 * rows measure — a regular file at that path with that realpath — and is measured itself by "the
 * suite's executable fixture writers" at the end of this file.
 */
const writeProviderCli = (path: string, body: string): string =>
  // The path as written, because that is what the installer pins: it records the answer the
  // installing shell gave, which is the PATH entry plus the name and carries whatever spelling
  // that entry had. Returning the canonical path instead would disagree with a correct pin on
  // every host whose temporary directory is itself a link — which macOS's is.
  stableFixtureLink(path, body);

/** A provider CLI that carries its own interpreter, as a compiled one does. */
const SELF_CONTAINED_CLI = "#!/bin/sh\nexit 0\n";

const installWithPins = (harness: InstallerHarness): CommandResult =>
  runInstaller(
    installer,
    ["install", "--app-root", root, "--node", harness.node, "--keychain-service", "test-service"],
    harness,
  );

/** Execute the generated launcher with `security` stubbed, as launchd would start it. */
const runGeneratedLauncher = (harness: InstallerHarness): CommandResult => {
  const launcherSecurity = join(harness.home, "launcher-security.bash");
  writeFileSync(launcherSecurity, `security() { "${join(harness.bin, "security")}" "$@"; }\n`, {
    mode: 0o600,
  });
  const launched = boundedSpawnSync("bash", [launcherPath(harness)], {
    encoding: "utf8",
    env: { ...harness.env, BASH_ENV: launcherSecurity },
  });
  return { status: launched.status, stdout: launched.stdout, stderr: launched.stderr };
};

/**
 * Field positions after the canonical activation group are derived from its length rather than
 * written down. They were literals — `lsof: f[24]`, `lsofScan: f[25]`, hermes at `f[26 + index]` —
 * and every change to the group's size silently moved all three onto their neighbours while the
 * group's own fields, being derived, stayed right. That has already happened once (an eight-variable
 * group becoming seven shifted lsof and lsofScan from 25/26 to 24/25) and the record of it warned
 * about exactly these two indices while the hermes base, added later, was the third instance of the
 * same mistake. Deriving them is what stops the next change from being the fourth.
 */
const CANONICAL_BASE_FIELD = 15;
const LSOF_FIELD = CANONICAL_BASE_FIELD + CANONICAL_ACTIVATION_VARIABLES.length;
const HERMES_BASE_FIELD = LSOF_FIELD + 2;

/** What the daemon saw, by field. Positions are the contract; see the stub in `makeHarness`. */
const launcherObservations = (harness: InstallerHarness) => {
  const f = readFileSync(harness.launcherEnvLog, "utf8").trim().split("|");
  const byProvider = (a: number, b: number) =>
    ({ claude: f[a], codex: f[b] }) as Record<string, string | undefined>;
  return {
    handed: byProvider(8, 9),
    onPath: byProvider(10, 11),
    started: f[12],
    node: f[13],
    sibling: f[14],
    /** Where the daemon's PATH resolves the bare name `lsof`, and what a scan through it reports. */
    lsof: f[LSOF_FIELD],
    lsofScan: f[LSOF_FIELD + 1],
    canonical: Object.fromEntries(
      CANONICAL_ACTIVATION_VARIABLES.map((name, index) => [name, f[CANONICAL_BASE_FIELD + index] ?? ""]),
    ) as Record<(typeof CANONICAL_ACTIVATION_VARIABLES)[number], string>,
    hermes: Object.fromEntries(
      HERMES_ADOPTION_VARIABLES.map((name, index) => [name, f[HERMES_BASE_FIELD + index] ?? ""]),
    ) as Record<(typeof HERMES_ADOPTION_VARIABLES)[number], string>,
    /** The packet reviewer's optional private Codex home override, appended after the Hermes group. */
    reviewerCodexHome: f[HERMES_BASE_FIELD + HERMES_ADOPTION_VARIABLES.length],
    /** The resident host provisioner the daemon was handed (v52), appended after the reviewer override. */
    hostProvisioner: f[HERMES_BASE_FIELD + HERMES_ADOPTION_VARIABLES.length + 1],
    /** The provisioner's Buzz admission argv the daemon was handed (v52), appended after it. */
    buzzAdmissionCommand: f[HERMES_BASE_FIELD + HERMES_ADOPTION_VARIABLES.length + 2],
    /** The `ACP_BUZZ_BINARY` the daemon was handed (field 7). */
    buzz: f[7],
    /**
     * The `ACP_COMMITLORE_BINARY` the daemon was handed (#246 B3), exactly as handed: read raw, never
     * trimmed, and `undefined` when the variable was not exported.
     */
    commitlore: existsSync(harness.env["ACP_LAUNCHER_COMMITLORE_RAW"] as string)
      ? readFileSync(harness.env["ACP_LAUNCHER_COMMITLORE_RAW"] as string, "utf8")
      : undefined,
  };
};

const assertRenderedPlist = (harness: InstallerHarness): void => {
  const plist = readFileSync(plistPath(harness), "utf8");
  expect(plist).toContain(join(harness.home, ".agent-control-plane", "agentcpd-launch.sh"));
  expect(plist).toContain(root);
  expect(plist).toContain(join(harness.home, ".agent-control-plane", "agentcpd.out.log"));
  expect(plist).toContain(join(harness.home, ".agent-control-plane", "agentcpd.err.log"));
  expect(plist).toContain(`<key>WorkingDirectory</key>`);
  expect(plist).toContain(`<key>HOME</key>`);
  expect(plist).not.toContain("__ACP_");
  expect(plist).not.toContain("ACP_MCP_TOKEN");
  expect(plist).not.toContain("ACP_TELEGRAM_BOT_TOKEN");
  for (const name of CANONICAL_ACTIVATION_VARIABLES) expect(plist).not.toContain(name);
};

/**
 * A disposable app root the rollback rows can actually install into.
 *
 * Rolling back now replaces a runtime closure, so these rows must never point the installer at
 * this repository's own `dist` — a passing test that overwrote the tree it was run from would be
 * a worse outcome than a failing one. The copy carries the real built closure and the real plist
 * renderer, so what the installer resolves and executes is the genuine article.
 */
const makeDisposableAppRoot = (): string => {
  const appRoot = tempDir("acp-launchd-approot-");
  cpSync(join(root, "dist"), join(appRoot, "dist"), { recursive: true });
  cpSync(join(root, "deploy"), join(appRoot, "deploy"), { recursive: true });
  // A real deployment resolves the closure's dependencies from a sibling of `dist`, not from
  // inside it. Linking rather than copying keeps the fixture small; what matters is that the
  // sibling sits outside the install root, so a rollback replaces `dist` and leaves it alone.
  symlinkSync(join(root, "node_modules"), join(appRoot, "node_modules"));
  return realpathSync(appRoot);
};

/**
 * The sealed closure's own interpreter: a shim handing everything to the real one, linked from the
 * cache like `writeProviderCli`'s. Sealing refuses a symlinked member, which a hard link is not.
 * The copied `dist` can already hold a `bin/node` an earlier install put there; it is removed first,
 * because a link cannot land on an existing name and writing through that fresh copy is what
 * minted an executable inode per run.
 */
const writeSealedPairNode = (runtimeRoot: string): string => {
  mkdirSync(join(runtimeRoot, "bin"), { recursive: true, mode: 0o700 });
  const node = join(runtimeRoot, "bin", "node");
  rmSync(node, { force: true });
  return stableFixtureLink(node, `#!/bin/bash\nexec ${process.execPath} "$@"\n`);
};

interface PairFixture {
  pair: SealedRollbackPair;
  appRoot: string;
  databasePath: string;
}

const GENERATION_MARKER = "GENERATION.txt";

/**
 * A real sealed pair for this harness's deployment, built by the module the installer's validator
 * is compiled from. The rollback rows consume it end to end: the fake `node` hands
 * `rollback-pair.js` to the real interpreter, so what runs is the actual orchestrator against an
 * actual pair rather than a stub that would agree with anything.
 *
 * The pair's own Node is a real interpreter, deliberately separate from the harness's fake one:
 * a rollback restores the database through the *sealed* generation's state-admin, not the
 * deployment's, and a fake there would hide exactly that.
 */
const sealPairFor = async (
  harness: InstallerHarness,
  appRoot: string,
  generation = "sealed-generation",
  /** Shapes the sealed runtime closure before it is sealed, as a different generation's would be. */
  prepareRuntime?: (runtimeRoot: string) => void,
): Promise<PairFixture> => {
  const state = join(harness.home, ".agent-control-plane");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  chmodSync(state, 0o700);
  mkdirSync(join(harness.home, "Library", "LaunchAgents"), { recursive: true, mode: 0o700 });

  const databasePath = join(state, "state.sqlite");
  if (!existsSync(databasePath)) {
    new Db(databasePath).close();
    chmodSync(databasePath, 0o600);
  }

  const source = join(harness.home, `pair-source-${generation}`);
  mkdirSync(source, { recursive: true, mode: 0o700 });
  const runtimeRoot = join(source, "runtime");
  cpSync(join(root, "dist"), runtimeRoot, { recursive: true });
  writeFileSync(join(runtimeRoot, GENERATION_MARKER), `${generation}\n`, { mode: 0o600 });
  prepareRuntime?.(runtimeRoot);
  // The interpreter travels inside the closure, so the rollback runs the sealed one rather than
  // whatever `node` this machine happens to have.
  writeSealedPairNode(runtimeRoot);

  const launcherDestination = join(realpathSync(state), "agentcpd-launch.sh");
  const plistDestination = join(
    realpathSync(join(harness.home, "Library", "LaunchAgents")),
    `${label}.plist`,
  );
  const plist = join(source, `${label}.plist`);
  writeFileSync(
    plist,
    [
      '<?xml version="1.0"?>',
      "<plist><dict>",
      "  <key>Label</key>",
      `  <string>${label}</string>`,
      "  <key>ProgramArguments</key>",
      `  <array><string>${launcherDestination}</string></array>`,
      "  <key>WorkingDirectory</key>",
      `  <string>${appRoot}</string>`,
      `  <!-- ${generation} -->`,
      "</dict></plist>",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  const launcher = join(source, "agentcpd-launch.sh");
  writeFileSync(
    launcher,
    [
      "#!/bin/bash",
      `# ${generation}`,
      `ACP_NODE_PATH=${join(appRoot, "dist", "bin", "node")}`,
      `ACP_APP_ROOT=${appRoot}`,
      'exec "$ACP_NODE_PATH" "$ACP_APP_ROOT/dist/daemon/agentcpd.js"',
      "",
    ].join("\n"),
    { mode: 0o600 },
  );

  const pair = await sealRollbackPair(join(state, "rollback-pairs"), {
    databasePath,
    runtimeRoot,
    entrypoint: "daemon/agentcpd.js",
    stateAdmin: "db/state-admin.js",
    nodeExecutable: "bin/node",
    nodeVersion: process.version,
    install: {
      runtimeRoot: join(appRoot, "dist"),
      plistPath: plistDestination,
      launcherPath: launcherDestination,
      workingDirectory: appRoot,
    },
    launchd: { label, generation, plistPath: plist, launcherPath: launcher },
  });
  return { pair, appRoot, databasePath };
};

/** Every structural expectation the installer now requires, for a fixture's own pair. */
const structuralFlags = (fixture: PairFixture): string[] => [
  "--expect-schema-version",
  String(fixture.pair.manifest.identity.schemaVersion),
  "--expect-service-generation",
  fixture.pair.manifest.identity.service.generation,
  "--expect-node-version",
  fixture.pair.manifest.identity.runtime.nodeVersion,
];

describe("launchd deployment artifact", () => {
  it("restart waits for a delayed bootout before reporting a loaded job", () => {
    const harness = makeHarness();
    const installed = runInstaller(installer, ["install", "--app-root", root, "--node", harness.node], harness);
    expect(installed.status, installed.stderr).toBe(0);
    harness.env["ACP_BOOTOUT_PRINT_LAG"] = "1";
    writeFileSync(harness.launchLog, "");

    const restarted = runInstaller(installer, ["restart"], harness);
    const observed = boundedSpawnSync("launchctl", ["print", `gui/${process.getuid?.() ?? 0}/${label}`], {
      encoding: "utf8",
      env: harness.env,
    });

    expect(restarted.status, restarted.stderr).toBe(0);
    expect(observed.status, `restart exited ${restarted.status}; launchctl print found no job`).toBe(0);
    expect(observed.stdout).toContain("pid = 4242");
    expect(existsSync(harness.loaded)).toBe(true);
  });

  it("refuses success when kickstart leaves the job unloaded", () => {
    const harness = makeHarness();
    const installed = runInstaller(installer, ["install", "--app-root", root, "--node", harness.node], harness);
    expect(installed.status, installed.stderr).toBe(0);
    harness.env["ACP_KICKSTART_UNLOAD"] = "1";

    const restarted = runInstaller(installer, ["restart"], harness);

    expect(restarted.status).not.toBe(0);
    expect(restarted.stderr).toContain(`launchd job ${label} is not loaded after start`);
    expect(existsSync(harness.loaded)).toBe(false);
  });

  it("refuses a restart when the job stays registered without a running pid", () => {
    const harness = makeHarness();
    const installed = runInstaller(installer, ["install", "--app-root", root, "--node", harness.node], harness);
    expect(installed.status, installed.stderr).toBe(0);
    harness.env["ACP_FAKE_PID_MODE"] = "none";
    const printsBefore = subcommands(harness.launchLog).filter((command) => command === "print").length;

    const restarted = runInstaller(installer, ["restart"], harness);
    const printsAfter = subcommands(harness.launchLog).filter((command) => command === "print").length;

    expect(restarted.status, restarted.stderr).not.toBe(0);
    expect(restarted.stderr).toContain(`launchd job ${label} is not running after start`);
    expect(restarted.stderr).toContain("agentctl daemon status");
    expect(printsAfter - printsBefore).toBeLessThan(20);
    expect(existsSync(harness.loaded)).toBe(true);
  });

  it("accepts a completed start after more than 30 polls with the same pid", () => {
    const harness = makeHarness();
    const installed = runInstaller(installer, ["install", "--app-root", root, "--node", harness.node], harness);
    expect(installed.status, installed.stderr).toBe(0);
    harness.env["ACP_FAKE_START_MARKER"] = "0";
    harness.env["ACP_FAKE_START_AFTER_PRINTS"] = "36";

    const restarted = runInstaller(installer, ["restart"], harness);

    expect(Number(readFileSync(harness.env["ACP_FAKE_START_PRINTS"]!, "utf8").trim())).toBeGreaterThan(30);
    expect(restarted.status, restarted.stderr).toBe(0);
    expect(existsSync(harness.loaded)).toBe(true);
  });

  it("allows a throttled relaunch after 30 consecutive polls without a pid", () => {
    const harness = makeHarness();
    const installed = runInstaller(installer, ["install", "--app-root", root, "--node", harness.node], harness);
    expect(installed.status, installed.stderr).toBe(0);
    harness.env["ACP_FAKE_PID_MODE"] = "recovers";

    const restarted = runInstaller(installer, ["restart"], harness);

    expect(Number(readFileSync(harness.env["ACP_FAKE_RECOVERY_PRINTS"]!, "utf8").trim())).toBeGreaterThan(60);
    expect(restarted.status, restarted.stderr).toBe(0);
  });

  it("refuses a restart when its reported pid disappears during settling", () => {
    const harness = makeHarness();
    const installed = runInstaller(installer, ["install", "--app-root", root, "--node", harness.node], harness);
    expect(installed.status, installed.stderr).toBe(0);
    harness.env["ACP_FAKE_PID_MODE"] = "disappears";
    const printsBefore = subcommands(harness.launchLog).filter((command) => command === "print").length;

    const restarted = runInstaller(installer, ["restart"], harness);
    const printsAfter = subcommands(harness.launchLog).filter((command) => command === "print").length;

    expect(restarted.status, restarted.stderr).not.toBe(0);
    expect(restarted.stderr).toContain(`launchd job ${label} is not running after start`);
    expect(restarted.stderr).toContain("agentctl daemon status");
    expect(printsAfter - printsBefore).toBeLessThan(100);
    expect(existsSync(harness.loaded)).toBe(true);
  });

  it("refuses a pid that appears before the daemon reports completed startup", () => {
    const harness = makeHarness();
    const installed = runInstaller(installer, ["install", "--app-root", root, "--node", harness.node], harness);
    expect(installed.status, installed.stderr).toBe(0);
    harness.env["ACP_FAKE_START_MARKER"] = "0";

    const restarted = runInstaller(installer, ["restart"], harness);

    expect(restarted.status, restarted.stderr).not.toBe(0);
    expect(restarted.stderr).toContain(`launchd job ${label} is not running after start`);
    expect(existsSync(harness.loaded)).toBe(true);
  });

  it.each(["restart", "install", "upgrade"])("recovers a late bootout during %s without completing the requested operation", (command) => {
    const harness = makeHarness();
    const installed = runInstaller(installer, ["install", "--app-root", root, "--node", harness.node], harness);
    expect(installed.status, installed.stderr).toBe(0);
    const originalPlist = readFileSync(plistPath(harness), "utf8");
    const originalLauncher = readFileSync(launcherPath(harness), "utf8");
    const stateAdminBefore = existsSync(harness.stateAdminLog) ? readFileSync(harness.stateAdminLog, "utf8") : "";
    overridePath(harness, "sleep", "#!/bin/bash\nexit 0\n");
    harness.env["ACP_BOOTOUT_PRINT_LAG"] = "31";
    writeFileSync(harness.launchLog, "");

    const result = runInstaller(installer, command === "restart"
      ? [command]
      : [command, "--app-root", root, "--node", harness.node], harness);
    const actions = subcommands(harness.launchLog);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("bootout timed out");
    expect(result.stderr).toContain("original service recovered");
    expect(actions.filter((action) => action === "bootout")).toHaveLength(1);
    expect(actions.filter((action) => action === "bootstrap")).toHaveLength(1);
    expect(actions.filter((action) => action === "kickstart")).toHaveLength(1);
    expect(existsSync(harness.loaded)).toBe(true);
    expect(readFileSync(plistPath(harness), "utf8")).toBe(originalPlist);
    expect(readFileSync(launcherPath(harness), "utf8")).toBe(originalLauncher);
    expect(existsSync(harness.stateAdminLog) ? readFileSync(harness.stateAdminLog, "utf8") : "").toBe(stateAdminBefore);
  });

  it("keeps the loaded old generation when staging a replacement Node fails", () => {
    const harness = makeHarness();
    const appRoot = makeDisposableAppRoot();
    expect(runInstaller(installer, ["install", "--app-root", appRoot, "--node", harness.node], harness).status).toBe(0);
    const runtimeDir = join(appRoot, "dist", "bin");
    const originalNode = readFileSync(join(runtimeDir, "node"));
    const originalPlist = readFileSync(plistPath(harness), "utf8");
    const originalLauncher = readFileSync(launcherPath(harness), "utf8");
    const nextNode = stableFixtureExecutable("node-new", `${readFileSync(harness.node, "utf8")}\n# new generation\n`);
    overridePath(
      harness,
      "cp",
      `#!/bin/bash
if [[ "\${@: -1}" == *"/.node."* ]]; then
  printf 'partial' > "\${@: -1}"
  exit 1
fi
exec /bin/cp "$@"
`,
    );
    writeFileSync(harness.launchLog, "");

    const result = runInstaller(installer, ["upgrade", "--app-root", appRoot, "--node", nextNode], harness);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("failed to stage the Node interpreter");
    expect(subcommands(harness.launchLog)).not.toContain("bootout");
    expect(existsSync(harness.loaded)).toBe(true);
    expect(readFileSync(join(runtimeDir, "node"))).toEqual(originalNode);
    expect(readFileSync(plistPath(harness), "utf8")).toBe(originalPlist);
    expect(readFileSync(launcherPath(harness), "utf8")).toBe(originalLauncher);
    expect(readdirSync(runtimeDir).filter((name) => name.startsWith(".node."))).toEqual([]);
  });

  it("promotes a staged replacement Node after successful upgrade", () => {
    const harness = makeHarness();
    const appRoot = makeDisposableAppRoot();
    expect(runInstaller(installer, ["install", "--app-root", appRoot, "--node", harness.node], harness).status).toBe(0);
    const runtimeDir = join(appRoot, "dist", "bin");
    const previousNode = readFileSync(join(runtimeDir, "node"));
    const nextNode = stableFixtureExecutable("node-new", `${readFileSync(harness.node, "utf8")}\n# new generation\n`);
    const upgraded = runInstaller(installer, ["upgrade", "--app-root", appRoot, "--node", nextNode], harness);
    expect(upgraded.status, upgraded.stderr).toBe(0);
    expect(readFileSync(join(runtimeDir, "node"))).not.toEqual(previousNode);
    expect(readFileSync(join(runtimeDir, "node"))).toEqual(readFileSync(nextNode));
    expect(readdirSync(runtimeDir).filter((name) => name.startsWith(".node."))).toEqual([]);
    expect(parseLauncherBinding(readFileSync(launcherPath(harness), "utf8"), "upgrade-node").nodePath).toBe(join(runtimeDir, "node"));
    expect(existsSync(harness.loaded)).toBe(true);
  });

  it("recovers the original loaded service when rollback bootout unregisters after its timeout", async () => {
    const harness = makeHarness();
    const appRoot = makeDisposableAppRoot();
    expect(runInstaller(installer, ["install", "--app-root", appRoot, "--node", harness.node], harness).status).toBe(0);
    const fixture = await sealPairFor(harness, appRoot);
    const originalPlist = readFileSync(plistPath(harness), "utf8");
    const originalLauncher = readFileSync(launcherPath(harness), "utf8");
    const originalRuntime = readFileSync(join(appRoot, "dist", "bin", "node"));
    const stateAdminBefore = existsSync(harness.stateAdminLog) ? readFileSync(harness.stateAdminLog, "utf8") : "";
    overridePath(harness, "sleep", "#!/bin/bash\nexit 0\n");
    harness.env["ACP_BOOTOUT_PRINT_LAG"] = "31";
    writeFileSync(harness.launchLog, "");

    const result = runInstaller(installer, ["rollback", "--app-root", appRoot, "--node", harness.node,
      "--pair-id", fixture.pair.pairId, "--expected-index-digest", fixture.pair.indexDigest,
      ...structuralFlags(fixture)], harness);
    const actions = subcommands(harness.launchLog);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("bootout timed out");
    expect(result.stderr).toContain("original service recovered");
    expect(actions.filter((action) => action === "bootout")).toHaveLength(1);
    expect(actions.filter((action) => action === "bootstrap")).toHaveLength(1);
    expect(actions.filter((action) => action === "kickstart")).toHaveLength(1);
    expect(existsSync(harness.loaded)).toBe(true);
    expect(readFileSync(plistPath(harness), "utf8")).toBe(originalPlist);
    expect(readFileSync(launcherPath(harness), "utf8")).toBe(originalLauncher);
    expect(readFileSync(join(appRoot, "dist", "bin", "node"))).toEqual(originalRuntime);
    expect(existsSync(harness.stateAdminLog) ? readFileSync(harness.stateAdminLog, "utf8") : "").toBe(stateAdminBefore);
    expect(existsSync(join(harness.home, ".agent-control-plane", "rollback-stage"))).toBe(false);
  });

  it("waits for maintenance bootout to unregister before recovering the original service", () => {
    const harness = makeHarness();
    const installed = runInstaller(installer, ["install", "--app-root", root, "--node", harness.node], harness);
    expect(installed.status, installed.stderr).toBe(0);
    overridePath(harness, "sleep", "#!/bin/bash\nexit 0\n");
    harness.env["ACP_BOOTOUT_PRINT_LAG"] = "1000";
    writeFileSync(harness.launchLog, "");

    const restarted = runInstaller(installer, ["restart"], harness);
    const actions = subcommands(harness.launchLog);

    expect(restarted.status).not.toBe(0);
    expect(restarted.stderr).toContain("original service recovered");
    expect(actions.filter((action) => action === "print").length).toBeGreaterThan(1000);
    expect(actions.filter((action) => action === "bootstrap")).toHaveLength(1);
    expect(actions.filter((action) => action === "kickstart")).toHaveLength(1);
    expect(existsSync(harness.loaded)).toBe(true);
  });

  it.each(["stop", "uninstall"])("does not recover a late bootout during intentional %s", (command) => {
    const harness = makeHarness();
    const installed = runInstaller(installer, ["install", "--app-root", root, "--node", harness.node], harness);
    expect(installed.status, installed.stderr).toBe(0);
    overridePath(harness, "sleep", "#!/bin/bash\nexit 0\n");
    harness.env["ACP_BOOTOUT_PRINT_LAG"] = "31";
    writeFileSync(harness.launchLog, "");

    const result = runInstaller(installer, [command], harness);
    const actions = subcommands(harness.launchLog);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("launchd job remains loaded after bootout");
    expect(actions).not.toContain("bootstrap");
    expect(actions).not.toContain("kickstart");
    // The fake subsequently unregisters, demonstrating that this was a delayed bootout.
    const observed = boundedSpawnSync("launchctl", ["print", `gui/${process.getuid?.() ?? 0}/${label}`], {
      encoding: "utf8", env: harness.env,
    });
    expect(observed.status).not.toBe(0);
    expect(existsSync(harness.loaded)).toBe(false);
    expect(existsSync(plistPath(harness))).toBe(true);
  });

  it("renders a loadable plist with absolute paths and no secret or unresolved placeholder", () => {
    const output = join(tempDir("acp-launchd-render-"), "agentcpd.plist");
    boundedExecFileSync(process.execPath, [
      join(deploy, "render-launchd-plist.mjs"),
      template,
      output,
      "/Users/operator/.agent-control-plane/agentcpd-launch.sh",
      "/Users/operator/release & one",
      "/Users/operator/.agent-control-plane/agentcpd.out.log",
      "/Users/operator/.agent-control-plane/agentcpd.err.log",
      "/Users/operator",
      "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    ]);
    const plist = readFileSync(output, "utf8");

    expect(plist).toContain("/Users/operator/.agent-control-plane/agentcpd-launch.sh");
    expect(plist).toContain("/Users/operator/release &amp; one");
    expect(plist).toContain("<key>WorkingDirectory</key>");
    expect(plist).toContain("<key>HOME</key>");
    expect(plist).toContain("<key>PATH</key>");
    expect(plist).not.toContain("__ACP_");
    expect(plist).not.toContain("REPLACE_WITH_");
    expect(plist).not.toContain("ACP_MCP_TOKEN");
    expect(plist).not.toContain("ACP_TELEGRAM_BOT_TOKEN");
  });

  it("starts a job it bootstrapped without killing it, and restarts one already loaded with -k", () => {
    const harness = makeHarness();
    const kickstarts = (): string[] =>
      readFileSync(harness.launchLog, "utf8").split("\n").filter((line) => line.startsWith("kickstart"));
    expect(runInstaller(installer, ["install", "--app-root", root, "--node", harness.node], harness).status).toBe(0);
    // RunAtLoad has already started a job this bootstraps. A kickstart -k killed that instance, and launchd held
    // the respawn for the plist's 30 s ThrottleInterval at every deploy.
    expect(kickstarts()).toHaveLength(1);
    expect(kickstarts()[0]).not.toContain(" -k ");
    writeFileSync(harness.launchLog, "");
    expect(runInstaller(installer, ["start"], harness).status).toBe(0);
    expect(kickstarts()).toHaveLength(1);
    expect(kickstarts()[0]).toMatch(/^kickstart -k /);
  });

  it("installs through fake launchctl/security and observes the rendered job", () => {
    const harness = makeHarness();
    const result = runInstaller(
      installer,
      ["install", "--app-root", root, "--node", harness.node, "--keychain-service", "test-service"],
      harness,
    );

    expect(result.status).toBe(0);
    expect(existsSync(plistPath(harness))).toBe(true);
    assertRenderedPlist(harness);
    expect(subcommands(harness.launchLog)).toEqual([
      "print", "print", "bootstrap", "kickstart", "print", "print", "print", "print",
    ]);
    expect(readFileSync(harness.securityLog, "utf8")).toContain(
      "find-generic-password -w -s test-service -a ACP_MCP_TOKEN",
    );
    expect(readFileSync(harness.securityLog, "utf8")).toContain(
      "find-generic-password -w -s test-service -a ACP_OPERATOR_TOKEN",
    );
  });

  it("executes the rendered launcher with distinct MCP and operator credentials", () => {
    const harness = makeHarness();
    const installed = runInstaller(
      installer,
      ["install", "--app-root", root, "--node", harness.node, "--keychain-service", "test-service"],
      harness,
    );

    expect(installed.status).toBe(0);
    const launcherSecurity = join(harness.home, "launcher-security.bash");
    writeFileSync(
      launcherSecurity,
      `security() { "${join(harness.bin, "security")}" "$@"; }\n`,
      { mode: 0o600 },
    );

    const launcherEnv: NodeJS.ProcessEnv = {
      ...harness.env,
      BASH_ENV: launcherSecurity,
      ACP_TELEGRAM_KEYCHAIN_ACCOUNTS:
        "ACP_TELEGRAM_EXTERNAL_SECRET,ACP_TELEGRAM_BOT_TOKEN,ACP_TELEGRAM_OWNER_ID,ACP_TELEGRAM_CHAT_ID",
    };
    delete launcherEnv["ACP_MCP_TOKEN"];
    delete launcherEnv["ACP_OPERATOR_TOKEN"];
    const launched = boundedSpawnSync("bash", [launcherPath(harness)], {
      encoding: "utf8",
      env: launcherEnv,
    });

    expect(launched.status).toBe(0);
    const [mcpToken, operatorToken, ...retiredTelegram] =
      readFileSync(harness.launcherEnvLog, "utf8").trim().split("|");
    expect(mcpToken).toBe("mcp-provisioned-token");
    expect(operatorToken).toBe("operator-provisioned-token");
    expect(operatorToken).not.toBe(mcpToken);
    // The retired Telegram lane's variables and the removed notice route's secret are not loaded, even when
    // the Keychain holds them (#1444, #1442).
    expect(retiredTelegram.slice(0, 4)).toEqual(["", "", "", ""]);
  });

  it("#785 pins each provider CLI absolutely and puts no provider directory on the daemon's PATH", () => {
    const harness = makeHarness();
    // Two providers in two directories. `resolveExecutable` (src/runtime/cli-adapters.ts)
    // searches the daemon's PATH for the bare names, the launcher pins that PATH to a fixed set,
    // and a CLI installed elsewhere resolves to a bare name that never spawns — reported by the
    // capacity parser as no quota rather than as an error.
    const directories = ["a", "b"].map((suffix) => {
      const directory = join(harness.home, `acp-provider-cli-${suffix}`);
      mkdirSync(directory, { recursive: true });
      return directory;
    });
    const cli: Record<string, string> = {
      claude: writeProviderCli(join(directories[0] as string, "claude"), SELF_CONTAINED_CLI),
      codex: writeProviderCli(join(directories[1] as string, "codex"), SELF_CONTAINED_CLI),
    };
    harness.env["PATH"] = isolatedInstallerPath(harness, ...directories);

    expect(installWithPins(harness).status).toBe(0);

    const launcher = readFileSync(launcherPath(harness), "utf8");
    for (const [name, path] of Object.entries(cli)) {
      expect(launcher, `${name} was not resolved at install time`).toContain(path);
    }
    // Grok is not a provider: the launcher names no pin or variable of it. Upper case only, because
    // the launcher's own paths carry whatever the checkout directory is called.
    expect(launcher, "the launcher still names the removed grok provider").not.toMatch(/GROK/);
    // Whole-line, so that no provider directory can be added anywhere in it.
    expect(launcher).toContain(EXPECTED_LAUNCHER_PATH_LINE);
    for (const directory of directories) {
      expect(launcher, "a provider directory reached the daemon's PATH").not.toContain(
        `${directory}:`,
      );
    }
    // Extra assignments must not cost the launcher its seal: the rollback pair reads it as a
    // closed grammar rather than searching it, so this uses the real parser.
    const binding = parseLauncherBinding(launcher, "test:#785");
    expect(binding.entrypoint).toBe("dist/daemon/agentcpd.js");
    expect(binding.appRoot).toBe(realpathSync(root));

    // The file holding a path is not the daemon receiving it: deleting an export while leaving
    // the baked value passes every assertion above and hands the daemon nothing. Run it.
    const launched = runGeneratedLauncher(harness);
    expect(launched.status, launched.stderr).toBe(0);
    const seen = launcherObservations(harness);

    for (const name of ["claude", "codex"]) {
      expect(seen.handed[name], `the launcher never exported a resolved ${name}`).toBe(cli[name]);
      // The pin is the only channel. If the directory were on PATH, this would resolve and the
      // row would pass for a reason it does not claim.
      expect(seen.onPath[name], `${name} is reachable through the daemon's PATH`).toBe(
        "<unresolvable>",
      );
    }
    expect(seen.started, "a pinned CLI did not start").toBe("started,started");
  });

  it("waits for the old daemon lock during upgrade before rendering the replacement", () => {
    const harness = makeHarness();
    const installed = runInstaller(
      installer,
      ["install", "--app-root", root, "--node", harness.node],
      harness,
    );
    expect(installed.status).toBe(0);

    writeFileSync(harness.lock, "old daemon lock\n", { mode: 0o600 });
    harness.env["ACP_RENDER_REQUIRES_STOPPED"] = "1";
    harness.env["ACP_BOOTOUT_PRINT_LAG"] = "1";
    const upgraded = runInstaller(
      installer,
      ["upgrade", "--app-root", root, "--node", harness.node],
      harness,
    );

    expect(upgraded.status).toBe(0);
    expect(existsSync(harness.lock)).toBe(false);
    assertRenderedPlist(harness);
    expect(subcommands(harness.launchLog)).toEqual([
      "print",
      "print",
      "bootstrap",
      "kickstart",
      "print",
      "print",
      "print",
      "print",
      "print",
      "bootout",
      "print",
      "print",
      "print",
      "bootstrap",
      "kickstart",
      "print",
      "print",
      "print",
      "print",
    ]);
  });

  it("refuses a rollback that names no sealed pair, however many snapshots exist", () => {
    const harness = makeHarness();
    expect(
      runInstaller(installer, ["install", "--app-root", root, "--node", harness.node], harness).status,
    ).toBe(0);
    // `upgrade` is the only caller of snapshot_current_deployment, so after this there is a
    // deployment snapshot on disk for an implicit selection to find and restore.
    expect(
      runInstaller(
        installer,
        ["upgrade", "--app-root", root, "--node", harness.node, "--no-start"],
        harness,
      ).status,
    ).toBe(0);
    writeFileSync(harness.launchLog, "");

    const result = runInstaller(
      installer,
      ["rollback", "--app-root", root, "--node", harness.node],
      harness,
    );

    expect(result.status, "rollback proceeded without naming the pair it restores").not.toBe(0);
    expect(result.stderr).toContain("rollback requires --pair-id");
    expect(existsSync(harness.stateAdminLog)).toBe(false);
    expect(readFileSync(harness.launchLog, "utf8")).toBe("");
  });

  it("refuses rollback unless the retained index digest is supplied", () => {
    const harness = makeHarness();
    const result = runInstaller(
      installer,
      ["rollback", "--app-root", root, "--node", harness.node, "--pair-id", randomUUID()],
      harness,
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("rollback requires --expected-index-digest");
    expect(existsSync(harness.launchLog)).toBe(false);
  });

  it("refuses a rollback that does not state the schema, generation and runtime it restores", () => {
    const harness = makeHarness();
    const base = [
      "rollback",
      "--app-root",
      root,
      "--node",
      harness.node,
      "--pair-id",
      randomUUID(),
      "--expected-index-digest",
      `sha256:${"0".repeat(64)}`,
    ];
    const full = [
      ...base,
      "--expect-schema-version",
      "36",
      "--expect-service-generation",
      "generation-under-test",
      "--expect-node-version",
      "v22.18.0",
    ];

    // Each structural expectation is required on its own. An expectation a caller may omit is one
    // that will be omitted, and then a pair for one schema, generation or runtime is applied to a
    // deployment it was never sealed for with nothing objecting.
    for (const [omitted, message] of [
      ["--expect-schema-version", "requires --expect-schema-version"],
      ["--expect-service-generation", "requires --expect-service-generation"],
      ["--expect-node-version", "requires --expect-node-version"],
    ] as const) {
      const at = full.indexOf(omitted);
      const without = [...full.slice(0, at), ...full.slice(at + 2)];
      const result = runInstaller(installer, without, harness);
      expect(result.status, `rollback accepted a request omitting ${omitted}`).not.toBe(0);
      expect(result.stderr).toContain(message);
    }
    expect(existsSync(harness.launchLog)).toBe(false);
  });

  it("refuses a pair whose index digest is not the one retained, before it stops anything", async () => {
    const harness = makeHarness();
    const appRoot = makeDisposableAppRoot();
    expect(
      runInstaller(installer, ["install", "--app-root", appRoot, "--node", harness.node], harness).status,
    ).toBe(0);
    const fixture = await sealPairFor(harness, appRoot);
    writeFileSync(harness.launchLog, "");
    const installedBefore = readFileSync(launcherPath(harness), "utf8");

    const result = runInstaller(
      installer,
      [
        "rollback",
        "--app-root",
        appRoot,
        "--node",
        harness.node,
        "--pair-id",
        fixture.pair.pairId,
        "--expected-index-digest",
        `sha256:${"0".repeat(64)}`,
        ...structuralFlags(fixture),
      ],
      harness,
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("index digest does not match the retained digest");
    // Prevalidation means before, not during: nothing was stopped, staged or replaced.
    expect(readFileSync(harness.launchLog, "utf8")).toBe("");
    expect(readFileSync(launcherPath(harness), "utf8")).toBe(installedBefore);
    expect(existsSync(join(harness.home, ".agent-control-plane", "rollback-stage"))).toBe(false);
  });

  it("creates nothing and changes no mode when it refuses a rollback", () => {
    const harness = makeHarness();
    const appRoot = makeDisposableAppRoot();
    expect(
      runInstaller(installer, ["install", "--app-root", appRoot, "--node", harness.node], harness).status,
    ).toBe(0);
    const state = join(harness.home, ".agent-control-plane");
    const pairsRoot = join(state, "rollback-pairs");
    rmSync(pairsRoot, { recursive: true, force: true });
    const stateModeBefore = statSync(state).mode;
    const entriesBefore = readdirSync(state).sort();
    writeFileSync(harness.launchLog, "");

    const result = runInstaller(
      installer,
      [
        "rollback",
        "--app-root",
        appRoot,
        "--node",
        harness.node,
        "--pair-id",
        randomUUID(),
        "--expected-index-digest",
        `sha256:${"0".repeat(64)}`,
        "--expect-schema-version",
        "36",
        "--expect-service-generation",
        "generation-under-test",
        "--expect-node-version",
        process.version,
      ],
      harness,
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("required directory does not exist");
    // The refusal is free: the directory it looked in was not conjured into existence, the state
    // root's mode was not adjusted, and nothing new appeared beside it.
    expect(existsSync(pairsRoot), "a refused rollback created the pairs root").toBe(false);
    expect(readdirSync(state).sort()).toEqual(entriesBefore);
    expect(statSync(state).mode).toBe(stateModeBefore);
    expect(readFileSync(harness.launchLog, "utf8")).toBe("");
  });

  it("waits for the daemon to stop, then installs the named pair's whole generation", async () => {
    const harness = makeHarness();
    const appRoot = makeDisposableAppRoot();
    expect(
      runInstaller(installer, ["install", "--app-root", appRoot, "--node", harness.node], harness).status,
    ).toBe(0);
    const fixture = await sealPairFor(harness, appRoot);
    // A second, later pair the old implicit `sort | tail -n 1` would have preferred. Nothing may
    // select it: this rollback names the first one.
    const newer = await sealPairFor(harness, appRoot, "generation-nobody-approved");
    expect(newer.pair.pairId).not.toBe(fixture.pair.pairId);

    // Generation B is live: a different runtime closure, plist and launcher.
    writeFileSync(join(appRoot, "dist", GENERATION_MARKER), "generation-b\n", { mode: 0o600 });
    writeFileSync(plistPath(harness), "<!-- generation-b -->\n", { mode: 0o600 });
    writeFileSync(launcherPath(harness), "#!/bin/bash\n# generation-b\n", { mode: 0o700 });

    writeFileSync(harness.loaded, "loaded\n", { mode: 0o600 });
    writeFileSync(harness.lock, "old daemon lock\n", { mode: 0o600 });
    harness.env["ACP_BOOTOUT_PRINT_LAG"] = "1";
    writeFileSync(harness.launchLog, "");
    const rolledBack = runInstaller(
      installer,
      [
        "rollback",
        "--app-root",
        appRoot,
        "--node",
        harness.node,
        "--pair-id",
        fixture.pair.pairId,
        "--expected-index-digest",
        fixture.pair.indexDigest,
        ...structuralFlags(fixture),
      ],
      harness,
    );

    expect(rolledBack.status, rolledBack.stderr).toBe(0);
    expect(existsSync(harness.lock)).toBe(false);
    // Two `print`s before the bootout: one asks whether the service was running so the original
    // state can be restored afterwards, one is `stop_job`'s own check.
    expect(subcommands(harness.launchLog)).toEqual([
      "print",
      "print",
      "bootout",
      "print",
      "print",
      "print",
      "bootstrap",
      "kickstart",
      "print",
      "print",
      "print",
      "print",
    ]);

    // The generation moved as one: runtime closure, plist and launcher are all the named pair's,
    // and none of them is the newer pair nobody approved.
    expect(readFileSync(join(appRoot, "dist", GENERATION_MARKER), "utf8").trim()).toBe("sealed-generation");
    expect(readFileSync(plistPath(harness), "utf8")).toContain("sealed-generation");
    expect(readFileSync(launcherPath(harness), "utf8")).toContain("sealed-generation");
    expect(readFileSync(launcherPath(harness), "utf8")).not.toContain("generation-nobody-approved");
    // The runtime installed is a working closure, restored through the pair's own state-admin.
    expect(existsSync(join(appRoot, "dist", "db", "state-admin.js"))).toBe(true);
    // The stage is not left lying around holding a copy of the deployment.
    expect(readdirSync(join(harness.home, ".agent-control-plane", "rollback-stage"))).toEqual([]);
  });

  it("leaves a deliberately stopped service stopped after a rollback", async () => {
    const harness = makeHarness();
    const appRoot = makeDisposableAppRoot();
    // Installed but never started: the operator's chosen state is "stopped".
    expect(
      runInstaller(
        installer,
        ["install", "--app-root", appRoot, "--node", harness.node, "--no-start"],
        harness,
      ).status,
    ).toBe(0);
    const fixture = await sealPairFor(harness, appRoot);
    writeFileSync(harness.launchLog, "");

    const rolledBack = runInstaller(
      installer,
      [
        "rollback",
        "--app-root",
        appRoot,
        "--node",
        harness.node,
        "--pair-id",
        fixture.pair.pairId,
        "--expected-index-digest",
        fixture.pair.indexDigest,
        ...structuralFlags(fixture),
      ],
      harness,
    );

    expect(rolledBack.status, rolledBack.stderr).toBe(0);
    // The generation was replaced, and the service was not started behind the operator's back.
    expect(readFileSync(join(appRoot, "dist", GENERATION_MARKER), "utf8").trim()).toBe(
      "sealed-generation",
    );
    const launchctl = subcommands(harness.launchLog);
    expect(launchctl, "a stopped service was started by the rollback").not.toContain("bootstrap");
    expect(launchctl).not.toContain("kickstart");
    expect(existsSync(harness.loaded)).toBe(false);
  });

  it("points current at the installed app root, then at a new one after upgrade", () => {
    const harness = makeHarness();
    const firstRoot = makeDisposableAppRoot();
    expect(
      runInstaller(installer, ["install", "--app-root", firstRoot, "--node", harness.node], harness).status,
    ).toBe(0);
    const link = currentLinkPath(harness);
    expect(lstatSync(link).isSymbolicLink(), "current is not a symlink after install").toBe(true);
    expect(readlinkSync(link)).toBe(firstRoot);

    // A real deploy's upgrade names a new generation directory, not the one just installed.
    const secondRoot = makeDisposableAppRoot();
    expect(
      runInstaller(installer, ["upgrade", "--app-root", secondRoot, "--node", harness.node], harness).status,
    ).toBe(0);
    expect(readlinkSync(link), "current was not repointed after upgrade").toBe(secondRoot);
  });

  it("puts an agentctl that runs the current generation on the owner's PATH, and leaves a foreign one alone", () => {
    const harness = makeHarness();
    const root = makeDisposableAppRoot();
    const command = join(harness.home, ".local", "bin", "agentctl");
    const install = () => runInstaller(installer, ["install", "--app-root", root, "--node", harness.node], harness);
    expect(install().status).toBe(0);
    expect(lstatSync(command).mode & 0o777).toBe(0o755);
    // What it runs is found through `current`, so the next deployment changes it without touching this file.
    const dist = join(currentLinkPath(harness), "dist");
    mkdirSync(join(dist, "cli"), { recursive: true });
    writeFileSync(join(dist, "cli", "agentctl.js"), "process.stdout.write(process.argv.slice(2).join('|'));");
    writeFileSync(join(dist, "bin", "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
    const ran = spawnSync(command, ["work", "done", "w1.2", "ok"], { encoding: "utf8" });
    expect([ran.status, ran.stdout], ran.stderr).toEqual([0, "work|done|w1.2|ok"]);

    writeFileSync(command, "#!/bin/sh\necho mine\n", { mode: 0o755 });
    const again = install();
    expect(again.status, again.stderr).toBe(0);
    expect(again.stderr).toContain("was not written by this installer");
    expect(readFileSync(command, "utf8")).toBe("#!/bin/sh\necho mine\n");
  });

  it("does not repoint current when upgrade fails before completing, including failure during startup", () => {
    // ACP1052-R2: the attempted upgrade must name a root distinct from the one already installed.
    // Reusing the installed root would still satisfy "current still names appRoot" even if a
    // regression repointed current at that same root before resolve_node or start_job ran — this
    // is exactly the gap the earlier, single-root version of this test could not see.
    const harness = makeHarness();
    const firstRoot = makeDisposableAppRoot();
    expect(
      runInstaller(installer, ["install", "--app-root", firstRoot, "--node", harness.node], harness).status,
    ).toBe(0);
    const link = currentLinkPath(harness);
    expect(readlinkSync(link)).toBe(firstRoot);

    // A Node path that cannot resolve fails resolve_node before anything else runs.
    const secondRoot = makeDisposableAppRoot();
    const failed = runInstaller(
      installer,
      ["upgrade", "--app-root", secondRoot, "--node", join(harness.home, "no-such-node")],
      harness,
    );
    expect(failed.status).not.toBe(0);
    expect(readlinkSync(link), "current moved on a failed upgrade").toBe(firstRoot);

    // Every mutation (runtime, plist, launcher) succeeds but the service never reports a
    // completed start; publish must not run over that failure either.
    const thirdRoot = makeDisposableAppRoot();
    harness.env["ACP_FAKE_PID_MODE"] = "none";
    const failedStart = runInstaller(installer, ["upgrade", "--app-root", thirdRoot, "--node", harness.node], harness);
    expect(failedStart.status).not.toBe(0);
    expect(readlinkSync(link), "current moved on a startup failure").toBe(firstRoot);
  });

  it("points current at the generation a rollback restores", async () => {
    const harness = makeHarness();
    const appRoot = makeDisposableAppRoot();
    expect(runInstaller(installer, ["install", "--app-root", appRoot, "--node", harness.node], harness).status).toBe(
      0,
    );
    const fixture = await sealPairFor(harness, appRoot);
    const link = currentLinkPath(harness);
    expect(readlinkSync(link)).toBe(appRoot);

    // Simulate a later generation having moved current elsewhere, so the assertion below is about
    // the rollback switching it back rather than it having never moved.
    const decoyRoot = makeDisposableAppRoot();
    rmSync(link);
    symlinkSync(decoyRoot, link);
    writeFileSync(harness.launchLog, "");

    const rolledBack = runInstaller(
      installer,
      [
        "rollback",
        "--app-root",
        appRoot,
        "--node",
        harness.node,
        "--pair-id",
        fixture.pair.pairId,
        "--expected-index-digest",
        fixture.pair.indexDigest,
        ...structuralFlags(fixture),
      ],
      harness,
    );

    expect(rolledBack.status, rolledBack.stderr).toBe(0);
    expect(readlinkSync(link), "rollback did not repoint current at the restored app root").toBe(appRoot);
  });

  it("refuses to replace an unsafe existing current rather than overwrite it, before touching anything", () => {
    const harness = makeHarness();
    const appRoot = makeDisposableAppRoot();
    const state = join(harness.home, ".agent-control-plane");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    chmodSync(state, 0o700);
    const link = currentLinkPath(harness);
    // A plain directory at this name, not a symlink this installer ever wrote. The ownership
    // check this guards is unreachable from this sandbox (no root to own a decoy as a different
    // uid), but a non-symlinked directory exercises the same refusal: never overwrite a `current`
    // this run did not create.
    mkdirSync(link, { mode: 0o700 });
    writeFileSync(join(link, "marker.txt"), "not an installer artifact\n", { mode: 0o600 });
    // makeDisposableAppRoot copies this repository's own dist/, which an earlier row in this same
    // suite run may already have cloned a (fake) interpreter into via --app-root root; snapshot
    // what the fixture actually starts with rather than assuming absence.
    const runtimeNodePath = join(appRoot, "dist", "bin", "node");
    const beforeRuntimeNode = existsSync(runtimeNodePath) ? readFileSync(runtimeNodePath) : null;

    const result = runInstaller(installer, ["install", "--app-root", appRoot, "--node", harness.node], harness);

    expect(result.status, "install succeeded despite an unsafe existing current").not.toBe(0);
    expect(result.stderr).toContain("refusing to replace a non-symlink");
    expect(lstatSync(link).isSymbolicLink(), "the unsafe directory was replaced with a symlink").toBe(false);
    expect(existsSync(join(link, "marker.txt")), "the pre-existing directory's contents were lost").toBe(true);
    // ACP1052-R1: the preflight runs before any deployment mutation, so nothing below ran either.
    if (beforeRuntimeNode === null) {
      expect(existsSync(runtimeNodePath), "the preflight refusal still installed the runtime").toBe(false);
    } else {
      expect(readFileSync(runtimeNodePath), "the preflight refusal still replaced the runtime").toEqual(
        beforeRuntimeNode,
      );
    }
    expect(existsSync(harness.launchLog), "the preflight refusal still called launchctl").toBe(false);
  });

});

it.each([{ command: "upgrade", policy: "/no-such-acp1202-policy" as string | undefined }])("an undeterminable Buzz send policy preserves an existing installation ($command, $policy)", ({ command, policy }) => {
  const harness = makeHarness(); const appRoot = makeDisposableAppRoot();
  const installed = runInstaller(installer, ["install", "--app-root", appRoot, "--node", harness.node], harness);
  expect(installed.status, installed.stderr).toBe(0); expect(existsSync(harness.loaded)).toBe(true);
  const runtime = join(appRoot, "dist", "bin", "node");
  const before = { launcher: readFileSync(launcherPath(harness)), plist: readFileSync(plistPath(harness)),
    runtime: readFileSync(runtime), launchLog: readFileSync(harness.launchLog), link: readlinkSync(currentLinkPath(harness)) };
  if (policy === undefined) delete harness.env["ACP_BUZZ_SEND_POLICY_FILE"];
  else harness.env["ACP_BUZZ_SEND_POLICY_FILE"] = policy;
  const replacement = makeDisposableAppRoot();
  const refused = runInstaller(installer, [command, "--app-root", replacement, "--node", harness.node], harness);
  expect(readFileSync(harness.launchLog), "refusal must precede any launchd stop or other operation").toEqual(before.launchLog);
  expect(readFileSync(launcherPath(harness)), "refusal must preserve the existing launcher").toEqual(before.launcher);
  expect(readFileSync(plistPath(harness))).toEqual(before.plist);
  expect(readFileSync(runtime)).toEqual(before.runtime);
  expect(readlinkSync(currentLinkPath(harness))).toBe(before.link);
  expect(existsSync(harness.loaded), "the original service must remain loaded").toBe(true);
  expect(refused.status).not.toBe(0); expect(refused.stderr).toContain("ACP_BUZZ_SEND_POLICY_FILE");
});
