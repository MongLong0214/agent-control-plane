<div align="center">

English · [한국어](README.ko.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/acp-logo-dark.svg">
  <img src="./assets/readme/acp-logo.svg" width="560" alt="Agent Control Plane">
</picture>

**A local engine that carries the work the owner hands over until it is done, without the owner asking again.**

</div>

## What it is

Agent Control Plane (ACP) is a local daemon, `agentcpd`, and a CLI, `agentctl`, for one owner on one Mac. A CEO session (Hermes) and one CTO session per project (Claude Code) talk to each other and to the daemon through Buzz rooms and MCP sockets. ACP does not write code and does not run agents: the CTO and its CLIs do that. ACP keeps the ledger of the work, shows each step to the role that holds it, watches GitHub, merges what CI passed, and tells the right person when something stops.

The design is [`docs/prd/FLOW_ENGINE_PRD.md`](docs/prd/FLOW_ENGINE_PRD.md). The daemon is one supervised Node process with one local SQLite database ([ADR-0001](docs/adr/ADR-0001-runtime-and-persistence.md)).

## How it works

| Name | Meaning |
|---|---|
| **item** | One piece of work, `w12`, numbered until it ends |
| **flow** | A YAML graph for one kind of work ([ADR-0011](docs/adr/ADR-0011-flows-are-data.md)) |
| **node** | One stage of a flow; an item is at one node at a time |
| **step** | One pass of an item through a node, `w12.3` |
| **holder** | The role (`cto`, `ceo`, the owner) that finishes the step, never a session |

- **Flows are data.** The defaults are in [`flows/`](flows/); a project overrides them in its own `.agent-control-plane/flows/`, read from its default branch on GitHub. Node kinds: `task`, `split`, `wait`, `switch`, `review`, `run`, `merge`, `ask`, `end`. `agentctl flow check <file>` checks one.
- **Steps go to the holder** ([ADR-0012](docs/adr/ADR-0012-events-go-to-the-holder.md)). Each open step is shown once to the session that holds its role, through that session's Buzz channel; a new session is shown it again as a new message. Delivered and done are different facts: a step ends when its result is written (`agentctl work done`) or the engine sees it on GitHub.
- **Green means merge** ([ADR-0013](docs/adr/ADR-0013-review-converges-and-green-means-merge.md)). The engine reads the pull request's checks, merges the commit CI passed, and sends a failure back to the CTO with its log. A high-risk change gets a one-shot review by another company's model; a finding counts only with a failing reproduction.
- **Quiet steps are asked about.** A step with no news is asked about once, then the CEO is told, then the owner. `agentctl work wait` sets when to look again.
- **The owner hears only what matters**: an `ask` node, a finished or dropped item, a stall nobody answered. Notices go out through `hermes send` and wake no model.
- **Everything survives a kill.** Each transition is one SQLite transaction; effects are recorded before they run and found out after a restart.
- **Around the work**: the board drawn from the ledger (`agentctl board`), the load queue for heavy jobs (`agentctl load`), disk clean-up of finished worktrees (`agentctl disk`), and a CTO switch that keeps the old conversation's jobs running and hands everything to the new one (`agentctl cto`).
- **Harness changes pass an exam** ([ADR-0014](docs/adr/ADR-0014-harness-changes-must-pass-an-exam.md)): a change to a flow, brief or model is compared on recorded cases before it is used.

## Requirements

- macOS (launchd). CI runs the suite on Linux; `tests/macos` holds what needs launchd or the native addon.
- Node `^22.18.0 || >=24` (`engines` in [`package.json`](package.json)). CI uses `22.23.2`.
- [pnpm](https://pnpm.io/). Installing also builds this project's native addon through `postinstall` ([ADR-0010](docs/adr/ADR-0010-native-addon-build-and-load-convention.md)), so a C/C++ toolchain is needed.
- `gh`, `buzz`, `hermes` and `claude` on the host.

## Install and build

```bash
pnpm install
pnpm rebuild better-sqlite3
pnpm build
```

`pnpm rebuild better-sqlite3` is a separate step because pnpm's build-approval gate applies to that dependency. The build writes `dist/`. The package exposes three bins: `agentctl`, `agentcpd` and `agentcpd-state`.

## Quick start

```bash
export ACP_MCP_TOKEN="$(openssl rand -hex 32)"
export ACP_OPERATOR_TOKEN="$(openssl rand -hex 32)"
node dist/daemon/agentcpd.js
```

`agentcpd` refuses to start if either token is missing or they are equal. In another shell:

| Command | Purpose |
|---|---|
| `agentctl work add\|list\|show\|done\|wait\|move\|problem ...` | Items and steps; `agentctl work help` |
| `agentctl board [<project>]` | The board drawn from the ledger |
| `agentctl project create <file>` / `cto create <file>` | A new project's repository, then its CTO |
| `agentctl cto list\|add\|relaunch\|retire\|finish\|recall ...` | CTO lifecycle and transcript search |
| `agentctl load ...` / `agentctl disk [clean]` | Heavy-job queue and disk clean-up |
| `agentctl doctor` / `agentctl daemon status` | Health |

`agentctl help` prints the full list. The `work`, `board`, `load` and `disk` commands reach the daemon over `agentcpd.work.sock` with no token; the rest use `ACP_OPERATOR_TOKEN`.

## Configuration and state

The state root is `~/.agent-control-plane` (`ACP_STATE_DIR` overrides it for `agentctl`). It holds `state.sqlite`, `settings.json`, `health.json`, the sockets and the work-run logs. It is owner-only and must never live inside a project checkout. `settings.json` sets the engine's quiet and cap minutes, the `hermes` program and the GitHub webhook ([`deploy/README.md`](deploy/README.md#the-flow-engine-on-this-machine)).

## Operations

Run it as a per-user launchd job:

```bash
pnpm build
security add-generic-password -U -s com.agentcontrolplane.agentcpd -a ACP_MCP_TOKEN -w
security add-generic-password -U -s com.agentcontrolplane.agentcpd -a ACP_OPERATOR_TOKEN -w
deploy/install-launchd.sh install --app-root "$(pwd)" --node "$(command -v node)"
deploy/install-launchd.sh status        # also: start, stop, restart, upgrade, rollback, uninstall
```

Upgrade backs the database up before any schema migration; rollback restores one sealed pair (database backup, runtime and launchd generation) as a unit. Every flag is in [`deploy/README.md`](deploy/README.md), and the owner-only steps are in [owner actions](docs/ops/owner-actions.md).

## Development

```bash
pnpm gates           # typecheck, lint, build and test — what CI runs
```

| Script | Purpose |
|---|---|
| `pnpm test` | The suite except `tests/macos` |
| `pnpm test:macos` | `tests/macos`: launchd and the native addon, by hand on a Mac |
| `pnpm typecheck` / `pnpm lint` | `tsc --noEmit` / `eslint .` |

CI is [`.github/workflows/ci.yml`](.github/workflows/ci.yml): one job runs typecheck, lint and build, two Linux shards run the suite, and a final `verify` job requires all of them. Read [CONTRIBUTING](docs/CONTRIBUTING.md) before a change.

## Project layout

| Path | Contents |
|---|---|
| `src/flow` | The engine: ledger, flows, steps, delivery, GitHub reader, review, merge, board |
| `src/project`, `src/cto` | New projects and CTOs, the CTO switch and recall |
| `src/buzz`, `src/outbox`, `src/ingress` | Buzz channel and relay, durable delivery, owner ingress |
| `src/session`, `src/registry` | Role bindings, sessions, projects, canonical CTO claims |
| `src/daemon`, `src/app`, `src/cli`, `src/mcp` | `agentcpd`, composition, `agentctl`, the CEO and CTO MCP servers |
| `src/load`, `src/disk`, `src/exam` | Load queue, disk clean-up, harness exam |
| `src/db`, `src/doctor`, `src/deploy`, `src/core` | SQLite schema and migrations, health, rollback pairs, shared primitives |
| `flows/`, `deploy/`, `native/`, `scripts/`, `tests/` | Default flows, launchd installer, native addon, repository scripts, tests |

## Documentation

[Flow engine PRD](docs/prd/FLOW_ENGINE_PRD.md) · [Operations](docs/OPERATIONS.md) · [launchd deployment](deploy/README.md) · [Owner actions](docs/ops/owner-actions.md) · [Security](docs/SECURITY.md) · [ADRs](docs/adr/) · [Changelog](CHANGELOG.md)

## License

This repository has no published license grant. Public visibility is not permission to reuse, redistribute or deploy it; ask the [repository owner](https://github.com/MongLong0214) for terms.
