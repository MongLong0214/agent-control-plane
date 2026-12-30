import { issueMarker, prdOf, readmeOf, type ProjectFile } from "./project-file.ts";
import { type Exec, ghApi, ghOk, StepFailed } from "./tools.ts";

/**
 * `agentctl project create <file>` (docs/prd/FLOW_ENGINE_PRD.md §6.4): the project's GitHub side through the owner's `gh`.
 * Each part is looked for before it is made, by name or by a marker, so any number of runs, stopped anywhere, leave one of
 * each: the repository, its first commit with README.md and docs/PRD.md, `dev` as the default branch beside `main`, the
 * labels, milestones and issues, protection of both branches against force pushes and deletion only, and the webhook when
 * this Mac has an address for one.
 *
 * Whose repository it is: an empty one at the name is taken over, since nothing in it can be lost; one with commits is
 * this file's only when a commit on its default branch carries the trailer of the first commit. Any other is refused.
 */

export interface ProjectCreateIo {
  run: Exec;
  say(line: string): void;
  /** `agentctl work webhook <owner/name>`; null when this build has no such command. */
  webhook(repository: string): Promise<{ ok: boolean; detail: string } | null>;
  /** Whether this Mac's settings name an address for a webhook. */
  webhookAddress(): boolean;
}

interface Repo {
  full_name: string;
  default_branch: string | null;
  private: boolean;
  description: string | null;
}

interface Commit {
  sha: string;
  commit: { message: string };
}

const trailer = (repository: string): string => `ACP-Project: ${repository}`;
/** The trailer of the README-only commit an empty repository needs before the first commit can be made. */
const startTrailer = (repository: string): string => `${trailer(repository)} (start)`;
const lines = (message: string): string[] => message.split("\n").map((line) => line.trim().toLowerCase());
const isFirst = (commit: Commit, repository: string): boolean => lines(commit.commit.message).includes(trailer(repository).toLowerCase());
const isOurs = (commit: Commit, repository: string): boolean =>
  isFirst(commit, repository) || lines(commit.commit.message).includes(startTrailer(repository).toLowerCase());

/** The newest hundred commits of a branch; [] for an empty repository or a branch that is not there. */
const commitsOf = (run: Exec, repository: string, branch: string): Commit[] => {
  const answer = ghApi(run, "GET", `repos/${repository}/commits?sha=${encodeURIComponent(branch)}&per_page=100`);
  if (answer.status === 409 || answer.status === 404) return [];
  if (answer.status >= 300) throw new StepFailed(`the commits of ${repository} could not be read: GitHub answered ${answer.status}`);
  return answer.body as Commit[];
};

