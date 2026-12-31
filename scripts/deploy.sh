#!/bin/bash
# scripts/deploy.sh prepare|switch <full sha of main>: a code-only update of the agentcpd launchd job. An update
# that changes the database's structure is refused here.
#
# prepare  stops nothing: builds the new generation, opens a copy of the live database with it when src/db changed,
#          waits for main's checks.
# switch   stops the daemon, keeps a copy of the stopped database, installs and starts the new generation with the
#          settings the job has now, and checks that it serves for a minute. When anything fails, a signal included,
#          the old generation starts again on the database as it is: nothing is restored, nothing is lost.
# Exits: 0 done, 1 nothing changed or the old generation serves again, 2 the old generation does not serve: escalate.
#
# The state folder is $HOME/.agent-control-plane, as for deploy/install-launchd.sh. From the environment:
#   ACP_DEPLOY_SOURCE  the checkout to build from (default: the one this script is in)
#   ACP_DEPLOY_KEEP    where this update's build log and stopped database go (default: <state>/deploys/<sha8>)
#   ACP_NODE_PATH      the node the new generation is built and run with (default: the one the daemon runs on now)
set -euo pipefail
MODE=${1:-}; NEW=${2:-}; S=${NEW:0:8}
[[ "$MODE" =~ ^(prepare|switch)$ ]] && [[ "$NEW" =~ ^[0-9a-f]{40}$ ]] || { echo "usage: deploy.sh prepare|switch <full sha>"; exit 1; }
# Canonical, as the installer writes `current` and the launcher.
ACP=$(cd -P "${HOME:?}/.agent-control-plane" && pwd); DB=$ACP/state.sqlite
SRC=${ACP_DEPLOY_SOURCE:-$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)}
GEN=$ACP/runtime/generation-$S
SVC=com.agentcontrolplane.agentcpd
KEEP=${ACP_DEPLOY_KEEP:-$ACP/deploys/$S}
unset ACP_STATE_DIR ACP_RESOLVED_CLAUDE_BINARY ACP_RESOLVED_BUZZ_BINARY ACP_RESOLVED_CODEX_BINARY ACP_HOST_PROJECT_PROVISIONER
(umask 077; mkdir -p "$KEEP")
say() { echo "[$(date '+%H:%M:%S')] $*"; }
livepid() { launchctl print "gui/$(id -u)/$SVC" 2>/dev/null | awk '/^[[:space:]]*pid =/ {print $3; exit}'; }
health() { jq -c '{pid, mode, blocking: (.blockingFindings | length), stall: (.startStall != null), integrity: .work.integrityVerified}' "$ACP/health.json" 2>/dev/null; }
# serves <generation> <deadline>: current names it, launchd runs its node, health.json is that process's with nothing
# held and a database that passed its full integrity check, and its own agentctl gets an answer through the work socket
# before the deadline (`date +%s`); that agentctl, when it is still out at the deadline, is ended. Prints the pid.
serves() {
  local p c
  [ "$(readlink "$ACP/current")" = "$1" ] && p=$(livepid) && [ -n "$p" ] \
    && [ "$(ps -o command= -p "$p" | awk '{print $1}')" = "$1/dist/bin/node" ] \
    && jq -e --argjson p "$p" '.pid == $p and .mode == "NORMAL" and (.blockingFindings | length) == 0 and .startStall == null and .work.integrityVerified == true' "$ACP/health.json" > /dev/null 2>&1 \
    || return 1
  "$1/dist/bin/node" "$1/dist/cli/agentctl.js" work list > /dev/null 2>&1 & c=$!
  while kill -0 "$c" 2> /dev/null; do
    if [ "$(date +%s)" -ge "$2" ]; then kill -KILL "$c" 2> /dev/null; break; fi
    sleep 1
  done
  { wait "$c"; } 2> /dev/null && echo "$p"
}
# holds <generation>: it serves within 90 s by the clock, and a minute later still does, as the same process. The tries
# are two seconds apart, at most 45 of them.
holds() {
  local p= d
  d=$(($(date +%s) + 90))
  for _ in $(seq 1 45); do p=$(serves "$1" "$d") && break; [ "$(date +%s)" -lt "$d" ] || break; sleep 2; done
  [ -n "$p" ] && sleep 60 && [ "$(serves "$1" $(($(date +%s) + 90)))" = "$p" ]
}

OLD=$(readlink "$ACP/current"); PID=$(livepid)
[ -n "$PID" ] && [ "$(jq -r .pid "$ACP/health.json")" = "$PID" ] && [ "$(ps -o command= -p "$PID" | awk '{print $1}')" = "$OLD/dist/bin/node" ] \
  || { echo "current ($OLD), the daemon (pid ${PID:-none}) and health.json do not agree; nothing was done"; exit 1; }
