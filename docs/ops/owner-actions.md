# Owner actions — prepared up to the line

Two items need the owner (§2–§3); §1 is a recovery step needed only if the reviewer's sign-in stops working. Each is prepared as far as it can be without them; what remains is
stated as commands rather than description. Ordered by what they unblock.

Every path and variable below was read out of the code, not inferred. Where I am recommending
rather than reporting a requirement, it says so.

---

## 1. Reviewer credential scope — in place; the owner is needed only if its sign-in stops working

The reviewer's credential scope exists, and blind reviews have run under it since 2026-11-01.
Nothing waits on this item. It stays here as the recovery step for the one case that needs the
owner: a blind review refused because the reviewer's own sign-in is no longer accepted.

### Why the reviewer has its own scope

A blind reviewer runs under `tools: "none"`, which is `(deny process-exec*)` with an allowlist
of the provider binary, node and `/usr/bin/env`. The Claude CLI reads its OAuth credential by
spawning `/usr/bin/security` against the login Keychain, so a confined reviewer reading the
ordinary credential dies:

    EPERM: operation not permitted, posix_spawn 'security'

The run then fails `EVIDENCE_MISSING`. The credential has to live somewhere the reviewer is
allowed to *read*, rather than somewhere it must *spawn* to reach.

### Where it lives

In the reviewer's own Claude config directory, `ACP_CLAUDE_REVIEWER_CONFIG_DIR`. The installed
launcher derives it from `ACP_REVIEWER_ROOT` when it is not set, outside the daemon state tree
that the reviewer seatbelt denies; an explicit value in the launchd environment still wins. The
comment above that export in `deploy/install-launchd.sh` gives the reasoning, and
`claudeCredentialPaths` in `src/runtime/cli-adapters.ts` is what hands the directory to the
seatbelt profile as the reviewer's readable credential scope. Read the location there, not here.

### Which identity

**A separate directory is required. A separate account is not.**

Nothing in the code checks the account. What the code requires is that the reviewer never reads
the ordinary provider config tree, because that tree can hold producer conversations — the
`~/.codex` comment above `codexCredentialPaths` in `src/runtime/cli-adapters.ts` states the
reasoning and the Claude path follows it. A fresh directory satisfies that whichever account
authenticates into it.

**Recommendation, not a requirement:** use a separate account if one is available. Same-account
means the reviewer and the producers share a rate-limit pool, so reviewer starvation and
producer starvation become the same event. That is an availability argument, not an isolation
one — CP-HI-04 is about role separation within a run, which the directory already gives.

### If the reviewer's sign-in stops working

Only then: sign in again into the same directory, with `ACP_CLAUDE_REVIEWER_CONFIG_DIR` set to
the value the installed launcher exports.

    CLAUDE_CONFIG_DIR="$ACP_CLAUDE_REVIEWER_CONFIG_DIR" claude
    # then: /login    (and /exit once it reports authenticated)

### How to tell it works

A blind review that completes is the proof. A file in the reviewer's directory is not: its
presence does not show that the sign-in it holds is still accepted, so this item gives no file
check.

---

## 2. Telegram bot token — retired

ACP has no Telegram ingress (#1444); the owner's door into ACP is the Buzz room. There is nothing to
store. ACP no longer reads `ACP_TELEGRAM_EXTERNAL_SECRET` either: the CEO notice route it signed is
removed (#1442). Hermes reads its own Keychain item of that name; leave it where it is.

---

## 3. v1.0.0 tag and release — after the observation window

### Why it is last

Not blocked on effort. `docs/PROGRESS-20260814.md` records the condition: the window's five
counts must be recorded in `docs/ACCEPTANCE.md` first, and the window cannot start until item 1
above is done.

### Command

Deliberately not written here. A tag is irreversible external publication, and the command
should be produced against the actual release commit with the acceptance numbers in hand rather
than copied from a document written before them.

### Verification

`docs/ACCEPTANCE.md` carries the window start, duration, three project names and five zero
counts with the telemetry queries that produced them.
