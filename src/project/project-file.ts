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
  /** The ACP project, by id or name; `name` when absent. */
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

/** The text of `private.notes`, a list joined by lines. */
const notesOf = (file: ProjectFile): string => (Array.isArray(file.private.notes) ? file.private.notes.join("\n") : file.private.notes).trim();

/** Checks across fields, read from whatever the file holds, so they are named beside the shape's mistakes. */
const crossProblems = (raw: unknown): string[] => {
  const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  const top = record(raw);
  const titles = list(top["milestones"]).map((one) => record(one)["title"]).filter((title): title is string => typeof title === "string");
  const problems: string[] = [];
  titles.forEach((title, at) => {
    if (titles.indexOf(title) !== at) problems.push(`milestones[${at}].title: ${title} is already the title of another milestone`);
  });
  const issueTitles: string[] = [];
  list(top["issues"]).forEach((one, at) => {
    const issue = record(one);
    if (typeof issue["milestone"] === "string" && !titles.includes(issue["milestone"])) {
      problems.push(`issues[${at}].milestone: ${issue["milestone"]} is not the title of a milestone in this file`);
    }
    if (typeof issue["title"] === "string") {
      if (issueTitles.includes(issue["title"])) problems.push(`issues[${at}].title: ${issue["title"]} is already the title of another issue`);
      issueTitles.push(issue["title"]);
    }
  });
  return problems;
};

/** Every public field with where it stands, for the private-notes check. */
const publicFields = (file: ProjectFile): Array<[string, string]> => [
  ["name", file.name],
  ["description", file.description],
  ...file.requirements.map((one, at) => [`requirements[${at}]`, one] as [string, string]),
  ...file.milestones.flatMap((one, at) => [[`milestones[${at}].title`, one.title], [`milestones[${at}].description`, one.description]] as Array<[string, string]>),
  ...file.issues.flatMap((one, at) => [[`issues[${at}].title`, one.title], [`issues[${at}].body`, one.body]] as Array<[string, string]>),
  ...file.labels.flatMap((one, at) => [[`labels[${at}].name`, one.name], [`labels[${at}].description`, one.description]] as Array<[string, string]>),
  ...(file.readme === undefined ? [] : [["readme", file.readme] as [string, string]]),
  ...(file.prd === undefined ? [] : [["prd", file.prd] as [string, string]]),
];

const plain = (value: string): string => value.toLowerCase().replace(/\s+/gu, " ").trim();

/**
 * The sentences of the notes that stand in the public text. A sentence ends at . ! ? (or their full-width forms) or a line;
 * one shorter than ten letters is too common to mean anything and is not looked for. Case and spacing do not count.
 */
export const privateInPublic = (file: ProjectFile, notes: string): string[] => {
  const sentences = notes.split(/(?<=[.!?。！？])\s+|\n+/u)
    .map((one) => one.replace(/^\s*(?:[-*•]|\d+[.)])\s+/u, "").trim())
    .filter((one) => one.replace(/[\s.!?。！？]/gu, "").length >= 10);
  const fields = publicFields(file).map(([field, value]) => [field, plain(value)] as const);
  return sentences.flatMap((sentence) => {
    const wanted = plain(sentence).replace(/[.!?。！？]+$/u, "");
    const found = fields.filter(([, value]) => value.includes(wanted)).map(([field]) => field);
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
  const problems = [
    ...(parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join(".") || "file"}: ${issue.message}`)),
    ...crossProblems(raw),
  ];
  if (!parsed.success || problems.length > 0) return { ok: false, problems };
  const notes = notesOf(parsed.data);
  const leaked = privateInPublic(parsed.data, notes);
  return leaked.length > 0 ? { ok: false, problems: leaked } : { ok: true, file: parsed.data, notes };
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
