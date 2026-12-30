import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";

import { changesWithoutTests, closedCopy, removeCopy } from "../../src/exam/copy.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, {
  cwd, encoding: "utf8",
  env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" },
});

/**
 * A review case's copy has two commits, the state before the change and the change. Made in the same second, a file of
 * the same size comes out of `git archive` with the same time for both, and a reused index took it for unchanged: the
 * reviewer then got an empty change.
 */
it("keeps the change between its two commits when a file keeps its size within one second", () => {
  const repo = join(tempDir("acp-exam-copy-"), "widget");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  const at = "2026-12-01T00:00:00Z";
  const commit = (value: string): string => {
    writeFileSync(join(repo, "value.txt"), value);
    git(repo, "add", "-A");
    execFileSync("git", ["commit", "-q", "-m", value], { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } });
    return git(repo, "rev-parse", "HEAD").trim();
  };
  const base = commit("1\n");
  const start = commit("2\n");

  const copy = closedCopy({ checkout: repo, name: "widget", commit: start, base });
  try {
    expect(readFileSync(join(copy.dir, "value.txt"), "utf8")).toBe("2\n");
    expect(git(copy.dir, "show", "HEAD~1:value.txt")).toBe("1\n");
    expect(git(copy.dir, "diff", "--stat", "HEAD~1", "HEAD")).toContain("value.txt");
    expect(git(copy.dir, "log", "--format=%s")).toBe("update\ninitial\n");
  } finally {
    removeCopy(copy);
  }
});

/** A change that adds a .gitignore matching a file it also edits: the file stays in the review's change and the model's patch. */
it("keeps a tracked file that a new .gitignore matches, in the second commit and in the model's changes", () => {
  const repo = join(tempDir("acp-exam-copy-"), "widget");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "value.txt"), "one");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD").trim();
  writeFileSync(join(repo, ".gitignore"), "*.txt\n");
  writeFileSync(join(repo, "value.txt"), "second");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "change");
  const start = git(repo, "rev-parse", "HEAD").trim();

  const review = closedCopy({ checkout: repo, name: "widget", commit: start, base });
  const build = closedCopy({ checkout: repo, name: "widget", commit: base });
  try {
    expect(git(review.dir, "show", "HEAD:value.txt")).toBe("second");
    writeFileSync(join(build.dir, ".gitignore"), "*.txt\n");
    writeFileSync(join(build.dir, "value.txt"), "second");
    const changes = changesWithoutTests(build, []);
    expect(changes.paths.sort()).toEqual([".gitignore", "value.txt"]);
    expect(changes.patch).toContain("+second");
  } finally {
    removeCopy(review);
    removeCopy(build);
  }
});
