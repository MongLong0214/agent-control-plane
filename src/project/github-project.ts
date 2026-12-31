import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import Database from "better-sqlite3";

import { issueMarker, prdOf, readmeOf, type ProjectFile } from "./project-file.ts";
import { type Exec, ghApi, ghOk, StepFailed, writeWhole } from "./tools.ts";

/**
 * `agentctl project create <file>` (docs/prd/FLOW_ENGINE_PRD.md §6.4): the project's GitHub side through the owner's `gh`.
 * Each part is looked for before it is made, by name or by a marker, so any number of runs, stopped anywhere, leave one of
 * each: the repository, its first commit with README.md and docs/PRD.md, `dev` as the default branch beside `main`, the
 * labels, milestones and issues, a ruleset forbidding force pushes and deletion of both branches, and the webhook
 * (`agentctl work webhook`) when this Mac's settings name an address for one.
 *
 * Whose repository it is: the one this Mac's create made. Before the create, a mark is written in the state folder
 * (`repositories/<owner>/<name>.json`: the project, a one-time token, and then GitHub's id for what was made); a repository
 * at the name is changed only when it is the one that mark names, by that id or, when the create's answer was lost, by the
 * token, and is this project's: one whose mark names another project (by its id, or, in a mark without one, by what the file
 * named), or that the ledger registers with another project, is refused untouched, and so is an empty one somebody reserved.
 * A project that has another repository in the ledger gets none, and a create GitHub refused leaves the mark as it was.
 * Nothing is ever forced: a branch that has commits moves only forward, and the visibility of a repository that exists is
 * never changed.
 */

export interface ProjectCreateIo {
  run: Exec;
  say(line: string): void;
  /** The daemon's state folder, where the marks of what was made are kept. */
  stateDir: string;
  /** `agentctl work webhook <owner/name>`. */
  webhook(repository: string): Promise<{ ok: boolean; detail: string }>;
  /** Whether this Mac's settings name an address for a webhook. */
  webhookAddress(): boolean;
  /** The project of the engine's project item this runs for, by its id, whatever the file names. */
  project?: string;
  /** The ACP database, read for the project and for whom the repository is registered with. */
  databasePath?: string;
}

interface Repo {
  full_name: string;
  node_id: string;
  created_at?: string;
  default_branch: string | null;
  private: boolean;
  description: string | null;
}

/** What this Mac made at a repository's name, and for which project. */
interface Mark {
  /**
   * The project as the file or the item named it, a name or an id. In a mark without `projectId` it says whose the repository
   * is: ours only when it names this project, by id or name.
   */
  project: string;
  /** The ledger's id of the project it was made for; a mark of an older build has none. Another project's id is not ours. */
  projectId?: string;
  /**
   * A one-time token the create puts in the repository's description, which the next step replaces with the file's: when
   * the answer to the create never came, a repository at the name carrying it is the one the create made, and no other is.
   */
  token?: string;
  /** GitHub's id for the repository this Mac's create made; the mark is ours by this alone. */
  nodeId: string | null;
  /** The first commit, README.md and docs/PRD.md together. */
  first: string | null;
}

/** The ruleset this command makes, found again by its name. */
export const RULESET_NAME = "No force push or deletion of main and dev";
/** GitHub's own words when a plan has no rulesets or protection for a private repository. */
const NOT_ON_THIS_PLAN = /upgrade to github (pro|team)|make this repository public/iu;

const trailer = (repository: string): string => `ACP-Project: ${repository}`;

