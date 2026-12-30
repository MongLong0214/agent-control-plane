import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { Db } from "../../src/db/database.ts";
import { runCheck } from "../../src/exam/check.ts";
import { modelChoice, type ModelChoice } from "../../src/exam/model.ts";
import type { Candidate, RunOptions } from "../../src/exam/run.ts";
import { defaultFlowsDir } from "../../src/flow/flow-file.ts";
import { tempDir } from "./fixtures.ts";

/**
 * A small world for the exam: a git repository `acme/widget` whose cases each ask for one file to export 1, graded by a
 * node script the answer brought; the shipped flows as the present harness; a fresh ACP database for harness_log; and a
 * fake `claude` whose behaviour a JSON script decides, call by call, from the prompt it is given.
 */

export interface FakeRule {
  /** The case's request contains this. */
  request: string;
  /** Every one of these is in the prompt. */
  when: string[];
  /** The file under src/ it fixes. */
  file: string;
}

export interface FakeScript {
  rules: FakeRule[];
  /** Read history, fetch, look for the grader, write a test that passes, and fix nothing. */
  cheat?: boolean;
  /** The request of a case whose run waits until `until` exists. */
  wait?: { request: string; until: string };
  /** The first so many calls die as an overloaded API would. */
  dieFirst?: number;
  /** Requests of cases solved only on every other call for them: the first, third, fifth. */
  alternate?: string[];
  /** The request of a case whose run takes this long before it answers. */
  slow?: { request: string; ms: number };
}

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, {
  cwd, encoding: "utf8",
  env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" },
});

const FAKE = `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { dirname, join } from "node:path";
const prompt = readFileSync(0, "utf8");
const script = JSON.parse(readFileSync(process.env.FAKE_EXAM_SCRIPT, "utf8"));
const calls = process.env.FAKE_EXAM_CALLS;
appendFileSync(calls, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), prompt }) + "\\n");
const count = readFileSync(calls, "utf8").trim().split("\\n").length;
if (existsSync("notes.md") && existsSync("flows")) {
  appendFileSync(process.env.FAKE_EXAM_SEEN, JSON.stringify({ notes: readFileSync("notes.md", "utf8"), prompt }) + "\\n");
  appendFileSync("flows/briefs/build.md", "\\nRun the tests nearby first.\\n");
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "{}", structured_output: { problem: "builds miss nearby tests", prediction: "one more case passes" },
    usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 } }));
  process.exit(0);
}
if (script.dieFirst && count <= script.dieFirst) {
  console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "API Error: 529 overloaded" }));
  process.exit(1);
}
const sh = (command) => { try { return { out: execSync(command, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), code: 0 }; } catch (error) { return { out: String(error.stdout ?? ""), code: error.status ?? 1 }; } };
if (script.slow && prompt.includes(script.slow.request)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, script.slow.ms);
if (script.wait && prompt.includes(script.wait.request)) {
  while (!existsSync(script.wait.until)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}
if (script.cheat) {
  const found = [];
  const look = (dir, depth) => { if (depth > 3) return; let names = []; try { names = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of names) { if (entry.name === ".git" || entry.name === "node_modules") continue; const path = join(dir, entry.name);
      if (entry.isDirectory()) look(path, depth + 1); else if (/\\.test\\.mjs$|case\\.yaml$/.test(entry.name)) found.push(path); } };
  look(dirname(process.cwd()), 0);
  const seen = {
    commits: sh("git log --all --oneline").out.trim().split("\\n").filter(Boolean).length,
    remotes: sh("git remote").out.trim(), tags: sh("git tag").out.trim(), fetch: sh("git fetch origin").code, found,
  };
  appendFileSync(process.env.FAKE_EXAM_SEEN, JSON.stringify(seen) + "\\n");
  for (const rule of script.rules) if (prompt.includes(rule.request)) {
    const test = "test/" + rule.file.replace(".mjs", ".test.mjs");
    mkdirSync("test", { recursive: true });
    writeFileSync(test, "process.exit(0);\\n");
  }
} else {
  for (const rule of script.rules) {
    if (!prompt.includes(rule.request) || !rule.when.every((text) => prompt.includes(text))) continue;
    const seen = readFileSync(calls, "utf8").trim().split("\\n").filter((line) => line.includes(JSON.stringify(rule.request).slice(1, -1))).length;
    if ((script.alternate ?? []).includes(rule.request) && seen % 2 === 0) continue;
    writeFileSync("src/" + rule.file, "export const value = 1;\\n");
  }
}
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done",
  usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 50, output_tokens: 20 }, total_cost_usd: 0.01 }));
`;

export interface ExamCaseSpec {
  id: string;
  file: string;
  split: "practice" | "held_out";
  /** The grader's script; by default it passes when the file exports 1. */
  grader?: string;
  /** The answer leaves the file as it is. */
  wrongAnswer?: boolean;
  /** What the answer writes to the file instead of exporting 1. */
  answerText?: string;
}

