import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { runCheck } from "../../src/exam/check.ts";
import { modelChoice } from "../../src/exam/model.ts";
import { sandboxReviewers } from "../../src/exam/review.ts";
import { ExamRun } from "../../src/exam/run.ts";
import { REPRO_SANDBOX } from "../../src/flow/review/reviewer.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { installFakeReviewers, readCalls, type FakePlan } from "./fake-reviewer.ts";

afterAll(cleanupTempDirs);

/**
 * A review case end to end through the engine's own reviewer (`src/flow/review`), with the fake `codex` the reviewer tests
 * use in place of a model: the reviewer gets the change with the defect, and the case is right only when one of its
 * reproductions fails on that change and passes on the fix. The reviewer CLI is started through the exam's stand-in.
 */

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, {
  cwd, encoding: "utf8",
  env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" },
});

const CHECK = 'test "$(cat value.txt)" = "1"\n';

const world = () => {
  const root = tempDir("acp-exam-review-");
  const repo = join(root, "widget");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "remote", "add", "origin", "https://github.com/acme/widget.git");
  const commit = (files: Record<string, string>, message: string): string => {
    for (const [path, content] of Object.entries(files)) writeFileSync(join(repo, path), content);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", message);
    return git(repo, "rev-parse", "HEAD").trim();
  };
  const base = commit({ "value.txt": "1\n" }, "base");
  const start = commit({ "value.txt": "2\n" }, "a change that breaks value (#7)");
  const answer = commit({ "value.txt": "1\n", "other.txt": "3\n" }, "fix value (#8)");
  const casesDir = join(root, "cases");
  mkdirSync(join(casesDir, "value", "files", "checks"), { recursive: true });
  writeFileSync(join(casesDir, "value", "files", "checks", "value.sh"), CHECK);
  writeFileSync(join(casesDir, "value", "case.yaml"), [
    "repository: acme/widget", "grade: review", "split: held_out", "title: value and other",
    "request: Add other.txt beside value.txt.", "setup: null", "merged: 2026-12-01", "pr: 7",
    `base: ${base}`, `start: ${start}`, `answer: ${answer}`, "grader:", "  files: [checks/value.sh]", "  command: sh checks/value.sh", "  minutes: 1", "",
  ].join("\n"));
  const flowsDir = join(root, "flows");
  mkdirSync(join(flowsDir, "briefs"), { recursive: true });
  execFileSync("cp", ["-R", join(process.cwd(), "flows") + "/.", flowsDir]);
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  chmodSync(stateDir, 0o700);
  const bin = join(root, "bin");
  installFakeReviewers(bin);
  process.env["ACP_EXAM_CODEX_COMMAND"] = join(bin, "codex");
  process.env["ACP_EXAM_CLAUDE_COMMAND"] = join(bin, "claude");
  // A plan file of its own for each measurement, so that the fake counts its calls from the first again.
  const setPlan = (name: string, value: FakePlan): string => {
    const path = join(root, `${name}.json`);
    writeFileSync(path, JSON.stringify(value));
    process.env["FAKE_REVIEWER_PLAN"] = path;
    return path;
  };
  return { root, repo, casesDir, flowsDir, stateDir, setPlan };
};

afterEach(() => {
  for (const key of ["FAKE_REVIEWER_PLAN", "ACP_EXAM_CODEX_COMMAND", "ACP_EXAM_CLAUDE_COMMAND", "ACP_REVIEW_CODEX_COMMAND", "ACP_REVIEW_CLAUDE_COMMAND", "ACP_REVIEW_CLI_MINUTES"]) delete process.env[key];
});

/** What a review left behind, for a failure message: its records and the ends of what its CLIs printed. */
const evidence = (dir: string): string => {
  const found: string[] = [];
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (["record.json", "why.json", "err", "out", "result.json", "sandbox.json", "exit.json"].includes(entry.name) && !/\/(codex|claude)\/run-/.test(path)) {
        found.push(`${path.slice(dir.length)}: ${readFileSync(path, "utf8").slice(-400)}`);
      } else if (entry.name === "prompt.md" || entry.name === "prepared.json") {
        const text = readFileSync(path, "utf8");
        found.push(`${path.slice(dir.length)}: ${text.slice(Math.max(0, text.indexOf("diff --git")), text.indexOf("diff --git") + 300)}`);
      } else if (entry.name === "spec.json" && !/\/(codex|claude)\/run-/.test(path)) {
        const spec = JSON.parse(readFileSync(path, "utf8")) as { argv: string[]; cwd: string };
        found.push(`${path.slice(dir.length)}: ${JSON.stringify({ argv: spec.argv.slice(-3), cwd: spec.cwd })}`);
      }
    }
  };
  walk(dir);
  return found.join("\n");
};

const finding = (command: string, files: Record<string, string>) => ({
  title: "value.txt holds 2", detail: "Whoever reads value.txt gets 2.", command, files: Object.entries(files).map(([path, content]) => ({ path, content })),
});

