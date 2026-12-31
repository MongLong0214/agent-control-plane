import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

import { parse } from "yaml";
import { z } from "zod";

/**
 * The project file the CEO writes for a new project (docs/prd/FLOW_ENGINE_PRD.md §6.4): what `agentctl project create`
 * publishes and what `agentctl cto create` gives the new CTO. Everything outside `private` is public text: it goes to
 * GitHub. `private.notes` is for the new CTO alone.
 *
 * Two refusals only: a file that cannot be read (unreadable, not YAML, or not this shape, every mistake named at once),
 * and a sentence of `private.notes` that also stands in the public text.
 */

const text = z.string().trim().min(1);

export const projectFileSchema = z.object({
  /** The repository's name, and the project's unless `project` says otherwise. */
  name: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/u, "a repository name: letters, digits, '.', '_' or '-'").refine((name) => name !== "." && name !== "..", "not . or .."),
  /** The GitHub account; the one `gh` is signed in as when absent. */
  owner: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/u, "a GitHub account name").optional(),
  /** The ACP project, by id or name; `name` when absent. The engine's project item names its own instead. */
  project: text.optional(),
  visibility: z.enum(["private", "public"]),
  description: text,
  requirements: z.array(text).default([]),
  milestones: z.array(z.object({
    title: text,
    description: z.string().default(""),
    due: z.string().refine((due) => !Number.isNaN(Date.parse(due)), "a date, like 2027-01-31").optional(),
  }).strict()).default([]),
  issues: z.array(z.object({
    title: text,
    body: z.string().default(""),
    milestone: text.optional(),
    labels: z.array(text).default([]),
  }).strict()).default([]),
  labels: z.array(z.object({
    name: text,
    color: z.string().regex(/^[0-9a-fA-F]{6}$/u, "six hex digits").default("ededed"),
    description: z.string().default(""),
  }).strict()).default([]),
  /** README.md; made from the description and requirements when absent. */
  readme: text.optional(),
  /** docs/PRD.md; made from the description, requirements and milestones when absent. */
  prd: text.optional(),
  private: z.object({ notes: z.union([z.string(), z.array(z.string())]).default("") }).strict().default({}),
}).strict();

export type ProjectFile = z.infer<typeof projectFileSchema>;

export type ReadProjectFile =
  | { ok: true; file: ProjectFile; notes: string }
  | { ok: false; problems: string[] };

const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
/** A title as the schema keeps it: trimmed. */
const trimmed = (value: unknown): string | null => (typeof value === "string" ? value.trim() : null);

/** The text of `private.notes`, a list joined by lines, read from whatever the file holds. */
const notesOf = (raw: unknown): string => {
  const notes = record(record(raw)["private"])["notes"];
  return (Array.isArray(notes) ? notes.filter((one) => typeof one === "string").join("\n") : typeof notes === "string" ? notes : "").trim();
};

/** Checks across fields, read from whatever the file holds and compared as the schema keeps them, beside the shape's mistakes. */
const crossProblems = (raw: unknown): string[] => {
  const top = record(raw);
  const titles = list(top["milestones"]).map((one) => trimmed(record(one)["title"])).filter((title): title is string => title !== null);
  const problems: string[] = [];
  titles.forEach((title, at) => {
    if (titles.indexOf(title) !== at) problems.push(`milestones[${at}].title: ${title} is already the title of another milestone`);
  });
  const issueTitles: string[] = [];
  list(top["issues"]).forEach((one, at) => {
    const issue = record(one);
    const milestone = trimmed(issue["milestone"]);
    if (milestone !== null && !titles.includes(milestone)) problems.push(`issues[${at}].milestone: ${milestone} is not the title of a milestone in this file`);
    const title = trimmed(issue["title"]);
    if (title !== null) {
      if (issueTitles.includes(title)) problems.push(`issues[${at}].title: ${title} is already the title of another issue`);
      issueTitles.push(title);
    }
  });
  return problems;
};

/** Every string of the file that may reach GitHub, with where it stands: all of it but `private` and `project`. */
const publicStrings = (raw: unknown): Array<[string, string]> => {
  // A YAML alias can name the list it stands in: each object is walked once.
  const seen = new Set<object>();
  const walk = (value: unknown, path: string): Array<[string, string]> => {
    if (typeof value === "string") return [[path, value]];
    if (value === null || typeof value !== "object" || seen.has(value)) return [];
    seen.add(value);
    return Array.isArray(value) ? value.flatMap((one, at) => walk(one, `${path}[${at}]`))
      : Object.entries(value).flatMap(([key, one]) => walk(one, `${path}.${key}`));
  };
  return Object.entries(record(raw)).filter(([key]) => key !== "private" && key !== "project").flatMap(([key, value]) => walk(value, key));
};

