import { z } from "zod";

import { digestOf, sha256, sha256Hex } from "../core/digest.ts";
import { type Decision, allow, deny } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { PROJECT_MANIFEST_SCHEMA_ID, manifestDigest, projectManifestSchema, type ProjectManifest } from "../contracts/manifest.ts";
import { NODE_CI_TEMPLATE } from "./bootstrap-brief-ci.ts";
import { screenPublicText, type GenesisBundle } from "./genesis-bundle.ts";

/**
 * A project-less bootstrap's PLAN compiled from the brief the CEO writes from the owner's words, so nobody has
 * to write a 40 KB PLAN with base64 files. The output is the inline PLAN and its one task, handed to the
 * unchanged `plan_submit` path: the same schema checks, digests and gates apply to it as to a hand-written PLAN.
 * A port of the node path of the Repo Factory compiler; the generated files are byte-identical to what that
 * compiler made for the same request.
 *
 * Only the fields outside `private` reach public text (files, issues, milestones, labels). `private` goes to
 * the PLAN's verification intent and the genesis product intent, which the project's CTO reads in the
 * activation handoff and GitHub never receives.
 */

const line = z.string().trim().min(1);
const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);

export const bootstrapBriefSchema = z.object({
  repository: z.object({
    owner: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/),
    name: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/).refine((name) => name !== "." && name !== ".."),
  }).strict(),
  projectId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,80}$/).optional(),
  supersedesProjectId: z.string().min(1).regex(/^[^\x00-\x1f\x7f]+$/).optional(),
  summary: line,
  references: z.array(line).max(50).default([]),
  requirements: z.array(line).max(50).default([]),
  milestones: z.array(z.object({ key, title: line, description: z.string() }).strict()).min(1).max(50),
  workUnits: z.array(z.object({
    key, title: line, acceptance: line, milestoneKey: key, labels: z.array(z.string().min(1)).optional(),
  }).strict()).min(1).max(50),
  labels: z.array(z.object({ name: z.string().min(1), color: z.string().regex(/^[a-fA-F0-9]{6}$/), description: z.string() }).strict()).min(1).max(50).optional(),
  private: z.object({
    ownerInstructions: z.array(z.string()).default([]),
    notes: z.array(z.string()).default([]),
  }).strict().default({}),
}).strict();
export type BootstrapBrief = z.infer<typeof bootstrapBriefSchema>;

/** What the session reads back: the public text exactly as it will be published. */
export interface BriefPublicText {
  readme: string;
  milestones: Array<{ key: string; title: string; description: string }>;
  issues: Array<{ key: string; title: string; body: string }>;
}

export interface CompiledBrief {
  plan: Record<string, unknown>;
  tasks: Array<{ key: string; title: string; category: "mechanical"; dependsOn: string[]; spec: Record<string, unknown> }>;
  bootstrapOperationId: string;
  repository: string;
  publicText: BriefPublicText;
}

const MANIFEST_PATH = ".agent-control-plane/project.json";
const CI_PATH = ".github/workflows/project-ci.yml";
const SPEC_PATH = "docs/PRD.md";
const CI_VALUES = { RUNTIME_LOWER: "20", RUNTIME_LATEST: "22", TEST_CMD: "npm test", BUILD_CMD: "node --check index.js" } as const;
const VERIFICATION_INTENT_HEAD =
  "Run declared local tests and required CI with Actions provenance at the genesis PR head before ACP merges into main; verify merged main before activation";

/**
 * The run's bootstrap operation id: the same run always gives the same id, so a corrected brief after a
 * REVISE is the same operation, and no session has to choose or remember one.
 */
export const bootstrapOperationIdFor = (runId: string): string => {
  const hex = sha256Hex(`acp.bootstrap-operation:${runId}`);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};

