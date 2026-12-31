#!/usr/bin/env node
/**
 * Merges a pull request as a merge commit, at exactly one head.
 *
 * The head is `--head <sha>` when given, otherwise the pull request's head as read here; the same sha
 * goes to the merge request as `sha`, so GitHub merges that commit or nothing. The merge is one REST
 * request, which has a quota of its own; one GitHub refused for its rate limit merged nothing and
 * says so, to be run again later. Whether the head may merge
 * is GitHub's answer: branch protection requires `verify`, so a head that is not green is refused
 * there. Afterwards the pull request is read back as merged at that head.
 *
 * The branch's commits travel with the merge but their CommitLore notes do not, so `commitlore sync`
 * runs afterwards. Its failure is a warning that says why: the merge has happened either way.
 *
 * Usage:
 *   merge-pr.mjs <number> --subject <text> --body-file <path|-> [--head <sha>] [--dry-run]
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const USAGE = "usage: merge-pr.mjs <number> --subject <text> --body-file <path|-> [--head <sha>] [--dry-run]\n";
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

const run = (file, args, input) => {
  const child = spawnSync(file, args, { cwd: ROOT, encoding: "utf8", input, timeout: 300_000 });
  const why = [child.error?.message, child.stderr, child.stdout].map((s) => String(s ?? "").trim()).filter(Boolean);
  return { ok: child.status === 0, stdout: child.stdout ?? "", why: why.join("\n") || `exit ${String(child.status ?? child.signal)}` };
};
const fail = (why) => {
  process.stdout.write(`\nRESULT: FAIL — ${why}\n`);
  process.exit(1);
};

const options = { "--subject": undefined, "--body-file": undefined, "--head": undefined };
let number;
let dryRun = false;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--dry-run") dryRun = true;
  else if (Object.hasOwn(options, arg) && argv[i + 1] !== undefined) options[arg] = argv[(i += 1)];
  else if (/^\d+$/u.test(arg) && number === undefined) number = arg;
  else {
    process.stdout.write(`unexpected argument ${JSON.stringify(arg)}\n${USAGE}`);
    process.exit(2);
  }
}
const { "--subject": subject, "--body-file": bodyFile, "--head": wanted } = options;
if (number === undefined || subject === undefined || bodyFile === undefined) {
  process.stdout.write(USAGE);
  process.exit(2);
}
if (wanted !== undefined && !FULL_SHA.test(wanted)) fail(`--head ${wanted} is not one full commit sha.`);
const body = readFileSync(bodyFile === "-" ? 0 : bodyFile, "utf8");

const view = (fields) => {
  const read = run("gh", ["pr", "view", number, "--json", fields]);
  if (!read.ok) fail(`could not read #${number} from GitHub: ${read.why}`);
  return JSON.parse(read.stdout);
};

const pr = view("state,headRefOid,baseRefName,title");
if (pr.state !== "OPEN") fail(`#${number} is ${pr.state}.`);
if (!FULL_SHA.test(String(pr.headRefOid))) fail(`#${number}'s head from GitHub is not one full commit sha (${String(pr.headRefOid)}).`);
const head = wanted ?? pr.headRefOid;
const short = head.slice(0, 7);
if (pr.headRefOid !== head) fail(`#${number}'s head is ${pr.headRefOid.slice(0, 7)}, not ${short}. Nothing was merged.`);
process.stdout.write(`\n  #${number} ${pr.title}\n  head ${short} onto ${pr.baseRefName}\n`);

if (dryRun) {
  process.stdout.write("\nRESULT: PASS — nothing merged (--dry-run).\n");
  process.exit(0);
}

const merge = run("gh", ["api", "-X", "PUT", `repos/{owner}/{repo}/pulls/${number}/merge`, "-f", "merge_method=merge", "-f", `sha=${head}`, "-f", `commit_title=${subject}`, "-f", `commit_message=${body}`]);
if (!merge.ok && /rate limit|HTTP 429/iu.test(merge.why)) fail(`GitHub refused to merge #${number} for its rate limit: nothing was merged; run it again later. ${merge.why}`);
if (!merge.ok) fail(`GitHub did not merge #${number} at ${short}: ${merge.why}`);

const after = view("state,headRefOid,mergeCommit");
if (after.state !== "MERGED" || after.headRefOid !== head) {
  fail(`#${number} was sent to merge at ${short}, but GitHub reads it back as ${after.state} at ${String(after.headRefOid).slice(0, 7)}.`);
}

// Only the base branch: the configured `refs/notes/*:refs/notes/*` refspec cannot fast-forward a
// stray notes ref on origin, which failed every whole-remote fetch and with it the sync.
const synced = [
  ["git", ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${pr.baseRefName}:refs/remotes/origin/${pr.baseRefName}`]],
  ["commitlore", ["sync", "--remote", "origin"]],
].map(([file, args]) => {
  const step = run(file, args);
  if (!step.ok) process.stdout.write(`\n  WARN  \`${file} ${args[0]}\` failed, so the branch's CommitLore notes may not be on origin; recover with \`commitlore sync\`:\n${step.why.replace(/^/gmu, "    ")}\n`);
  return step.ok;
}).every(Boolean);

process.stdout.write(`\nRESULT: PASS — #${number} merged at ${short} as ${String(after.mergeCommit?.oid).slice(0, 7)}${synced ? "" : " (notes not synced)"}.\n`);
