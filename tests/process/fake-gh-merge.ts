import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import type { GhExec, GhResult } from "../../src/flow/github-state.ts";
import { answer, type FakeGitHub, type FakePull } from "./fake-gh.ts";

/**
 * `fake-gh.ts` with what the engine's merge also asks of `gh`: the paths a pull request changes, the merge methods a repository
 * allows, and the merge by REST (`gh api -X PUT repos/<owner>/<name>/pulls/<n>/merge`), which merges only the head it is told
 * to (`sha`) with a method the repository allows, and answers a refusal as `gh api` does: `gh: <message> (HTTP <status>)`.
 * In-process through `fakeMergeExec`; as a program over `FAKE_GH_STATE`, each call appended to `<state>.calls`, a merge
 * waiting `mergeDelayMs` first so a test can stop a daemon in the middle of it. It never reaches the real GitHub.
 */

export type MergePull = FakePull & {
  files?: string[];
  /** Where files were moved from: GitHub's `previous_filename` of a renamed file. */
  movedFrom?: string[];
  /** GitHub's `mergeable_state`; `clean` when absent. `behind` refuses a merge until the branch is brought up to date. */
  mergeState?: string;
  /** How it was merged: the method, and the commit's title and message the merge was given (null for a rebase). */
  mergedWith?: { method: string; subject: string | null; body: string | null };
};

export interface MergeGitHub extends FakeGitHub {
  repositories: Record<string, MergePull[]>;
  /** By `owner/name`; every method is allowed when absent. */
  allowed?: Record<string, { merge: boolean; squash: boolean; rebase: boolean }>;
  mergeDelayMs?: number;
  /** What GitHub refuses the next merges with first, one each, in order: its rate limit, a required check, … */
  refusals?: { status: number; message: string }[];
}

const ok = (stdout: string): GhResult => ({ code: 0, stdout, stderr: "", failure: null });
const fail = (stderr: string): GhResult => ({ code: 1, stdout: "", stderr, failure: null });
const refused = (status: number, message: string): GhResult => ({ code: 1, stdout: JSON.stringify({ message }), stderr: `gh: ${message} (HTTP ${status})\n`, failure: null });

const after = (args: readonly string[], flag: string): string | null => {
  const at = args.indexOf(flag);
  return at === -1 ? null : args[at + 1] ?? null;
};

/** What `gh <args>` answers; a merge changes `gh`. */
export const mergeAnswer = (gh: MergeGitHub, args: readonly string[]): GhResult => {
  const rest = args.filter((arg) => arg !== "--paginate");
  const merging = rest[0] === "api" && after(rest, "-X") === "PUT" ? /^repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/merge$/u.exec(rest[3] ?? "") : null;
  if (merging) {
    const field = (key: string): string | null => rest.find((arg, at) => rest[at - 1] === "-f" && arg.startsWith(`${key}=`))?.slice(key.length + 1) ?? null;
    const first = gh.refusals?.shift();
    if (first !== undefined) return refused(first.status, first.message);
    const pull = gh.repositories[merging[1]!]?.find((one) => one.number === Number(merging[2]));
    if (!pull) return refused(404, "Not Found");
    const method = field("merge_method") ?? "merge";
    const allowed = gh.allowed?.[merging[1]!] ?? { merge: true, squash: true, rebase: true };
    if (!allowed[method as keyof typeof allowed]) return refused(405, `${method === "merge" ? "Merge commits are" : `${method[0]!.toUpperCase()}${method.slice(1)} merges are`} not allowed on this repository.`);
    if (pull.state !== "OPEN" || pull.mergeable === "CONFLICTING") return refused(405, "Pull Request is not mergeable");
    if (field("sha") !== pull.headRefOid) return refused(409, "Head branch was modified. Review and try the merge again.");
    if (pull.mergeState === "behind") return refused(405, "Head branch is out of date. Review and try the merge again.");
    pull.state = "MERGED";
    pull.mergedWith = { method, subject: field("commit_title"), body: field("commit_message") };
    return ok(`${JSON.stringify({ sha: `m${pull.number}`, merged: true, message: "Pull Request successfully merged" })}\n`);
  }
  if (rest[0] === "api") {
    const files = /^repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/files/u.exec(rest[1] ?? "");
    if (files) {
      const pull = gh.repositories[files[1]!]?.find((one) => one.number === Number(files[2]));
      // What `--jq` picks: a file's old name only when the expression asks for `previous_filename`, as GitHub's API answers.
      const old = (after(rest, "--jq") ?? "").includes("previous_filename") ? pull?.movedFrom ?? [] : [];
      return pull ? ok([...(pull.files ?? []), ...old].map((path) => `${path}\n`).join("")) : fail("gh: Not Found (HTTP 404)");
    }
    const one = /^repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/u.exec(rest[1] ?? "");
    if (one && rest.includes("--jq")) {
      const pull = gh.repositories[one[1]!]?.find((candidate) => candidate.number === Number(one[2]));
      return pull ? ok(`${pull.mergeState ?? "clean"}\n`) : fail("gh: Not Found (HTTP 404)");
    }
    const repo = /^repos\/([^/]+\/[^/]+)$/u.exec(rest[1] ?? "");
    if (repo && rest.includes("--jq")) {
      if (gh.repositories[repo[1]!] === undefined) return fail("gh: Not Found (HTTP 404)");
      return ok(`${JSON.stringify(gh.allowed?.[repo[1]!] ?? { merge: true, squash: true, rebase: true })}\n`);
    }
  }
  return answer(gh, args);
};

/** `gh` in this process; every call is recorded in `calls`. */
export const fakeMergeExec = (gh: MergeGitHub, calls: string[][] = []): GhExec => async (args) => {
  calls.push([...args]);
  return mergeAnswer(gh, args);
};

// As a program: the daemon's `gh`.
if (process.env["FAKE_GH_STATE"] && process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = process.env["FAKE_GH_STATE"];
  const args = process.argv.slice(2);
  appendFileSync(`${path}.calls`, `${JSON.stringify(args)}\n`);
  const merging = args[0] === "api" && args.includes("PUT");
  if (merging) {
    const delay = (JSON.parse(readFileSync(path, "utf8")) as MergeGitHub).mergeDelayMs ?? 0;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  }
  const gh = JSON.parse(readFileSync(path, "utf8")) as MergeGitHub;
  const result = mergeAnswer(gh, args);
  if (merging || (args[0] === "run" && args[1] === "rerun" && result.code === 0)) {
    // Whole or not at all: a test reads it at any moment.
    writeFileSync(`${path}.${process.pid}`, JSON.stringify(gh));
    renameSync(`${path}.${process.pid}`, path);
  }
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code ?? 1;
}