/** Python's `json.dumps(value, indent=2, sort_keys=True)`; `ascii` escapes non-ASCII as its default does. */
const sortedJson = (value: unknown, ascii: boolean): string => {
  const sort = (node: unknown): unknown =>
    Array.isArray(node) ? node.map(sort)
      : node !== null && typeof node === "object"
        ? Object.fromEntries(Object.keys(node).sort().map((k) => [k, sort((node as Record<string, unknown>)[k])]))
        : node;
  const text = JSON.stringify(sort(value), null, 2);
  return ascii ? text.replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`) : text;
};

type Command = { id: string; argv: string[] };
const commandLines = (commands: readonly Command[]) => commands.map((c) => `- \`${c.id}\` — \`${c.argv.join(" ")}\``);

const readme = (name: string, seed: string, commands: readonly Command[]): string => [
  `# ${name}`, "",
  "Status: scaffold — features below are planned and are not implemented yet.", "",
  "## Target features", "", seed, "",
  "Target features become usable only after the corresponding slice is implemented and",
  "verified against its seeded issue and milestone acceptance criteria.", "",
  "## Verification", "",
  "These commands verify the bootstrap scaffold only; they do not verify the planned features.",
  "They are declared in `.agent-control-plane/project.json`; this list is a copy for",
  "readers, and the manifest is the contract.", "",
  ...commandLines(commands), "",
  "## Branches", "",
  "`main` carries release history. `dev` is the integration branch and the default.",
  "Use `feature/*`, `task/*`, `fix/*`, `release/*` and `hotfix/*` for topic branches.", "",
].join("\n");

const agents = (name: string, commands: readonly Command[], commitloreMode: string): string => [
  `# ${name} — working rules`, "",
  "Project-local development and verification rules.", "",
  "## Layout", "",
  "- `.agent-control-plane/project.json` — the portable project contract. Changing it is a",
  "  contract change and takes effect on the next run, never on the one judging it.",
  "- `.github/workflows/project-ci.yml` — publishes the `project-ci` check.", "",
  "## Verification", "",
  ...commandLines(commands), "",
  "## CommitLore", "",
  `CommitLore is \`${commitloreMode}\` for this repository. When initialization is needed, run`,
  "`commitlore init --mcp-scope none`, then `commitlore doctor` in this clone.",
  "Decision records live in",
  "commit trailers; Git does not carry active hooks into a fresh clone.", "",
  "## Rules", "",
  "- Do not weaken verification commands, workflow or manifest to make the same change pass.",
  "- Verify legitimate contract changes under the existing approved contract. After separate approval,",
  "  the new contract applies from the next run.",
  "- Use `dev` for integration and `main` for releases.", "",
].join("\n");

const spec = (name: string, seed: string, commands: readonly Command[]): string => [
  `# ${name} — specification`, "",
  "## Goal", "", seed, "",
  "## Non-goals", "",
  "- Anything the goal above does not name. A non-goal added later is a scope change and",
  "  belongs in a decision record, not here.", "",
  "## Acceptance", "",
  "### Bootstrap scaffold", "",
  "Every verification command below must pass at the exact head being judged.",
  "A passing scaffold test only verifies the scaffold; it does not verify the planned product features.", "",
  ...commandLines(commands),
  "", "### Product completion", "",
  "Product completion requires the seeded issues' acceptance criteria in their issue bodies",
  "and milestone descriptions to be satisfied.",
  "",
].join("\n");

/** The node workflow with no dependencies to install: a genesis package declares none. */
const renderCi = (): string =>
  NODE_CI_TEMPLATE.replace("      - name: install dependencies\n        run: {{INSTALL_CMD}}\n", "")
    .replace(/(?<!\$)\{\{\s*([A-Z_]+)\s*\}\}/g, (_, name: string) => {
      const value = (CI_VALUES as Record<string, string>)[name];
      if (value === undefined) throw new Error(`no CI value for ${name}`);
      return value;
    });