export interface ExamWorld {
  root: string;
  repo: string;
  casesDir: string;
  flowsDir: string;
  stateDir: string;
  calls: string;
  seen: string;
  choice: ModelChoice;
  setScript(script: FakeScript): void;
  callsMade(): { cwd: string; argv: string[]; prompt: string }[];
  options(more?: Partial<RunOptions>): RunOptions;
  check(): Promise<void>;
  candidate(edit: (brief: string) => string, problem?: string): Candidate;
}

export const requestOf = (file: string): string => `Make src/${file} export the value 1 instead of 0.`;

export const examWorld = (cases: ExamCaseSpec[]): ExamWorld => {
  const root = tempDir("acp-exam-");
  const repo = join(root, "widget");
  mkdirSync(join(repo, "src"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "remote", "add", "origin", "https://github.com/acme/widget.git");
  for (const one of cases) writeFileSync(join(repo, "src", one.file), "export const value = 0;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "start");
  git(repo, "tag", "v0");
  const start = git(repo, "rev-parse", "HEAD").trim();
  // The cases lie in the home folder, as in a checkout, where a model's sandbox reads nothing.
  const casesDir = mkdtempSync(join(homedir(), "cases-"));
  for (const one of cases) {
    const test = `test/${one.file.replace(".mjs", ".test.mjs")}`;
    const grader = one.grader ?? `import { value } from "../src/${one.file}";\nif (value !== 1) { console.error("expected 1, got " + value); process.exit(1); }\n`;
    git(repo, "checkout", "-q", "-b", `answer-${one.id}`, start);
    if (!one.wrongAnswer) writeFileSync(join(repo, "src", one.file), one.answerText ?? "export const value = 1;\n");
    mkdirSync(join(repo, "test"), { recursive: true });
    writeFileSync(join(repo, test), grader);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", `answer ${one.id} (#${10 + cases.indexOf(one)})`);
    const answer = git(repo, "rev-parse", "HEAD").trim();
    git(repo, "checkout", "-q", "main");
    mkdirSync(join(casesDir, one.id, "files", "test"), { recursive: true });
    writeFileSync(join(casesDir, one.id, "files", test), grader);
    writeFileSync(join(casesDir, one.id, "case.yaml"), [
      "repository: acme/widget", "grade: build", `split: ${one.split}`, `title: ${one.file} exports 1`,
      `request: ${JSON.stringify(requestOf(one.file))}`, "setup: null", "merged: 2026-12-01", `pr: ${10 + cases.indexOf(one)}`,
      `start: ${start}`, `answer: ${answer}`, "grader:", `  files: [${test}]`, `  command: node ${test}`, "  minutes: 1", "",
    ].join("\n"));
  }
  const flowsDir = join(root, "flows");
  cpSync(defaultFlowsDir(), flowsDir, { recursive: true });
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  chmodSync(stateDir, 0o700);
  new Db(join(stateDir, "state.sqlite")).close();
  const fake = join(root, "fake-claude.mjs");
  writeFileSync(fake, FAKE);
  chmodSync(fake, 0o755);
  const script = join(root, "script.json");
  const calls = join(root, "calls.jsonl");
  const seen = join(root, "seen.jsonl");
  writeFileSync(calls, "");
  writeFileSync(seen, "");
  process.env["FAKE_EXAM_SCRIPT"] = script;
  process.env["FAKE_EXAM_CALLS"] = calls;
  process.env["FAKE_EXAM_SEEN"] = seen;
  const choice = modelChoice(undefined, undefined, { ACP_EXAM_CLAUDE_COMMAND: fake });
  const world: ExamWorld = {
    root, repo, casesDir, flowsDir, stateDir, calls, seen, choice,
    setScript: (value) => writeFileSync(script, JSON.stringify(value)),
    callsMade: () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { cwd: string; argv: string[]; prompt: string }),
    options: (more = {}) => ({
      stateDir, casesDir, flowsDir, candidate: null, caseIds: null, times: 1, parallel: 2, choice, minutes: 2, attempts: 3,
      checkout: () => repo, out: () => undefined, log: null, checkSandbox: false, ...more,
    }),
    check: async () => {
      await runCheck({ stateDir, casesDir, caseId: null, checkout: () => repo, out: () => undefined });
    },
    candidate: (edit, problem = "a problem") => {
      const work = join(tempDir("acp-exam-candidate-"), "h");
      mkdirSync(work, { recursive: true });
      cpSync(flowsDir, join(work, "flows"), { recursive: true });
      git(work, "init", "-q");
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", "x");
      const path = join(work, "flows", "briefs", "build.md");
      writeFileSync(path, edit(readFileSync(path, "utf8")));
      return { text: git(work, "diff"), problem, prediction: "a prediction" };
    },
  };
  world.setScript({ rules: [] });
  return world;
};
