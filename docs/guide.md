# Working with ACP

[README](../README.md) · [한국어](guide.ko.md)

## Restart

The [first PR walkthrough](../README.md#use-your-own-agent) runs one daemon for the life of a terminal job.
The printed folder is its home. For example, the database is `$trial/.agent-control-plane/state.sqlite`.
It contains request text, project paths, step results and pending actions. Protect the whole folder, including cached repository settings.

To pick up where you stopped, open a fresh terminal at the built ACP checkout.

1. Set `trial` to the folder you saved. Skip the lines that make and print a new folder.
2. In [step 1](../README.md#1-start-the-daemon), start at `operator=$(uuidgen)`. This gives the new daemon fresh tokens and records its new process ID.
3. Wait for `work socket started`. Copy only the `trialctl` function from [step 2](../README.md#2-register-the-checkout-and-choose-one-pr), then run `unset operator`.
4. Run `trialctl work show w1`. The registration and item are still there. The daemon reads GitHub on startup and resumes tracking open work.

Only use the stop commands in the terminal that started the current daemon.
Without the walkthrough's temporary `HOME` setting, the default state directory is `~/.agent-control-plane/`.
Leave any existing installation and its data alone.

### Local access

Keep the two tokens out of the agent's prompt. If `ACP_OPERATOR_TOKEN` is unset, the [client](../src/cli/operator-token.ts)
can read it from a private file named by `ACP_OPERATOR_TOKEN_FILE`. Work commands use a [separate socket](../src/daemon/agentcpd.ts)
with owner-only permissions (`0600`). A process running as you can answer a step without holding the CTO role.

If the CTO receives a [reminder about an untracked PR](../src/flow/board-canvas.ts), the suggested command adds it at CI.
For a PR that needs your review, convert it to a draft **before** following that suggestion.

### If the item hasn't moved

- **`waiting cto`** indicates who would normally act. In the walkthrough you pass the request to the agent yourself.
  Unassigned roles can make `doctorStatus` read `DEGRADED`. A missing Buzz room prevents publication to chat.
  You can still use `trialctl board widget` locally.
- **`pr -`** means no PR is linked. Check the registered GitHub repository, the account that opened the PR and the item number in the branch name or on its own line in the body.
  ACP reads GitHub at startup, on entering a GitHub wait and every five minutes. A configured [webhook](../src/flow/webhook.ts) can prompt another read.
- **Still at `build`**? A linked draft can stay here until it's ready. Make the commit after the step begins.
  If you edit the request, its new step needs an explicit answer. Use the current step number. A late reply to `w1.1` cannot finish `w1.2`.
- **Back at `build`**? Look for the failing check in `trialctl work show w1 --full`. Give your agent the log if available.
  A conflict goes to `sync` instead. Ask the agent to bring the branch up to date and push a new commit.
- **Still at `ci`**? Pending or cancelled checks can keep the item waiting. An empty set of checks waits too, unless
  the repository explicitly declares `ci: none` in `.agent-control-plane/work.yaml`. [How ACP evaluates checks](../src/flow/ci-verdict.ts)

## Another item

Run `bash docs/first-item.sh --shell` at the ACP root. In that disposable shell, the [`chore` flow](../flows/chore.yaml)
asks for a written answer. Try both sides of the conversation.

```bash
agentctl work add "Why the loop?" \
  --project widget --flow chore
agentctl work list --waiting cto
agentctl work done w2.1 done \
  --set answer="/login loops back"
agentctl work show w2
```

The answer is enough to close `w2`. Use `agentctl board widget --json` to read the board as data.
See `agentctl work --help` for prerequisites (`plan`), a time to check back (`wait`), a blocker (`problem`) or a change of direction (`move`).
Stay in this shell to check a flow, or type `exit` to erase the example.

## Flows

Start with [`code.yaml`](../flows/code.yaml) for a change or [`chore.yaml`](../flows/chore.yaml) for a question.
[`decide`](../flows/decide.yaml) asks the coordinating agent for a decision.
[`project`](../flows/project.yaml) can create a real GitHub repository and provision a project agent.

1. Copy the flow to `.agent-control-plane/flows/` in the target repository. To override `code`, keep `code.yaml` and `flow: code`.
   To make a new flow, use matching names such as `inspect.yaml` and `flow: inspect`. Select it with `--flow inspect` when adding work.
2. Edit the nodes and their `next` destinations. `in` lists required inputs, `maybe` optional inputs and `sets` the values a task can report.
   Each task has instructions called a [brief](../flows/briefs/build.md). Put replacements in `briefs/` next to the YAML.
3. Check the file before you use it. The example shell already has a copy. Run `agentctl flow check .agent-control-plane/flows/code.yaml` there.

For a GitHub repository ACP reads a [cached copy of its default branch](../src/flow/repo-config.ts).
It can use the bundled flow until the first copy arrives. Editing a feature branch won't change the active flow.
For other repositories it reads the checkout. [Changes](../src/flow/flow-source.ts) can affect the next step of an open item.

### Node types

| YAML `kind` | What happens |
| --- | --- |
| `task` | A project agent (`cto`) or coordinator (`ceo`) receives a brief. |
| `ask` | The owner gets a question and can approve or request changes. |
| `run` | ACP runs a command. Make it safe to repeat after a restart. |
| `split` | Child items start. The parent waits for their outcomes. |
| `switch` | A value selects the next node immediately. |
| `wait` | ACP checks GitHub for CI results or a merge. |
| `review` | A reviewer looks for defects in the PR. |
| `merge` | ACP asks GitHub to merge the checked commit and reads the PR again. |
| `end` | Close with evidence of a merge, completed children or a nonempty answer. |

The [validator](../src/flow/flow-file.ts) requires a way to reach `end` or the built-in `ceo` decision node.
`ceo` is a `task` node that every flow includes. A cycle needs a pause for a decision or a visit limit.
When an automatic transition would exceed `max`, ACP resets that node's counter and follows `over`.

## Review

In [the default flow](../flows/code.yaml), flag a high-risk request at triage with `--set risk=high`.
ACP also checks changed paths. The `high` list in `.agent-control-plane/work.yaml` replaces the
[defaults](../src/flow/project-settings.ts) for migrations, `schema.sql` and deployment files.

A model review needs a working Codex or Claude Code CLI. If ACP knows which one wrote the change, it tries the other first.
It can fall back if the first can't start or has no quota. A daemon with a separate home may lack your usual model configuration.

- The [reviewer](../src/flow/review/run.ts) can propose a command to demonstrate a bug. Only a failure reproduced on the PR sends the item back to implementation.
- ACP reruns earlier failing checks first. A patch that already passed can keep that result.
- Each item gets up to two model verdicts. From then on, ACP runs only the checks that previously failed.
  If an attempt ends without a verdict, ACP tries again.

**Use trusted code.** ACP reads the review brief and `setup` from the PR. Setup commands run on the Mac, and a command
to reproduce a bug can run without a sandbox. A local process can move the item past review. ACP also recognizes a merge made elsewhere.

## Managed sessions

[Registering a repository](../README.md#use-your-own-agent) is enough to track the PR you name.
To deliver tasks automatically, ACP needs a session assigned to the CTO role and a working message channel.

- The Claude Code launcher uses tmux and can bypass permission prompts. Its [Buzz channel](../src/cli/buzz-channel.ts) needs an identity and a room.
  The [Hermes Gateway](../src/daemon/agentcpd.ts) can serve as the coordinator. These integrations require configuration outside this checkout.
- If ACP reports [`IN_BAND_MESSAGES_UNSEEN`](../src/doctor/doctor.ts), a step or notice has waited at least ten minutes without a delivery attempt.
  Check the CTO's Buzz channel. The message is still queued.
- ACP queues open work for the new CTO when the role changes. [Handover notes](../src/cto/handover-facts.ts) can include
  local changes, open steps and jobs still running in the old process. Session timers don't move to the new session.
- The [`cto finish` command](../src/cli/cto-command.ts) previews what it would stop. Using `--apply` without `--job` can end
  **all previous sessions still finishing for that project**, including their remaining jobs. To stop just one job, ACP must be able to identify the shell writing its output.
- [Job scheduling](../src/load/) applies to commands submitted through [`heavy`](../deploy/heavy). Ordinary shell commands bypass the queue.

## Installation and rollback

The [launchd installer](../deploy/install-launchd.sh) sets up a per-user service on macOS.
It reads the two daemon tokens from Keychain service `com.agentcontrolplane.agentcpd` by default.
Its `uninstall` action removes the launchd files and leaves the database and backups.

Before you [approve a database upgrade](../src/db/database.ts), back up your database and the matching ACP installation.
The [migration to schema 64](../src/db/migrations.ts) drops obsolete tables and their contents. The walkthrough starts with an empty database.

**Restore the database and the version of ACP that ran it together.** The installer needs the saved pair's ID,
the checksum kept separately and the expected database schema, service generation and Node.js version.
It [checks the pair](../src/deploy/rollback-pair.ts) before stopping the service.
The walkthrough doesn't install launchd or perform a rollback.

## Exams

ACP calls the flows and their instructions the **harness**. To see whether a change helps, the [exam](../src/exam/run.ts)
can give a model the same past bugs with each version and compare the results.

First check that a [case](../exam/cases/agent-control-plane-1611/case.yaml) can tell a fix from the original bug.
From a built, full clone with this repository as `origin`, run the following in a separate test home.

```bash
node dist/cli/agentctl.js \
  exam check agent-control-plane-1611
```

This [check](../src/exam/check.ts) calls no model. The grading test must fail before the fix and pass with the known fix.