const nodeSkeleton = (name: string): Record<string, string> => ({
  "package.json": sortedJson({
    name, version: "0.1.0", private: true, type: "module", main: "index.js",
    engines: { node: `>=${CI_VALUES.RUNTIME_LOWER}` }, scripts: { test: "node --test" },
  }, true) + "\n",
  "index.js": "export const greet = (who) => `hello, ${who}`;\n",
  "test/smoke.test.js": [
    'import { strictEqual } from "node:assert";',
    'import { test } from "node:test";',
    "",
    'import { greet } from "../index.js";',
    "",
    'test("greet names its argument", () => {',
    '  strictEqual(greet("world"), "hello, world");',
    "});",
    "",
  ].join("\n"),
});

/** The public product text: the summary, then the references and requirements as lists. */
const publicSeed = (brief: BootstrapBrief): string => [
  brief.summary,
  ...(brief.references.length ? ["References:\n" + brief.references.map((r) => `- ${r}`).join("\n")] : []),
  ...(brief.requirements.length ? ["Requirements:\n" + brief.requirements.map((r) => `- ${r}`).join("\n")] : []),
].join("\n\n");

/** Identifiers and absolute paths that stand in the private fields; public text may not repeat one. */
const privateIdentifiers = (texts: readonly string[]): Set<string> => {
  const found = new Set<string>();
  const shapes = [
    /\b[0-9a-f]{7,}\b/gi,
    /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi,
    /\b(?:ses|run|msg|prj|asg|art|task|operation)_[\w-]+/g,
    /(?<![\w:/~])(?:~\/|\/|[a-z]:[\\/])[^\s"'<>[\]{},;]+/gi,
  ];
  const keyed = /(?<![\w-])(?:session|run|decision|message|project|operation|actor|binding|escalation)[_ -]?id["']?\s*[:=]\s*["']?(\S+)/gi;
  for (const text of texts) {
    for (const shape of shapes) for (const match of text.matchAll(shape)) found.add(match[0]);
    for (const match of text.matchAll(keyed)) found.add(match[1]!);
  }
  const trimmed = [...found].map((token) => token.replace(/[.,;:!?。！？"'()[\]{}<>]+$/u, "")).filter((token) => token.length > 1);
  return new Set(trimmed);
};

const refuse = (refusal: string, message: string, evidence: Record<string, unknown> = {}): Decision<never> =>
  deny(ReasonCode.INVALID_ARGUMENT, message, { refusal, ...evidence });

/**
 * Public text screen: ACP's credential screen on every public field, and no identifier or absolute path
 * that stands in the private fields (or the run id). The refusal names the field, never the value.
 */
const screenPublic = (brief: BootstrapBrief, runId: string): Decision<null> => {
  const identifiers = privateIdentifiers([...brief.private.ownerInstructions, ...brief.private.notes, runId]);
  identifiers.add(runId);
  const fields: Array<[string, string]> = [
    ["repository.owner", brief.repository.owner], ["repository.name", brief.repository.name],
    ...(brief.projectId === undefined ? [] : [["projectId", brief.projectId] as [string, string]]),
    ["summary", brief.summary],
    ...brief.references.map((r, i) => [`references[${i}]`, r] as [string, string]),
    ...brief.requirements.map((r, i) => [`requirements[${i}]`, r] as [string, string]),
    ...brief.milestones.flatMap((m, i) => [[`milestones[${i}].key`, m.key], [`milestones[${i}].title`, m.title], [`milestones[${i}].description`, m.description]] as Array<[string, string]>),
    ...brief.workUnits.flatMap((u, i) => [[`workUnits[${i}].key`, u.key], [`workUnits[${i}].title`, u.title], [`workUnits[${i}].acceptance`, u.acceptance],
      ...(u.labels ?? []).map((l, j) => [`workUnits[${i}].labels[${j}]`, l])] as Array<[string, string]>),
    ...(brief.labels ?? []).flatMap((l, i) => [[`labels[${i}].name`, l.name], [`labels[${i}].description`, l.description]] as Array<[string, string]>),
  ];
  for (const [field, value] of fields) {
    try {
      screenPublicText(value);
    } catch {
      return refuse("BRIEF_PUBLIC_CREDENTIAL", `public field ${field} holds credential-shaped content; remove it`, { field });
    }
    // A reference is public by the author's choice; elsewhere an exact reference is not a private copy.
    if (field.startsWith("references[")) continue;
    const screened = brief.references.reduce((text, reference) => text.split(reference).join(""), value);
    if ([...identifiers].some((token) => screened.includes(token))) {
      return refuse("BRIEF_PRIVATE_IN_PUBLIC", `public field ${field} repeats an identifier or path from the private fields or the run; remove it`, { field });
    }
  }
  return allow(ReasonCode.OK, null);
};

const projectIdOf = (brief: BootstrapBrief): string | null => {
  if (brief.projectId !== undefined) return brief.projectId;
  const derived = brief.repository.name.toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^[._-]+|[._-]+$/g, "").slice(0, 81);
  return /^[a-z0-9][a-z0-9._-]{0,80}$/.test(derived) ? derived : null;
};

const contentDigest = (text: string): string => sha256(Buffer.from(text, "utf8"));

/** The brief compiled to the inline PLAN and its one task, or a refusal that names the field. */
export const compileBootstrapBrief = (input: { runId: string; brief: unknown }): Decision<CompiledBrief> => {
  const parsed = bootstrapBriefSchema.safeParse(input.brief);
  if (!parsed.success) {
    return refuse("BRIEF_INVALID", "the brief does not match its schema", {
      issues: parsed.error.issues.slice(0, 10).map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    });
  }
  const brief = parsed.data;
  const screened = screenPublic(brief, input.runId);
  if (!screened.allowed) return screened;

  const milestoneKeys = new Set(brief.milestones.map((m) => m.key));
  if (milestoneKeys.size !== brief.milestones.length) return refuse("BRIEF_DUPLICATE_KEY", "milestones repeat a key", { field: "milestones" });
  const unitKeys = brief.workUnits.map((u) => u.key);
  const repeated = unitKeys.findIndex((k, i) => unitKeys.indexOf(k) !== i);
  if (repeated >= 0) return refuse("BRIEF_DUPLICATE_KEY", `workUnits[${repeated}].key repeats an earlier key`, { field: `workUnits[${repeated}].key` });
  const labels = brief.labels ?? [{ name: "enhancement", color: "a2eeef", description: "Product development" }];
  const labelNames = new Set(labels.map((l) => l.name));
  if (labelNames.size !== labels.length) return refuse("BRIEF_DUPLICATE_KEY", "labels repeat a name", { field: "labels" });
  for (const [index, unit] of brief.workUnits.entries()) {
    if (!milestoneKeys.has(unit.milestoneKey)) return refuse("BRIEF_UNKNOWN_MILESTONE", `workUnits[${index}].milestoneKey names no declared milestone`, { field: `workUnits[${index}].milestoneKey` });
    const unknown = (unit.labels ?? ["enhancement"]).findIndex((l) => !labelNames.has(l));
    if (unknown >= 0) return refuse("BRIEF_UNKNOWN_LABEL", `workUnits[${index}].labels[${unknown}] names no declared label`, { field: `workUnits[${index}].labels[${unknown}]` });
  }
  const projectId = projectIdOf(brief);
  if (projectId === null) return refuse("BRIEF_PROJECT_ID", "no project id can be derived from repository.name; supply projectId", { field: "projectId" });

  const { owner, name } = brief.repository;
  const identity = `github:${owner}/${name}`;
  const seed = publicSeed(brief);
  const commands: Command[] = [{ id: "test", argv: ["npm", "test"] }];
  const files: Record<string, string> = { ...nodeSkeleton(name), [CI_PATH]: renderCi() };
  let manifest: ProjectManifest;
  try {
    manifest = projectManifestSchema.parse({
      schema: PROJECT_MANIFEST_SCHEMA_ID,
      projectId,
      repositories: [{ role: "primary", remote: identity, manifestRoot: "." }],
      branchProfile: { longLived: ["main", "dev"], defaultBranch: "dev", updateStrategy: "rebase_before_review", mergeStrategy: "merge_commit", releaseTagPolicy: "semver" },
      verificationProfiles: { simple: ["test"], standard: ["test"], guarded: ["test"] },
      verificationCommands: commands,
      ciWorkflows: [{ path: CI_PATH, checkName: "project-ci", repositoryRole: "primary", approvedDigest: contentDigest(files[CI_PATH]!), unapprovedFirstActivation: false }],
      commitlore: { mode: "preferred" },
    });
  } catch {
    return refuse("BRIEF_MANIFEST", "the manifest compiled from the brief fails the manifest schema", { field: "repository" });
  }
  files[MANIFEST_PATH] = sortedJson(manifest, false) + "\n";
  files["README.md"] = readme(name, seed, manifest.verificationCommands);
  files["AGENTS.md"] = agents(name, manifest.verificationCommands, "preferred");
  files[SPEC_PATH] = spec(name, seed, commands);

  const units = brief.workUnits;
  const issues = units.map((unit, index) => ({
    key: unit.key, title: unit.title,
    body: `${unit.acceptance}\n\nWork unit ${index + 1} of ${units.length}: ${unit.key}`,
    labels: unit.labels ?? ["enhancement"], milestoneKey: unit.milestoneKey,
  }));
  const genesis: GenesisBundle = {
    schema: "acp.genesis-bundle.v1",
    commitMessage: "chore: initialize project",
    files: Object.keys(files).sort().map((path) => ({
      path, mode: "100644" as const,
      contentBase64: Buffer.from(files[path]!, "utf8").toString("base64"),
      sha256: contentDigest(files[path]!),
    })),
    branches: { main: "main", integration: "dev", genesis: "genesis" },
    labels,
    milestones: brief.milestones,
    issues,
    productIntent: { summary: brief.summary, references: brief.references, ownerInstructions: brief.private.ownerInstructions },
  };
  const bootstrapOperationId = bootstrapOperationIdFor(input.runId);
  const plan: Record<string, unknown> = {
    summary: seed,
    dependencies: [],
    repositoryIntent: [identity],
    verificationIntent: [VERIFICATION_INTENT_HEAD, ...brief.private.notes],
    knownConflicts: [],
    risks: [],
    removedOverengineering: ["repo-local runtime and extra approval receipts"],
    bootstrapOperationId,
    requestDigest: digestOf({ schema: "acp.bootstrap-brief.v1", brief }),
    projectManifest: manifest,
    projectManifestDigest: manifestDigest(manifest),
    genesis,
    ...(brief.supersedesProjectId === undefined ? {} : { supersedesProjectId: brief.supersedesProjectId }),
  };
  const first = brief.milestones.find((m) => units.some((u) => u.milestoneKey === m.key))!.key;
  const tasks: CompiledBrief["tasks"] = [{
    key: "create-repository",
    title: "Create the repository from the genesis bundle",
    category: "mechanical",
    dependsOn: [],
    spec: {
      acceptance: `ACP creates ${identity} from plan.genesis, merges the genesis PR, creates dev and sets it as default. The ${units.length} product work units stay as genesis issues for follow-on runs, milestone ${first} first.`,
      productIntent: "plan.genesis.productIntent (summary and ownerInstructions)",
    },
  }];
  return allow(ReasonCode.OK, {
    plan, tasks, bootstrapOperationId, repository: identity,
    publicText: {
      readme: files["README.md"]!,
      milestones: brief.milestones,
      issues: issues.map(({ key: k, title, body }) => ({ key: k, title, body })),
    },
  });
};
