#!/bin/bash
# scripts/deploy.sh prepare|switch <full sha of main>: a code-only update of the agentcpd launchd job. An update
# that changes the database's structure is refused here.
#
# prepare  stops nothing: builds the new generation, opens a copy of the live database with it when src/db changed,
#          waits for main's checks.
# switch   stops the daemon, keeps a copy of the stopped database, installs and starts the new generation, checks it
#          for a minute. When anything fails, the old generation starts again on the database as it is: nothing is
#          restored, nothing is lost.
# Exits: 0 done, 1 nothing changed or the old generation runs again, 2 the daemon is down: escalate.
#
# The state folder is $HOME/.agent-control-plane, as for deploy/install-launchd.sh. From the environment:
#   ACP_DEPLOY_SOURCE  the checkout to build from (default: the one this script is in)
#   ACP_DEPLOY_KEEP    where this update's build log and stopped database go (default: <state>/deploys/<sha8>)
#   ACP_NODE_PATH      the node the new generation is built and run with (default: the one the daemon runs on now)
set -euo pipefail
MODE=${1:-}; NEW=${2:-}; S=${NEW:0:8}
[[ "$MODE" =~ ^(prepare|switch)$ ]] && [[ "$NEW" =~ ^[0-9a-f]{40}$ ]] || { echo "usage: deploy.sh prepare|switch <full sha>"; exit 1; }
ACP=${HOME:?}/.agent-control-plane; DB=$ACP/state.sqlite
SRC=${ACP_DEPLOY_SOURCE:-$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)}
GEN=$ACP/runtime/generation-$S
SVC=com.agentcontrolplane.agentcpd
KEEP=${ACP_DEPLOY_KEEP:-$ACP/deploys/$S}
unset ACP_STATE_DIR ACP_RESOLVED_CLAUDE_BINARY ACP_RESOLVED_BUZZ_BINARY ACP_RESOLVED_CODEX_BINARY ACP_HOST_PROJECT_PROVISIONER
(umask 077; mkdir -p "$KEEP")
say() { echo "[$(date '+%H:%M:%S')] $*"; }
livepid() { launchctl print "gui/$(id -u)/$SVC" 2>/dev/null | awk '/^[[:space:]]*pid =/ {print $3; exit}'; }
health() { jq -c '{pid, mode, blocking: (.blockingFindings | length)}' "$ACP/health.json"; }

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
  if [ ! -f "$GEN/dist/daemon/agentcpd.js" ]; then
    [ ! -e "$GEN" ] || { echo "$GEN exists and is not whole; look at it and take it away"; exit 1; }
    say "building $GEN"; mkdir -p "$GEN"; git -C "$SRC" archive "$NEW" | tar -x -C "$GEN"
    (cd "$GEN" && PATH=$(dirname "$NODE"):$PATH && pnpm install --frozen-lockfile --config.confirm-modules-purge=false && pnpm build) > "$KEEP/build.log" 2>&1 \
      || { echo "the build failed: $(tail -5 "$KEEP/build.log")"; exit 1; }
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
  echo "$NEW" > "$KEEP/prepared"; say "PREPARED $S: nothing was stopped. Next: deploy.sh switch $NEW"; exit 0
fi

# ---- switch ----
[ "$(cat "$KEEP/prepared" 2>/dev/null)" = "$NEW" ] || { echo "$S is not prepared"; exit 1; }
[ "$OLD" != "$GEN" ] || { echo "$S serves already"; exit 1; }
[ ! -e "$KEEP/stopped" ] || { echo "$KEEP/stopped is there from an earlier try; look at it and move it away"; exit 1; }
PENDING=$(sqlite3 -readonly "$DB" "SELECT group_concat(project_id) FROM canonical_entitlement_transfers WHERE claimed_at IS NULL AND revoked_at IS NULL")
[ -z "$PENDING" ] || { echo "a CTO switch is under way: $PENDING; nothing was stopped"; exit 1; }
state() { sqlite3 -readonly "$DB" "SELECT role_key, session_id, binding_generation FROM assignments WHERE status='ACTIVE' ORDER BY 1; SELECT id, state, node FROM work_items ORDER BY 1; SELECT kind, status, count(*) FROM outbox GROUP BY 1, 2 ORDER BY 1, 2"; }
state > "$KEEP/before.txt"
OUT_BYTES=$(stat -f %z "$ACP/agentcpd.out.log"); ERR_BYTES=$(stat -f %z "$ACP/agentcpd.err.log")
STOPPED=
back() { # <why>
  trap - ERR
  [ -n "$STOPPED" ] || { echo "$1; nothing was stopped"; exit 1; }
  say "BACK TO ${OLDSHA:0:8}: $1"
  bash "$OLD/deploy/install-launchd.sh" upgrade --app-root "$OLD" --node "$OLDNODE" || { echo "THE OLD GENERATION DID NOT START. The daemon is down; escalate."; exit 2; }
  sleep 20; say "running again: $(readlink "$ACP/current"), pid $(livepid), $(health)"; exit 1
}
trap 'back "unexpected error at line $LINENO"' ERR
T0=$(date +%s); say "WINDOW OPENS"; STOPPED=1
bash "$OLD/deploy/install-launchd.sh" stop
mkdir -m 700 "$KEEP/stopped"
for f in state.sqlite state.sqlite-wal state.sqlite-shm; do if [ -e "$ACP/$f" ]; then cp -c "$ACP/$f" "$KEEP/stopped/$f"; chmod 600 "$KEEP/stopped/$f"; fi; done
bash "$GEN/deploy/install-launchd.sh" upgrade --app-root "$GEN" --node "$NODE" --no-start || back "the new generation could not be installed"
bash "$GEN/deploy/install-launchd.sh" start || back "the new daemon did not start: $(tail -c "+$((ERR_BYTES + 1))" "$ACP/agentcpd.err.log" | tail -5)"
for _ in $(seq 1 180); do
  P=$(livepid); if [ -n "$P" ] && [ -S "$ACP/agentcpd.work.sock" ] && [ "$(jq -r .pid "$ACP/health.json" 2>/dev/null)" = "$P" ]; then break; fi; sleep 0.5
done
[ -n "$(livepid)" ] && [ "$(jq -r .pid "$ACP/health.json")" = "$(livepid)" ] && [ -S "$ACP/agentcpd.work.sock" ] || back "not serving 90 s after the start"
say "WINDOW CLOSES after $(($(date +%s) - T0)) s: $(health)"
P1=$(livepid); sleep 60; P2=$(livepid)
[ -n "$P1" ] && [ "$P1" = "$P2" ] || back "the daemon's pid changed within a minute: $P1 -> $P2"
[ "$(readlink "$ACP/current")" = "$GEN" ] || back "current is $(readlink "$ACP/current")"
[ "$(jq -r .mode "$ACP/health.json")" = NORMAL ] || back "health is $(health)"
trap - ERR; set +e
health; echo "bindings, items and messages that changed:"; state | diff "$KEEP/before.txt" - && echo "(none)"
echo "log since the start:"; tail -c "+$((OUT_BYTES + 1))" "$ACP/agentcpd.out.log" | tail -20; tail -c "+$((ERR_BYTES + 1))" "$ACP/agentcpd.err.log" | tail -10
say "DEPLOYED $S. The database from before: $KEEP/stopped"
