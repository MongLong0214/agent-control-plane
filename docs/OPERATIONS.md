# Local development and operations

The design is the [flow engine PRD](prd/FLOW_ENGINE_PRD.md); the launchd deployment is in
[deploy/README.md](../deploy/README.md).

## Build and verify

Install the Node version declared by [package metadata](../package.json), then run:

```bash
pnpm install
pnpm rebuild better-sqlite3
pnpm build
pnpm test
```

## Inspect without a change

```bash
node dist/cli/agentctl.js help
node dist/cli/agentctl.js daemon status
node dist/cli/agentctl.js board
```

`daemon status` asks the daemon over the operator socket, which needs `ACP_OPERATOR_TOKEN`, and
falls back to the lock file when the daemon does not answer or no token was given: then it reports the
lock and a `reasonCode`, never `mode`. A lock read does not check that its pid is alive.
`~/.agent-control-plane/health.json` is readable without the token. `work`, `board`, `load` and `disk`
reach the daemon over `agentcpd.work.sock` and need no token.

For the installed daemon, read the operator token from the launcher's Keychain item for each call,
and write no copy of it:

```bash
(token="$(security find-generic-password -s com.agentcontrolplane.agentcpd -a ACP_OPERATOR_TOKEN -w)" &&
  [ -n "$token" ] && ACP_OPERATOR_TOKEN="$token" exec node dist/cli/agentctl.js daemon status)
```

`ACP_OPERATOR_TOKEN_FILE=<path>` is for a credential you manage yourself, such as a foreground
daemon's: `agentctl` reads it only when `ACP_OPERATOR_TOKEN` is absent, and refuses anything but a
non-empty regular 0600 file you own. CTO launch shells unset both variables.

### Reading the doctor's findings

`agentctl doctor` asks the running daemon. The daemon also writes each pass to the audit log:

```bash
sqlite3 ~/.agent-control-plane/state.sqlite \
  "select at, evidence_json from audit_events where kind='DOCTOR_REPORT' order by at desc limit 1;"
```

That is the report with its `status` and each finding's `severity` and `blocking`. Copy
`state.sqlite-wal` alongside the database if you move it anywhere.

## Foreground daemon experiment

`agentcpd` refuses to start without an MCP token and a distinct operator token:

```bash
export ACP_MCP_TOKEN="$(openssl rand -hex 32)"
export ACP_OPERATOR_TOKEN="$(openssl rand -hex 32)"
node dist/daemon/agentcpd.js
```

The default state root is `~/.agent-control-plane`. Treat it as sensitive local state; do not place
it in a project checkout or commit it.

## Deployment prerequisites

`deploy/com.agentcontrolplane.agentcpd.plist.template` is a template: `deploy/install-launchd.sh`
renders it per host. Do not copy it into `~/Library/LaunchAgents` directly. Check a host's actual
state with `deploy/install-launchd.sh status` before assuming a first install; a newer `main` is
deployed, and an earlier generation put back, with `deploy/install-launchd.sh upgrade --app-root <generation>`.

The daemon does not make up its owner identity, its MCP token, or its Buzz credentials and actor
ingress configuration. An absent one is a condition to fix, never a placeholder.

## Creating a new project

`agentctl project create <file>` makes the repository a project file describes on GitHub, once;
`agentctl cto create <file>` then makes its CTO: checkout, Buzz identity and room, and a conversation
with its channel. Both need no token. The `project` flow
([`flows/project.yaml`](../flows/project.yaml)) carries a project from the owner's words to that point.

The adopted CEO tool server emits one `notifications/tools/list_changed` per connection after the
client's `notifications/initialized`; `agentctl attach adopted-ceo` forwards it to Hermes unchanged.
After a deploy, Hermes's own refresh is seen in its `agent.log` ("tools changed dynamically") and the
CEO's next-turn tool list.