/** Every page of a list, a hundred at a time. */
const all = <T>(run: Exec, path: string): T[] => {
  const found: T[] = [];
  for (let page = 1; ; page += 1) {
    const rows = ghOk(run, "GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`) as T[];
    found.push(...rows);
    if (rows.length < 100) return found;
  }
};

export const createProject = async (file: ProjectFile, io: ProjectCreateIo): Promise<void> => {
  const { run, say } = io;
  const owner = file.owner ?? String((ghOk(run, "GET", "user") as { login: string }).login);
  const repository = `${owner}/${file.name}`;

  // The repository.
  let repo: Repo;
  const found = ghApi(run, "GET", `repos/${repository}`);
  if (found.status === 404) {
    const viewer = file.owner === undefined ? owner : String((ghOk(run, "GET", "user") as { login: string }).login);
    const where = viewer.toLowerCase() === owner.toLowerCase() ? "user/repos" : `orgs/${owner}/repos`;
    repo = ghOk(run, "POST", where, { name: file.name, description: file.description, private: file.visibility === "private" }) as Repo;
    say(`repository: made ${repo.full_name}`);
  } else if (found.status >= 300) {
    throw new StepFailed(`${repository} could not be read: GitHub answered ${found.status}`);
  } else {
    repo = found.body as Repo;
    const commits = repo.default_branch === null ? [] : commitsOf(run, repository, repo.default_branch);
    if (commits.length > 0 && !commits.some((commit) => isOurs(commit, repository))) {
      throw new StepFailed(`${repository} is already there and this file did not make it: its ${repo.default_branch} has commits and none of them is this project's first; choose another name`);
    }
    say(`repository: ${repo.full_name} is there`);
  }

  // The first commit, README.md and docs/PRD.md together, as the only commit of main. GitHub makes no tree in an empty
  // repository, so an empty one first gets README.md alone, and the first commit then replaces it as main's root.
  const main = commitsOf(run, repository, "main");
  if (main.some((commit) => isFirst(commit, repository))) {
    say("first commit: there");
  } else {
    if (main.length === 0) {
      ghOk(run, "PUT", `repos/${repository}/contents/README.md`, {
        message: `Start ${file.name}\n\n${startTrailer(repository)}`,
        content: Buffer.from(readmeOf(file)).toString("base64"),
        branch: "main",
      });
    }
    const tree = ghOk(run, "POST", `repos/${repository}/git/trees`, {
      tree: [
        { path: "README.md", mode: "100644", type: "blob", content: readmeOf(file) },
        { path: "docs/PRD.md", mode: "100644", type: "blob", content: prdOf(file) },
      ],
    }) as { sha: string };
    const commit = ghOk(run, "POST", `repos/${repository}/git/commits`, {
      message: `Start ${file.name}\n\n${trailer(repository)}`,
      tree: tree.sha,
      parents: [],
    }) as { sha: string };
    const ref = ghApi(run, "GET", `repos/${repository}/git/ref/heads/main`);
    if (ref.status === 200) ghOk(run, "PATCH", `repos/${repository}/git/refs/heads/main`, { sha: commit.sha, force: true });
    else ghOk(run, "POST", `repos/${repository}/git/refs`, { ref: "refs/heads/main", sha: commit.sha });
    say("first commit: made README.md and docs/PRD.md on main");
  }

  // dev beside main, and the default; the description and visibility the file names.
  const dev = ghApi(run, "GET", `repos/${repository}/git/ref/heads/dev`);
  if (dev.status === 404) {
    const head = (ghOk(run, "GET", `repos/${repository}/git/ref/heads/main`) as { object: { sha: string } }).object.sha;
    ghOk(run, "POST", `repos/${repository}/git/refs`, { ref: "refs/heads/dev", sha: head });
    say("dev: made from main");
  } else if (dev.status >= 300) {
    throw new StepFailed(`the dev branch of ${repository} could not be read: GitHub answered ${dev.status}`);
  }
  const now = ghOk(run, "GET", `repos/${repository}`) as Repo;
  const change = {
    ...(now.default_branch === "dev" ? {} : { default_branch: "dev" }),
    ...(now.description === file.description ? {} : { description: file.description }),
    ...(now.private === (file.visibility === "private") ? {} : { private: file.visibility === "private" }),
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

  // Protection that forbids force pushes and deletion and nothing else: no required check can hold up the first pull request.
  for (const branch of ["main", "dev"]) {
    const now = ghApi(run, "GET", `repos/${repository}/branches/${branch}/protection`);
    const held = now.status === 200 && (now.body as { allow_force_pushes?: { enabled?: boolean }; allow_deletions?: { enabled?: boolean } })
      .allow_force_pushes?.enabled === false && (now.body as { allow_deletions?: { enabled?: boolean } }).allow_deletions?.enabled === false;
    if (held) {
      say(`protection of ${branch}: there`);
      continue;
    }
    const put = ghApi(run, "PUT", `repos/${repository}/branches/${branch}/protection`, {
      required_status_checks: null,
      enforce_admins: null,
      required_pull_request_reviews: null,
      restrictions: null,
      allow_force_pushes: false,
      allow_deletions: false,
    });
    // A plan that has no protection for this repository refuses it: nothing is lost without it, so the rest goes on.
    if (put.status === 403) say(`protection of ${branch}: skipped, GitHub refuses it here (${String((put.body as { message?: unknown } | null)?.message ?? "403")})`);
    else if (put.status >= 300) throw new StepFailed(`protection of ${branch} in ${repository}: GitHub answered ${put.status}`);
    else say(`protection of ${branch}: set`);
  }

  // The webhook, only when this Mac has an address for it; without one the engine reads GitHub every five minutes.
  if (!io.webhookAddress()) {
    say("webhook: skipped, this Mac's settings name no address");
  } else {
    const hook = await io.webhook(repository);
    say(hook === null ? "webhook: skipped, this build has no agentctl work webhook"
      : hook.ok ? `webhook: ${hook.detail || "set"}` : `webhook: not set, the engine reads GitHub every five minutes meanwhile (${hook.detail})`);
  }
  say(`done: ${repository}`);
};
