# Contributing

This repository has no published license grant. Ask
the repository owner before relying on contribution or reuse terms.

Before proposing a change, read the [flow engine PRD](prd/FLOW_ENGINE_PRD.md). Keep a change tied
to a tracked finding or documented requirement, and state what live evidence it does not create.

Run what CI runs:

```bash
pnpm gates   # typecheck, lint, build, test
```

CI (`.github/workflows/ci.yml`) runs these on Linux with Node 22.23.2: typecheck, lint and build in one
job, the suite in two shards, and `verify`, the job branch protection reads, which passes only when both
did. `tests/macos` does not run there; for a change it covers, run `pnpm test:macos` on a Mac.

Do not hand-edit generated evidence or status counts. A document that names a
changing number must derive it from a command, query, or generated artifact. A test that
passes after its enforcement is removed is not adequate regression evidence; say which
assertion fails when you check that negative control.

Do not represent a local test, fixture or template as live GitHub, Buzz, Telegram, launchd,
provider, or owner evidence. Those claims require the live evidence itself.

## A test is worth what it refuses, not what it asserts

This repository has repeatedly found tests that pass without their enforcement. Twenty-six were
found at once during the hardening pass; #443 found ten more; #419 found a probe whose result was
effectively hardcoded. In every case the test read correctly to a human, was green, and proved
nothing. Reading cannot catch this, because reading selects the signal you already believe.

So a change that claims to fix or add an enforcement carries a **mutation proof**:

1. delete the enforcement the test names
2. confirm the named test fails, and fails for the stated reason
3. restore

If it does not go red, the test does not yet prove anything, whatever it asserts. Record the
mutation and its result in the PR — that record is the evidence, not the green run.

### Layered defences need one test per layer

Where a property is protected by more than one mechanism — a primary and a backstop — the proof
must bind to each **separately**. For every layer there must be at least one test that fails when
**only that layer** is removed.

Otherwise redundancy hides its own failure: when tests are satisfied by either layer, removing one
alone leaves every test green, the system quietly falls back to a single mechanism, and nobody
learns that until the day the backstop fails too.

The acceptance criterion is a table, because it is checkable:

| mutation | expected |
|---|---|
| remove layer A only | some named test fails |
| remove layer B only | some named test fails |

A defence whose layers cannot be told apart is one defence wearing two names.

#### Known gap: peer identity is registry-level, not kernel-level

