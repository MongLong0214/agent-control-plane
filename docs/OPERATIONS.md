# Local development and operations

This guide explains the repository's current local interfaces. It is not a statement that
the system is ready for unattended deployment; see [current status](STATUS.md) first.

## Build and verify

Install the Node version declared by [package metadata](../package.json), then run:

```bash
pnpm install
pnpm rebuild better-sqlite3
pnpm build
pnpm test
```

## Feature verification map

Where a feature's acceptance is actually executed and what shows it. This maps existing tests and
contract fields; it adds no schema, gate or recipe, and it grants nothing: the authority stays with the
approved `TaskContract.acceptance` (read by the reviewer verbatim), the pinned manifest's
`verificationCommands` and the official verification output (read by the reviewer under "Untrusted
execution evidence"). In an ordinary candidate review, `PLAN.verificationIntent` and a task's `spec` are
not read, so a claim that matters has to be an assertion the official command prints. Bootstrap-plan
review (with the task's `spec.completionCriteria`) and contract-change review do receive the PLAN's
verification intent, as what the author says it intends, never as execution evidence.

The pattern a project's command follows, shown end to end in
[`i1422-feature-verification-pilot.test.ts`](../tests/unit/i1422-feature-verification-pilot.test.ts):
exercise the feature through its usage path, **read the state back through a separate read** (not the
call's own answer, an HTTP 200 or exit 0), print each assertion with its expected and actual values,
and name where it stopped. A candidate whose `save` answers `ok` and persists nothing passes the
call-answer check and fails the read-back, with `expected ["hello"], actual []`; the owner is handed that
output and no reviewer is invoked. The fixed candidate's output, bound to its own snapshot and contract
digests, and the command's source reach the reviewer, and the producer's claim and the earlier failure do
not. Provenance there is local sandbox execution (`source: "local"`) with a scripted reviewer.

| Feature | Acceptance to observe | Executed by (existing) | What fails it / what shows it | Limits, owner |
|---|---|---|---|---|
| Task execution and artifact submission | Worker result and receipt match the task's intent | `tasks.finishExecution` plus the receipt link; `review-receipts-and-tasks-reach-the-reviewer.test.ts` | A receipt that disagrees with its execution is reported in its row, a unit reference no task answers is listed, never mapped by title | An edit-requiring task that changed only its imports is **not** covered here: #1418. #1413 for work-unit keys |
| Candidate submission and review | The same candidate's verification reaches review; a reason review could not start is not a product verdict | the pilot above; `candidate-review-execution-evidence.test.ts`; `a-reviewer-sees-the-whole-test-run.test.ts` | `VERIFICATION_FAILED` carries the failing assertion to the owner and calls no reviewer; output is bound to snapshot, contract and head | Oversized private evidence and its attempt accounting: #1421. Images and screenshots are not retained (the disposable worktree is gone before the result is built) |
| Resubmission after correction | The correction relation and acceptance hold; earlier failures stay readable | `a-correction-supersedes-a-succeeded-task.test.ts` (#1400), `a-correction-settles-a-failed-task.test.ts` | A superseded task stays SUCCEEDED/FAILED and readable; the freeze holds the terminal alone; unrelated paths still conflict | A run with no approved work units cannot register a correction |
| Recovery during continuity | The successor takes over, a stale generation is refused, added review evidence does not pin the hold | `continuity-hold-release.test.ts` (#1420), `a-continuity-held-run-follows-its-cto-successor.test.ts` | A stale binding or a not-READY owner is refused and the hold is kept; the live run releases once | Same-host fixture runs, not a live restart |
| Approval, merge and post-merge verification | Exact candidate and merge receipt; complete only after the required post-merge checks | `tests/scenarios/finalizer.test.ts`, `approved-run-merge-failures.test.ts` | A failing post-merge check blocks the run (`BLOCKED_POST_MERGE`) with a compensation plan and no further merge; a stale base returns the run for revision | Candidate-mismatch approval refusal and generic post-merge recovery: #1181 |

What an ordinary verification command may do is set by its sandbox: child processes run under a
supervised budget, and `network=deny` blocks loopback too, so an HTTP-server-plus-browser check needs an
authorized `network=allow` contract, authorized CI or the host live probe. A host live probe is
supplementary evidence; it does not replace a pinned `LOCAL_COMMAND` or `BOTH_REQUIRED` obligation. A
command that cannot run (no driver, isolation failed, no output) is a failure or a verification gap and
is never read as PASS.

## Inspect without a project mutation

After `pnpm build`, these commands are the safest local starting point:

```bash
node dist/cli/agentctl.js help
node dist/cli/agentctl.js daemon status
```

The status command asks the daemon for its mode and health over the operator socket, which
needs `ACP_OPERATOR_TOKEN`, and falls back to the local lock file and configured database
path when the daemon does not answer — including when no token was provided to ask with. The
example above has no token, so it takes that fallback: it reports the lock and a `reasonCode`,
never `mode`. The launcher provisions the operator token for `agentcpd`, not for an operator
shell, so pass it deliberately when you need to ask the daemon anything.

For the installed daemon, read its credential from the launcher's Keychain item
(`com.agentcontrolplane.agentcpd` / `ACP_OPERATOR_TOKEN`, or the service you installed with) for
each call. The subshell keeps the token in that one call, never runs `agentctl` when the lookup
fails or returns nothing, and writes no copy:

```bash
(token="$(security find-generic-password -s com.agentcontrolplane.agentcpd -a ACP_OPERATOR_TOKEN -w)" &&
  [ -n "$token" ] && ACP_OPERATOR_TOKEN="$token" exec node dist/cli/agentctl.js daemon status)
```

Do not copy that credential into a file. `ACP_OPERATOR_TOKEN_FILE=<path>` exists only for a
credential you manage yourself, such as the token of a foreground daemon you started (below):
`agentctl` and `agentctl cto --apply` read it only when `ACP_OPERATOR_TOKEN` is absent (set but
empty still wins and is refused), refuse anything but a non-empty regular 0600 file you own (no
symlink), and read nothing when neither variable is set. CTO launch shells unset both variables.

A lock read is weaker evidence than a socket answer: it does not check that its pid is alive.
`~/.agent-control-plane/health.json` is readable without the token.

### Reading why a run's review repeated

`agentctl run show <runId>` (operator token, same socket) ends with `reviewRounds`, a read-only
projection of records the run already left: per candidate freeze, whether the candidate's source
changed (`SOURCE_CHANGE`), only its identity did (`CANDIDATE_IDENTITY_CHANGE`), the same judged
candidate was submitted again (`SAME_CANDIDATE_RESUBMISSION`), or nothing had judged it and it was
retried (`INFRASTRUCTURE_RETRY`). It writes nothing and no gate, reviewer packet or CEO decision reads
it. `totals.reviewerInvocations` is only the calls the records confirm and attribute to a round: a
review whose call count is unrecorded adds 0, so read it with `reviewsWithUnrecordedInvocations`,
`reviewUnavailable`, `noOutcomeRecorded`, `unattributedEvents` and `unattributedDeliveries`. It is not
a count of provider calls or tokens, and not a cost. If the projection cannot be read it says
`unavailable` and the rest of the run is still shown.

### Reading the doctor's findings

`agentctl doctor` asks the running daemon over the operator socket, and against a *live* daemon
that request does not currently complete: the client gives it 5 s (`cli/agentctl.ts`) and a pass
that runs the capacity sensors takes longer, so it comes back `OPERATOR_UNAUTHENTICATED` or
`DAEMON_LOCK_LOST` (#609). Both name something real — a handshake, a lock — which is what makes
the refusal misleading: a healthy `DEGRADED` daemon with no blocking findings reads as an unwell
one.

The daemon writes each pass to the audit log, so read it there instead:

```bash
sqlite3 ~/.agent-control-plane/state.sqlite \
  "select at, evidence_json from audit_events where kind='DOCTOR_REPORT' order by at desc limit 1;"
```

That returns the same report the daemon just computed — `status`, and each finding with its
`severity` and whether it is `blocking`. Copy `state.sqlite-wal` alongside the database if you
move it anywhere, or the most recent writes are not in what you read.

None of these prove the external integrations are connected or that a deployment has
satisfied acceptance.

## Foreground daemon experiment

`agentcpd` needs an MCP token and a distinct operator credential before it exposes its local
authenticated sockets; it refuses to start without either, and refuses to start if they are
the same value. For a disposable local experiment:

```bash
export ACP_MCP_TOKEN="$(openssl rand -hex 32)"
export ACP_OPERATOR_TOKEN="$(openssl rand -hex 32)"
node dist/daemon/agentcpd.js
```

The default local state root is `~/.agent-control-plane`, including the SQLite state,
worktrees, capacity records, and secrets directory. Treat it as sensitive local state; do
not place it in a project checkout or commit it.

Packet-only blind review additionally needs the owner-provided Seatbelt profile and CONNECT
proxy under `~/.agent-control-plane/egress/`. The daemon generates a separate allowlist and
JSONL log for each reviewer invocation; it refuses blind review if that infrastructure cannot
be measured. See [reviewer egress](reviewer-egress.md) for the required files, endpoint
ownership, lifetime, and evidence record.

The intended authority model is that `agentcpd` is the only authoritative writer. The
current direct `agentctl` composition root is still tracked as an authority-boundary P0, so
do not use CLI mutation commands as a production substitute for daemon RPC. Read
[the issue](https://github.com/MongLong0214/agent-control-plane/issues/393) before using
commands beyond the inspection examples above.

## Deployment prerequisites that are not satisfied here

The file checked in at `deploy/com.agentcontrolplane.agentcpd.plist.template` is a template, not
a deployable artifact by itself: it contains placeholder values (`__ACP_WORKING_DIRECTORY__` and
similar) that `deploy/render-launchd-plist.mjs` fills in per host, driven by
`deploy/install-launchd.sh`. Do not copy the template file directly into
`~/Library/LaunchAgents`; render it through that script.

This is no longer a statement that no live installation exists. As of this writing, a launchd
job *is* registered at `~/Library/LaunchAgents/com.agentcontrolplane.agentcpd.plist` and a daemon
has been running from it for several days, started from a checkout of this repository that is not
current `main`. Verify the actual state of any given host directly —
`launchctl print gui/$(id -u)/com.agentcontrolplane.agentcpd`, or
`deploy/install-launchd.sh status` — rather than assuming, from this document alone, that no
reconciliation is needed. Reconciling a running deployment with a newer `main` is a distinct,
higher-stakes operation from a first install: see [Owner actions §4](ops/owner-actions.md) for
the prepared-up-to-the-line packet, including why the running daemon's database and binary
identity cannot currently be read back from anything the daemon itself exposes. The original
first-install tracker is [issue #400](https://github.com/MongLong0214/agent-control-plane/issues/400).

The daemon also refuses to fabricate the following configuration:

- an owner identity and owner-only decision route;
- an MCP token;
- live Buzz credentials and authenticated actor ingress configuration;
- a GitHub App credential with the required gate authority; and
- fresh provider-capacity input.

Each absent input should be treated as a non-passing operating condition, not filled with a
placeholder or a guessed default. The current tracker links are collected in [STATUS.md](STATUS.md).

## Creating a new project

The CEO writes a brief from the owner's words and calls `run_create` with kind
`PROJECT_BOOTSTRAP` and `brief`. In that call ACP compiles the PLAN, stores it with its one task,
freezes the candidate and puts the run at `READY_FOR_CEO_REVIEW`; the answer carries the run id,
the candidate digest, the repository, the README and the issues as they will be published. A
corrected brief goes to `bootstrap_revise` before CONFIRM. CONFIRM is the only approval; genesis
PR and exact-head CI gates follow unchanged. A bootstrap run created without a brief is planned by
its session through `plan_submit` with an inline PLAN. Stored inputs of earlier runs
(`acp.bootstrap-plan-input.v1`, `acp.bootstrap-plan-candidate.v1`) are still read, and activation
handoff readers exclude them.

The adopted CEO tool server emits one `notifications/tools/list_changed` per
connection after the client's `notifications/initialized`; `agentctl attach adopted-ceo`
forwards it to Hermes unchanged. SDK acceptance tests prove ACP's notification and
client re-list. After a deploy, Hermes's own refresh is verified from its `agent.log`
("tools changed dynamically") and the CEO's next-turn tool list.