OLDSHA=$(git -C "$SRC" rev-parse --verify --quiet "${OLD##*/generation-}^{commit}") || { echo "$SRC does not know the commit of $OLD; nothing was done"; exit 1; }
# The node of the generation that serves: its native modules were built for it, so going back must not take another.
OLDNODE=$(realpath "$OLD/dist/bin/node"); NODE=${ACP_NODE_PATH:-$OLDNODE}
[ -x "$NODE" ] || { echo "no node at '$NODE'"; exit 1; }
say "serving: ${OLDSHA:0:8}, pid $PID, $(health)"

if [ "$MODE" = prepare ]; then
  git -C "$SRC" fetch -q origin main
  [ "$(git -C "$SRC" rev-parse origin/main)" = "$NEW" ] || { echo "origin/main is $(git -C "$SRC" rev-parse --short origin/main), not $S"; exit 1; }
  git -C "$SRC" merge-base --is-ancestor "$OLDSHA" "$NEW" || { echo "$S does not descend from the generation that serves"; exit 1; }
  schema() { git -C "$SRC" show "$1:src/db/schema.sql" | shasum; git -C "$SRC" show "$1:src/db/migrations.ts" | grep -E '^export const SCHEMA_VERSION'; }
  [ "$(schema "$OLDSHA")" = "$(schema "$NEW")" ] || { echo "the database's structure changed since ${OLDSHA:0:8}: this is not a code-only update"; exit 1; }
  if [ ! -e "$GEN" ]; then
    # Built beside it and renamed at the end: a generation that exists is one whose build finished.
    B=$GEN.building; rm -rf "$B"; mkdir -p "$B"
    say "building $GEN"; git -C "$SRC" archive "$NEW" | tar -x -C "$B"
    P=${NODE%/*}:$PATH; (cd "$B" && PATH=$P pnpm install --frozen-lockfile --config.confirm-modules-purge=false && PATH=$P pnpm build) > "$KEEP/build.log" 2>&1 \
      || { echo "the build failed: $(tail -5 "$KEEP/build.log")"; exit 1; }
    mv "$B" "$GEN"
  fi
  for f in dist/daemon/agentcpd.js dist/db/state-admin.js dist/cli/agentctl.js deploy/install-launchd.sh; do [ -f "$GEN/$f" ] || { echo "$GEN lacks $f"; exit 1; }; done
  if ! git -C "$SRC" diff --quiet "$OLDSHA" "$NEW" -- src/db; then
    # The code that opens the database changed, its structure did not: a copy of the live one is opened with the new build.
    say "src/db changed: opening a copy of the live database with the new build"
    rm -rf "$KEEP/rehearsal"; mkdir -m 700 "$KEEP/rehearsal"; C=$KEEP/rehearsal/state.sqlite
    "$OLD/dist/bin/node" "$OLD/dist/db/state-admin.js" backup --output "$C" > /dev/null || { echo "the backup failed"; exit 1; }
    counts() { local t; for t in $(sqlite3 "$1" "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"); do echo "$t $(sqlite3 "$1" "SELECT count(*) FROM \"$t\"")"; done; echo "version $(sqlite3 "$1" 'PRAGMA user_version')"; }
    counts "$C" > "$KEEP/rehearsal-before.txt"
    "$NODE" --input-type=module -e "import { Db } from '$GEN/dist/db/database.js'; const db = new Db('$C'); db.get('SELECT count(*) AS n FROM audit_events'); db.close();" 2> "$KEEP/rehearsal.err" || { echo "the new build does not open it: $(tail -5 "$KEEP/rehearsal.err")"; exit 1; }
    counts "$C" | diff "$KEEP/rehearsal-before.txt" - || { echo "opening it changed it (above)"; exit 1; }
    [ "$(sqlite3 "$C" 'PRAGMA quick_check')" = ok ] || { echo "quick_check failed"; exit 1; }
    say "opened: same version, every table with the rows it had"; rm -rf "$KEEP/rehearsal"
  fi
  say "waiting for main's checks at $S"
  while :; do
    CI=$(cd "$SRC" && gh run list --branch main --commit "$NEW" --limit 10 --json status,conclusion,workflowName | jq -r '[.[] | select(.workflowName == "project-ci")][0] | if . == null then "none" elif .status != "completed" then "running" else .conclusion end')
    case $CI in success) break ;; none|running) sleep 5 ;; *) echo "main's checks at $S: $CI"; exit 1 ;; esac
  done
  # What was checked above holds for the generation that served then.
  echo "$NEW $OLD" > "$KEEP/prepared"; say "PREPARED $S: nothing was stopped. Next: deploy.sh switch $NEW"; exit 0
fi

# ---- switch ----
[ "$OLD" != "$GEN" ] || { echo "$S serves already"; exit 1; }
[ "$(cat "$KEEP/prepared" 2>/dev/null)" = "$NEW $OLD" ] || { echo "$S was not prepared while $OLD served; prepare it again"; exit 1; }
[ ! -e "$KEEP/stopped" ] || { echo "$KEEP/stopped is there from an earlier try; look at it and move it away"; exit 1; }
# The job's settings as its launcher records them (deploy/install-launchd.sh write_launcher): both installers get them.
setting() { local line; line=$(grep -m1 -E "^$1=" "$ACP/agentcpd-launch.sh" 2>/dev/null) && eval "printf '%s' ${line#*=}"; }
for v in ACP_KEYCHAIN_SERVICE ACP_BUZZ_KEYCHAIN_SERVICE ACP_BUZZ_KEYCHAIN_ACCOUNT ACP_BUZZ_KEYCHAIN_IDENTITY; do
  b=$(setting "$v") || { echo "$ACP/agentcpd-launch.sh does not say $v; nothing was stopped"; exit 1; }; export "$v=$b"
done
# The CLIs it pinned, so that the installer pins the same files again: it pins the first file of each name on PATH, so
# each pinned file's folder goes in front of every other folder that has a file of that name.
first() { (PATH=$PINS$PATH; command -v "$1"); }
set --; for v in ACP_RESOLVED_CLAUDE_BINARY ACP_RESOLVED_CODEX_BINARY ACP_RESOLVED_BUZZ_BINARY; do if b=$(setting "$v") && [ -x "$b" ]; then set -- "$@" "$b"; fi; done
PINS=; for _ in "$@"; do for b in "$@"; do [ "$(first "${b##*/}")" = "$b" ] || PINS=${b%/*}:$PINS; done; done
for b in "$@"; do [ "$(first "${b##*/}")" = "$b" ] || { echo "no order of folders finds the pinned $b first; nothing was stopped"; exit 1; }; done
installer() { local g=$1; shift; PATH=$PINS$PATH bash "$g/deploy/install-launchd.sh" "$@"; }
PENDING=$(sqlite3 -readonly "$DB" "SELECT group_concat(project_id) FROM canonical_entitlement_transfers WHERE claimed_at IS NULL AND revoked_at IS NULL")
[ -z "$PENDING" ] || { echo "a CTO switch is under way: $PENDING; nothing was stopped"; exit 1; }
state() { sqlite3 -readonly "$DB" "SELECT role_key, session_id, binding_generation FROM assignments WHERE status='ACTIVE' ORDER BY 1; SELECT id, state, node FROM work_items ORDER BY 1; SELECT kind, status, count(*) FROM outbox GROUP BY 1, 2 ORDER BY 1, 2"; }
state > "$KEEP/before.txt"
OUT_BYTES=$(stat -f %z "$ACP/agentcpd.out.log"); ERR_BYTES=$(stat -f %z "$ACP/agentcpd.err.log")
STOPPED=
back() { # <why>
  trap '' TERM INT HUP; set +e
  [ -n "$STOPPED" ] || { echo "$1; nothing was stopped"; exit 1; }
  say "BACK TO ${OLDSHA:0:8}: $1"
  # Whether it serves is what is said, whatever the installer answered: one that fails after it started the old job again
  # has still started it.
  installer "$OLD" upgrade --app-root "$OLD" --node "$OLDNODE" --keychain-service "$ACP_KEYCHAIN_SERVICE"
  holds "$OLD" || { echo "THE OLD GENERATION DOES NOT SERVE: $(health). Escalate."; exit 2; }
  say "serving again: ${OLDSHA:0:8}, pid $(livepid), $(health)"; exit 1
}
trap 'back "stopped by SIGTERM"' TERM; trap 'back "stopped by SIGINT"' INT; trap 'back "stopped by SIGHUP"' HUP
# From here on a failure ends nothing by itself (an error in a function never reaches a trap): each step names its way
# back, and the script ends in back (1 or 2) or at the end (0).
set +e
T0=$(date +%s); say "WINDOW OPENS"; STOPPED=1
installer "$OLD" stop || back "the old daemon did not stop as asked"
# The upgrade waits until the old daemon has let go of agentcpd.lock, its last write made; only then is its database copied.
installer "$GEN" upgrade --app-root "$GEN" --node "$NODE" --keychain-service "$ACP_KEYCHAIN_SERVICE" --no-start || back "the new generation could not be installed"
mkdir -m 700 "$KEEP/stopped" || back "$KEEP/stopped could not be made"
for f in state.sqlite state.sqlite-wal state.sqlite-shm; do
  if [ -e "$ACP/$f" ]; then { cp -c "$ACP/$f" "$KEEP/stopped/$f" && chmod 600 "$KEEP/stopped/$f"; } || back "$f could not be copied"; fi
done
installer "$GEN" start || back "the new daemon did not start: $(tail -c "+$((ERR_BYTES + 1))" "$ACP/agentcpd.err.log" | tail -5)"
holds "$GEN" || back "the new generation does not serve: $(health)"
# It serves: what follows only reports, and nothing stops it.
trap '' TERM INT HUP
say "SERVING for a minute; the daemon was down about $(($(date +%s) - T0 - 60)) s: $(health)"
echo "bindings, items and messages that changed:"; state | diff "$KEEP/before.txt" - && echo "(none)"
echo "log since the start:"; tail -c "+$((OUT_BYTES + 1))" "$ACP/agentcpd.out.log" | tail -20; tail -c "+$((ERR_BYTES + 1))" "$ACP/agentcpd.err.log" | tail -10
say "DEPLOYED $S. The database from before: $KEEP/stopped"; exit 0
