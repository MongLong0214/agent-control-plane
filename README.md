<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/acp-logo-dark.svg">
    <img src="assets/readme/acp-logo.svg" alt="Agent Control Plane" width="500">
  </picture>
</h1>

[한국어](README.ko.md) · [First item](#try-it-on-your-mac) · [Commands](#day-to-day) · [Flows](#change-the-flow) · [Safety](#before-connecting-github)

Agent Control Plane (ACP) is a local daemon that tracks work across coding agent sessions and can
merge GitHub pull requests (PRs) once their checks pass.

After an agent signs off, you still have to watch continuous integration (CI) and explain failures to the next agent.
ACP keeps the request on a board, routes failures to the current agent and records which PR closed the request.

**For one person on one Mac.** Use trusted repositories and agents. The default flow can merge without
another prompt, using the account signed in to the GitHub command-line tool (`gh`).

## Try it on your Mac

You'll need Git, Node.js (22.x starting at 22.18.0, or 24+), pnpm 10, macOS `sqlite3`, Python 3 and Xcode Command Line Tools.
Run from the repository root. Use a path without spaces to avoid a build failure in the native `peercred` module.

```bash
pnpm install --frozen-lockfile
pnpm build
bash docs/first-item.sh
```

[The example](docs/first-item.sh) runs the built daemon (`agentcpd`) and client (`agentctl`) under a temporary home.
It registers an empty checkout as `acme/widget`, supplies the agent's reply and uses [a fake `gh`](tests/process/fake-gh-merge.ts).
No GitHub account, model or chat service is needed. The script stops its daemon and removes the temporary home on exit.

### Follow one fix

The login fix is one work **item**, `w1`. Its **steps** are numbered `w1.1`, `w1.2` and so on.
The board is in Korean. Here `진행 1` means one item in progress.

```console
$ agentctl work add "Fix login loop" --project widget
w1 open at triage, open step w1.1

$ agentctl board
widget  예정 0 · 대기 0 · 진행 1 · 확인 0 · 결정 필요 0 · 완료 0 · 장부 밖 0
```

The project's coding agent is called its **CTO**. The script prints the first two lines of the message
the daemon queued for that role. No live agent receives it.

```text
[work step w1.1] Fix login loop
project widget (widget) · flow code · node triage
```

The CTO decides that one PR will do. This closes the triage step and opens the build step.

```console
$ agentctl work done w1.1 one
w1 open at build, open step w1.2
```

The script stops `agentcpd`. While it's down, the simulated PR `#7` appears on `fix/w1-login` with a passing check.
On restart, the daemon's workflow engine finds `w1` in the branch name, checks the PR, merges it and reads it back.
`완료 1` means one finished item. Times, notes and variables are omitted here.

```console
$ agentctl board
widget  예정 0 · 대기 0 · 진행 0 · 확인 0 · 결정 필요 0 · 완료 1 · 장부 밖 0

$ agentctl work show w1
w1 Fix login loop
project widget · flow code · done at end · waiting - · pr 7 · due -
evidence pr:7

step  node    outcome
w1.1  triage  one
w1.2  build   ok
w1.3  ci      pass
w1.4  merge   merged
```

The commit finished `build` without a second reply. The confirmed merge closed the item with `evidence pr:7`.

## Day to day

Run `bash docs/first-item.sh --shell` to repeat the example and stay in its temporary checkout.
Try a second request. The `chore` flow accepts a written answer as evidence.

```bash
agentctl work add "Why the loop?" \
  --project widget --flow chore
agentctl work list --waiting cto
agentctl work done w2.1 done \
  --set answer="/login loops back"
agentctl work show w2
```

| Look up | Run in the example shell |
| --- | --- |
| Decisions and stalled work | `agentctl work brief` |
| One project's board | `agentctl board widget` |
| The same board as data | `agentctl board widget --json` |
| Step history and full variable values | `agentctl work show w1 --full` |
| Running and queued jobs | `agentctl load` |

`agentctl work --help` covers dependencies (`plan`), when to check back (`wait`), blockers (`problem`) and changing course (`move`).
Reply to the current step. A late answer for `w1.1` can't close `w1.2`. Type `exit` when you're ready to discard the example.

## What survives a session

As **owner**, you set goals and answer questions. The **CEO** is the agent that coordinates projects and
decides what to do when a CTO gets stuck. The engine saves each step change and its pending actions together in SQLite.

- **When the CTO changes**, the engine queues that role's open tasks for the new agent.
  A [handover](src/cto/) can include notes, a list of local changes and the status of jobs still running
  in their original processes. Session timers don't transfer.
- **After an hour of silence** by default, the engine asks what's done, when to check back or what's blocking progress.
  It can wait longer during an active turn. Missing agents and unanswered requests appear in the brief and can alert the CEO or owner.
- **For heavy jobs**, [the `heavy` wrapper](deploy/heavy) asks the daemon when to start. The [scheduler](src/load/)
  considers processor load, memory pressure and project limits. Ordinary shell commands bypass this queue.

## Change the flow

A **flow** is a graph of stages (nodes) written in YAML. This node from [code](flows/code.yaml)
gives the CTO a [brief](flows/briefs/build.md). `in` names required inputs and `maybe` lists optional ones.

```yaml
  build:
    kind: task
    to: cto
    brief: briefs/build.md
    in: [request]
    maybe: [paths, findings, ci_log, tried]
    sets: [pr]
    next: { ok: ci, rethink: plan }
    max: 3
    over: plan
```

When CI fails, the item returns to `build` with a log if available. Conflicts go to `sync`.
After three visits to `build`, the next automatic attempt goes to `plan`. After two visits to `plan`,
the next goes to `ceo` for a decision. Each diversion resets that node's counter.

- `task` assigns work. `ask` asks the owner. `run` starts a command that must be safe to repeat after a restart.
- `split` creates child items. `switch` branches on a value. `wait` reads GitHub state.
- `review` checks a change. `merge` tries to land it. `end` requires a merged PR, completed children or a nonempty answer.

Other starting points are [chore](flows/chore.yaml) for a single task, [decide](flows/decide.yaml)
for a CEO decision and [project](flows/project.yaml) to create a real GitHub repository and set up its CTO.

To change `code`, copy the YAML to `.agent-control-plane/flows/code.yaml` in your repository.
Edit the nodes and put custom briefs under `briefs/` next to the file. Keep `flow: code` or give a new flow
a matching filename and name, such as `inspect.yaml` and `flow: inspect`, then select it with `--flow inspect`.

Try `agentctl flow check .agent-control-plane/flows/code.yaml` in the example shell. ACP reads local flows from the checkout
and GitHub flows from the default branch. Until the first sync it can use the bundled defaults. Open items can pick up changes at the next step.

## Before connecting GitHub

**The engine uses the daemon's `gh` account and its merge permissions.** It reads GitHub on startup,
when entering a GitHub wait and every five minutes. A webhook can trigger another read.

- To link that account's PR to an open item in the same repository, put the item number in the branch name
  (`fix/w1-login`) or alone on a line in the body (`w1`). A new commit on a non-draft PR can finish `build`.
  An edited request needs an explicit reply.
- With an active CTO assignment or a `cto` setting, the project's primary repository can also pick up
  non-draft PRs opened by that account since the first scan, **even without an item number**, and merge them.
  Passing `--set pr=7` when finishing `build` skips the author match. ACP keeps watching linked PRs even without a CTO.
- The engine rechecks CI and requests a merge of that exact commit. A changed head goes back to CI.
  Skipped and neutral checks pass. With no checks, ACP waits unless `.agent-control-plane/work.yaml` sets `ci: none`.
- In `code`, `--set risk=high` at triage or a matching path triggers high-risk review. The `high` list in `work.yaml`
  replaces [the defaults](src/flow/project-settings.ts) for migrations, `schema.sql` and `deploy/`.
- Review needs Codex or Claude Code. If one wrote the change, ACP tries the other first and can fall back.
  Only a failure reproduced on the PR sends it back to `build`. The engine reuses a pass for an unchanged patch.
  After two recorded model reviews per item, it only retries earlier failures. A review with no verdict is retried.

**Trust the PR itself.** [Review](src/flow/review/run.ts) reads any custom `setup` and review brief from the PR.
Setup and commands that reproduce failures can run directly on your Mac. A local process can move an item
past review. ACP also recognizes merges made elsewhere. Keep branch protections on GitHub.

## Run beyond the example

You can use the board, answer steps by hand and track PRs without Buzz or Hermes.
[**Buzz**](src/buzz/) carries signed messages. The Claude Code CTO needs its Buzz channel to claim the role.
**Hermes** is an agent platform. Its Gateway can serve as CEO and its command-line tool sends
[owner notifications](src/flow/owner-notices.ts) via Telegram. The engine retries failed sends.
This setup needs identities, rooms and bridge files outside this repository. The CTO launcher uses tmux and can bypass Claude Code permission prompts.

1. Set distinct `ACP_MCP_TOKEN` (Model Context Protocol) and `ACP_OPERATOR_TOKEN` secrets in the daemon's
   environment, plus `USER` or `ACP_OPERATOR_ACTOR`. Start `node dist/daemon/agentcpd.js`.
2. In a second terminal at the repository root, use `node dist/cli/agentctl.js` for `agentctl`.
   With the same home, `node dist/cli/agentctl.js project register widget "$HOME/widget" widget`
   registers an existing checkout with `widget` as both name and ID. It starts no agent. Registration needs
   `ACP_OPERATOR_TOKEN` or, if unset, a private file named by `ACP_OPERATOR_TOKEN_FILE`.
3. Stop a foreground daemon with Ctrl+C. Protect the database, logs and backups under `~/.agent-control-plane/`.
   The work socket is owner-only (`0600`). Work commands check neither token nor role. Any process running as you can change your items.

The optional [launchd installer](deploy/install-launchd.sh) uses Keychain service `com.agentcontrolplane.agentcpd`
by default for both tokens and can install `~/.local/bin/agentctl`. Its `uninstall` action leaves data and backups.
Rollback requires the ID of a sealed database and runtime pair, a separately saved digest and the expected schema,
service generation and Node version.

## Development

[Client](src/cli/) requests reach [the daemon](src/daemon/). [The engine](src/flow/) advances
items in [SQLite](src/db/schema.sql). Run the tests and check one [exam case](exam/cases/agent-control-plane-1611/case.yaml)
from a full clone with this repository as `origin`.

```bash
pnpm test
node dist/cli/agentctl.js \
  exam check agent-control-plane-1611
```

The case check calls no model. Its grader must fail at the starting revision and pass on the known fix.
The [exam](src/exam/) can use models to compare two versions of the harness (flows and briefs) on held-out cases.

This walkthrough didn't exercise live GitHub, launchd, Buzz, Hermes or model calls.
See [contributing](docs/CONTRIBUTING.md), [security](docs/SECURITY.md) and the [flow design in Korean](docs/prd/FLOW_ENGINE_PRD.md).
