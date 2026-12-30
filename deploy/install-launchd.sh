#!/bin/bash
# Render and manage the per-user launchd job for agentcpd on macOS.
set -euo pipefail

readonly LABEL="com.agentcontrolplane.agentcpd"
readonly SCRIPT_DIR="$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly DEFAULT_APP_ROOT="$(cd -P -- "$SCRIPT_DIR/.." && pwd)"

usage() {
  cat <<'EOF'
Usage:
  deploy/install-launchd.sh install [--app-root PATH] [--node PATH] [--keychain-service NAME] [--no-start]
  deploy/install-launchd.sh start | stop | restart | status | uninstall
  deploy/install-launchd.sh upgrade --app-root PATH [--node PATH] [--keychain-service NAME]
  deploy/install-launchd.sh rollback --pair-id UUID --expected-index-digest sha256:HEX \
    --expect-schema-version N --expect-service-generation NAME --expect-node-version vX.Y.Z [--replacement-database IMAGE]

rollback restores one sealed pair, named by its UUID under
$HOME/.agent-control-plane/rollback-pairs/. It selects nothing implicitly: the pair holds the
WAL-complete database backup, the runtime closure and the launchd generation together, and
--expected-index-digest is the SHA256(SHA256SUMS) retained outside the pair, without which a
pair can vouch for a forgery of itself. Prevalidation runs before anything is stopped.
The rollback is validated and applied by this installer's own checkout's
dist/deploy/rollback-pair.js, never the deployment's, and is refused unless that build checks
the pair against the live database; after rolling back into an older generation, run the next
rollback from a current checkout with --app-root.

The job always uses $HOME/.agent-control-plane because that is agentcpd's configured
state root. Secrets never go in the plist: store ACP_MCP_TOKEN and ACP_OPERATOR_TOKEN (both required),
and the optional Buzz and Hermes variables, as generic-password Keychain items under the selected
service. ACP has no Telegram ingress and signs no Hermes notice, so it reads no Telegram or
ACP-Hermes notice secret.

BUZZ_PRIVATE_KEY has a second source. When no such item exists under the selected service,
the launcher falls back to the Buzz desktop app's own store, whose layout is a JSON object
keyed by identity rather than one item per variable. Point it elsewhere with
ACP_BUZZ_KEYCHAIN_SERVICE, ACP_BUZZ_KEYCHAIN_ACCOUNT, and ACP_BUZZ_KEYCHAIN_IDENTITY.

Install and upgrade require ACP_BUZZ_SEND_POLICY_FILE in the installing environment: an
absolute readable regular file naming the policy the Buzz wrapper actually evaluates.
The launcher exports that exact value (shell-quoted); there is no inferred or Keychain fallback.
The daemon verifies the binding with the wrapper's read-only check before CEO notification sends.
EOF
}

fail() {
  printf 'agentcpd launchd installer: %s\n' "$*" >&2
  exit 1
}

command_name="${1:-}"
[[ -n "$command_name" ]] || { usage; exit 2; }
shift || true

app_root="$DEFAULT_APP_ROOT"
node_path="${ACP_NODE_PATH:-}"
keychain_service="com.agentcontrolplane.agentcpd"
# Where the Buzz desktop app keeps relay identities when the operator has not exported a
# dedicated BUZZ_PRIVATE_KEY item. Overridable because it is that app's layout, not ours.
buzz_keychain_service="${ACP_BUZZ_KEYCHAIN_SERVICE:-buzz-desktop}"
buzz_keychain_account="${ACP_BUZZ_KEYCHAIN_ACCOUNT:-secrets}"
buzz_keychain_identity="${ACP_BUZZ_KEYCHAIN_IDENTITY:-identity}"
buzz_send_policy_file="${ACP_BUZZ_SEND_POLICY_FILE:-}"
pair_id=""
expected_index_digest=""
expect_schema_version=""
expect_service_generation=""
expect_node_version=""
replacement_database=""
replacement_database_given=0
no_start=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-root)
      app_root="${2:-}"; shift 2 ;;
    --node)
      node_path="${2:-}"; shift 2 ;;
    --keychain-service)
      keychain_service="${2:-}"; shift 2 ;;
    --pair-id)
      pair_id="${2:-}"; shift 2 ;;
    --expected-index-digest)
      expected_index_digest="${2:-}"; shift 2 ;;
    --expect-schema-version)
      expect_schema_version="${2:-}"; shift 2 ;;
    --expect-service-generation)
      expect_service_generation="${2:-}"; shift 2 ;;
    --expect-node-version)
      expect_node_version="${2:-}"; shift 2 ;;
    --replacement-database)
      replacement_database_given=1; replacement_database="${2:-}"; shift 2 ;;
    --no-start)
      no_start=1; shift ;;
    --help|-h)
      usage; exit 0 ;;
    *)
      fail "unknown option: $1" ;;
  esac
done

[[ "$command_name" =~ ^(install|start|stop|restart|status|uninstall|upgrade|rollback)$ ]] || {
  usage
  exit 2
}

[[ "$(uname -s)" == "Darwin" ]] || fail "launchd deployment is supported only on macOS"

home_dir="${HOME:?HOME must be set for a per-user LaunchAgent}"
state_dir="$home_dir/.agent-control-plane"
launch_agents_dir="$home_dir/Library/LaunchAgents"
plist_path="$launch_agents_dir/$LABEL.plist"
launcher_path="$state_dir/agentcpd-launch.sh"
deploy_backups_dir="$state_dir/deploy-backups"
rollback_pairs_dir="$state_dir/rollback-pairs"
domain="gui/$(id -u)"
job="$domain/$LABEL"

private_directory() {
  local target="$1"
  if [[ -L "$target" ]]; then fail "refusing symlinked directory: $target"; fi
  if [[ ! -e "$target" ]]; then
    mkdir -p "$target"
    chmod 700 "$target"
  fi
  [[ -d "$target" && ! -L "$target" ]] || fail "not a direct directory: $target"
  local metadata owner mode
  metadata="$(stat -f '%u %Lp' "$target")"
  owner="${metadata%% *}"
  mode="${metadata##* }"
  [[ "$owner" == "$(id -u)" ]] || fail "directory is not owned by this user: $target"
  [[ "$mode" == "700" ]] || fail "directory mode must be 0700, found $mode: $target"
}

# Read-only. `private_directory` creates and chmods, which is a mutation: running it during
# rollback prevalidation means a refused rollback has already changed the filesystem, and the
# directory it silently created is one nobody chose to have. Setup mutation belongs to
# install/upgrade; validation only ever asks.
assert_existing_private_directory() {
  local target="$1"
  [[ ! -L "$target" ]] || fail "refusing symlinked directory: $target"
  [[ -d "$target" ]] || fail "required directory does not exist: $target"
  local metadata owner mode
  metadata="$(stat -f '%u %Lp' "$target")"
  owner="${metadata%% *}"
  mode="${metadata##* }"
  [[ "$owner" == "$(id -u)" ]] || fail "directory is not owned by this user: $target"
  [[ "$mode" == "700" ]] || fail "directory mode must be 0700, found $mode: $target"
}

private_file() {
  local target="$1"
  [[ -f "$target" && ! -L "$target" ]] || fail "not a regular file: $target"
  local metadata owner mode
  metadata="$(stat -f '%u %Lp' "$target")"
  owner="${metadata%% *}"
  mode="${metadata##* }"
  [[ "$owner" == "$(id -u)" ]] || fail "file is not owned by this user: $target"
  [[ "$mode" == "600" ]] || fail "file mode must be 0600, found $mode: $target"
}