`sessions.os_pid` is verified against the process start time, so a reused pid resolves to nothing
rather than to the wrong session (#505). That answers *is this pid still the process we recorded*.

It does **not** answer *is the peer on this socket that process*. Only a kernel credential check
(`LOCAL_PEERCRED`) does, and #539 tracks absorbing one.

**Update:** the owner has since approved this repository's own native-addon build convention
(ADR-0010 — `binding.gyp` + `node-addon-api`, built at install on a Mac, modelled on how
`better-sqlite3` is consumed) rather than importing the pinned-toolchain regime found elsewhere on
this machine. `src/core/peercred.ts` and `native/peercred/` now exist and build on Darwin. That is
not the same event as the gap below closing — see the next paragraph.

This pointed at #450 until that issue was closed on 2026-08-15 with the work unfinished. An expiry
condition hanging off a closed ticket expires by accident.

The weaker property covers what the absorption was for — rebinding after a daemon restart, and
actors the daemon did not spawn are both registry questions. It would not stop an adversary, and
#450 recorded that it was never meant to: the socket is 0600, and the same UID reads the session
secret anyway.

**This gap expires** when a kernel credential check actually answers the peer-identity question —
not when the primitive exists. Those are two events, and the distance between them is deliberate:
#539 delivers a boundary that **nothing calls**, and a new live call site is a RED mutant there
rather than a deliverable. Wiring one needs a separately authorized ticket that does not exist yet.

Stating the condition as "when `peercred.c` becomes reachable" was wrong for that reason. It would
have marked this gap expired at a point where the property still does not hold, which is the failure
this section exists to prevent, committed by the section itself. The word also collides: "reachable"
there meant *the legacy source is available to port*, while the ticket uses *unreachable from live
surfaces* to mean the opposite thing about call sites.

The start-time pairing is not thrown away when that day comes — kernel proof stacks on top of it
rather than replacing it, because the two answer different questions. #450's closure is not being
reversed here: that decision was the owner's. What does not follow from it is that the property now
holds, so the remaining work is tracked in #539 and this paragraph points there.

### What went wrong while building these checks

Three of the checks in `scripts/` nearly shipped with the exact defect they were written to
catch. They are recorded because the next person writing one will meet the same three.

**A check that never runs.** The invariant-coverage step was added to a workflow filename that
does not exist. The script would have sat in the repository, passing by never executing, and its
absence would have looked like success. Verify the file you edited is the one CI runs —
`grep` the workflow for a step you know executes.

**A check that measures a proxy and reports it as the thing.** That same script counts invariant
*identifiers* in tests, while tests actually assert a trigger's *sentinel*. It reported CP-HI-02
at one test when four of its six triggers were genuinely proved. The proxy was usable for
ranking and useless as a measure, and nothing in the output said so until it was measured.

**A check that skips what it cannot parse.** The mutation sweep first neutered each trigger's
`WHEN` clause, which throws on triggers that have none. Had that exception been swallowed to keep
the sweep going, the unhandled shapes would have been skipped silently and the result reported as
"all clean". Replacing `SELECT RAISE(ABORT, 'X');` with `SELECT 1;` handles every shape.

**A mutation of the wrong site.** Deleting an enforcement is only a test of that enforcement if
the line deleted is the one the path executes. A helper called from several places will happily
stay green when the wrong caller is edited, and that green looks exactly like a coverage gap —
the reviewer-isolation deny was mutated at a probe's call site and the seatbelt test passed,
which briefly read as the boundary being unproved. It was not; the profile builds its deny list
somewhere else. **An invalid mutation is an invalid observation**, so establish which site the
path actually runs before drawing anything from a green result.

The common thread is that all four report success for something they did not examine. A check
is a claim about what it looked at, and the dangerous failure is not a wrong answer but a
confident answer about nothing.

**A passing suite is not evidence about infrastructure the suite does not use.** An owner-provisioned
proxy was once ruled out twice on bad grounds: first because its files existed, then because its tests
passed. Those tests built **their own** proxy in a temporary directory and never touched the owner's.
Settling it took one probe against the real one. That is what ruling something out costs.

Exclusions deserve more suspicion than confirmations, and for a structural reason: a wrong
confirmation gets caught at the next step that depends on it, while a wrong exclusion removes a
place from the search and then becomes the grounds for excluding the next one. Both of the above
were exclusions, and the first licensed the second.

### Find the enforcement, not the line number

An issue body is a fact about the moment it was written. Its line numbers, and its statement
that something is still broken, were true then. The code has moved since.

So when working a tracked finding, locate each item by **the enforcement it names**, not by its
recorded path and line. Whether it is still broken then comes out of the code rather than out of
the issue.

This is not a small correction. The #443 sweep of tests cited as proof found that five of six recorded items had
already been repaired, and every line number in the list had drifted. Working the list literally
would have produced five fixes to things that were already fixed, and a green run to go with
them. The sixth — a genuine gap, now #498 — was found because the sweep went looking for the
enforcement rather than the line.

The same rule explains a disagreement worth recording: a test named as the top priority was read
from the issue by one reviewer and from `main` by another, and only the second saw that it had
been fixed. When an issue and the code disagree, the code is the fact.


## Comments

A comment states what must stay true and why, in the present tense. How the code got there, the
issue numbers and the review ids go in the commit message or the issue. A comment found false is a
defect, fixed in the pull request that finds it. Apply this to the comment hunks a change touches;
do not sweep beyond them.

Two places are never edited for wording: comments inside `CREATE TRIGGER … END` bodies
(`assertLoadBearingInvariants` compares the stored trigger SQL, comments included, with
`schema.sql`), and SQL strings in `src/db/migrations.ts`.
