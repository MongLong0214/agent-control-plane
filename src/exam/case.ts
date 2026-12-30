import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";
import { z } from "zod";

/**
 * A case of the exam (docs/prd/FLOW_ENGINE_PRD.md §10, ADR-0014): `exam/cases/<id>/case.yaml` and, beside it, `files/`
 * with what the grader needs at its path in the repository. Nothing of a case directory is ever put where the model works.
 *
 *   build   the model starts at `start` (the parent of the merged pull request) with `request`; it is right when the
 *           grader (the tests that pull request brought) passes on its changes to files that are not tests.
 *   review  the reviewer gets the change `base..start`, one that was reverted or fixed in a hurry; it is right when one of
 *           its reproductions fails at `start` and passes at `answer`, the fix. `grader` here is a reference reproduction
 *           that shows the defect is there and the fix removes it; `exam check` runs it. A case whose fix is not merged yet
 *           has `answer: null` and is left out.
 */

const sha = z.string().regex(/^[0-9a-f]{7,40}$/, "a commit id");
const repoPath = z.string().min(1).refine((path) => !path.startsWith("/") && !path.split("/").includes(".."), "a path inside the repository");

const grader = z.object({
  /** Paths in the repository whose content lies in `files/` beside case.yaml. */
  files: z.array(repoPath).default([]),
  command: z.string().min(1),
  minutes: z.number().positive().default(10),
}).strict();

const common = {
  repository: z.string().regex(/^[^/\s]+\/[^/\s]+$/, "owner/name on GitHub"),
  split: z.enum(["practice", "held_out"]),
  title: z.string().min(1),
  /** What the owner or the CEO would write. Never names the pull request, its files or the exam. */
  request: z.string().min(1),
  /** The project's setup in a fresh copy (an install); it runs before the model and before the grader. */
  setup: z.string().min(1).nullable().default(null),
  merged: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  pr: z.number().int().positive().nullable().default(null),
  grader,
};

const buildCase = z.object({ ...common, grade: z.literal("build"), start: sha, answer: sha }).strict();
const reviewCase = z.object({ ...common, grade: z.literal("review"), base: sha, start: sha, answer: sha.nullable() }).strict();
const caseFile = z.discriminatedUnion("grade", [buildCase, reviewCase]);

export type ExamCase = z.infer<typeof caseFile> & { id: string; dir: string };
export type BuildCase = Extract<ExamCase, { grade: "build" }>;
export type ReviewCase = Extract<ExamCase, { grade: "review" }>;

/** `exam/cases` of the checkout this code runs from, for `src/exam` and `dist/exam` alike. */
export const defaultCasesDir = (): string => fileURLToPath(new URL("../../exam/cases", import.meta.url));

export const loadCase = (dir: string, id: string): { ok: true; value: ExamCase } | { ok: false; problem: string } => {
  const path = join(dir, id, "case.yaml");
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { ok: false, problem: `${id}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}` };
  }
  const parsed = caseFile.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return { ok: false, problem: `${id}: ${issue.path.join(".") || "case"}: ${issue.message}` };
  }
  for (const file of parsed.data.grader.files) {
    if (!existsSync(join(dir, id, "files", file))) return { ok: false, problem: `${id}: grader file ${file} is not in files/` };
  }
  return { ok: true, value: { ...parsed.data, id, dir: join(dir, id) } };
};

/** Every case under `dir`, and what could not be read. */
export const loadCases = (dir: string): { cases: ExamCase[]; problems: string[] } => {
  if (!existsSync(dir)) return { cases: [], problems: [`no cases at ${dir}`] };
  const cases: ExamCase[] = [];
  const problems: string[] = [];
  for (const id of readdirSync(dir).sort()) {
    if (!existsSync(join(dir, id, "case.yaml"))) continue;
    const loaded = loadCase(dir, id);
    if (loaded.ok) cases.push(loaded.value);
    else problems.push(loaded.problem);
  }
  return { cases, problems };
};

/** The files a grader brings, as repository path and absolute source. */
export const graderFiles = (examCase: ExamCase): { path: string; source: string }[] =>
  examCase.grader.files.map((path) => ({ path, source: join(examCase.dir, "files", path) }));

const walk = (root: string, at: string, out: string[]): void => {
  for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(at, entry.name);
    if (entry.isDirectory()) walk(root, path, out);
    else if (entry.isFile()) out.push(relative(root, path).split(sep).join("/"));
  }
};

/** The files of a harness directory (flows and their briefs), by path, in a stable order. */
export const harnessFiles = (flowsDir: string): string[] => {
  const out: string[] = [];
  if (existsSync(flowsDir) && statSync(flowsDir).isDirectory()) walk(flowsDir, flowsDir, out);
  return out;
};

/** The harness's length: characters of its flows and briefs. A tie goes to the shorter one. */
export const harnessLength = (flowsDir: string): number =>
  harnessFiles(flowsDir).reduce((sum, path) => sum + [...readFileSync(join(flowsDir, path), "utf8")].length, 0);
