<h1><picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/acp-logo-dark.svg">
  <img src="assets/readme/acp-logo.svg" alt="Agent Control Plane" width="500">
</picture></h1>

[한국어](README.ko.md) · [Demo](#try-it-locally) · [First PR](#use-your-own-agent) · [Merging](#what-can-merge) · [Commands](#daily-use)

Agent Control Plane (ACP) keeps track of work after your coding agent signs off. It runs on one Mac for one developer.
Its background process (the daemon) follows GitHub pull requests (PRs) and can merge them after continuous integration (CI) passes.
You start your own agent unless you set up managed sessions. Registering a repository doesn't launch or connect an agent.

> **ACP can merge without asking.** It uses the account signed in to the daemon's GitHub command-line tool (`gh`).
> A PR that names a work item merges once CI passes. If you also assign a project agent, new PRs from that account merge
> **even without a work item number**. The [walkthrough below](#use-your-own-agent) assigns none.<br>
> **A draft never merges.** Open one to review first, or [convert an open PR](https://cli.github.com/manual/gh_pr_ready) if the repository supports drafts.<br>
> Run `gh pr ready <n> --undo` in the checkout. Replace `<n>` with the PR number.

## Try it locally

Use Git, Node.js (22.18.0 or later in 22.x, or 24+), [pnpm 10.5.0+](https://github.com/pnpm/pnpm/releases/tag/v10.5.0), Python 3 and Xcode Command Line Tools.
Use a path without spaces for the native build. Tested with pnpm 10.5.0, 10.34.5 and 11.24.0.

```bash
git clone https://github.com/MongLong0214/agent-control-plane.git
cd agent-control-plane
pnpm install --frozen-lockfile
pnpm build
bash docs/first-item.sh
```

[The script](docs/first-item.sh) runs the real daemon and client in a temporary home, then stops the daemon and removes that home.
It supplies the agent's reply and [simulates GitHub](tests/process/fake-gh-merge.ts). No live GitHub, messaging service or model is involved.

### Follow a login fix

One request becomes a **work item** (`w1`). A **flow** connects stages called **nodes**.
The first, `triage`, asks how to tackle the request. Each action or wait gets its own **step** number.
The **board** counts items by stage. Its [labels](src/flow/board.ts) are fixed in Korean, regardless of your terminal language.

```console
$ agentctl work add "Fix login loop" --project widget
w1 open at triage, open step w1.1

$ agentctl board
widget  예정 0 · 대기 0 · 진행 1 · 확인 0 · 결정 필요 0 · 완료 0 · 장부 밖 0
```

| Label | Meaning |
| --- | --- |
| 예정 | Planned |
| 대기 | Waiting for other items |
| 진행 | In progress |
| 확인 | Checking, reviewing or merging |
| 결정 필요 | Decision needed |
| 완료 | Finished or dropped |
| 장부 밖 | PRs or agent activity outside tracked work |

The script shows two lines queued for the project's assigned coding agent (the **CTO**).
It replies `one` on the agent's behalf. One PR will do, so implementation (`build`) starts.

```console
[work step w1.1] Fix login loop
project widget (widget) · flow code · node triage

$ agentctl work done w1.1 one
w1 open at build, open step w1.2
```

The script stops the daemon. PR #7 appears on `fix/w1-login` with a passing check. On restart, ACP finds `w1`
in the branch name, sees the new commit and merges it. The excerpt omits timestamps, notes and variables.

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

`evidence pr:7` means ACP read the PR back and confirmed the merge. The agent never had to report success.

## Use your own agent

Give your usual Claude Code or Codex session the task. You relay any failures. No messaging service or managed session is needed.

```mermaid
flowchart TD
  T["You triage in ACP<br/>One PR will do"] -->|You request a fix| A[Agent implements it]
  A -->|Open or update PR| G[GitHub runs CI]
  G --> D{"ACP daemon<br/>Did CI pass?"}
  D -->|No, you relay<br/>the failure| A
  D -->|Yes| M["ACP asks GitHub<br/>to merge"]
```

Start with a trusted test repository cloned at `$HOME/widget`. Use a GitHub `origin`, CI on PRs, drafts and no custom ACP settings.
For another repository, change that path and the name `widget` in the commands below.
Sign in to `gh` with merge permission. **This can merge a real PR.** We tested the commands against a simulated GitHub.

### 1. Start the daemon

Use a fresh terminal at the ACP root with no `ACP_*` variables set. Keep it open. Save the folder name printed below.
Only ACP gets a new home. This assumes your [`gh` configuration](https://cli.github.com/manual/gh_help_environment) is in `~/.config/gh`.

```bash
trial=$(mktemp -d "$HOME/acp.XXXXXX")
echo "$trial"
operator=$(uuidgen)
GH_CONFIG_DIR="$HOME/.config/gh" \
  HOME="$trial" \
  ACP_MCP_TOKEN="$(uuidgen)" \
  ACP_OPERATOR_TOKEN="$operator" \
  node dist/daemon/agentcpd.js &
acp_pid=$!
```

The daemon gets two secrets in its environment. `ACP_MCP_TOKEN` guards local Model Context Protocol connections.
`ACP_OPERATOR_TOKEN` authorizes registration. **Work commands need neither.** Any process running as you can change items.

### 2. Register the checkout and choose one PR

Wait for `work socket started`. Without managed sessions, you may also see [`DEGRADED`](docs/guide.md#if-the-item-hasnt-moved).
Use `trialctl` to run the client here. The project name and ID are both `widget`. `one` answers triage: one PR will do. Substitute a small [low-risk fix](docs/guide.md#review) for the login bug.

```bash
trialctl() {
  HOME="$trial" node \
    dist/cli/agentctl.js "$@"
}
ACP_OPERATOR_TOKEN="$operator" \
  trialctl project register \
    widget "$HOME/widget" widget
unset operator
trialctl work add "Fix login loop" \
  --project widget
trialctl work done w1.1 one
```

### 3. Give the work to your session

In `widget`, give the agent the same request. Keep the item number in the branch name.

> Fix the login loop on a new branch `fix/w1-login`. Add a regression test, run it and push the fix.
> Open a **draft** PR using my `gh` account. Tell me its number and stop. Leave merging to ACP.

Check the diff. When you're ready for ACP to merge, return to the ACP terminal. Replace `7` with your PR number.

```bash
(cd "$HOME/widget" && gh pr ready 7)
trialctl work show w1
```

ACP polls every five minutes. Repeat `trialctl work show w1` to check progress. For PR #7, look for `done` and `evidence pr:7`.
If CI fails, tell the agent which check failed and ask for a new commit on the same branch. [Troubleshooting](docs/guide.md#if-the-item-hasnt-moved)

### 4. Stop and clean up

```bash
kill -TERM "$acp_pid"
wait "$acp_pid"
```

After reboot the daemon stays off. The printed folder keeps your SQLite history and cached settings under `.agent-control-plane/`.
[Restart with that history](docs/guide.md#restart) or move just the printed folder to the Trash after stopping.
Deleting it leaves the checkout and the GitHub PR intact.

## What can merge

- Even without a CTO, ACP [links](src/flow/pr-reader.ts) a PR from its `gh` account to an open item in the same repository.
  Put the item number in the branch name or on a line by itself in the PR body.
- With an active CTO assignment or a `cto` setting in `.agent-control-plane/work.yaml`, ACP can create an item for an untracked PR.
  It looks for non-draft PRs that account opened in the primary repository since ACP's first scan.
  That `cto` setting alone is enough, even if no agent is running. Without either, untracked PRs are left alone.
- `agentctl work add "Title" --project widget --set pr=7` follows PR 7 [whoever opened it](src/flow/board-canvas.ts). By default it merges once CI passes.
- ACP [rechecks CI](src/flow/effects/merge.ts) and requests the exact commit it checked. Skipped and neutral checks count as passing.
  No checks means wait unless `work.yaml` sets `ci: none`. A changed commit goes back to CI.
- Setting `--set risk=high` at triage or changing a [high-risk path](src/flow/project-settings.ts) triggers [review](docs/guide.md#review).
  Reviews can run code from the PR on your Mac. Local processes can skip steps. Keep GitHub branch protections.

## Daily use

Run `bash docs/first-item.sh --shell` for a disposable terminal with `agentctl`. Use `exit` to discard it.

- `agentctl work brief` lists decisions and stalled items. `agentctl board widget` shows the whole project.
- `agentctl work show w1 --full` includes variable values. [Try a second item](docs/guide.md#another-item) in the same shell.

### Optional agent sessions and messages

As **owner** you set goals. A coordinating agent (the **CEO**) can help unblock the CTO.
[**Buzz**](src/buzz/) carries signed messages. A managed Claude Code CTO needs its Buzz channel to claim the role.
The **Hermes** agent platform can supply the CEO and send [Telegram alerts](src/flow/owner-notices.ts).
Both need [extra setup](docs/guide.md#managed-sessions). Without Hermes, ACP retries failed alerts.

- After an hour of silence by default, ACP [asks for an update](src/flow/stall.ts). It can wait longer during an active turn.
- When the CTO changes, ACP queues open tasks for the new one. It can [pass on notes and job status](src/cto/) during this handover.
- The optional build queue ([`heavy`](deploy/heavy)) considers load, memory pressure and project limits. `agentctl load` lists jobs.

## Change the flow

Flows are YAML files. The last three lines of `build` in [the default flow](flows/code.yaml) set the next step and the attempt limit.

```yaml
    next: { ok: ci, rethink: plan }
    max: 3
    over: plan
```

After three attempts at `build`, the next goes to planning (`plan`). After two visits to `plan`, the next goes to the CEO.
Conflicts go to a branch update step (`sync`). [Edit a flow, choose node types and check the YAML](docs/guide.md#flows).

## Development

The [client](src/cli/) talks to the [daemon](src/daemon/). The [engine](src/flow/) saves each step and its pending actions in [SQLite](src/db/schema.sql).
Run `pnpm test` after building. [Compare flows and agent instructions](docs/guide.md#exams) on past bugs.
For automatic startup, see [launchd installation and rollback](docs/guide.md#installation-and-rollback).

[Contributing](docs/CONTRIBUTING.md) · [Security](docs/SECURITY.md) · [Flow design in Korean](docs/prd/FLOW_ENGINE_PRD.md)
