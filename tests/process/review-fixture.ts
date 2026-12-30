import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import type { ReviewRecord, ReviewRequest } from "../../src/flow/review/index.ts";
import { installFakeReviewers, readCalls, type FakeCall, type FakePlan } from "./fake-reviewer.ts";

/**
 * A repository for review tests: a bare `origin`, the project's checkout cloned from it, and a writer's clone that pushes
 * pull request heads as `refs/pull/<n>/head` only, so the checkout has to fetch each head it reviews. Fake reviewers are
 * the configured `codex` and `claude`.
 */
export interface ReviewFixture {
  root: string;
  checkout: string;
  writer: string;
  plan: string;
  main: string;
  /** Commits files on the writer's current branch; returns the commit. */
  commit: (files: Record<string, string>, message?: string) => string;
  /** Pushes the writer's HEAD as the pull request's head. */
  pushPr: (pr?: number) => string;
  /** Pushes the writer's HEAD to `main`. */
  pushMain: () => string;
  /** Runs git in the writer's clone. */
  git: (...args: string[]) => string;
  writePlan: (plan: FakePlan) => void;
  calls: () => FakeCall[];
  /** The review worktrees git still knows in the checkout. */
  reviewWorktrees: () => string[];
  request: (head: string, previous?: ReviewRecord[], extra?: Partial<ReviewRequest>) => ReviewRequest;
  close: () => void;
}

const run = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=Writer", "-c", "user.email=writer@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, stdio: ["ignore", "pipe", "pipe"],
  }).trim();

export const reviewFixture = (files: Record<string, string> = { "value.txt": "1\n" }): ReviewFixture => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review-test-")));
  const origin = join(root, "origin.git");
  run(root, "init", "--quiet", "--bare", "-b", "main", origin);
  const writer = join(root, "writer");
  run(root, "clone", "--quiet", origin, writer);
  run(writer, "checkout", "--quiet", "-b", "main");
  const commit = (changes: Record<string, string>, message = "change"): string => {
    for (const [path, content] of Object.entries(changes)) {
      mkdirSync(join(writer, path, ".."), { recursive: true });
      writeFileSync(join(writer, path), content);
    }
    run(writer, "add", "-A");
    run(writer, "commit", "--quiet", "--allow-empty", "-m", message);
    return run(writer, "rev-parse", "HEAD");
  };
  const main = commit(files, "base");
  run(writer, "push", "--quiet", "origin", "main");
  const checkout = join(root, "checkout");
  run(root, "clone", "--quiet", origin, checkout);
  run(writer, "checkout", "--quiet", "-b", "feature");
  const bin = join(root, "bin");
  installFakeReviewers(bin);
  const plan = join(root, "plan.json");
  writeFileSync(plan, "{}");
  const reviewWorktrees = (): string[] =>
    run(checkout, "worktree", "list", "--porcelain").split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length))
      .filter((path) => basename(path).startsWith("acp-review-"));
  const saved = { ...process.env };
  process.env["FAKE_REVIEWER_PLAN"] = plan;
  process.env["ACP_REVIEW_CODEX_COMMAND"] = join(bin, "codex");
  process.env["ACP_REVIEW_CLAUDE_COMMAND"] = join(bin, "claude");
  return {
    root, checkout, writer, plan, main, commit,
    pushPr: (pr = 7) => {
      run(writer, "push", "--quiet", "--force", "origin", `HEAD:refs/pull/${pr}/head`);
      return run(writer, "rev-parse", "HEAD");
    },
    pushMain: () => {
      run(writer, "push", "--quiet", "--force", "origin", "HEAD:main");
      return run(writer, "rev-parse", "HEAD");
    },
    git: (...args) => run(writer, ...args),
    writePlan: (next) => writeFileSync(plan, JSON.stringify(next)),
    calls: () => readCalls(plan),
    reviewWorktrees,
    request: (head, previous = [], extra = {}) => ({
      step: "w1.5", repository: { checkout, name: "owner/project" }, pr: 7, base: "main", head, request: "값을 2로 바꾼다.",
      writer: "claude", previous, dir: join(root, "reviews", `${head.slice(0, 8)}-${previous.length}`), ...extra,
    }),
    close: () => {
      // A failed test may leave review worktrees outside the root; they go with it.
      for (const path of reviewWorktrees()) {
        rmSync(path, { recursive: true, force: true });
        rmSync(`${path}.owner`, { force: true });
      }
      for (const key of ["FAKE_REVIEWER_PLAN", "ACP_REVIEW_CODEX_COMMAND", "ACP_REVIEW_CLAUDE_COMMAND", "ACP_REVIEW_CLI_MINUTES", "ACP_REVIEW_CODEX_MODEL"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(root, { recursive: true, force: true });
      // Owner notes of this root's work, where a killed review left one without its worktree.
      const owners = join(realpathSync(tmpdir()), "acp-review");
      for (const name of existsSync(owners) ? readdirSync(owners) : []) {
        if (name.endsWith(".owner") && readFileSync(join(owners, name), "utf8").startsWith(root)) rmSync(join(owners, name), { force: true });
      }
    },
  };
};

/** A finding as the reviewer writes it. */
export const defect = (title: string, command: string, files: Record<string, string> = {}, detail = `${title}: 쓰는 사람이 틀린 값을 본다.`) => ({
  title, detail, command, files: Object.entries(files).map(([path, content]) => ({ path, content })),
});

export const opinion = (title: string) => ({ title, detail: `${title}.`, command: null, files: [] });

/** A reproduction that fails while `file` does not hold `expected`. */
export const valueCheck = (expected: string, file = "value.txt") =>
  defect(`${file}는 ${expected}이어야 한다`, `sh checks/${file}.sh`, { [`checks/${file}.sh`]: `test "$(cat ${file})" = "${expected}"\n` });

/** The work settings in the checkout. */
export const workSettings = (fixture: ReviewFixture, yaml: string): void => {
  mkdirSync(join(fixture.checkout, ".agent-control-plane"), { recursive: true });
  writeFileSync(join(fixture.checkout, ".agent-control-plane", "work.yaml"), yaml);
};