const plain = (value: string): string => value.toLowerCase().replace(/\s+/gu, " ").trim();
const LETTER = /[\p{L}\p{N}]/u;
const lettersOf = (text: string): number => (text.match(/[\p{L}\p{N}]/gu) ?? []).length;
/** Letters, digits and signs: everything but blanks, so ACME-123-45 is eleven long. */
const lengthOf = (text: string): number => text.replace(/\s+/gu, "").length;
const HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/u;

/**
 * Whether `wanted` stands in `text`: one of ten characters or more anywhere, a shorter one as words of its own. Korean puts
 * a particle right after any word without a space (삼성과, ACME-12를), so Hangul after it does not matter, whatever it ends in;
 * and one that ends in Hangul is a word of its own whatever follows (오로라API, 오로라2차).
 */
const standsIn = (text: string, wanted: string): boolean => {
  if (lengthOf(wanted) >= 10) return text.includes(wanted);
  const endsInHangul = HANGUL.test(wanted.at(-1) ?? "");
  for (let at = text.indexOf(wanted); at !== -1; at = text.indexOf(wanted, at + 1)) {
    const after = text[at + wanted.length] ?? " ";
    if (!LETTER.test(text[at - 1] ?? " ") && (endsInHangul || !LETTER.test(after) || HANGUL.test(after))) return true;
  }
  return false;
};

/**
 * The sentences of the notes that stand in a string that may reach GitHub, whatever its field. A sentence ends at . ! ?
 * (or their full-width forms) or a line, and is looked for with case and spacing aside. Every sentence of two
 * letters or more counts, short ones too: a common word in the notes can then stop a file, and the CEO rewords one of the
 * two, which costs less than a private sentence made public.
 */
export const privateInPublic = (raw: unknown, notes: string): string[] => {
  const sentences = notes.split(/(?<=[.!?。！？])\s+|\n+/u)
    .map((one) => one.replace(/^\s*(?:[-*•]|\d+[.)])\s+/u, "").trim())
    .filter((one) => lettersOf(one) >= 2);
  const fields = publicStrings(raw).map(([field, value]) => [field, plain(value)] as const);
  return [...new Set(sentences)].flatMap((sentence) => {
    const wanted = plain(sentence).replace(/[.!?。！？]+$/u, "");
    const found = fields.filter(([, value]) => standsIn(value, wanted)).map(([field]) => field);
    return found.length === 0 ? [] : [`private.notes says "${sentence}", and so does the public ${found.join(", ")}; take it out of one of them`];
  });
};

/** Reads and checks a project file: its path, or its YAML text itself when no file has that name and it has lines. */
export const readProjectFile = (pathOrText: string): ReadProjectFile => {
  let source: string;
  if (existsSync(pathOrText) || !pathOrText.includes("\n")) {
    try {
      source = readFileSync(pathOrText, "utf8");
    } catch (error) {
      return { ok: false, problems: [`${pathOrText} cannot be read: ${(error as Error).message}`] };
    }
  } else {
    source = pathOrText;
  }
  let raw: unknown;
  try {
    raw = parse(source);
  } catch (error) {
    return { ok: false, problems: [`the file is not YAML: ${(error as Error).message}`] };
  }
  const parsed = projectFileSchema.safeParse(raw);
  const notes = notesOf(raw);
  // Every problem at once: the shape, the fields together and a private sentence made public.
  const problems = [
    ...(parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join(".") || "file"}: ${issue.message}`)),
    ...crossProblems(raw),
    ...privateInPublic(raw, notes),
  ];
  return parsed.success && problems.length === 0 ? { ok: true, file: parsed.data, notes } : { ok: false, problems };
};

const bullets = (lines: readonly string[]): string[] => lines.map((line) => `- ${line}`);

/** README.md: the file's own, or the description and requirements. */
export const readmeOf = (file: ProjectFile): string => `${file.readme ?? [
  `# ${file.name}`, "", file.description, "",
  ...(file.requirements.length > 0 ? ["## Requirements", "", ...bullets(file.requirements), ""] : []),
  "## Branches", "", "`dev` is the default branch, where work is merged. `main` carries releases.",
].join("\n")}`.trimEnd() + "\n";

/** docs/PRD.md: the file's own, or the goal, requirements and milestones. */
export const prdOf = (file: ProjectFile): string => `${file.prd ?? [
  `# ${file.name}`, "", "## Goal", "", file.description, "",
  ...(file.requirements.length > 0 ? ["## Requirements", "", ...bullets(file.requirements), ""] : []),
  ...(file.milestones.length > 0
    ? ["## Milestones", "", ...file.milestones.map((one) => `- **${one.title}**${one.description.trim() === "" ? "" : ` — ${one.description.trim()}`}`), ""]
    : []),
  "## Not in scope", "", "Anything the goal above does not name.",
].join("\n")}`.trimEnd() + "\n";

/** The line in an issue's body that says which issue of the file it is, invisible where GitHub renders it. */
export const issueMarker = (title: string): string =>
  `<!-- acp-issue ${createHash("sha256").update(title).digest("hex").slice(0, 16)} -->`;
