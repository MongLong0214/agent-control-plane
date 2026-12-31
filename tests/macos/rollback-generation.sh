#!/bin/sh
set -eu
home=$(mktemp -d "$PWD/.acp-rollback.XXXXXX")
trap 'rm -rf "$home"' EXIT
old="$home/old"
mkdir -p "$old/dist/bin" "$old/dist/db" "$old/dist/daemon" "$old/dist/host"
git archive 891cb69c7ce1ace4fa71c3df15c87ca6cb0550e2 deploy src package.json | tar -x -C "$old"
touch "$old/dist/db/state-admin.js" "$old/dist/host/host-project-provisioner.mjs"
cat > "$old/dist/bin/node" <<'EOF'
#!/bin/sh
case "$1" in
  */daemon/agentcpd.js)
    # Stop the real old daemon at its test checkpoint before database open.
    USER=fixture ACP_TEST_RAISE_SIGTERM_AT=before-check "$REAL_NODE" --import tsx "$HOME/old/src/daemon/agentcpd.ts" || exit 1
    echo '{"started":true}' ;;
  *) exec "$REAL_NODE" "$@" ;;
esac
EOF
chmod 700 "$old/dist/bin/node"
touch "$old/dist/daemon/agentcpd.js"
touch "$home/running"
cat > "$home/fakes" <<'EOF'
security() {
  case "$6" in
    ACP_MCP_TOKEN) echo test-mcp ;;
    ACP_OPERATOR_TOKEN) echo test-operator ;;
    *) return 44 ;;
  esac
}
launchctl() {
  case "$1" in
    print) test -f "$HOME/running" || return 1; echo "pid = 123" ;;
    bootout) rm -f "$HOME/running"; touch "$HOME/stopped" ;;
    bootstrap)
      /bin/bash "$HOME/.agent-control-plane/agentcpd-launch.sh" > "$HOME/.agent-control-plane/agentcpd.out.log" || return 1
      touch "$HOME/running" ;;
    kickstart) : ;;
    *) return 1 ;;
  esac
}
sleep() { :; }
EOF
# A compatible rollback or a refusal before bootout both preserve service.
if env -i HOME="$home" TMPDIR="$home" PATH=/usr/bin:/bin BASH_ENV="$home/fakes" REAL_NODE="$(command -v node)" \
  /bin/bash deploy/install-launchd.sh upgrade --app-root "$old" --node "$old/dist/bin/node"; then
  grep -q '"started":true' "$home/.agent-control-plane/agentcpd.out.log"
elif test -e "$home/stopped"; then
  echo 'The installer took the running job down before detecting the incompatible launcher' >&2
  exit 1
fi
