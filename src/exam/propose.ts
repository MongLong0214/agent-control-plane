import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadCases } from "./case.ts";
import { newRoot, removeCopy } from "./copy.ts";
import { modelArgs, modelEnv, prepareSurroundings, readRun, type ModelChoice } from "./model.ts";
import { ExamError, git, readJson, runJob } from "./proc.ts";
import type { Candidate, UnitResult } from "./run.ts";

/**
 * `agentctl exam propose`: one model run that reads the failed `practice` cases of the last measurement, the `work problem`
 * lines, the reasons of moves and the earlier candidates, and writes one change to the harness as a diff with its problem
 * and prediction. It never sees a `held_out` case or its result. It only proposes; `exam run --candidate` measures it.
 */

export interface ProposalInputs {
  failedPractice: { id: string; request: string; why: string }[];
  problems: string[];
  moves: string[];
  earlier: { problem: string; change: string; predicted: string; kept: boolean | null; why: string | null }[];
}

const REPLY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["problem", "prediction"],
  properties: { problem: { type: "string" }, prediction: { type: "string" } },
} as const;

/** The failed practice cases of the latest run that measured the present harness, with no held_out case in it. */
export const failedPractice = (stateDir: string, casesDir: string): ProposalInputs["failedPractice"] => {
  const practice = new Map(loadCases(casesDir).cases.filter((one) => one.split === "practice").map((one) => [one.id, one]));
  const root = join(stateDir, "exam");
  if (!existsSync(root)) return [];
  for (const run of readdirSync(root).sort().reverse()) {
    const finished = readJson<{ results: UnitResult[] }>(join(root, run, "verdict.json"));
    if (finished === null) continue;
    const present = finished.results.filter((one) => one.condition === "present" && practice.has(one.case));
    if (present.length === 0) continue;
    const ids = [...new Set(present.map((one) => one.case))];
    return ids.flatMap((id) => {
      const runs = present.filter((one) => one.case === id);
      if (runs.filter((one) => one.passed).length * 2 > runs.length) return [];
      return [{ id, request: practice.get(id)!.request, why: runs.find((one) => !one.passed)?.why ?? "" }];
    });
  }
  return [];
};

export const proposalPrompt = (inputs: ProposalInputs): string => [
  "The folder `flows/` is the harness the engine gives a coding agent: flows (YAML) and the brief of each step (Markdown).",
  "Read `notes.md` beside it: tasks the agent failed, problems it reported, why work was moved, and changes tried before with what came of them.",
  "Make exactly one change to the files in `flows/` that you expect to help most: one idea, which may touch several lines. Deleting text counts as a change, and a shorter harness that does as well is better.",
  "Change no other file. Then answer with the problem you are addressing and what you predict the change will do.",
  "",
  `${inputs.failedPractice.length} failed tasks, ${inputs.problems.length} reported problems, ${inputs.moves.length} moves, ${inputs.earlier.length} earlier changes are in notes.md.`,
].join("\n");

const notes = (inputs: ProposalInputs): string => [
  "# Failed tasks",
  ...inputs.failedPractice.map((one) => `## ${one.id}\n\nRequest:\n${one.request}\n\nWhat the check printed at the end:\n${one.why}\n`),
  "# Problems reported with `work problem`",
  ...inputs.problems.map((line) => `- ${line}`),
  "",
  "# Why work was moved",
  ...inputs.moves.map((line) => `- ${line}`),
  "",
  "# Changes tried before",
  ...inputs.earlier.map((one) => `## ${one.kept === null ? "not decided" : one.kept ? "kept" : "not kept"}: ${one.problem}\n\nPrediction: ${one.predicted}\n${one.why ? `Outcome: ${one.why}\n` : ""}\n\`\`\`diff\n${one.change}\n\`\`\`\n`),
].join("\n");

/** Reads a candidate file: free text before the first `diff --git` with `Problem:` and `Prediction:`, then the diff. */
export const parseCandidate = (text: string): Candidate => {
  const at = text.search(/^diff --git /m);
  if (at < 0) throw new ExamError("a candidate is a diff of flows/ (git diff format)");
  const head = text.slice(0, at);
  const problem = /^Problem:\s*([\s\S]*?)(?=^Prediction:|$(?![\s\S]))/m.exec(head)?.[1]?.trim() ?? "";
  const prediction = /^Prediction:\s*([\s\S]*)$/m.exec(head)?.[1]?.trim() ?? "";
  return { text: text.slice(at), problem: problem || "(not given)", prediction: prediction || "(not given)" };
};

export const propose = async (input: {
  stateDir: string; flowsDir: string; inputs: ProposalInputs; choice: ModelChoice; minutes: number; out: (line: string) => void; now?: () => Date;
}): Promise<string> => {
  const root = newRoot(true);
  try {
    prepareSurroundings(root);
    const work = join(root, "harness");
    mkdirSync(work);
    cpSync(input.flowsDir, join(work, "flows"), { recursive: true });
    git(work, ["init", "-q", "-b", "main"]);
    git(work, ["config", "user.name", "owner"]);
    git(work, ["config", "user.email", "owner@localhost"]);
    git(work, ["add", "-A"]);
    git(work, ["commit", "-q", "-m", "initial"]);
    writeFileSync(join(work, "notes.md"), notes(input.inputs));
    const at = (input.now ?? (() => new Date()))().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
    const dir = join(input.stateDir, "exam", "proposals", at);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "prompt.md"), proposalPrompt(input.inputs));
    writeFileSync(join(dir, "schema.json"), JSON.stringify(REPLY_SCHEMA));
    input.out("1 model run: a proposal");
    const end = await runJob(join(dir, "model"), {
      argv: [input.choice.command, ...modelArgs(input.choice, { root, cwd: work }, { last: join(dir, "model", "last.txt"), schema: join(dir, "schema.json") })],
      cwd: work, env: modelEnv(root), stdin: join(dir, "prompt.md"), limitMs: input.minutes * 60_000,
    });
    if (end === "lost") throw new ExamError("the proposal run stopped without an end");
    const reading = readRun(input.choice.provider, join(dir, "model"), end);
    if (reading.kind === "died") throw new ExamError(`the proposal run died: ${reading.why}`);
    const reply = (reading.structured ?? {}) as { problem?: unknown; prediction?: unknown };
    git(work, ["add", "-A", "flows"]);
    const diff = git(work, ["diff", "--cached", "--no-renames", "HEAD", "--", "flows"]);
    if (diff.trim() === "") throw new ExamError(`the proposal changed nothing in flows/; its answer: ${reading.text.slice(0, 300)}`);
    const file = join(dir, "candidate.diff");
    writeFileSync(file, `Problem: ${String(reply.problem ?? "(not given)").trim()}\nPrediction: ${String(reply.prediction ?? "(not given)").trim()}\n\n${diff}`);
    input.out(`wrote ${file}; measure it with: agentctl exam run --candidate ${file}`);
    return file;
  } finally {
    removeCopy({ root });
  }
};

/** The candidate's change, readable by the CLI. */
export const readCandidate = (path: string): Candidate => parseCandidate(readFileSync(path, "utf8"));