/** Every page of a list, a hundred at a time. */
const all = <T>(run: Exec, path: string): T[] => {
  const found: T[] = [];
  for (let page = 1; ; page += 1) {
    const rows = ghOk(run, "GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`) as T[];
    found.push(...rows);
    if (rows.length < 100) return found;
  }
};

const messageOf = (body: unknown): string => {
  const message = (body as { message?: unknown } | null)?.message;
  return typeof message === "string" ? message : "";
};

export const createProject = async (file: ProjectFile, io: ProjectCreateIo): Promise<void> => {
  const { run, say } = io;
  const owner = file.owner ?? String((ghOk(run, "GET", "user") as { login: string }).login);
  const repository = `${owner}/${file.name}`;
  const project = io.project ?? file.project ?? file.name;
  const markFile = join(io.stateDir, "repositories", owner.toLowerCase(), `${file.name.toLowerCase()}.json`);
  let mark: Mark | null = null;
  try {
    mark = existsSync(markFile) ? JSON.parse(readFileSync(markFile, "utf8")) as Mark : null;
  } catch {
    mark = null;
  }
  const save = (next: Mark): Mark => {
    writeWhole(markFile, `${JSON.stringify(next, null, 2)}\n`);
    mark = next;
    return next;
  };
  const wantPrivate = file.visibility === "private";

  // The project as the ledger knows it: the engine's item's by its id alone, else the one project that answers to the file's,
  // by id or name. A repository the ledger registers with another project is not touched.
  let projectId: string | null = io.project ?? null;
  // What this project answers to: its id and name in the ledger, else what the file named.
  let names = [project];
  if (io.databasePath !== undefined && existsSync(io.databasePath)) {
    const db = new Database(io.databasePath, { readonly: true, fileMustExist: true });
    try {
      const ids = (io.project !== undefined
        ? db.prepare("SELECT project_id, name FROM projects WHERE project_id = ? AND retired_at IS NULL").all(io.project)
        : db.prepare("SELECT project_id, name FROM projects WHERE (project_id = ? OR name = ?) AND retired_at IS NULL").all(project, project)) as Array<{ project_id: string; name: string }>;
      if (io.project !== undefined && ids.length === 0) throw new StepFailed(`project ${io.project}, whose item this run is for, is not there or was retired; nothing was changed`);
      projectId = io.project ?? (ids.length === 1 ? ids[0]!.project_id : null);
      if (ids.length === 1) names = [ids[0]!.project_id, ids[0]!.name];
      const holder = db.prepare("SELECT project_id FROM repositories WHERE lower(identity) = lower(?) AND project_id IS NOT NULL AND retired_at IS NULL")
        .get(`github:${repository}`) as { project_id: string } | undefined;
      if (holder !== undefined && !(ids.length === 1 && ids[0]!.project_id === holder.project_id)) {
        throw new StepFailed(`${repository} is registered with project ${holder.project_id}, not ${project}; nothing was changed`);
      }
      // A project gets one repository: one it has already gets no brother.
      const other = projectId === null ? undefined : db.prepare(`SELECT identity FROM repositories WHERE project_id = ? AND repository_role = 'primary'
          AND retired_at IS NULL AND lower(identity) <> lower(?)`).get(projectId, `github:${repository}`) as { identity: string } | undefined;
      if (other !== undefined) {
        throw new StepFailed(`project ${projectId} has its repository ${other.identity.replace(/^github:/u, "")} already, and a project gets one; nothing was changed`);
      }
    } finally {
      db.close();
    }
  }

  // A mark of another project: this Mac made the repository at this name for that one. A mark without an id names it as the
  // file did, by id or name.
  const held = mark as Mark | null;
  if (held !== null && (held.projectId !== undefined ? held.projectId !== projectId : !names.includes(held.project))) {
    throw new StepFailed(`${repository} is project ${held.projectId ?? held.project}'s: this Mac made it for that project, not for ${projectId ?? project}; choose another name, nothing was changed`);
  }
  const ofProject = projectId === null ? {} : { projectId };

  // The repository: made, or found with this Mac's mark.
  const found = ghApi(run, "GET", `repos/${repository}`);
  let repo: Repo;
  let own: Mark;
  if (found.status === 404) {
    // A create whose answer never came keeps its token: a read that still misses the repository it made must not take away
    // what proves that repository ours.
    const unsettled = mark as Mark | null;
    const intent = unsettled !== null && unsettled.nodeId === null && unsettled.token !== undefined
      ? unsettled : save({ project, ...ofProject, token: `acp-create-${randomBytes(8).toString("hex")}`, nodeId: null, first: null });
    const viewer = file.owner === undefined ? owner : String((ghOk(run, "GET", "user") as { login: string }).login);
    const where = viewer.toLowerCase() === owner.toLowerCase() ? "user/repos" : `orgs/${owner}/repos`;
    const made = ghApi(run, "POST", where, { name: file.name, description: `${file.description} (${intent.token})`, private: wantPrivate });
    if (made.status >= 300) {
      // A refusal (4xx) made nothing: the mark is put back as it was before this try, and the name holds nobody. With a 5xx,
      // or no answer at all (ghApi throws), what GitHub did is not known, and the token stays.
      if (made.status >= 400 && made.status < 500) {
        if (unsettled === null) rmSync(markFile, { force: true });
        else save(unsettled);
      }
      throw new StepFailed(`gh api POST ${where}: GitHub answered ${made.status}${messageOf(made.body) ? ` (${messageOf(made.body)})` : ""}`);
    }
    repo = made.body as Repo;
    own = save({ ...intent, nodeId: repo.node_id });
    say(`repository: made ${repo.full_name}`);
  } else if (found.status >= 300) {
    throw new StepFailed(`${repository} could not be read: GitHub answered ${found.status}`);
  } else {
    repo = found.body as Repo;
    const current = mark as Mark | null;
    // Ours by GitHub's id for what our create made, or, when its answer was lost, by the token only that create wrote.
    const made = current !== null && (current.nodeId === repo.node_id
      || (current.nodeId === null && current.token !== undefined && (repo.description ?? "").includes(current.token)));
    if (current === null || !made) {
      const lost = current !== null && current.nodeId === null
        ? ` (a create of this Mac for it got no answer, and this repository does not carry that create's token ${current.token ?? "-"} in its description, so someone else made it)` : "";
      throw new StepFailed(`${repository} is already there, and this Mac did not make it${lost}; choose another name, nothing was changed`);
    }
    own = current.nodeId === null || (current.projectId === undefined && projectId !== null) ? save({ ...current, ...ofProject, nodeId: repo.node_id }) : current;
    say(`repository: ${repo.full_name} is there`);
  }
  if (repo.private !== wantPrivate) {
    throw new StepFailed(`${repository} is ${repo.private ? "private" : "public"} and the file says ${file.visibility}; ACP never changes the visibility of a repository that exists, so change one of them`);
  }

  // The first commit, README.md and docs/PRD.md together, on main. GitHub makes no tree in an empty repository, so an empty
  // one first gets README.md alone. Whether it is there is asked of GitHub (is it an ancestor of main?), and main only ever
  // moves forward.
  const mainSha = (): string | null => {
    const ref = ghApi(run, "GET", `repos/${repository}/git/ref/heads/main`);
    if (ref.status === 404 || ref.status === 409) return null;
    if (ref.status >= 300) throw new StepFailed(`main of ${repository} could not be read: GitHub answered ${ref.status}`);
    return (ref.body as { object: { sha: string } }).object.sha;
  };
  let main = mainSha();
  let there = false;
  if (own.first !== null && main === own.first) {
    there = true;
  } else if (own.first !== null && main !== null) {
    // Any doubt stops: writing the first documents again over a main that has them is worse than asking again.
    const compared = ghApi(run, "GET", `repos/${repository}/compare/${own.first}...${main}`);
    if (compared.status !== 200) throw new StepFailed(`whether the first commit ${own.first} is on main could not be told: GitHub answered ${compared.status}; nothing was written`);
    const status = String((compared.body as { status?: unknown }).status);
    if (status === "ahead" || status === "identical") there = true;
    else if (status === "behind") {
      // Made and not yet on main: main moves forward to it.
      ghOk(run, "PATCH", `repos/${repository}/git/refs/heads/main`, { sha: own.first });
      there = true;
    }
  }
  if (there) {
    say("first commit: there");
  } else {
    if (main === null) {
      main = (ghOk(run, "PUT", `repos/${repository}/contents/README.md`, {
        message: `Start ${file.name}`,
        content: Buffer.from(readmeOf(file)).toString("base64"),
        branch: "main",
      }) as { commit: { sha: string } }).commit.sha;
    }
    const base = (ghOk(run, "GET", `repos/${repository}/git/commits/${main}`) as { tree: { sha: string } }).tree.sha;
    const tree = ghOk(run, "POST", `repos/${repository}/git/trees`, {
      base_tree: base,
      tree: [
        { path: "README.md", mode: "100644", type: "blob", content: readmeOf(file) },
        { path: "docs/PRD.md", mode: "100644", type: "blob", content: prdOf(file) },
      ],
    }) as { sha: string };
    const commit = ghOk(run, "POST", `repos/${repository}/git/commits`, {
      message: `Start ${file.name}: README.md and docs/PRD.md\n\n${trailer(repository)}`,
      tree: tree.sha,
      parents: [main],
    }) as { sha: string };
    own = save({ ...own, first: commit.sha });
    // A fast-forward: GitHub refuses it when main moved meanwhile, and the next run builds on what main is then.
    ghOk(run, "PATCH", `repos/${repository}/git/refs/heads/main`, { sha: commit.sha });
    say("first commit: made README.md and docs/PRD.md on main");
  }

  // dev beside main, and the default; the description the file names.
  const dev = ghApi(run, "GET", `repos/${repository}/git/ref/heads/dev`);
  if (dev.status === 404) {
    const head = mainSha();
    if (head === null) throw new StepFailed(`main of ${repository} is gone; dev cannot be made from it`);
    ghOk(run, "POST", `repos/${repository}/git/refs`, { ref: "refs/heads/dev", sha: head });
    say("dev: made from main");
  } else if (dev.status >= 300) {
    throw new StepFailed(`the dev branch of ${repository} could not be read: GitHub answered ${dev.status}`);
  }
  const now = ghOk(run, "GET", `repos/${repository}`) as Repo;
  const change = {
    ...(now.default_branch === "dev" ? {} : { default_branch: "dev" }),
    ...(now.description === file.description ? {} : { description: file.description }),
  };
  if (Object.keys(change).length > 0) {
    ghOk(run, "PATCH", `repos/${repository}`, change);
    say(`settings: set ${Object.keys(change).join(", ")}`);
  } else {
    say("settings: dev is the default");
  }

  // Labels: the declared ones, and any an issue names, by name.
  const labels = new Set(all<{ name: string }>(run, `repos/${repository}/labels`).map((label) => label.name.toLowerCase()));
  const wanted = [
    ...file.labels,
    ...file.issues.flatMap((issue) => issue.labels).filter((name) => !file.labels.some((label) => label.name === name))
      .map((name) => ({ name, color: "ededed", description: "" })),
  ];
  let madeLabels = 0;
  for (const label of wanted) {
    if (labels.has(label.name.toLowerCase())) continue;
    ghOk(run, "POST", `repos/${repository}/labels`, label);
    labels.add(label.name.toLowerCase());
    madeLabels += 1;
  }
  say(`labels: made ${madeLabels} of ${wanted.length}`);

  // Milestones, by title.
  const milestones = new Map(all<{ number: number; title: string }>(run, `repos/${repository}/milestones?state=all`).map((one) => [one.title, one.number]));
  let madeMilestones = 0;
  for (const milestone of file.milestones) {
    if (milestones.has(milestone.title)) continue;
    const made = ghOk(run, "POST", `repos/${repository}/milestones`, {
      title: milestone.title,
      description: milestone.description,
      ...(milestone.due === undefined ? {} : { due_on: new Date(milestone.due).toISOString() }),
    }) as { number: number };
    milestones.set(milestone.title, made.number);
    madeMilestones += 1;
  }
  say(`milestones: made ${madeMilestones} of ${file.milestones.length}`);

  // Issues, by the marker in their body.
  const bodies = all<{ body: string | null; pull_request?: unknown }>(run, `repos/${repository}/issues?state=all`)
    .filter((issue) => issue.pull_request === undefined).map((issue) => issue.body ?? "");
  let madeIssues = 0;
  for (const issue of file.issues) {
    const marker = issueMarker(issue.title);
    if (bodies.some((body) => body.includes(marker))) continue;
    const body = `${issue.body.trim()}\n\n${marker}`.trimStart();
    ghOk(run, "POST", `repos/${repository}/issues`, {
      title: issue.title,
      body,
      labels: issue.labels,
      ...(issue.milestone === undefined ? {} : { milestone: milestones.get(issue.milestone) }),
    });
    bodies.push(body);
    madeIssues += 1;
  }
  say(`issues: made ${madeIssues} of ${file.issues.length}`);

  // What could not be done is said at the end, and the command fails: a later run tries it again.
  const missing: string[] = [];

  // Force pushes and deletion of main and dev forbidden by a ruleset of its own, beside whatever protection others set,
  // which stays as it is. No required check: none could hold up the first pull request.
  const rulesets = ghApi(run, "GET", `repos/${repository}/rulesets?per_page=100`);
  const said = (answer: { status: number; body: unknown }): string => `GitHub answered ${answer.status}${messageOf(answer.body) ? `, ${messageOf(answer.body)}` : ""}`;
  const named = rulesets.status === 200 ? (rulesets.body as Array<{ id?: unknown; name?: unknown }>).find((one) => one.name === RULESET_NAME) : undefined;
  if (named !== undefined) {
    // Ours by name; protection only when it is active, covers both branches and forbids both. Otherwise it stays as it is.
    const read = ghApi(run, "GET", `repos/${repository}/rulesets/${String(named.id)}`);
    const rules = read.body as { enforcement?: unknown; conditions?: { ref_name?: { include?: unknown; exclude?: unknown } }; rules?: Array<{ type?: unknown }> } | null;
    const include = Array.isArray(rules?.conditions?.ref_name?.include) ? rules.conditions.ref_name.include as unknown[] : [];
    const exclude = Array.isArray(rules?.conditions?.ref_name?.exclude) ? rules.conditions.ref_name.exclude as unknown[] : [];
    const types = new Set((rules?.rules ?? []).map((rule) => rule.type));
    // What a pattern covers as GitHub reads it: ~ALL every branch, ~DEFAULT_BRANCH the default one GitHub has now, and
    // fnmatch, where * and ? stop at a slash, ** does not, and **/ is zero or more folders. Null for a form this does not
    // read exactly (bracket, brace, backslash): it never counts as protection, so it covers nothing and excludes everything.
    const defaultRef = `refs/heads/${change.default_branch ?? now.default_branch ?? ""}`;
    const covers = (pattern: unknown, ref: string): boolean | null => {
      if (pattern === "~ALL") return true;
      if (pattern === "~DEFAULT_BRANCH") return ref === defaultRef;
      if (typeof pattern !== "string" || /[[\]{}\\]/u.test(pattern)) return null;
      const source = pattern.split(/(\*\*\/|\*\*|\*|\?)/u).map((part) => (part === "**/" ? "(?:.*/)?" : part === "**" ? ".*" : part === "*" ? "[^/]*"
        : part === "?" ? "[^/]" : part.replace(/[.+^$()|]/gu, "\\$&"))).join("");
      return new RegExp(`^${source}$`, "u").test(ref);
    };
    const lacks = read.status !== 200 ? [`it could not be read (${said(read)})`] : [
      ...(rules?.enforcement === "active" ? [] : [`it is ${String(rules?.enforcement ?? "not active")}`]),
      ...["refs/heads/main", "refs/heads/dev"].filter((ref) => !include.some((one) => covers(one, ref) === true) || exclude.some((one) => covers(one, ref) !== false))
        .map((ref) => `it does not cover ${ref}`),
      ...(types.has("deletion") ? [] : ["it does not forbid deletion"]),
      ...(types.has("non_fast_forward") ? [] : ["it does not forbid force pushes"]),
    ];
    if (lacks.length === 0) say("ruleset: there");
    else missing.push(`the ruleset "${RULESET_NAME}" does not protect main and dev: ${lacks.join(", ")}; it was left as it is`);
  } else if (rulesets.status !== 200) {
    if (NOT_ON_THIS_PLAN.test(messageOf(rulesets.body))) say(`ruleset: not on this plan, GitHub says: ${messageOf(rulesets.body)}`);
    else missing.push(`the ruleset against force pushes and deletion (its list could not be read: ${said(rulesets)})`);
  } else {
    const made = ghApi(run, "POST", `repos/${repository}/rulesets`, {
      name: RULESET_NAME,
      target: "branch",
      enforcement: "active",
      conditions: { ref_name: { include: ["refs/heads/main", "refs/heads/dev"], exclude: [] } },
      rules: [{ type: "deletion" }, { type: "non_fast_forward" }],
    });
    if (made.status < 300) say("ruleset: made, force pushes and deletion of main and dev are refused");
    else if (NOT_ON_THIS_PLAN.test(messageOf(made.body))) say(`ruleset: not on this plan, GitHub says: ${messageOf(made.body)}`);
    else missing.push(`the ruleset against force pushes and deletion (${said(made)})`);
  }

  // The webhook, only when this Mac has an address for it; without one the engine reads GitHub every five minutes.
  if (!io.webhookAddress()) {
    say("webhook: skipped, this Mac's settings name no address");
  } else {
    const hook = await io.webhook(repository);
    if (hook.ok) say(`webhook: ${hook.detail || "set"}`);
    else missing.push(`the webhook (${hook.detail})`);
  }
  if (missing.length > 0) throw new StepFailed(`${repository} is made, but these are not: ${missing.join("; ")}`);
  say(`done: ${repository}`);
};
