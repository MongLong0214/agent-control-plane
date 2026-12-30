import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { stringify } from "yaml";

import { isTestPath } from "./copy.ts";
import { cleanEnv, ExamError, git, READ_ONLY_GIT, tryGit } from "./proc.ts";

/**
 * `agentctl exam add <pr>`: a build case from a merged pull request of a repository on this Mac. It starts at the merge's
 * first parent; the tests the pull request added or changed are the grader, copied beside the case; the request is the
 * ledger item's, else the pull request's own text, for a person to read over (it must not name the pull request, its
 * files or the exam) before `agentctl exam check` decides whether the case counts.
 */

export interface PullFacts {
  number: number;
  title: string;
  body: string;
  mergeCommit: string;
  mergedAt: string;
  repository: string;
}

/** The pull request as GitHub has it, read with `gh`. */
export const readPull = (checkout: string, pr: number): PullFacts => {
  const result = spawnSync("gh", ["pr", "view", String(pr), "--json", "number,title,body,mergeCommit,mergedAt,state,url"], {
    cwd: checkout, env: cleanEnv(), encoding: "utf8",
  });
  if (result.status !== 0) throw new ExamError(`gh pr view ${pr}: ${(result.stderr || result.stdout).trim().slice(-300)}`);
  const pull = JSON.parse(result.stdout) as { number: number; title: string; body: string; mergeCommit: { oid: string } | null; mergedAt: string | null; state: string; url: string };
  if (pull.state !== "MERGED" || pull.mergeCommit === null || pull.mergedAt === null) throw new ExamError(`pull request ${pr} is not merged`);
  const repository = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(pull.url)?.[1];
  if (repository === undefined) throw new ExamError(`pull request ${pr} has no GitHub address: ${pull.url}`);
  return { number: pull.number, title: pull.title, body: pull.body ?? "", mergeCommit: pull.mergeCommit.oid, mergedAt: pull.mergedAt, repository };
};

const setupFor = (checkout: string, commit: string): string | null => {
  const has = (path: string): boolean => tryGit(checkout, ["cat-file", "-e", `${commit}:${path}`]) !== null;
  if (has("pnpm-lock.yaml")) return "pnpm install --frozen-lockfile --prefer-offline";
  if (has("package-lock.json")) return "npm ci --prefer-offline --no-audit";
  if (has("yarn.lock")) return "yarn install --frozen-lockfile --prefer-offline";
  return null;
};

const commandFor = (checkout: string, commit: string, tests: string[]): string => {
  const pkg = tryGit(checkout, ["show", `${commit}:package.json`]);
  const runner = pkg?.includes("\"vitest\"") ? "vitest" : null;
  const files = tests.filter((path) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(path));
  if (runner === "vitest" && files.length > 0) {
    const tool = setupFor(checkout, commit)?.startsWith("pnpm") ? "pnpm vitest" : "npx vitest";
    return `${tool} run ${files.join(" ")} --maxWorkers=1`;
  }
  if (tryGit(checkout, ["cat-file", "-e", `${commit}:Package.swift`]) !== null) return "swift test";
  if (tryGit(checkout, ["cat-file", "-e", `${commit}:Cargo.toml`]) !== null) return "cargo test";
  return pkg !== null ? "npm test" : "false # write the command that runs the grader's tests";
};

export const addCase = (input: {
  checkout: string; casesDir: string; pull: PullFacts; itemRequest: string | null; id?: string; out: (line: string) => void;
}): string => {
  const { checkout, pull } = input;
  const answer = pull.mergeCommit;
  // The checkout is only read: a merge it does not have yet is fetched by its owner, not here.
  if (tryGit(checkout, ["cat-file", "-e", `${answer}^{commit}`]) === null) throw new ExamError(`${checkout} does not have the merge ${answer.slice(0, 12)} yet`);
  const start = git(checkout, ["rev-parse", `${answer}^1`]).trim();
  const id = input.id ?? `${basename(pull.repository)}-${pull.number}`;
  const dir = join(input.casesDir, id);
  // A case someone has edited is never written over.
  if (existsSync(dir)) throw new ExamError(`${dir} already exists`);
  const changed = git(checkout, ["diff", "--name-only", "--no-renames", "--diff-filter=AM", start, answer]).split("\n").filter(Boolean);
  const tests = changed.filter((path) => isTestPath(path, []));
  if (tests.length === 0) throw new ExamError(`pull request ${pull.number} adds or changes no test: nothing to grade with`);
  // Made in a folder of its own and put in place whole, so that an add that fails or is stopped leaves no case behind
  // that the next try would take for one someone wrote.
  const partial = join(input.casesDir, `.${id}.partial`);
  rmSync(partial, { recursive: true, force: true });
  try {
    for (const path of tests) {
      const target = join(partial, "files", path);
      mkdirSync(dirname(target), { recursive: true });
      const blob = spawnSync("git", ["show", `${answer}:${path}`], { cwd: checkout, env: cleanEnv(READ_ONLY_GIT) });
      if (blob.status !== 0) throw new ExamError(`git show ${answer.slice(0, 12)}:${path} failed: ${blob.stderr.toString().trim().slice(-300)}`);
      writeFileSync(target, blob.stdout);
    }
    const request = input.itemRequest ?? `${pull.title}\n\n${pull.body}`.trim();
    const doc = {
      repository: pull.repository,
      grade: "build",
      // Half the cases each way, by the pull request's number, so that nobody picks which ones are kept back.
      split: pull.number % 2 === 0 ? "practice" : "held_out",
      title: pull.title.replace(/\s*\(#\d+\)\s*$/, ""),
      request,
      setup: setupFor(checkout, start),
      merged: pull.mergedAt.slice(0, 10),
      pr: pull.number,
      start,
      answer,
      grader: { files: tests, command: commandFor(checkout, answer, tests), minutes: 10 },
    };
    writeFileSync(join(partial, "case.yaml"), `# Read the request over: it must not name the pull request, its files or the exam.\n${stringify(doc, { lineWidth: 0 })}`);
    renameSync(partial, dir);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
  input.out(`wrote ${join(dir, "case.yaml")} with ${tests.length} grader files; read it over, then: agentctl exam check ${id}`);
  return id;
};
