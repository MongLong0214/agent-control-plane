import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, expect, it } from "vitest";

import { addCase } from "../../src/exam/add.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/**
 * `agentctl exam add` in a partial clone that lacks the grader's file: it fails, since the exam fetches nothing into a
 * checkout, and leaves nothing in the cases folder, so the same command works once the checkout has the file.
 */
it("leaves nothing behind when it fails, so the next try writes the case", () => {
  const root = tempDir("acp-exam-add-");
  const origin = join(root, "origin");
  const checkout = join(root, "partial");
  const casesDir = join(root, "cases");
  mkdirSync(join(origin, "test"), { recursive: true });
  mkdirSync(casesDir);
  git(origin, "init", "-q", "-b", "main");
  git(origin, "config", "uploadpack.allowFilter", "true");
  git(origin, "commit", "-q", "--allow-empty", "-m", "base");
  writeFileSync(join(origin, "test", "a.mjs"), "process.exit(0);\n");
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", "add a test");
  const mergeCommit = git(origin, "rev-parse", "HEAD");
  git(root, "clone", "-q", "--no-checkout", "--filter=blob:none", pathToFileURL(origin).href, checkout);
  const add = (): string => addCase({
    checkout, casesDir, itemRequest: null, out: () => undefined,
    pull: { repository: "acme/widget", number: 1, title: "Update", body: "", mergedAt: "2026-12-01", mergeCommit },
  });

  expect(add).toThrow(/git show .*test\/a\.mjs failed/);
  expect(readdirSync(casesDir)).toEqual([]);

  // Its owner brings the file into the checkout; the same command now writes the case.
  git(checkout, "checkout", "-q", "-f", "main");
  expect(add()).toBe("widget-1");
  expect(existsSync(join(casesDir, "widget-1", "case.yaml"))).toBe(true);
  expect(existsSync(join(casesDir, "widget-1", "files", "test", "a.mjs"))).toBe(true);
  expect(readdirSync(casesDir)).toEqual(["widget-1"]);
});