launch_agents_directory() {
  local target="$1"
  [[ ! -L "$target" ]] || fail "refusing symlinked LaunchAgents directory: $target"
  mkdir -p "$target"
  [[ -d "$target" && ! -L "$target" ]] || fail "not a direct LaunchAgents directory: $target"
  local owner mode
  owner="$(stat -f '%u' "$target")"
  mode="$(stat -f '%Lp' "$target")"
  [[ "$owner" == "$(id -u)" ]] || fail "LaunchAgents directory is not owned by this user: $target"
  # launchd needs to traverse this standard user directory; only write bits are dangerous.
  [[ $((8#$mode & 8#22)) -eq 0 ]] || fail "LaunchAgents directory is group/world writable: $target"
}

resolve_app_root() {
  [[ -d "$app_root" ]] || fail "app root does not exist: $app_root"
  app_root="$(cd -P -- "$app_root" && pwd)"
  # Both checks run on the canonical path, and before anything is installed, stopped or written.
  # Canonical is the operative word: an input with neither property can resolve to a path with
  # one, so a check on what the caller typed would pass while the deployment still breaks.
  #
  # Neither message repeats the path back. A refusal is written to an operator's terminal, a log
  # and often an issue, and the app root is the caller's private filesystem layout; the condition
  # is what the reader needs, and they already know what they supplied.
  #
  # ':' — the launcher exports this app root's runtime interpreter directory as a POSIX PATH
  # entry, and ':' is the entry separator: such a path splits into two entries that name nothing,
  # the interpreter becomes unreachable, and a provider CLI whose shebang resolves its interpreter
  # by name then finds an ambient one or none. A PATH entry cannot represent the path at all.
  [[ "$app_root" != *:* ]] || fail "app root path cannot contain ':' after canonicalisation, because the launcher exports its runtime interpreter directory as a POSIX PATH entry and ':' separates entries; install from a path without ':'"
  # '/' — every path this installer derives is "$app_root/..." , which at the filesystem root
  # yields a leading '//', whose meaning POSIX leaves to the implementation. The sealed rollback
  # binding canonicalises the same location to a single leading '/', so the two disagree about one
  # install. Refusing is the narrow answer: making every derived path root-safe would mean
  # changing how the binding builds paths too, which is a different module and a wider change than
  # the deployment shape it would buy.
  [[ "$app_root" != "/" ]] || fail "app root cannot be the filesystem root after canonicalisation, because every path derived from it would carry a leading '//' that the sealed rollback binding canonicalises differently; install into a directory"
  [[ -f "$app_root/dist/daemon/agentcpd.js" ]] || fail "build missing: $app_root/dist/daemon/agentcpd.js"
  [[ -f "$app_root/dist/db/state-admin.js" ]] || fail "state maintenance build missing: $app_root/dist/db/state-admin.js"
  [[ -f "$app_root/deploy/render-launchd-plist.mjs" ]] || fail "plist renderer missing from app root"
}

# Resolve a path to the real file it finally names: every symlink followed, every directory
# component canonical. What is pinned has to be the target itself, not a name for it — a pin that
# records a symlink keeps looking correct after the link is repointed, and the daemon then runs a
# different provider binary than the one this install accepted. macOS has no `readlink -f`, so the
# chain is walked here, bounded, and the answer is required to be an absolute regular executable.
canonical_executable() {
  local candidate="$1" hops=0 target directory base
  [[ -n "$candidate" ]] || return 1
  while [[ -L "$candidate" ]]; do
    hops=$((hops + 1))
    [[ "$hops" -le 40 ]] || return 1
    # A link can stop being readable between the predicate above and this call, and the utility
    # reports that by printing the path it was given. That line would cross the installer boundary
    # on its own, ahead of the generic refusal below, which cannot retract it — and a refusal
    # reaches a terminal, a log and often an issue. The failure is taken silently instead: the
    # caller learns the path did not resolve, not what the path was.
    target="$(readlink -- "$candidate" 2>/dev/null)" || return 1
    if [[ "$target" == /* ]]; then
      candidate="$target"
    else
      candidate="$(dirname -- "$candidate")/$target"
    fi
  done
  directory="$(cd -P -- "$(dirname -- "$candidate")" 2>/dev/null && pwd)" || return 1
  base="$(basename -- "$candidate")"
  candidate="${directory%/}/$base"
  [[ "$candidate" == /* && -f "$candidate" && -x "$candidate" ]] || return 1
  printf '%s' "$candidate"
}

resolve_node() {
  if [[ -z "$node_path" ]]; then node_path="$(command -v node || true)"; fi
  [[ "$node_path" = /* && -x "$node_path" ]] || fail "provide an executable absolute Node path with --node"
  # Canonical before it is copied into the runtime closure, so the generation carries the
  # interpreter itself rather than whatever a link happens to point at when the copy is taken.
  node_path="$(canonical_executable "$node_path")" ||
    fail "the Node path does not resolve to an absolute regular executable"
}

# A sealed pair's own guarantee is that its bytes plus the interpreter it names is the whole
# runtime — nothing the machine acquires or loses after sealing changes what a restored generation
# executes. `resolve_node` above answers "what does this host currently call node", which is
# outside the app root on every host that manages its own interpreter (a version manager, a
# user-local install) — and a launcher bound to that path is a launcher `sealRollbackPair` refuses
# to seal at all: it names an interpreter the closure does not carry, converting "this exact
# generation" into "these bytes under whatever node is around later", which is the defect
# `assertGenerationBindings` (src/deploy/rollback-pair.ts) exists to end. So the interpreter is
# cloned into the runtime root itself, once per install/upgrade, and every later step — the
# launcher this script writes and the closure a seal later copies — is bound to that in-tree copy
# rather than the host's own PATH resolution.
staged_node=""
# The stage is disposable until promotion. In particular, a bootout timeout must not leave a
# second interpreter in the old generation, even when the service is recovered or still loaded.
cleanup_staged_node() {
  if [[ -n "$staged_node" ]]; then rm -f -- "$staged_node"; fi
}

stage_node_into_runtime() {
  local dest_dir="$app_root/dist/bin"
  local dest="$dest_dir/node"
  mkdir -p "$dest_dir"
  chmod 755 "$dest_dir" || fail "failed to secure the Node runtime directory"
  # Idempotent when --node already names this runtime copy: never copy onto itself.
  if [[ -e "$dest" ]]; then
    local resolved_src resolved_dest
    resolved_src="$(cd -P -- "$(dirname -- "$node_path")" && pwd)/$(basename -- "$node_path")"
    resolved_dest="$(cd -P -- "$(dirname -- "$dest")" && pwd)/$(basename -- "$dest")"
    if [[ "$resolved_src" == "$resolved_dest" ]]; then
      node_path="$dest"
      return 0
    fi
  fi
  # A same-directory stage makes promotion a same-filesystem rename; neither a failed source
  # copy nor a late bootout may touch the old interpreter while its launcher is still live.
  staged_node="$(mktemp "$dest_dir/.node.XXXXXXXX")" || fail "failed to stage the Node interpreter"
  trap cleanup_staged_node EXIT
  # `-c` asks APFS for a clone; a filesystem that cannot clone gets a regular copy.
  if ! cp -c "$node_path" "$staged_node" 2>/dev/null &&
     ! cp "$node_path" "$staged_node" 2>/dev/null; then
    fail "failed to stage the Node interpreter"
  fi
  chmod 755 "$staged_node" || fail "failed to stage the Node interpreter"
  [[ -f "$staged_node" && -x "$staged_node" ]] || fail "failed to stage the Node interpreter"
}

install_node_into_runtime() {
  local dest="$app_root/dist/bin/node"
  if [[ -n "$staged_node" ]]; then
    mv -f -- "$staged_node" "$dest" || fail "failed to promote the Node interpreter"
    staged_node=""
  fi
  node_path="$dest"
}

keychain_required() {
  local account="$1"
  security find-generic-password -w -s "$keychain_service" -a "$account" >/dev/null 2>&1 ||
    fail "missing Keychain item service=$keychain_service account=$account"
}

snapshot_current_deployment() {
  [[ -f "$plist_path" && -f "$launcher_path" ]] || return 0
  private_file "$plist_path"
  [[ -f "$launcher_path" && ! -L "$launcher_path" ]] || fail "existing launcher is not a regular file"
  private_directory "$deploy_backups_dir"
  local snapshot="$deploy_backups_dir/$(date -u +%Y%m%dT%H%M%SZ)-$(/usr/bin/uuidgen)"
  mkdir "$snapshot"
  chmod 700 "$snapshot"
  cp "$plist_path" "$snapshot/$LABEL.plist"
  cp "$launcher_path" "$snapshot/agentcpd-launch.sh"
  chmod 600 "$snapshot/$LABEL.plist"
  chmod 700 "$snapshot/agentcpd-launch.sh"
}

require_buzz_send_policy_file() {
  [[ "$buzz_send_policy_file" == /* && -f "$buzz_send_policy_file" && -r "$buzz_send_policy_file" ]] ||
    fail "install/upgrade requires ACP_BUZZ_SEND_POLICY_FILE to name an absolute readable regular policy file; no policy path can be inferred from the Buzz executable"
}

# The launcher runs under launchd with a fixed PATH that does not include a user-local bin
# directory, so a `buzz` installed at ~/.local/bin is invisible to the daemon even though it
# is on the installing shell's PATH. Resolve it here, while that PATH is still available, and
# bake in the absolute path — otherwise the transport reports unavailable in production for a
# reason nothing in the daemon's own logs can explain.
resolve_buzz_binary() {
  local found=""
  found="$(command -v buzz 2>/dev/null || true)"
  [[ -n "$found" && -x "$found" ]] || return 0
  printf '%s' "$found"
}

# `resolveExecutable` (src/runtime/cli-adapters.ts) searches the daemon's PATH for the bare names
# `claude` and `codex`. The launcher pins that PATH to a fixed set of directories, so a
# CLI installed anywhere else is unreachable to the daemon while remaining reachable from the
# shell that installs it. An unresolvable CLI returns as a bare name, nothing spawns, and the
# capacity parser has no representation for "the CLI was not there" — it reports the empty stream
# as no quota. Resolving here, while the installing shell's PATH is visible, is what makes the
# path available to a daemon that cannot search for it.
#
# Only an absolute answer is baked. The daemon runs from a working directory the installing shell
# does not share, and `resolveExecutable` does not search once an answer contains a slash — it
# anchors it to whatever directory the daemon is in — so a relative pin turns a PATH miss into a
# path that names nothing, or something else, wherever the spawn happens to run.
resolve_cli_binary() {
  local name="$1" found=""
  found="$(command -v "$name" 2>/dev/null || true)"
  # The name the shell answered with, not the file behind it. The earlier rule resolved the answer
  # to its canonical target, reasoning that a pin recording a symlink still reads as correct after
  # the link is repointed and the daemon then runs a binary this install never accepted. That
  # weighs one direction only. A provider CLI of this kind keeps its versions in a directory its
  # own updater owns: the updater writes a new version, repoints the stable name, and deletes the
  # version it replaced — so a canonical pin names a file that stops existing within days of every
  # install. From then on each capacity probe spawns a path that is not there, the provider reports
  # no quota rather than an error, and a role whose capacity is empty is revoked. That is the more
  # expensive of the two failures and the one that was measured, so the stable name the updater
  # maintains is what gets pinned. The daemon follows that name at each spawn — `resolveExecutable`
  # (src/runtime/cli-adapters.ts) hands the name itself to the spawn rather than its canonical
  # target, so the kernel resolves it every time — and running whichever version the name currently
  # points at is the accepted outcome.
  #
  # Absolute, a regular file, and executable is still required. A relative answer reaches the branch
  # of `resolveExecutable` that a slash selects, which anchors it to the daemon's own working
  # directory rather than searching, and that is not the directory this shell is in. The other two
  # are what `canonical_executable` used to contribute at this site and are written out here
  # instead: `-x` alone is true of a mode-755 FIFO, which `command -v` answers for exactly as it
  # would for a CLI while a spawn of it blocks on an open with no writer. (`-x` is true of a
  # directory too, but `command -v` skips those, which is why the row for this clause uses a FIFO.)
  # Both clauses follow the link, so a stable name whose target has already gone fails them.
  [[ -n "$found" && "$found" == /* && -f "$found" && -x "$found" ]] || return 0
  printf '%s' "$found"
}

write_launcher() {
  local temporary="$state_dir/.agentcpd-launch.$$.tmp"
  umask 077
  # Resolved before the launcher is opened for writing, because stdout inside the block below is
  # the launcher file and an unresolvable CLI has to reach the operator's terminal instead.
  #
  # A CLI that cannot be resolved does not fail the install: a host without one must still be able
  # to deploy. It is named on stderr instead, because a provider whose CLI is absent reports no
  # quota rather than an error, which is indistinguishable from a provider that is simply out of
  # quota unless the install says so.
  #
  # `commitlore` is resolved by the same rule (#246 B3). The daemon runs a bootstrap's CommitLore only
  # from ACP_COMMITLORE_BINARY, an explicit absolute path, and searches no PATH for it
  # (src/bootstrap/commitlore-pin.ts), so a launcher that never sets it refuses every bootstrap
  # CommitLore observation. It is not a provider: it has no quota, and its notice says what an absent
  # pin does instead. Pinning it delivers the path and nothing more — the daemon still vets the pin
  # with its own checks, and a bootstrap can still refuse for reasons a pin does not touch. This pin is
  # the fallback, not the operator's channel: an operator's persistent value is the Keychain item
  # ACP_COMMITLORE_BINARY, which the launcher reads on every launch and which wins over it.
  local spec cli pin_variable resolved_cli
  local cli_pins=()
  for spec in claude:ACP_RESOLVED_CLAUDE_BINARY codex:ACP_RESOLVED_CODEX_BINARY \
    commitlore:ACP_RESOLVED_COMMITLORE_BINARY; do
    cli="${spec%%:*}"
    pin_variable="${spec##*:}"
    resolved_cli="$(resolve_cli_binary "$cli")"
    if [[ -z "$resolved_cli" ]]; then
      if [[ "$cli" == commitlore ]]; then
        printf 'agentcpd installer: could not resolve the commitlore CLI from this PATH. Nothing is pinned for it, and every bootstrap CommitLore observation will refuse until ACP_COMMITLORE_BINARY names one.\n' >&2
      else
        printf 'agentcpd installer: could not resolve the %s CLI from this PATH. Nothing is pinned for it, and the %s capacity probe will report no quota rather than an error.\n' \
          "$cli" "$cli" >&2
      fi
      continue
    fi
    cli_pins[${#cli_pins[@]}]="$pin_variable=$resolved_cli"
  done
  {
    printf '#!/bin/bash\nset -euo pipefail\n'
    printf 'ACP_NODE_PATH=%q\n' "$node_path"
    printf 'ACP_APP_ROOT=%q\n' "$app_root"
    printf 'ACP_STATE_DIR=%q\n' "$state_dir"
    printf 'ACP_KEYCHAIN_SERVICE=%q\n' "$keychain_service"
    printf 'ACP_BUZZ_KEYCHAIN_SERVICE=%q\n' "$buzz_keychain_service"
    printf 'ACP_BUZZ_KEYCHAIN_ACCOUNT=%q\n' "$buzz_keychain_account"
    printf 'ACP_BUZZ_KEYCHAIN_IDENTITY=%q\n' "$buzz_keychain_identity"
    printf 'export ACP_BUZZ_SEND_POLICY_FILE=%q\n' "$buzz_send_policy_file"
    # Each ACP_RESOLVED_*_BINARY is this install's answer and nothing else's. Without this line a
    # launcher written where a CLI did not resolve carries no assignment for it, and the promotion
    # below would consume a value of that name inherited from launchd (`launchctl setenv`) — a pin no
    # operator stored and no install resolved. Cleared before the baked lines, so each resolved pin is
    # exactly what this install wrote, or nothing. (CommitLore since #1152; the others since its sibling.)
    printf 'unset ACP_RESOLVED_BUZZ_BINARY ACP_RESOLVED_CLAUDE_BINARY ACP_RESOLVED_CODEX_BINARY ACP_RESOLVED_COMMITLORE_BINARY\n'
    local resolved_buzz=""
    resolved_buzz="$(resolve_buzz_binary)"
    if [[ -n "$resolved_buzz" ]]; then
      printf 'ACP_RESOLVED_BUZZ_BINARY=%q\n' "$resolved_buzz"
    fi
    local pin
    if [[ ${#cli_pins[@]} -gt 0 ]]; then
      for pin in "${cli_pins[@]}"; do
        printf '%s=%q\n' "${pin%%=*}" "${pin#*=}"
      done
    fi
    printf 'ACP_HOME=%q\n' "$home_dir"
    cat <<'EOF'
export HOME="$ACP_HOME"
# The daemon's PATH is this deployment's own runtime interpreter directory followed by the fixed
# system directories, and nothing else. A provider CLI is reached by the absolute pin below, never
# by placing its directory here: a provider's directory holds unrelated executables, and putting
# it on the daemon's PATH would make every one of them resolvable to a control plane that grants
# authority by name.
#
# The interpreter directory comes first so that a CLI whose shebang resolves its interpreter
# through the environment receives the interpreter this generation carries, rather than whichever
# one a system directory happens to hold.
#
# `/usr/sbin` is last, and is here for `lsof`, which ships only from there. On Darwin a canonical
# self-claim reads the claiming process's working directory, and observes its executing image, by
# spawning `lsof` under its bare name and consulting no environment, so this PATH is the only
# channel that reaches that call. Without the directory every scan fails to run (`SCAN_FAILED`,
# `ENOENT`), the working directory cannot be read, and a genuine claim is refused `PROBE_FAILED`.
# The image goes unobserved in the same case, which on its own refuses nothing: the claim records
# the image and compares it against no configured value. It is a system directory of the
# same standing as `/usr/bin` and `/bin` above — root-owned, mode 755, SIP `restricted`, not
# user-writable, listed in `/etc/paths` as part of the platform's own default PATH, and holding
# none of the names this control plane grants authority by. That is what separates it from a
# provider directory, which is user-writable and drags unrelated siblings into reach.
export PATH="${ACP_NODE_PATH%/*}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin"

required_keychain_value() {
  local account="$1" value=""
  value="$(security find-generic-password -w -s "$ACP_KEYCHAIN_SERVICE" -a "$account" 2>/dev/null)" || {
    printf 'agentcpd launcher: missing Keychain item service=%s account=%s\n' "$ACP_KEYCHAIN_SERVICE" "$account" >&2
    exit 78
  }
  printf '%s' "$value"
}

# Every failed lookup leaves the account unset, whatever the failure — no item and a `security` that
# could not answer alike — and nothing is reported. optional_keychain_status keeps the exit status of
# the last lookup (0 when it answered) so that a caller with a fallback can tell the two apart; it
# changes nothing for an account whose caller does not read it.
optional_keychain_status=0
optional_keychain_value() {
  local account="$1" value=""
  unset "$account"
  optional_keychain_status=0
  value="$(security find-generic-password -w -s "$ACP_KEYCHAIN_SERVICE" -a "$account" 2>/dev/null)" || {
    optional_keychain_status=$?
    return 0
  }
  [[ -n "$value" ]] || return 0
  printf -v "$account" '%s' "$value"
  export "$account"
}

# The Buzz relay credential is not stored as its own Keychain item on a host where the Buzz
# desktop app owns it: that app keeps every identity's secret inside one `buzz-desktop` /
# `secrets` JSON object, keyed by identity name. Read it from there when no dedicated
# `BUZZ_PRIVATE_KEY` account exists, so the daemon does not start with a silently absent
# credential — `BuzzCliTransport.available()` returns false without it and the doctor then
# reports CTO_BUZZ_NOT_CONNECTED with nothing to point at.
buzz_key_from_desktop_secrets() {
  [[ -n "${BUZZ_PRIVATE_KEY:-}" ]] && return 0
  # agentcpd refuses to start when BUZZ_PRIVATE_KEY is present without its ingress pair,
  # because a transport that can receive but cannot authenticate an actor is worse than no
  # transport. Supplying the key here without them would turn a daemon that runs DEGRADED
  # into one that exits on every launchd restart, so this fallback stays out of the way
  # until the deployment has the whole set.
  if [[ -z "${ACP_BUZZ_INGRESS_SECRET:-}" || -z "${ACP_BUZZ_ALLOWED_ACTORS:-}" ]]; then
    printf 'agentcpd launcher: skipping the Buzz desktop credential — ACP_BUZZ_INGRESS_SECRET and ACP_BUZZ_ALLOWED_ACTORS are not both configured\n' >&2
    return 0
  fi
  local blob=""
  blob="$(security find-generic-password -w -s "$ACP_BUZZ_KEYCHAIN_SERVICE" -a "$ACP_BUZZ_KEYCHAIN_ACCOUNT" 2>/dev/null)" || return 0
  local extracted=""
  # The identity key travels in the environment, not in argv. `node -e` argv indexing is a
  # runtime detail — the launcher runs whatever binary --node was pointed at — and picking
  # the wrong index here would silently select a *different* identity's secret rather than
  # fail, which is the one outcome worse than having no credential.
  extracted="$(
    printf '%s' "$blob" | ACP_BUZZ_IDENTITY_KEY="$ACP_BUZZ_KEYCHAIN_IDENTITY" "$ACP_NODE_PATH" -e '
      let raw = "";
      process.stdin.on("data", (c) => { raw += c; });
      process.stdin.on("end", () => {
        try {
          const value = JSON.parse(raw)[process.env.ACP_BUZZ_IDENTITY_KEY];
          if (typeof value === "string" && value.length > 0) process.stdout.write(value);
        } catch { /* not the JSON shape we expect: leave the credential unset */ }
      });
    ' 2>/dev/null
  )" || return 0
  [[ -n "$extracted" ]] || return 0
  export BUZZ_PRIVATE_KEY="$extracted"
}

# Clear the entire activation group before any credential lookup can inherit a partial group.
#
# The group is three variables: ACP_CANONICAL_SESSIONS_JSON, ACP_CANONICAL_CTO_PEER_PROTOCOL and
# ACP_CANONICAL_CTO_BUZZ_PURPOSE.
unset ACP_CANONICAL_SESSIONS_JSON ACP_CANONICAL_CTO_PEER_PROTOCOL ACP_CANONICAL_CTO_BUZZ_PURPOSE

export ACP_MCP_TOKEN="$(required_keychain_value ACP_MCP_TOKEN)"
export ACP_OPERATOR_TOKEN="$(required_keychain_value ACP_OPERATOR_TOKEN)"
# ACP_REVIEWER_CODEX_HOME is the packet reviewer's optional private Codex home override; unset, the
# reviewer reuses this user's own authenticated Codex home.
# ACP_BUZZ_ADMISSION_COMMAND is the resident host provisioner's Buzz admission argv (a JSON array). It
# is read here so that an operator's value survives every re-render of this launcher; unset, the
# provisioner keeps the default written in its own script.
for optional in ACP_OPERATOR_ACTOR BUZZ_PRIVATE_KEY ACP_BUZZ_INGRESS_SECRET ACP_BUZZ_ALLOWED_ACTORS BUZZ_RELAY_URL ACP_BUZZ_BINARY ACP_BUZZ_CHANNEL \
  ACP_OWNER_APPROVAL_BUZZ_IDENTITY ACP_REPO_FACTORY_PROJECT_ID ACP_BUZZ_ADMISSION_COMMAND \
  ACP_CANONICAL_SESSIONS_JSON ACP_CANONICAL_CTO_PEER_PROTOCOL ACP_CANONICAL_CTO_BUZZ_PURPOSE \
  ACP_HERMES_LINEAGE_ROOT_DIGEST ACP_HERMES_EXECUTABLE ACP_HERMES_PROFILE \
  ACP_HERMES_HOME ACP_HERMES_EXECUTOR_RUNTIME_IDENTITY ACP_HERMES_GATEWAY_API_KEY \
  ACP_REVIEWER_CODEX_HOME; do
  optional_keychain_value "$optional"
done
# ACP_COMMITLORE_BINARY is an optional account like the others and goes through the same loader, but on
# its own line, so that the status the CommitLore block below reads is this lookup's and no other's.
optional_keychain_value ACP_COMMITLORE_BINARY
commitlore_keychain_status="$optional_keychain_status"
buzz_key_from_desktop_secrets

# Reviewer credential scopes are paths, not secrets, so they are derived rather than fetched
# from the Keychain. A blind reviewer must not read the ordinary provider config tree — it can
# hold producer conversations — and under `tools: "none"` it cannot spawn `security` to reach
# the Keychain at all, so the credential has to live in a directory it is allowed to read.
# Deriving the default means the operator authenticates into a known path instead of also
# having to publish where it is; an explicit value still wins.
# Outside $ACP_STATE_DIR on purpose. The reviewer seatbelt denies the daemon state tree, so a
# credential placed inside it is unreadable by the process that needs it — measured as
# `failed to read CODEX_HOME ...: Operation not permitted`. The deny is correct; the location
# was wrong. Widening the profile to reach into daemon state would trade the boundary for the
# convenience of one path.
export ACP_REVIEWER_ROOT="${ACP_REVIEWER_ROOT:-$ACP_HOME/.acp-reviewer}"
export ACP_CLAUDE_REVIEWER_CONFIG_DIR="${ACP_CLAUDE_REVIEWER_CONFIG_DIR:-$ACP_REVIEWER_ROOT/claude}"
export ACP_CODEX_REVIEWER_HOME="${ACP_CODEX_REVIEWER_HOME:-$ACP_REVIEWER_ROOT/codex}"

# A Keychain-provided ACP_BUZZ_BINARY wins; otherwise the path resolved at install time.
#
# This runs after the optional loop, not before. optional_keychain_value unsets each account
# before looking it up — deliberately, so a token inherited from the invoking shell cannot pass
# for a Keychain value — which also destroyed a resolved path exported earlier. The daemon then
# fell back to bare `buzz`, unreachable from its pinned PATH: the #423 failure the absolute path
# exists to prevent, reintroduced by a later line.
if [[ -z "${ACP_BUZZ_BINARY:-}" && -n "${ACP_RESOLVED_BUZZ_BINARY:-}" ]]; then
  export ACP_BUZZ_BINARY="$ACP_RESOLVED_BUZZ_BINARY"
fi

# The provider CLIs resolved at install time, for the reason recorded above the Buzz block. An
# operator-supplied value wins; otherwise the daemon is given the path the installer found, which
# is the only channel by which a CLI outside the fixed PATH is reachable at all.
if [[ -z "${ACP_CLAUDE_BINARY:-}" && -n "${ACP_RESOLVED_CLAUDE_BINARY:-}" ]]; then
  export ACP_CLAUDE_BINARY="$ACP_RESOLVED_CLAUDE_BINARY"
fi
if [[ -z "${ACP_CODEX_BINARY:-}" && -n "${ACP_RESOLVED_CODEX_BINARY:-}" ]]; then
  export ACP_CODEX_BINARY="$ACP_RESOLVED_CODEX_BINARY"
fi
# The CommitLore CLI (#246 B3). ACP_COMMITLORE_BINARY is the only input the daemon reads for it, and the
# daemon searches no PATH for it. The operator's persistent value is the Keychain item of that name: it
# is read on every launch, as ACP_BUZZ_BINARY is, and exported unchanged. A wrong one is refused by the
# daemon's own pin checks and is never replaced here. Only when there is no item does the path resolved
# at install time apply.
#
# Only "no item" falls back, and 44 is what `security` exits with when the item is not there. Every
# other outcome that leaves the variable empty withholds the resolved pin as well:
#   - a lookup that failed leaves it unset, as the loader leaves every optional account, and a Keychain
#     that could not answer may hold a value the operator chose;
#   - a lookup that succeeded with an empty value is an item the operator stored, and the loader
#     discards an empty answer, so substituting the pin here would deliver one the operator did not.
# The daemon then refuses each bootstrap CommitLore observation, and one line says why without naming
# any value. This delivers the pin; it does not make a bootstrap succeed.
if [[ -z "${ACP_COMMITLORE_BINARY:-}" ]]; then
  case "$commitlore_keychain_status" in
    44)
      if [[ -n "${ACP_RESOLVED_COMMITLORE_BINARY:-}" ]]; then
        export ACP_COMMITLORE_BINARY="$ACP_RESOLVED_COMMITLORE_BINARY"
      fi
      ;;
    0)
      printf 'agentcpd launcher: the Keychain item ACP_COMMITLORE_BINARY is present but empty; the resolved pin is withheld and bootstrap CommitLore observations will refuse\n' >&2
      ;;
    *)
      printf 'agentcpd launcher: the Keychain lookup for ACP_COMMITLORE_BINARY failed (security exit %s); the resolved pin is withheld and bootstrap CommitLore observations will refuse\n' \
        "$commitlore_keychain_status" >&2
      ;;
  esac