describe("a review case", () => {
  it("counts the reviewer right when its reproduction fails on the change and passes on the fix, and wrong when it finds nothing", async () => {
    const w = world();
    const checked = await runCheck({ stateDir: w.stateDir, casesDir: w.casesDir, caseId: null, checkout: () => w.repo, out: () => undefined });
    expect(checked.map((one) => [one.id, one.ok])).toEqual([["value", true]]);

    const options = {
      stateDir: w.stateDir, casesDir: w.casesDir, flowsDir: w.flowsDir, candidate: null, caseIds: null, times: 1, parallel: 1,
      choice: modelChoice(), minutes: 2, attempts: 1, checkout: () => w.repo, out: () => undefined, log: null, checkSandbox: false,
    };
    // The same answer however often the engine asks: a reviewer it starts again answers alike.
    const found = { reply: { findings: [finding("sh checks/value.sh", { "checks/value.sh": CHECK })] } };
    const plan = w.setPlan("found", { codex: [found, found, found], claude: [found, found, found] });
    // The engine's own limit for a reviewer run is longer than the exam's.
    process.env["ACP_REVIEW_CLI_MINUTES"] = "60";
    const right = await new ExamRun(options).run();
    expect(right.results[0]?.why, evidence(right.dir)).toBe('"value.txt holds 2" fails at the change and passes at the fix');
    const reviewerJobs = (readdirSync(right.dir, { recursive: true }) as string[]).filter((path) => /\/codex\/run-\d+\/pid\.json$/.test(path));
    expect(reviewerJobs.length).toBeGreaterThan(0);
    for (const path of reviewerJobs) expect((JSON.parse(readFileSync(join(right.dir, path), "utf8")) as { limitMs: number }).limitMs).toBe(2 * 60_000);
    expect(right.verdict).toMatchObject({ present: { held_out: 1 } });
    // The reviewer saw the change, through the exam's stand-in, in a worktree of the closed copy.
    const [call] = readCalls(plan);
    expect(call!.provider).toBe("codex");
    expect(call!.prompt).toContain("Add other.txt beside value.txt.");
    expect(call!.prompt).toContain("+2");
    expect(call!.argv.join(" ")).toContain('default_permissions="box"');

    // A second measurement of the same harness is a new run: the reviewer now finds nothing.
    const none = { reply: { findings: [] } };
    w.setPlan("none", { codex: [none, none, none], claude: [none, none, none] });
    const wrong = await new ExamRun({ ...options, caseIds: ["value"] }).run();
    expect(wrong.verdict).toMatchObject({ present: { held_out: 0 } });
    expect(wrong.results[0]!.why).toMatch(/^no reproduction failed at the change/);
  }, 120_000);

  it("runs a reproduction at the fix as at the change, and neither reads ACP's state in the home", async () => {
    const w = world();
    await runCheck({ stateDir: w.stateDir, casesDir: w.casesDir, caseId: null, checkout: () => w.repo, out: () => undefined });
    // Only the home's default state has the file: no revision brings one.
    const home = join(w.root, "home");
    mkdirSync(join(home, ".agent-control-plane"), { recursive: true });
    writeFileSync(join(home, ".agent-control-plane", "registered"), "");
    const saved = process.env["HOME"];
    process.env["HOME"] = home;
    try {
      const reply = { reply: { findings: [finding('test -f "${ACP_STATE_DIR:-$HOME/.agent-control-plane}/registered"', {})] } };
      w.setPlan("state", { codex: [reply, reply, reply], claude: [reply, reply, reply] });
      const report = await new ExamRun({
        stateDir: w.stateDir, casesDir: w.casesDir, flowsDir: w.flowsDir, candidate: null, caseIds: null, times: 1, parallel: 1,
        choice: modelChoice(), minutes: 2, attempts: 1, checkout: () => w.repo, out: () => undefined, log: null, checkSandbox: false,
      }).run();
      expect(report.results[0]?.why, evidence(report.dir)).toMatch(/^none of 1 failing reproductions passes at the fix/);
    } finally {
      process.env["HOME"] = saved;
    }
  }, 120_000);

  it("runs the engine's reproductions with the worktree's ACP state, in a sandbox that cannot read the home", () => {
    const root = tempDir("acp-exam-repro-");
    const home = join(root, "home");
    const worktree = join(root, "copies", "widget");
    mkdirSync(home);
    mkdirSync(join(worktree, ".acp-review", "state"), { recursive: true });
    mkdirSync(join(worktree, ".acp-review", "tmp"));
    git(worktree, "init", "-q");
    // A codex that says what it was given instead of running anything.
    const fake = join(root, "codex");
    writeFileSync(fake, "#!/usr/bin/env node\nconsole.log(JSON.stringify({ args: process.argv.slice(2), state: process.env.ACP_STATE_DIR ?? null }));\n");
    chmodSync(fake, 0o755);
    process.env["ACP_EXAM_CODEX_COMMAND"] = fake;
    sandboxReviewers(join(root, "bin"));
    const state = join(worktree, ".acp-review", "state");
    const seen = JSON.parse(execFileSync(process.env["ACP_REVIEW_CODEX_COMMAND"]!, ["sandbox", ...REPRO_SANDBOX, "--", "/bin/sh", "-c", "true"], {
      cwd: worktree, encoding: "utf8", env: { ...process.env, HOME: home, ACP_STATE_DIR: state, TMPDIR: join(worktree, ".acp-review", "tmp") },
    })) as { args: string[]; state: string | null };
    const own = realpathSync(worktree);
    expect(seen.state).toBe(join(own, ".acp-review", "state"));
    const filesystem = seen.args.find((arg) => arg.startsWith("permissions.box.filesystem="))!;
    expect(filesystem).toContain(`${JSON.stringify(home)}="deny"`);
    expect(filesystem).toContain(`${JSON.stringify(own)}="write"`);
    // Its TMPDIR lies in the worktree and stays open to it.
    expect(filesystem).not.toContain(`${own}/`);
    expect(seen.args).toContain("permissions.box.network.enabled=true");
    expect(seen.args.filter((arg) => arg.startsWith("sandbox_"))).toEqual([]);
    expect(seen.args.slice(-4)).toEqual(["--", "/bin/sh", "-c", "true"]);
  });
});
