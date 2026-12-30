#!/bin/bash
# Run the README example with the built daemon, a scripted agent and the test GitHub CLI.
# Pass --shell to try more commands in the disposable project.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ! -f dist/daemon/agentcpd.js || ! -f dist/cli/agentctl.js ]]; then
  echo 'Build the checkout first with pnpm build.' >&2
  exit 1
fi

umask 077
home=$(mktemp -d /tmp/acp-example.XXXXXXXX)
pid=
stop_daemon() {
  if [[ -n $pid ]]; then
    local child=$pid
    pid=
    kill -TERM "$child" 2>/dev/null || true
    wait "$child"
  fi
}
cleanup() {
  stop_daemon || true
  rm -rf -- "$home"
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM

# Keep the real gh, user configuration and credentials out of the daemon and its children.
mkdir "$home/bin" "$home/tmp"
ln -s "$(node -p 'process.execPath')" "$home/bin/node"
cat > "$home/bin/gh" <<'SH'
#!/bin/sh
cd "$EXAMPLE_ROOT" && exec node --import tsx tests/process/fake-gh-merge.ts "$@"
SH
cat > "$home/bin/agentctl" <<'SH'
#!/bin/sh
exec node "$EXAMPLE_ROOT/dist/cli/agentctl.js" "$@"
SH
chmod 700 "$home/bin/gh" "$home/bin/agentctl"
demo=(/usr/bin/env -i HOME="$home" USER=reader LANG=en_US.UTF-8 TMPDIR="$home/tmp" EXAMPLE_ROOT="$PWD"
  PATH="$home/bin:/usr/bin:/bin:/usr/sbin:/sbin" GIT_ALLOW_PROTOCOL=file FAKE_GH_STATE="$home/github.json")
token() {
  "${demo[@]}" node -p 'require("node:crypto").randomUUID()'
}
operator=$(token)
echo '{"viewer":"reader","repositories":{"acme/widget":[]},"runs":{}}' > "$home/github.json"
"${demo[@]}" git init -q "$home/widget"
"${demo[@]}" git -C "$home/widget" remote add origin https://github.com/acme/widget.git

wait_for() {
  local limit=$((SECONDS + 60))
  until "$@"; do
    if (( SECONDS >= limit )) || ! kill -0 "$pid" 2>/dev/null; then
      cat "$home/daemon.log" >&2
      return 1
    fi
    sleep 0.2
  done
}
start_daemon() {
  : > "$home/daemon.log"
  "${demo[@]}" ACP_MCP_TOKEN="$(token)" ACP_OPERATOR_TOKEN="$operator" \
    node dist/daemon/agentcpd.js >> "$home/daemon.log" 2>&1 &
  pid=$!
  wait_for grep -q '^work socket started' "$home/daemon.log"
}

start_daemon
if ! "${demo[@]}" ACP_OPERATOR_TOKEN="$operator" agentctl project register widget "$home/widget" widget > "$home/project"; then
  cat "$home/project" >&2
  exit 1
fi
stop_daemon

# Give the project a recipient without launching a model or connecting a channel.
"${demo[@]}" node --input-type=module <<'JS'
import { ControlPlane, defaultConfig } from "./dist/app/control-plane.js";
import { Role, SessionLifecycle } from "./dist/domain/types.js";
const cp = new ControlPlane(defaultConfig());
const { sessionId } = cp.sessions.create({ provider: "claude", model: "example", effort: "high" });
const ready = cp.sessions.transition(sessionId, SessionLifecycle.READY, "README example");
if (!ready.allowed) throw new Error(ready.message);
const bound = cp.bindings.bind({ role: Role.PRIMARY_CTO, projectId: "widget", sessionId });
if (!bound.allowed) throw new Error(bound.message);
cp.close();
JS

# Print the commands alongside their output, including the quotes around the title.
show_command() {
  local word
  printf '\n$ agentctl'
  for word in "$@"; do
    [[ $word != *" "* ]] || word="\"$word\""
    printf ' %s' "$word"
  done
  printf '\n'
  "${demo[@]}" agentctl "$@"
}
start_daemon
show_command work add "Fix login loop" --project widget
show_command board
# Show the first two lines queued for the agent, exactly as the daemon wrote them.
printf '\n'
"${demo[@]}" node --input-type=module <<'JS'
import Database from "better-sqlite3";
const db = new Database(process.env.HOME + "/.agent-control-plane/state.sqlite", { readonly: true });
const row = db.prepare(`SELECT payload_json FROM outbox WHERE kind='WORK_STEP'
  AND json_extract(payload_json, '$.workStep')='w1.1'`).get();
db.close();
if (!row) throw new Error("No step queued for the example agent");
console.log(JSON.parse(row.payload_json).text.split("\n").slice(0, 2).join("\n"));
JS
show_command work "done" w1.1 one
stop_daemon

# While the daemon is down, make a ready PR with a passing check visible to the test double.
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
cat > "$home/github.json" <<JSON
{"viewer":"reader","repositories":{"acme/widget":[{
  "number":7,"author":"reader","state":"OPEN","isDraft":false,"mergeable":"MERGEABLE",
  "title":"Fix login loop","headRefName":"fix/w1-login","headRefOid":"c0ffee1",
  "body":"","createdAt":"$now","committedDate":"$now","files":["src/login.ts"],
  "checks":[{"__typename":"CheckRun","name":"test","status":"COMPLETED",
             "conclusion":"SUCCESS","startedAt":"$now","completedAt":"$now"}]
}]},"runs":{}}
JSON
start_daemon
merged() {
  "${demo[@]}" agentctl work show w1 | grep -q '^evidence pr:7$'
}
wait_for merged
show_command board
show_command work show w1
if [[ ${1:-} == --shell ]]; then
  mkdir -p "$home/widget/.agent-control-plane/flows"
  cp flows/code.yaml "$home/widget/.agent-control-plane/flows/"
  cd "$home/widget"
  printf '\nTemporary project. Type exit to stop the daemon and remove the example.\n'
  "${demo[@]}" PS1='widget$ ' /bin/bash --noprofile --norc
fi
