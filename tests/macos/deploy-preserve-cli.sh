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
launchctl() {
  case "$1" in
    print) test -s "$acp/pid" || return 1; echo 'pid = 101' ;;
    bootout) rm -f "$acp/pid" ;;
    bootstrap|kickstart)
      echo 101 > "$acp/pid"
      echo '{"started":true}' >> "$acp/agentcpd.out.log"
      echo '{"pid":101,"mode":"NORMAL","blockingFindings":[],"work":{"integrityVerified":true,"readyAt":"2026-12-31"}}' > "$acp/health.json" ;;
  esac
}
export -f launchctl
bash -c '[[ $(type -t launchctl) = function && $(type -t security) = function ]]'
cp deploy/{install-launchd.sh,render-launchd-plist.mjs,*.plist.template} "$ACP_DEPLOY_SOURCE/deploy/"
cp "$ACP_DEPLOY_SOURCE"/deploy/* "$old/deploy/"
(cd "$old" && pnpm build)
mkdir "$HOME/custom" "$HOME/shared"
for file in "$HOME/custom/claude" "$HOME/shared/claude" "$HOME/shared/codex"; do
  printf '#!/bin/bash\nexit 0\n' > "$file"
  chmod +x "$file"
done
PATH="$HOME/custom:$HOME/shared:$PATH" bash "$old/deploy/install-launchd.sh" install --app-root "$old" --node "$ACP_NODE_PATH"
pins() { grep '^ACP_RESOLVED_.*_BINARY=' "$acp/agentcpd-launch.sh" | sort; }
pins > "$HOME/installed"
grep -Fx "ACP_RESOLVED_CLAUDE_BINARY=$HOME/custom/claude" "$HOME/installed"
repo add .
repo commit -qm next
sha=$(repo rev-parse HEAD)
bash scripts/deploy.sh prepare "$sha"
rc=0
bash scripts/deploy.sh switch "$sha" || rc=$?
echo "switch returned $rc"
pins > "$HOME/switched"
diff -u "$HOME/installed" "$HOME/switched"
