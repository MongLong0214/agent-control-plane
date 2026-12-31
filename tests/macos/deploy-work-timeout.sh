set -eu
HOME=$(mktemp -d "$PWD/.switch.XXXXXX")
trap 'rm -rf "$HOME"' EXIT
export HOME ACP_DEPLOY_SOURCE="$HOME/src" ACP_NODE_PATH="$(command -v node)"
export PATH=/usr/bin:/bin acp="$HOME/.agent-control-plane"
unset ACP_DEPLOY_KEEP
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
chmod 700 "$acp"
touch "$acp"/agentcpd.{out,err}.log
sqlite3 "$acp/state.sqlite" < src/db/schema.sql >/dev/null
ps() { echo "$(readlink "$acp/current")/dist/bin/node"; }
gh() { echo '[{"workflowName":"project-ci","status":"completed","conclusion":"success"}]'; }
pnpm() {
  mkdir -p dist/{daemon,cli,db,bin}
  touch dist/daemon/agentcpd.js dist/cli/agentctl.js dist/db/state-admin.js
}
sleep() { :; }
security() { return 0; }
export -f ps gh pnpm sleep security
ln -s "$ACP_NODE_PATH" "$old/dist/bin/node"
ln -s "$old" "$acp/current"
(cd "$old" && pnpm build)
printf '%s\n' ACP_KEYCHAIN_SERVICE=s ACP_BUZZ_KEYCHAIN_SERVICE=b ACP_BUZZ_KEYCHAIN_ACCOUNT=a ACP_BUZZ_KEYCHAIN_IDENTITY=i > "$acp/agentcpd-launch.sh"
launchctl() { test -s "$acp/pid" && echo "pid = $(cat "$acp/pid")"; }
serve() {
  echo "$1" > "$acp/pid"
  echo "{\"pid\":$1,\"mode\":\"NORMAL\",\"blockingFindings\":[],\"startStall\":null,\"work\":{\"integrityVerified\":true,\"readyAt\":\"2026-12-30\"}}" > "$acp/health.json"
}
export -f launchctl serve
serve 101
cat > "$old/deploy/install-launchd.sh" <<'SH'
set -eu
case "$1" in
  stop) rm -f "$acp/pid" ;;
  upgrade)
    ln -sfn "$3" "$acp/current"
    ln -sfn "$ACP_NODE_PATH" "$3/dist/bin/node"
    if [[ "$*" != *--no-start* ]]; then serve 103; fi ;;
  start) serve 102 ;;
esac
SH
cp "$old/deploy/install-launchd.sh" "$ACP_DEPLOY_SOURCE/deploy/"
# Only the new generation's work socket fails to answer for the first 95 seconds.
mkdir -p "$ACP_DEPLOY_SOURCE/dist/cli"
cat > "$ACP_DEPLOY_SOURCE/dist/cli/agentctl.js" <<'JS'
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const start = process.env.acp + '/first-request';
if (!existsSync(start)) writeFileSync(start, String(Date.now()));
const elapsed = Date.now() - Number(readFileSync(start));
if (elapsed < 95000) setTimeout(() => process.exit(1), 30000);
JS
repo add .
repo commit -qm next
sha=$(repo rev-parse HEAD)
bash scripts/deploy.sh prepare "$sha"
rc=0
bash scripts/deploy.sh switch "$sha" || rc=$?
echo "switch returned $rc"
test -e "$acp/first-request"
test "$rc" = 1 && test "$(readlink "$acp/current")" = "$old" || {
  echo 'the new generation missed the 90-second deadline but did not roll back' >&2
  exit 1
}