fi

# The resident host provisioner. The daemon enables resident project provisioning only when
# ACP_HOST_PROJECT_PROVISIONER names a script, and refuses every bootstrap as
# BOOTSTRAP_ACTIVATION_INCOMPLETE without one, so this launcher always exports it.
#
# The default is this generation's own copy, beside the entrypoint exec'd below. It is derived from
# ACP_APP_ROOT on every launch and never baked as a path, so it follows each install, upgrade and
# rollback to the generation that launcher belongs to. The operator's persistent override is the
# Keychain item of that name, read through the same loader as every optional account, which also
# clears a value inherited from launchd: only this generation or the Keychain can name the script.
#
# Either way the launcher refuses to start unless the path is an absolute regular file that is not a
# symlink, and the default must also sit inside this generation: its directory, resolved, has to be
# this generation's own dist/host, so a dist/host that leads elsewhere is refused rather than run. The
# refusal names the condition, never the path. An item that is present but empty, or a lookup that
# fails, leaves the account unset as the loader leaves every optional account, so the default applies.
optional_keychain_value ACP_HOST_PROJECT_PROVISIONER
if [[ -n "${ACP_HOST_PROJECT_PROVISIONER:-}" ]]; then
  if [[ "$ACP_HOST_PROJECT_PROVISIONER" != /* || ! -f "$ACP_HOST_PROJECT_PROVISIONER" || -L "$ACP_HOST_PROJECT_PROVISIONER" ]]; then
    printf 'agentcpd launcher: the Keychain item ACP_HOST_PROJECT_PROVISIONER does not name an absolute regular file; refusing to start\n' >&2
    exit 78
  fi
else
  host_provisioner="$ACP_APP_ROOT/dist/host/host-project-provisioner.mjs"
  host_provisioner_dir="$(cd -P -- "${host_provisioner%/*}" 2>/dev/null && pwd -P)" || host_provisioner_dir=""
  if [[ "$host_provisioner_dir" != "$ACP_APP_ROOT/dist/host" || ! -f "$host_provisioner" || -L "$host_provisioner" ]]; then
    printf 'agentcpd launcher: this generation has no resident host provisioner that is a regular file inside it at dist/host/host-project-provisioner.mjs; refusing to start\n' >&2
    exit 78
  fi
  export ACP_HOST_PROJECT_PROVISIONER="$host_provisioner"
fi

exec "$ACP_NODE_PATH" "$ACP_APP_ROOT/dist/daemon/agentcpd.js"
EOF
  } > "$temporary"
  chmod 700 "$temporary"
  mv -f "$temporary" "$launcher_path"
}

render_plist() {
  launch_agents_directory "$launch_agents_dir"
  local temporary="$launch_agents_dir/.$LABEL.$$.plist.tmp"
  "$node_path" "$app_root/deploy/render-launchd-plist.mjs" \
    "$app_root/deploy/com.agentcontrolplane.agentcpd.plist.template" \
    "$temporary" "$launcher_path" "$app_root" \
    "$state_dir/agentcpd.out.log" "$state_dir/agentcpd.err.log" "$home_dir" \
    "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
  chmod 600 "$temporary"
  /usr/bin/plutil -lint "$temporary" >/dev/null || fail "rendered plist is invalid"
  mv -f "$temporary" "$plist_path"
  private_file "$plist_path"
}

job_loaded() {
  launchctl print "$job" >/dev/null 2>&1
}

running_pid() {
  local output line
  output="$(launchctl print "$job" 2>/dev/null)" || return 1
  while IFS= read -r line; do
    if [[ "$line" =~ ^[[:space:]]*pid[[:space:]]*=[[:space:]]*([1-9][0-9]*)[[:space:]]*$ ]]; then
      printf '%s\n' "${BASH_REMATCH[1]}"
      return 0
    fi
  done <<< "$output"
  return 1
}

successful_exit_without_pid() {
  # KeepAlive { SuccessfulExit = false } leaves an exit-0 refusal stopped.
  launchctl print "$job" 2>/dev/null |
    grep -Eq '^[[:space:]]*last exit code[[:space:]]*=[[:space:]]*0[[:space:]]*$'
}

stop_job() {
  if job_loaded; then
    launchctl bootout "$job"
    local attempt
    for attempt in $(seq 1 30); do
      job_loaded || return 0
      sleep 1
    done
    job_loaded || return 0
    if [[ "${1:-}" == "maintenance" ]]; then
      # A successful bootout request can unregister after any finite observation window. Keep
      # the maintenance command attached until that transition occurs; exiting earlier would
      # leave nobody responsible for restoring the original, previously loaded service.
      printf 'agentcpd launchd installer: bootout timed out; waiting to recover the original service after unregister\n' >&2
      while job_loaded; do sleep 1; done
      printf 'agentcpd launchd installer: bootout completed late; attempting original service recovery\n' >&2
      start_job
      fail "bootout timed out; original service recovered; requested operation not completed"
    fi
    fail "launchd job remains loaded after bootout; recovery not attempted"
  fi
}

start_job() {
  private_file "$plist_path"
  # main() writes its started record only after daemon.start() and all startup listeners finish.
  # Record the current end so an earlier successful start cannot satisfy this kickstart.
  local stdout_log="$state_dir/agentcpd.out.log" stdout_bytes=0
  if [[ -f "$stdout_log" ]]; then stdout_bytes="$(wc -c < "$stdout_log")"; fi
  # A job this bootstraps is already starting (RunAtLoad), so it is kickstarted without -k. Killing that
  # instance made launchd hold its respawn for the plist's ThrottleInterval: 30 s of every deploy, measured
  # 2026-12-01 (spawned 11:22:20.959, killed, respawned 11:22:50.995). Only a job that was already loaded
  # is restarted with -k.
  if job_loaded; then
    launchctl kickstart -k "$job"
  else
    launchctl bootstrap "$domain" "$plist_path"
    launchctl kickstart "$job"
  fi
  job_loaded || fail "launchd job $LABEL is not loaded after start"
  # STARTUP_CAPACITY_REFRESH_BUDGET_MS (15s) covers the sequential provider refresh.
  # The startup doctor then has CAPACITY_SWEEP_BUDGET_MS (45s) for global and role-scoped
  # probes (each collector up to COLLECTOR_TIMEOUT_MS, 45s; non-interactive reads use
  # NON_INTERACTIVE_TIMEOUT_MS, 20s), the swapUsage sysctl timeout (5s), and
  # REPOSITORY_SWEEP_BUDGET_MS (20s): 15 + 45 + 5 + 20 = 85s. Allow 95s for
  # process launch, startup listeners, settling, and slow local work. Some startup
  # awaits have no aggregate deadline; this is an operational cap, not a proof that
  # every healthy configuration finishes within it.
  local start_poll_limit=180
  # The plist's ThrottleInterval is 30s. Allow one failed KeepAlive relaunch plus
  # five polls for exec, but recognize an exit-0 refusal after five absent-pid polls.
  local no_pid_retry_limit=35 no_pid_refusal_limit=5
  local attempt pid previous_pid="" settled=0 no_pid_polls=0
  for attempt in $(seq 1 "$start_poll_limit"); do
    if pid="$(running_pid)" && [[ -f "$stdout_log" ]] &&
      tail -c "+$((stdout_bytes + 1))" "$stdout_log" | grep -F '"started":' >/dev/null; then
      no_pid_polls=0
      if [[ "$pid" == "$previous_pid" ]]; then
        settled=$((settled + 1))
      else
        settled=0
      fi
      previous_pid="$pid"
      if [[ "$settled" -ge 2 ]]; then return 0; fi
    else
      previous_pid=""
      settled=0
      if [[ -z "$pid" ]]; then
        no_pid_polls=$((no_pid_polls + 1))
        if [[ "$no_pid_polls" -ge "$no_pid_refusal_limit" ]] &&
          successful_exit_without_pid; then
          fail "launchd job $LABEL is not running after start; inspect agentctl daemon status and agentcpd.out.log"
        fi
        if [[ "$no_pid_polls" -ge "$no_pid_retry_limit" ]]; then
          fail "launchd job $LABEL is not running after start; inspect agentctl daemon status and agentcpd.out.log"
        fi
      else
        no_pid_polls=0
      fi
    fi
    sleep 1
  done
  if pid="$(running_pid)" && [[ -f "$stdout_log" ]] &&
    tail -c "+$((stdout_bytes + 1))" "$stdout_log" | grep -F '"started":' >/dev/null &&
    [[ "$pid" == "$previous_pid" && "$settled" -ge 1 ]]; then
    return 0
  fi
  fail "launchd job $LABEL is not running after start; inspect agentctl daemon status and agentcpd.out.log"
}

wait_for_stop() {
  local attempt
  for attempt in $(seq 1 30); do
    [[ ! -e "$state_dir/agentcpd.lock" ]] && return 0
    sleep 1
  done
  fail "agentcpd lock remains after launchctl stop; refusing database restore"
}

# External consumers (an MCP client config, a launcher script that is not this one) need one
# address for "the ACP CLI" that outlives any single generation — today they have to name
# $state_dir/runtime/generation-<sha>/dist/... directly, which breaks on every deploy. That address
# is $state_dir/current, split into two steps for two different failure rules (ACP1052-R1):
#
# `assert_current_link_safe` only looks; it never writes. Every call site below runs it before the
# first deployment mutation (stop_job, the runtime/database/launcher/plist replacement, start_job),
# so a refusal here leaves the filesystem and the service exactly as it found them — the same
# "nothing changes on refusal" rule rollback's own prevalidation already keeps. Checked here as the
# directive owner (not the resolved target): a non-symlink at that name, or a symlink this user does
# not own, is something the next step must not overwrite, and that is true whether or not the
# command upstream of it ultimately succeeds.
#
# `publish_current_link` runs only after an install, upgrade or rollback has already fully
# succeeded — runtime, database, launcher, plist and (unless --no-start) the running service are
# already the new generation's. At that point `current` is a convenience pointer for an external
# reader, not this deployment's own correctness boundary: a reader who cannot resolve through it
# still has the generation path it already had, while reporting *this* deployment as failed over a
# symlink swap would contradict every byte already on disk. So a publish failure — the safety
# re-check losing a race with another writer, or the rename itself failing — is a warning on
# stderr, not a refusal, and this command still exits 0.
#
# $state_dir is already required to be owned by this user, unlinked and mode 0700 before either
# function can be reached — install/upgrade enforce that through `private_directory`, rollback
# through `assert_existing_private_directory`, both ahead of every call site below — so the
# directory the link lives in is already trusted.
assert_current_link_safe() {
  local current_link="$state_dir/current"
  if [[ -e "$current_link" || -L "$current_link" ]]; then
    [[ -L "$current_link" ]] || fail "refusing to replace a non-symlink at $current_link"
    local owner
    owner="$(stat -f '%u' "$current_link")"
    [[ "$owner" == "$(id -u)" ]] ||
      fail "$current_link is not owned by this user; refusing to replace it"
  fi
}

publish_current_link() {
  local target="$1"
  local current_link="$state_dir/current"
  # Re-checked rather than trusted from the preflight: every mutation this command just made ran
  # in between, and nothing here may turn into a refusal of a deployment that already happened.
  if [[ -e "$current_link" || -L "$current_link" ]]; then
    if [[ ! -L "$current_link" ]]; then
      printf 'agentcpd launchd installer: warning: %s is not a symlink; the deployment succeeded but current was not updated\n' "$current_link" >&2
      return 0
    fi
    local owner
    owner="$(stat -f '%u' "$current_link")"
    if [[ "$owner" != "$(id -u)" ]]; then
      printf 'agentcpd launchd installer: warning: %s is not owned by this user; the deployment succeeded but current was not updated\n' "$current_link" >&2
      return 0
    fi
  fi
  # Staged under a throwaway name in the same directory, then renamed into place with `-h` so the
  # rename replaces the symlink itself in one syscall rather than following it into a directory it
  # points at. `ln -sf` directly onto $current_link would unlink the old target and then create the
  # new one as two steps, with a window between them in which the name resolves to nothing.
  local temporary="$state_dir/.current.$$.tmp"
  rm -f -- "$temporary"
  if ! ln -s -- "$target" "$temporary"; then
    printf 'agentcpd launchd installer: warning: failed to stage the current symlink; the deployment succeeded but current was not updated\n' >&2
    return 0
  fi
  if ! mv -hf -- "$temporary" "$current_link"; then
    printf 'agentcpd launchd installer: warning: failed to update %s; the deployment succeeded but current still names the previous generation\n' "$current_link" >&2
    rm -f -- "$temporary"
    return 0
  fi
}

# `agentctl` on the owner's PATH, running whatever generation `current` names. A flow step tells its holder to run
# `agentctl work ...`, and no CTO, CEO or Codex session had the command. Like publish_current_link it runs after a
# finished deployment and only warns. A file this installer did not write is left alone.
AGENTCTL_MARK="Installed by agent-control-plane deploy/install-launchd.sh"
publish_agentctl() {
  local bin_dir="$home_dir/.local/bin" command_path="$home_dir/.local/bin/agentctl"
  if [[ -e "$command_path" || -L "$command_path" ]] && ! grep -qF "$AGENTCTL_MARK" "$command_path" 2>/dev/null; then
    printf 'agentcpd launchd installer: warning: %s was not written by this installer and is left as it is\n' "$command_path" >&2
    return 0
  fi
  local temporary="$bin_dir/.agentctl.$$.tmp"
  if ! { mkdir -p "$bin_dir" &&
    printf '#!/bin/bash\n# %s.\nd=%q\nexec "$d/bin/node" "$d/cli/agentctl.js" "$@"\n' "$AGENTCTL_MARK" "$state_dir/current/dist" >"$temporary" &&
    chmod 755 "$temporary" && mv -f "$temporary" "$command_path"; }; then
    printf 'agentcpd launchd installer: warning: failed to write %s; the deployment succeeded\n' "$command_path" >&2
    rm -f -- "$temporary"
  fi
  return 0
}

case "$command_name" in
  install|upgrade)
    require_buzz_send_policy_file
    resolve_app_root
    resolve_node
    private_directory "$state_dir"
    # Preflight, before private_directory "$deploy_backups_dir" or any later mutation: a refusal
    # here must leave the runtime, database, launcher, plist and service exactly as found (ACP1052-R1).
    assert_current_link_safe
    private_directory "$deploy_backups_dir"
    keychain_required ACP_MCP_TOKEN
    keychain_required ACP_OPERATOR_TOKEN
    stage_node_into_runtime
    snapshot_current_deployment
    stop_job maintenance
    wait_for_stop
    # Only promote after the old service has unregistered and its lock is gone.
    install_node_into_runtime
    write_launcher
    render_plist
    if [[ "$no_start" == "0" ]]; then start_job; fi
    # Published once every step above has happened, --no-start included: the generation's files
    # are complete on disk at this point regardless of whether the job was started. This never
    # fails the command — see publish_current_link.
    publish_current_link "$app_root"
    publish_agentctl
    printf 'installed %s at %s (state: %s)\n' "$LABEL" "$plist_path" "$state_dir"
    ;;
  start)
    start_job
    ;;
  stop)
    stop_job
    ;;
  restart)
    stop_job maintenance
    start_job
    ;;
  status)
    launchctl print "$job"
    ;;
  uninstall)
    stop_job
    [[ ! -e "$plist_path" || ! -L "$plist_path" ]] || fail "refusing symlinked plist"
    [[ ! -e "$launcher_path" || ! -L "$launcher_path" ]] || fail "refusing symlinked launcher"
    rm -f "$plist_path" "$launcher_path"
    printf 'removed launchd artifacts only; database and backups remain in %s\n' "$state_dir"
    ;;
  rollback)
    # The pair is named, never discovered. This branch used to take
    # `find "$deploy_backups_dir" -maxdepth 1 -type d | sort | tail -n 1` — the newest directory
    # by name — and separately an operator-supplied database backup. Newest is not approved, and
    # two independently chosen halves are not a pair: the plist could be from one generation and
    # the database from another with nothing noticing. One sealed pair holds both.
    [[ -n "$pair_id" ]] ||
      fail "rollback requires --pair-id <uuid> naming the sealed pair to restore"
    [[ "$pair_id" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] ||
      fail "rollback pair id must be a UUID, never a name like 'latest': $pair_id"
    [[ -n "$expected_index_digest" ]] ||
      fail "rollback requires --expected-index-digest sha256:<hex>, the digest retained outside the pair"
    [[ "$expected_index_digest" =~ ^sha256:[0-9a-f]{64}$ ]] ||
      fail "expected index digest must be sha256:<64 hex digits>: $expected_index_digest"
    # Structural compatibility is not optional. A rollback that does not state which schema,
    # generation and runtime it is restoring can be applied to a deployment it was never for, and
    # the pair would have no way to object.
    [[ "$expect_schema_version" =~ ^[0-9]+$ ]] ||
      fail "rollback requires --expect-schema-version <integer>, the schema the sealed image is at"
    [[ -n "$expect_service_generation" ]] ||
      fail "rollback requires --expect-service-generation <name>, the generation being restored"
    [[ -n "$expect_node_version" ]] ||
      fail "rollback requires --expect-node-version <version>, the runtime the sealed closure declares"
    resolve_app_root
    resolve_node
    # Read-only from here to the last prevalidation line: a refused rollback must leave the
    # filesystem exactly as it found it, including not having created the directories it looked in.
    assert_existing_private_directory "$state_dir"
    assert_existing_private_directory "$rollback_pairs_dir"
    # Still prevalidation: a refusal here must leave the runtime, database, launcher, plist and
    # service exactly as found, the same as every check above it (ACP1052-R1).
    assert_current_link_safe
    pair_root="$rollback_pairs_dir/$pair_id"
    [[ -d "$pair_root" && ! -L "$pair_root" ]] || fail "no sealed rollback pair with this id: $pair_root"
    pair_root="$(cd -P -- "$pair_root" && pwd)"
    [[ "${pair_root##*/}" == "$pair_id" ]] ||
      fail "the sealed pair directory resolves to a different id: $pair_root"
    # The coordinator is this installer's own checkout's build, never the deployment's (ACP1058-R1).
    # The deployment's is the runtime this rollback replaces: a deployment built before a check
    # would validate and apply a pair without it, and a rollback into an older generation installs
    # that generation's coordinator for the next rollback to find. This is the rule
    # scripts/verify-pair-independently.mjs already keeps for the same reason. When this installer
    # runs from inside the deployment the two are the same build, so the coordinator is asked what it
    # enforces before it is handed anything: one that cannot check whether the live database has
    # moved past the pair is refused here, before anything is stopped, and the way forward is the
    # installer of a checkout built with the check, given --app-root.
    coordinator="$DEFAULT_APP_ROOT/dist/deploy/rollback-pair.js"
    [[ -f "$coordinator" ]] || fail "rollback coordinator build missing from this installer's checkout: $coordinator"
    declared_high_water=""
    declared_replacement=""
    if coordinator_guards="$("$node_path" "$coordinator" guards)"; then
      while IFS='=' read -r guard_key guard_value; do
        if [[ "$guard_key" == "ACP_ROLLBACK_DATABASE_HIGH_WATER" ]]; then declared_high_water="$guard_value"; fi
        if [[ "$guard_key" == "ACP_ROLLBACK_REPLACEMENT_DATABASE" ]]; then declared_replacement="$guard_value"; fi
      done <<< "$coordinator_guards"
    fi
    [[ "$declared_high_water" =~ ^agent-control-plane\.database-content/v[0-9]+$ ]] ||
      fail "the rollback coordinator in this installer's checkout does not declare the database high-water check, so it could restore a pair the live database has moved past; run deploy/install-launchd.sh from a checkout built with that check and pass --app-root"

    # Prevalidation, before anything is stopped, restored or replaced. The index digest is the one
    # value deliberately kept outside the pair: a pair that vouches for its own index vouches for
    # a forged one, because a forger rewrites the index alongside the member it altered.
    index_shasum="$(/usr/bin/shasum -a 256 "$pair_root/SHA256SUMS")" ||
      fail "sealed pair index is unreadable: $pair_root/SHA256SUMS"
    actual_index_digest="sha256:${index_shasum%% *}"
    [[ "$actual_index_digest" == "$expected_index_digest" ]] ||
      fail "sealed pair index digest does not match the retained digest: expected $expected_index_digest, found $actual_index_digest"

    # One invocation, one authority. The installer never learns a path inside the pair and never
    # hands one back in: validate, private verified copy, install and post-condition all happen
    # inside the command below, so there is no stage directory anyone can name and apply later.
    # It also states what the deployment *is* — database, service label, app root, install root,
    # schema, generation and runtime — so a pair sealed for a different one is refused.
    rollback_flags=(
      --pair-root "$pair_root"
      --pair-id "$pair_id"
      --expected-index-digest "$expected_index_digest"
      --expect-database "$state_dir/state.sqlite"
      --expect-service-label "$LABEL"
      --expect-working-directory "$app_root"
      --expect-runtime-root "$app_root/dist"
      --expect-schema-version "$expect_schema_version"
      --expect-service-generation "$expect_service_generation"
      --expect-node-version "$expect_node_version"
      --stage-parent "$state_dir/rollback-stage"
    )
    # Optional: a converted copy to install instead of the pair's own database image. Handed to the
    # coordinator as given; it checks the image, its manifest and its source record. A coordinator
    # that does not declare the flag would ignore it and run a plain rollback, so it is refused here.
    # An empty value (an unset variable, say) is refused rather than dropped: dropping it would run a
    # plain rollback when the operator asked for a replacement.
    if [[ "$replacement_database_given" == "1" ]]; then
      [[ -n "$replacement_database" ]] ||
        fail "--replacement-database requires a path to the converted image"
      [[ "$replacement_database" == /* ]] ||
        fail "--replacement-database must be an absolute path: $replacement_database"
      [[ -n "$declared_replacement" ]] ||
        fail "the rollback coordinator in this installer's checkout does not declare --replacement-database; run deploy/install-launchd.sh from a checkout built with it and pass --app-root"
      rollback_flags+=(--replacement-database "$replacement_database")
    fi

    # Everything below this line is one generation being replaced. The command installs the sealed
    # runtime closure, plist, launcher and database together — restoring the database through the
    # *sealed* state-admin under the *sealed* Node, because pair A's image installed by generation
    # B's code is the defect this whole mechanism exists to prevent — and puts the previous
    # generation back if any step fails. A failed rollback therefore ends with the old generation
    # whole, so the job is started again rather than left down.
    "$node_path" "$coordinator" validate "${rollback_flags[@]}" >/dev/null ||
      fail "sealed rollback pair failed validation: $pair_root"

    # The service state before this rollback touched it. Always starting the job afterwards would
    # leave a deployment running that the operator had deliberately stopped — a state change
    # nobody asked for, arrived at through a failure path. So the original state is captured here
    # and restored on both the success and the compensation path.
    if job_loaded; then service_was_loaded=1; else service_was_loaded=0; fi
    if [[ "$service_was_loaded" == "1" ]]; then stop_job maintenance; else stop_job; fi
    wait_for_stop
    if ! rollback_report="$("$node_path" "$coordinator" rollback "${rollback_flags[@]}")"; then
      rm -rf "$state_dir/rollback-stage"
      if [[ "$service_was_loaded" == "1" ]]; then start_job; fi
      fail "rollback failed; the previous generation and the original service state were restored"
    fi
    if [[ "$service_was_loaded" == "1" ]]; then start_job; fi
    # $app_root is the directory applyRollbackPair just overwrote in place — its runtime root is
    # resolved from --expect-runtime-root "$app_root/dist" above, and rollback never creates a new
    # generation directory — so it is exactly what current should name now. Published only here,
    # after the pair is already fully applied; this never fails the command.
    publish_current_link "$app_root"
    applied_generation=""
    while IFS='=' read -r report_key report_value; do
      case "$report_key" in
        ACP_APPLIED_GENERATION) applied_generation="$report_value" ;;
      esac
    done <<< "$rollback_report"
    printf 'rolled back to sealed pair %s (generation %s)\n' "$pair_id" "$applied_generation"
    ;;
esac
