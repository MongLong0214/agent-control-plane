set -eu
if (( $# == 0 )); then
  failed=0
  for fault in integrity rollback; do
    /bin/bash "$0" "$fault" || failed=1
  done
  exit "$failed"
fi
export fault="$1"
HOME=$(mktemp -d "$PWD/.deploy.XXXXXX")
export HOME ACP_DEPLOY_SOURCE="$HOME/repo" ACP_NODE_PATH="$(command -v node)"
trap 'rm -rf "$HOME"' EXIT
unset ACP_DEPLOY_KEEP
export PATH=/usr/bin:/bin
export acp="$HOME/.agent-control-plane"
repo() { git -C "$ACP_DEPLOY_SOURCE" "$@"; }
git init -q -b main "$ACP_DEPLOY_SOURCE"
repo remote add origin .
repo config user.email test@example.invalid
repo config user.name test
mkdir -p "$ACP_DEPLOY_SOURCE"/{src/db,deploy}
echo 'export const SCHEMA_VERSION = 64;' > "$ACP_DEPLOY_SOURCE/src/db/migrations.ts"
touch "$ACP_DEPLOY_SOURCE/src/db/schema.sql"
repo add .
repo commit -qm old
old="$acp/runtime/generation-$(repo rev-parse --short=8 HEAD)"
mkdir -p "$old"/{dist/bin,deploy}
ln -s "$ACP_NODE_PATH" "$old/dist/bin/node"
ln -s "$old" "$acp/current"
echo '{"pid":101,"mode":"NORMAL","work":{"integrityVerified":true,"readyAt":"2026-12-30"}}' > "$acp/health.json"
# The job's settings, as the installer writes them into its launcher.
printf '%s\n' ACP_KEYCHAIN_SERVICE=s ACP_BUZZ_KEYCHAIN_SERVICE=b ACP_BUZZ_KEYCHAIN_ACCOUNT=a ACP_BUZZ_KEYCHAIN_IDENTITY=i > "$acp/agentcpd-launch.sh"
# The old generation's agentctl is answered through the work socket for as long as the fake job has a PID.
mkdir -p "$old/dist/cli"
echo 'import { readFileSync } from "node:fs"; process.exit(readFileSync(process.env.acp + "/pid", "utf8").trim() ? 0 : 1);' > "$old/dist/cli/agentctl.js"
ps() { echo "$(readlink "$acp/current")/dist/bin/node"; }
gh() { echo '[{"workflowName":"project-ci","status":"completed","conclusion":"success"}]'; }
echo 101 > "$acp/pid"
launchctl() { if [ -s "$acp/pid" ]; then echo "pid = $(cat "$acp/pid")"; fi; }
pnpm() {
  mkdir -p dist/{daemon,cli,db}
  touch dist/daemon/agentcpd.js dist/cli/agentctl.js dist/db/state-admin.js
}
sleep() {
  if [[ $fault = rollback && $(cat "$acp/pid" 2>/dev/null) = 103 ]]; then rm -f "$acp/pid"; fi
}
export -f ps gh launchctl pnpm sleep
cat > "$old/deploy/install-launchd.sh" <<'EOF'
set -eu
case "$1" in
  stop) rm -f "$acp/pid" ;;
  upgrade)
    ln -sfn "$3" "$acp/current"
    if [[ "$*" != *--no-start* ]]; then
      echo 103 > "$acp/pid"
      echo '{"pid":103,"mode":"NORMAL","work":{"integrityVerified":true,"readyAt":"2026-12-31"}}' > "$acp/health.json"
    fi ;;
  start)
    if [[ $fault = rollback ]]; then exit 1; fi
    echo 102 > "$acp/pid"
    echo '{"pid":102,"mode":"NORMAL","blockingFindings":[],"startStall":{"phase":"SERVING","cause":"PERMANENT","findings":[{"code":"DATABASE_INTEGRITY_FAILED"}]},"work":{"integrityVerified":false,"readyAt":null}}' > "$acp/health.json" ;;
esac
EOF
cp "$old/deploy/install-launchd.sh" "$ACP_DEPLOY_SOURCE/deploy/"
repo add .
repo commit -qm next
sha=$(repo rev-parse HEAD)
touch "$acp"/agentcpd.{out,err}.log
sqlite3 "$acp/state.sqlite" < src/db/schema.sql >/dev/null
bash scripts/deploy.sh prepare "$sha"
# The fake job exposes the work socket for as long as it has a PID.
function [ {
  if [[ $1 = -S && $2 = "$acp/agentcpd.work.sock" ]]; then test -s "$acp/pid"; else builtin [ "$@"; fi
}
diff() { cat > "$HOME/after"; command diff "$1" "$HOME/after"; }
export -f '[' diff
status=0
bash scripts/deploy.sh switch "$sha" || status=$?
echo "$fault returned $status"
if [[ $fault = rollback ]]; then
  test "$status" = 2
else
  test "$status" = 1
  test "$(readlink "$acp/current")" = "$old"
fi
