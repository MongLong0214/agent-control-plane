#!/usr/bin/env node
/**
 * Merges a pull request as a merge commit, through the checks a merge cannot otherwise reach.
 *
 * Every pull request ACP manages merges as a merge commit (#1269): two parents, the base and the
 * exact head, so the branch's commits -- and every record their messages carry -- stay in history
 * as they were committed. Squash, rebase and fast-forward are not offered and not fallen back to: a
 * merge GitHub refuses is a refusal here.
 *
 * Until #1269 this script squashed. A squash concatenates every branch commit message and git reads
 * only the last paragraph as the trailer block, so it had to inherit the branch's records onto the
 * squash (`commitlore squash-preserve`) and name the squashed head in a `Merged-Head:` line. A merge
 * commit loses nothing it would have to carry, so neither is done; what replaces them is reading the
 * merge back as the commit it must be.
 *
 * The merge commit's message is history nobody may rewrite, so `commitlore validate` checks it
 * before the merge, exactly as the squash message was.
 *
 * It refuses to merge on anything but an observed-green head, because "the CI was green" is a claim
 * about a specific commit and the head can move between reading and merging; the same sha goes to
 * `--match-head-commit`, so GitHub merges that head or nothing. The base branch's tip is read from
 * origin right before the merge call, and it refuses a head that does not already contain that tip:
 * CI checked the head's tree, and only then is the merge's tree that same tree. GitHub's merge API
 * takes no expected base, so the merge is read back against that tip: a base that moved during the
 * call fails loudly after the merge as MAIN_MOVED_DURING_MERGE, and is not retried.
 *
 * After the merge it is read back -- and any mismatch fails loudly, because the merge cannot be
 * undone: GitHub reports the pull request merged at that commit; its parents are exactly the base
 * tip read right before the merge call and the checked head, so the head is an ancestor; its tree is
 * that head merged onto that tip (`git merge-tree`); and every CommitLore note the branch's commits carry
 * here is on origin after `commitlore sync`, because the commits' own bytes travel with the merge
 * but their notes do not.
 *
 * Limit: nothing *forces* a merge through here. `gh pr merge` still exists. What GitHub accepts is
 * the repository's merge settings; this script is the sanctioned path, not the only one.
 *
 * Usage:
 *   merge-pr.mjs <number> --subject <text> --body-file <path> [--dry-run]
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { mergeScriptDiffersFromBase } from "./lib/merge-script-matches-base.mjs";
import { RECORD_TRAILER_KEY_PATTERN } from "./lib/record-trailer-keys.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const run = (file, args, input) =>
  execFileSync(file, args, { cwd: ROOT, encoding: "utf8", ...(input === undefined ? {} : { input }) });

const argv = process.argv.slice(2);
const flag = (name) => {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
};
const number = argv.find((a) => /^\d+$/.test(a));
const subject = flag("--subject");
const bodyFile = flag("--body-file");
const dryRun = argv.includes("--dry-run");

if (number === undefined || subject === undefined || bodyFile === undefined) {
  process.stdout.write("usage: merge-pr.mjs <number> --subject <text> --body-file <path> [--dry-run]\n");
  process.exit(2);
}

const fail = (why) => {
  process.stdout.write(`\nRESULT: FAIL — ${why}\n`);
  process.exit(1);
};

// 0. Only this repository's own CTO merges here (#1592 M4: on 2026-10-29 another project's CTO session merged nine
//    ACP pull requests). A caller is a project CTO when its nearest claude ancestor was launched with the
//    acp-buzz-channel, whose argv names `--project-id`; that project must be ACP's own or the repo-factory CTO's,
//    which runs ACP work. A caller with no CTO ancestor (the owner's shell, launchd, CI) is not limited here.
const MERGING_PROJECTS = new Set(["prj_18bf4645eedd45f6a1e2b429", "prj_ce75bb8671a64a348507d85a"]);
const callerProject = (() => {
  let pid = process.ppid;
  for (let depth = 0; depth < 12 && pid > 1; depth += 1) {
    let args = "";
    try { args = execFileSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8" }).trim(); } catch { return null; }
    const named = args.match(/"--project-id","([^"]+)"/u);
    if (named && args.includes("acp-buzz-channel")) return named[1];
    try { pid = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim()); } catch { return null; }
  }
  return null;
})();
if (callerProject !== null && !MERGING_PROJECTS.has(callerProject)) {
  fail(`the calling session is the CTO of ${callerProject}, not of this repository; another project's CTO does not merge here.`);
}

// 1. The head this merge would take and the base it would land on. Both are read back after the
//    merge as its two parents, so each must be one full sha.
let pr;
try {
  pr = JSON.parse(
    run("gh", ["pr", "view", number, "--json", "mergeable,mergeStateStatus,headRefOid,baseRefOid,baseRefName,state,title,statusCheckRollup,url"]),
  );
} catch (error) {
  process.stdout.write(String(error.stdout ?? error.stderr ?? error.message ?? ""));
  fail(`could not read #${number} from GitHub. A check that cannot look reports that, not a verdict.`);
}
if (pr.state !== "OPEN") fail(`#${number} is ${pr.state}.`);

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const head = pr.headRefOid;
const base = pr.baseRefOid;
if (typeof head !== "string" || !FULL_SHA.test(head)) {
  fail(`#${number}'s head from GitHub is not one full commit sha (${String(head)}).`);
}
if (typeof base !== "string" || !FULL_SHA.test(base)) {
  fail(`#${number}'s base from GitHub is not one full commit sha (${String(base)}).`);
}

// A checkout still at an older base kept squashing after #1269 landed, and nothing said so. This
// refuses a copy that differs from the current base of the pull request's repository, before any
// merge request and in --dry-run too. Copies older than this check lack it and are not stopped.
const stale = mergeScriptDiffersFromBase(ROOT, fileURLToPath(import.meta.url), pr);
if (stale !== undefined) fail(stale);

// 2. The merge commit's message, validated for record semantics before it becomes history.
const draft = join(mkdtempSync(join(tmpdir(), "acp-merge-")), "message");
writeFileSync(draft, `${subject}\n\n${readFileSync(bodyFile === "-" ? 0 : bodyFile, "utf8")}`);
try {
  run("commitlore", ["validate", "--message-file", draft]);
} catch (error) {
  process.stdout.write(String(error.stdout ?? ""));
  fail("the merge message violates record semantics. Refusing before it becomes history.");
}
const composed = readFileSync(draft, "utf8");
const bodyOut = `${draft}.body`;
writeFileSync(bodyOut, composed.split("\n").slice(2).join("\n"));

// 3. Only now the mergeability gates. They come after the message on purpose: the message is the
//    part that becomes history nobody may rewrite, and a PR sitting at BLOCKED while CI runs is
//    exactly when you want to know the body is wrong.
if (pr.mergeable !== "MERGEABLE") fail(`#${number} is ${pr.mergeable}.`);
// UNSTABLE is GitHub's "mergeable, and some check branch protection does not require is not green".
// On this repository that has been a superseded run's leftovers: a run cancelled by a force-push,
// or a job since deleted, kept reporting CANCELLED on the head after the required check passed.
// The required check below is the verdict; BLOCKED, BEHIND, DIRTY and the rest still refuse.
if (pr.mergeStateStatus !== "CLEAN" && pr.mergeStateStatus !== "UNSTABLE") {
  fail(`#${number} merge state is ${pr.mergeStateStatus}, not CLEAN or UNSTABLE.`);
}
// The verdict is the aggregate `verify` job of the newest `project-ci` run on this exact head, at
// that run's latest attempt — not whichever `verify` check the rollup happens to hold. Read from the
// rollup, a previous run's green `verify` stood alone while a newer run was still in its matrix
// (the aggregate job's check does not exist until the matrix finishes), and picking the latest
// `completedAt` chose the job that finished last, so an older run finishing late outranked a newer
// failure. Checks from other or superseded runs, including jobs since deleted, are not consulted.
//
// These are REST calls. The first version of this gate died on an HTTP 403 rate limit from
// `gh run list` with an unhandled exception. A read that fails here is a refusal that says it could
// not look; a stack trace said neither that nor "green".
const WORKFLOW = "project-ci";
const REQUIRED_CHECK = "verify";
const short = head.slice(0, 7);
const ghJson = (args, what) => {
  try {
    return JSON.parse(run("gh", args));
  } catch (error) {
    process.stdout.write(String(error.stdout ?? error.stderr ?? error.message ?? ""));
    return fail(`could not read ${what} for ${short}. A check that cannot look reports that, not a verdict.`);
  }
};
const runs = ghJson(
  ["run", "list", "--commit", head, "--workflow", WORKFLOW, "--limit", "100", "--json", "databaseId,attempt,status,headSha"],
  `the ${WORKFLOW} runs`,
).filter((r) => r.headSha === head);
if (runs.length === 0) fail(`no ${WORKFLOW} run on ${short}. A green claim needs a run.`);
const current = runs.reduce((a, b) => (b.databaseId > a.databaseId ? b : a));
const named = `${WORKFLOW} run ${current.databaseId} attempt ${current.attempt}`;
if (current.status !== "completed") fail(`the newest ${named} on ${short} is ${current.status}, not completed.`);
const { jobs } = ghJson(
  ["run", "view", String(current.databaseId), "--attempt", String(current.attempt), "--json", "jobs"],
  `the jobs of ${named}`,
);
const gate = (jobs ?? []).filter((j) => j.name === REQUIRED_CHECK);
if (gate.length !== 1) fail(`${named} has ${gate.length} \`${REQUIRED_CHECK}\` job(s); exactly one is the verdict.`);
if (gate[0].status !== "completed" || gate[0].conclusion !== "success") {
  fail(`the \`${REQUIRED_CHECK}\` job of ${named} is ${gate[0].status}/${gate[0].conclusion || "none"}, not completed/success.`);
}
// A commit status named `verify` is not a job of any run, so the run above cannot speak for it.
// GitHub keeps one state per status context, so the one in the rollup is current: anything but
// SUCCESS, pending included, refuses.
for (const status of (pr.statusCheckRollup ?? []).filter((c) => c.context === REQUIRED_CHECK)) {
  if (status.state !== "SUCCESS") fail(`the \`${REQUIRED_CHECK}\` commit status on ${short} is ${status.state}.`);
}

// 4. The base branch's tip, read from origin right before the merge call: the head must contain it,
//    and with the checked head it pins what the merge must be -- parents [tip, head], tree
//    `git merge-tree tip head`. GitHub's baseRefOid is not that tip: it can still name an older base
//    after the branch has moved on, and GitHub merges onto the branch as it is. #1504's baseRefOid
//    said d1e2b128 while main was e1004978: the containment check passed a head without main's tip,
//    and a read-back pinned to d1e2b128 failed a merge that was correct.
const baseBranch = `refs/heads/${pr.baseRefName}`;
let baseBefore;
try {
  const exact = run("git", ["ls-remote", "--exit-code", "origin", baseBranch]).split("\n")
    .map((line) => line.split("\t")).filter(([, ref]) => ref === baseBranch);
  if (exact.length === 1) baseBefore = exact[0][0];
} catch (error) {
  process.stdout.write(String(error.stdout ?? error.stderr ?? ""));
}
if (typeof baseBefore !== "string" || !FULL_SHA.test(baseBefore)) {
  fail(`could not read ${pr.baseRefName}'s tip on origin right before the merge, so the merge could not be read back against it. Nothing was merged.`);
}

// The head must already contain that tip. CI checked the head's tree; merged onto a base it does not
// contain, the merge commit's tree is one no CI run saw, however green the head. GitHub's compare
// answers it for these exact two shas, so nothing local has to be fetched first. An answer that is
// neither "contains" nor "does not contain" refuses: ancestry nobody could read is not a pass.
let compared;
try {
  compared = JSON.parse(run("gh", ["api", `repos/{owner}/{repo}/compare/${baseBefore}...${head}`, "--jq", "{status: .status}"]))?.status;
} catch (error) {
  process.stdout.write(String(error.stdout ?? error.stderr ?? error.message ?? ""));
}
const tip = `${pr.baseRefName}'s tip ${baseBefore.slice(0, 7)}`;
if (compared === "behind" || compared === "diverged") {
  fail(`BASE_NOT_IN_HEAD: #${number}'s head ${short} does not contain the base, ${tip} on origin (GitHub compares it as ${compared}), so CI never checked the tree this merge would make. Update the branch, re-run CI. Nothing was merged.`);
}
if (compared !== "ahead" && compared !== "identical") {
  fail(`BASE_ANCESTRY_UNKNOWN: could not tell whether #${number}'s head ${short} contains ${tip} on origin (GitHub answered ${String(compared)}). A check that cannot look reports that, not a verdict. Nothing was merged.`);
}

process.stdout.write(
  `\n  #${number} ${pr.title}\n  head ${short} — \`${REQUIRED_CHECK}\` green in ${named}, contains ${tip}\n`,
);

if (dryRun) {
  process.stdout.write("\nRESULT: PASS — checks only, nothing merged (--dry-run).\n");
  process.exit(0);
}

// Merge the head that was checked, as a merge commit and nothing else, with the body that was checked.
run("gh", ["pr", "merge", number, "--merge", "--match-head-commit", head, "--subject", subject, "--body-file", bodyOut]);

// Everything after this point reads back a merge that cannot be undone, so a refusal says so.
const failMerged = (why) => {
  process.stdout.write(`\nRESULT: FAIL — #${number} is merged, and reading it back does not match what was checked: ${why}\n`);
  process.exit(1);
};

// The merge commit, as GitHub answers it: merged, with its sha.
let merged;
try {
  const after = JSON.parse(run("gh", ["pr", "view", number, "--json", "state,mergeCommit"]));
  if (after.state === "MERGED") merged = after.mergeCommit?.oid;
} catch (error) {
  process.stdout.write(String(error.stdout ?? error.stderr ?? error.message ?? ""));
}
if (typeof merged !== "string" || !FULL_SHA.test(merged)) {
  failMerged(`GitHub does not report #${number} as merged at one full commit sha.`);
}

// 5. The branch's notes, onto origin. The commits travel with the merge; their notes do not.
try {
  run("git", ["fetch", "origin", "--quiet"]);
  run("commitlore", ["sync"]);
} catch (error) {
  process.stdout.write(String(error.stdout ?? error.stderr ?? ""));
  process.stdout.write("\n  WARN  `commitlore sync` failed; the read-back below says which notes origin lacks.\n");
}

// 6. Read the merge back: its parents, its tree, and the branch's notes as origin holds them.
const NOTES = "refs/notes/commitlore";
const mismatches = [];
let recordLines = 0;
let notesCarried = 0;
try {
  const parents = run("git", ["rev-list", "--parents", "-n", "1", merged]).trim().split(" ").slice(1);
  const found = `${merged.slice(0, 8)}'s parents are [${parents.map((p) => p.slice(0, 8)).join(", ")}]`;
  const pinned = `not the base and head checked, [${baseBefore.slice(0, 8)}, ${head.slice(0, 8)}]`;
  // The base moved between the read and the merge: still a merge of the checked head, but not the one
  // pinned, so it is reported and never passed. The tree against the parent it did land on is printed
  // as a diagnostic only.
  const movedTo = parents.length === 2 && parents[1] === head && parents[0] !== baseBefore ? parents[0] : undefined;
  if (movedTo !== undefined) {
    mismatches.push(`MAIN_MOVED_DURING_MERGE: ${pr.baseRefName} was ${baseBefore.slice(0, 8)} right before the merge call and GitHub merged onto ${movedTo.slice(0, 8)}; ${found}, ${pinned}. The merge is not retried`);
  } else if (parents.length !== 2 || parents[0] !== baseBefore || parents[1] !== head) {
    mismatches.push(`${found}, ${pinned}`);
  }
  try {
    run("git", ["merge-base", "--is-ancestor", head, merged]);
  } catch {
    mismatches.push(`the head checked, ${head.slice(0, 8)}, is not an ancestor of ${merged.slice(0, 8)}`);
  }
  const tree = run("git", ["rev-parse", "--verify", `${merged}^{tree}`]).trim();
  const mergedOnto = (onto) => {
    try {
      return run("git", ["merge-tree", "--write-tree", onto, head]).split("\n")[0]?.trim() ?? "";
    } catch {
      return "";
    }
  };
  const rebuilt = mergedOnto(baseBefore);
  if (rebuilt !== tree) {
    mismatches.push(`its tree ${tree.slice(0, 8)} is not ${head.slice(0, 8)} merged onto ${baseBefore.slice(0, 8)} (${rebuilt ? rebuilt.slice(0, 8) : "that merge does not resolve"})`);
  }
  if (movedTo !== undefined) {
    const actual = mergedOnto(movedTo);
    mismatches.push(`diagnostic only, not a pass: its tree ${tree.slice(0, 8)} ${actual === tree ? "is" : "is not"} ${head.slice(0, 8)} merged onto ${movedTo.slice(0, 8)}, the parent GitHub merged onto (${actual ? actual.slice(0, 8) : "that merge does not resolve"})`);
  }
  const branch = run("git", ["rev-list", `${base}..${head}`]).split("\n").filter(Boolean);
  for (const sha of branch) {
    const body = run("git", ["log", "-1", "--format=%B", sha]);
    recordLines += run("git", ["interpret-trailers", "--parse"], body).split("\n").filter((l) => RECORD_TRAILER_KEY_PATTERN.test(l)).length;
  }
  const local = new Map();
  if (run("git", ["for-each-ref", "--format=%(refname)", NOTES]).trim() === NOTES) {
    for (const line of run("git", ["notes", `--ref=${NOTES}`, "list"]).split("\n").filter(Boolean)) {
      const [blob, object] = line.split(" ");
      local.set(object, blob);
    }
  }
  const owed = branch.filter((sha) => local.has(sha));
  if (owed.length > 0) {
    const remote = new Map();
    const advertised = run("git", ["ls-remote", "origin", NOTES]).trim().split(/\s+/u)[0] ?? "";
    if (FULL_SHA.test(advertised)) {
      run("git", ["fetch", "--quiet", "--no-tags", "origin", NOTES]);
      for (const line of run("git", ["ls-tree", "-r", advertised]).split("\n").filter(Boolean)) {
        const [meta, path] = line.split("\t");
        remote.set(path.replaceAll("/", ""), meta.split(" ")[2]);
      }
    }
    for (const sha of owed) {
      if (remote.get(sha) === local.get(sha)) notesCarried += 1;
      else mismatches.push(`origin does not carry ${sha.slice(0, 8)}'s CommitLore note`);
    }
  }
  if (mismatches.length === 0) {
    process.stdout.write(`  read back ${merged.slice(0, 7)}: parents ${baseBefore.slice(0, 7)} and ${head.slice(0, 7)}, tree ${tree.slice(0, 7)}, ` +
      `${recordLines} record line(s) kept on ${branch.length} branch commit(s), ${notesCarried} note(s) on origin\n`);
  }
} catch (error) {
  if (error?.status === undefined) throw error;
  mismatches.push(`git could not read ${merged.slice(0, 8)} back`);
}
if (mismatches.length > 0) {
  failMerged(`\n${mismatches.map((line) => `    ${line}`).join("\n")}\n  Recover notes with: commitlore sync`);
}

process.stdout.write(`\nRESULT: PASS — #${number} merged at ${head.slice(0, 7)}.\n`);
