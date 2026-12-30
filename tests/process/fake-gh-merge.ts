import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import type { GhExec, GhResult } from "../../src/flow/github-state.ts";
import { answer, type FakeGitHub, type FakePull } from "./fake-gh.ts";

/**
 * `fake-gh.ts` with what the engine's merge also asks of `gh`: the paths a pull request changes, the merge methods a repository
 * allows, and `gh pr merge`, which merges only the head it is told to (`--match-head-commit`) with a method the repository
 * allows. In-process through `fakeMergeExec`; as a program over `FAKE_GH_STATE`, each call appended to `<state>.calls`, a merge
 * waiting `mergeDelayMs` first so a test can stop a daemon in the middle of it. It never reaches the real GitHub.
 */

export type MergePull = FakePull & {
  files?: string[];
  /** Where files were moved from: GitHub's `previous_filename` of a renamed file. */
  movedFrom?: string[];
  /** GitHub's `mergeable_state`; `clean` when absent. `behind` refuses a merge until the branch is brought up to date. */
  mergeState?: string;
  /** How it was merged: the method, subject and body `gh pr merge` was given. */
  mergedWith?: { method: string; subject: string | null; body: string | null };
};

export interface MergeGitHub extends FakeGitHub {
  repositories: Record<string, MergePull[]>;
  /** By `owner/name`; every method is allowed when absent. */
  allowed?: Record<string, { merge: boolean; squash: boolean; rebase: boolean }>;
  mergeDelayMs?: number;
}

const ok = (stdout: string): GhResult => ({ code: 0, stdout, stderr: "", failure: null });
const fail = (stderr: string): GhResult => ({ code: 1, stdout: "", stderr, failure: null });

const after = (args: readonly string[], flag: string): string | null => {
  const at = args.indexOf(flag);
  return at === -1 ? null : args[at + 1] ?? null;
};

/** What `gh <args>` answers; a merge changes `gh`. */
export const mergeAnswer = (gh: MergeGitHub, args: readonly string[]): GhResult => {
  const rest = args.filter((arg) => arg !== "--paginate");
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
  if (rest[0] === "pr" && rest[1] === "merge") {
    const where = after(rest, "-R") ?? "";
    const pull = gh.repositories[where]?.find((one) => one.number === Number(rest[2]));
    if (!pull) return fail(`GraphQL: Could not resolve to a PullRequest with the number of ${rest[2]}.`);
    const method = ["merge", "squash", "rebase"].find((one) => rest.includes(`--${one}`)) ?? "merge";
    const allowed = gh.allowed?.[where] ?? { merge: true, squash: true, rebase: true };
    if (!allowed[method as keyof typeof allowed]) return fail(`GraphQL: ${method === "merge" ? "Merge commits are" : `${method} merges are`} not allowed on this repository. (mergePullRequest)`);
    if (pull.state !== "OPEN") return fail(`GraphQL: Pull request is ${pull.state.toLowerCase()} (mergePullRequest)`);
    if (after(rest, "--match-head-commit") !== pull.headRefOid) return fail("GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)");
    if (pull.mergeable === "CONFLICTING") return fail("GraphQL: Pull Request is not mergeable (mergePullRequest)");
    if (pull.mergeState === "behind") return fail("GraphQL: Head branch is out of date. Review and try the merge again. (mergePullRequest)");
    pull.state = "MERGED";
    pull.mergedWith = { method, subject: after(rest, "--subject"), body: after(rest, "--body") };
    return ok("");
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
  const merging = args[0] === "pr" && args[1] === "merge";
  if (merging) {
    const delay = (JSON.parse(readFileSync(path, "utf8")) as MergeGitHub).mergeDelayMs ?? 0;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  }
  const gh = JSON.parse(readFileSync(path, "utf8")) as MergeGitHub;
  const result = mergeAnswer(gh, args);
  if ((merging || (args[0] === "run" && args[1] === "rerun")) && result.code === 0) {
    // Whole or not at all: a test reads it at any moment.
    writeFileSync(`${path}.${process.pid}`, JSON.stringify(gh));
    renameSync(`${path}.${process.pid}`, path);
  }
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code ?? 1;
}
