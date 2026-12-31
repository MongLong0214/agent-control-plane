import { execFile } from "node:child_process";

import { z } from "zod";

import { uncounted, type Check, type PullRequest } from "./ci-verdict.ts";

/**
 * What the flow engine reads of GitHub, through the owner's `gh` (docs/prd/FLOW_ENGINE_PRD.md §8, §9; ADR-0013 retires the
 * GitHub App client). `gh` is run by `execFile` with an argument list, a timeout and an output bound, never through a shell;
 * the program is injected, so a test gives a fake one.
 */

export interface GhResult {
  /** The exit status; null when the program did not exit by itself. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** Why there is no answer at all: a timeout, an answer over the bound, no such program, a stop. */
  failure: string | null;
}

export type GhExec = (args: readonly string[], options: { timeoutMs: number; maxBytes: number; signal?: AbortSignal }) => Promise<GhResult>;

export type Read<T> = { ok: true; value: T } | { ok: false; reason: string };

/** A file under `.agent-control-plane/` on the default branch: its path below that folder and its blob id. */
export interface ConfigEntry {
  path: string;
  oid: string;
}

export interface RepositoryState {
  /** The login `gh` is signed in as: the owner's account. */
  viewer: string;
  /** Open pull requests, newest update first, at most 50. */
  open: number[];
  /** Pull requests merged since the time asked for, newest update first; [] when none was asked for. */
  merged: number[];
  /** Whether `merged` reaches back to the time asked for; a page that did not read leaves it short. */
  mergedComplete: boolean;
  /** Where to go on reading merged pull requests from when `merged` stopped short; null otherwise. */
  mergedResume: string | null;
  /** Every pull request read: the open ones, the merged ones and the ones asked for by number that exist. */
  pulls: Map<number, PullRequest>;
  /** Numbers asked for that GitHub says name no pull request. */
  missing: number[];
  /** Pull requests whose checks could not be read whole, with why: their checks are null, so they wait (§8). */
  unchecked: Map<number, string>;
  /** The files under `.agent-control-plane/` on the default branch; null when not asked for or not read this time. */
  config: ConfigEntry[] | null;
}

export interface ReadOptions {
  /** Read the pull requests merged since this time too: one opened and merged between two reads is found. */
  mergedSince?: string | null;
  /** Where an earlier read of the merged ones stopped short: read on from there after the first page. */
  mergedAfter?: string | null;
  /** Read the ids of the files under `.agent-control-plane/` on the default branch. */
  config?: boolean;
}

export interface RunState {
  /** GitHub's own `run_attempt`. */
  attempt: number;
  status: string;
  headSha: string;
}

export interface GitHub {
  readRepository(owner: string, name: string, numbers: readonly number[], signal?: AbortSignal, options?: ReadOptions): Promise<Read<RepositoryState>>;
  /** Only the ids of the files under `.agent-control-plane/` on the default branch. */
  readConfig(owner: string, name: string, signal?: AbortSignal): Promise<Read<ConfigEntry[]>>;
  /** The text of each blob by id; null for one that is binary or too large to be given as text. */
  readBlobs(owner: string, name: string, oids: readonly string[], signal?: AbortSignal): Promise<Read<Map<string, string | null>>>;
  /** `gh run view <run> --log-failed`. */
  failedLog(owner: string, name: string, runId: number, signal?: AbortSignal): Promise<Read<string>>;
  run(owner: string, name: string, runId: number, signal?: AbortSignal): Promise<Read<RunState>>;
  /** `gh run rerun <run> --failed`. */
  rerunFailed(owner: string, name: string, runId: number, signal?: AbortSignal): Promise<Read<null>>;
  /** Whether the pull request is there, by REST: false only for a 404; any other failure is no answer. */
  pullThere(owner: string, name: string, number: number, signal?: AbortSignal): Promise<Read<boolean>>;
}

const QUERY_TIMEOUT_MS = 60_000;
const QUERY_MAX_BYTES = 32 * 1024 * 1024;
const LOG_TIMEOUT_MS = 120_000;
const LOG_MAX_BYTES = 64 * 1024 * 1024;
const SMALL_TIMEOUT_MS = 30_000;
const SMALL_MAX_BYTES = 1024 * 1024;
const OPEN_PULLS = 50;
const MERGED_PULLS = 100;
const MAX_CHECK_PAGES = 20;
const MAX_MERGED_PAGES = 20;
const BLOBS_PER_QUERY = 100;
const STEPS_PER_QUERY = 100;
const REASON_CHARACTERS = 300;

/** Runs `program` by `execFile`. */
export const execGh = (program = "gh"): GhExec => (args, { timeoutMs, maxBytes, signal }) =>
  new Promise((resolve) => {
    execFile(
      program,
      [...args],
      {
        timeout: timeoutMs,
        maxBuffer: maxBytes,
        encoding: "utf8",
        windowsHide: true,
        ...(signal === undefined ? {} : { signal }),
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", CLICOLOR: "0" },
      },
      (error, stdout, stderr) => {
        if (error === null) return resolve({ code: 0, stdout, stderr, failure: null });
        const e = error as NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null };
        const failure = e.name === "AbortError" ? "stopped"
          : e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? `the answer is larger than ${maxBytes} bytes`
            : e.code === "ENOENT" ? `${program} was not found`
              : e.killed === true || e.signal ? `no answer within ${Math.round(timeoutMs / 1000)}s`
                : typeof e.code === "number" ? null : `${program} could not run: ${e.code ?? e.message}`;
        resolve({ code: typeof e.code === "number" ? e.code : null, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), failure });
      },
    );
  });

/**
 * GitHub prices a query by the most it could answer, not by what it does: 50 pull requests with 100 checks each cost 1 point of
 * the 5000 an hour, and 51 with `steps(first: 1)` in each check. So the steps are asked for apart, by the check's id, and only
 * for a cancelled job a verdict hangs on (`#countSteps`): a point for a hundred.
 */
const CHECKS = `pageInfo { hasNextPage endCursor }
      nodes {
        __typename
        ... on CheckRun { id name status conclusion startedAt completedAt detailsUrl checkSuite { app { databaseId } workflowRun { databaseId workflow { databaseId } } } }
        ... on StatusContext { context state createdAt targetUrl }
      }`;

const PULL = `fragment pull on PullRequest {
  number state isDraft mergeable headRefOid headRefName baseRefName title body createdAt mergedAt author { login }
  commits(last: 1) { nodes { commit { oid committedDate statusCheckRollup { contexts(first: 100) { ${CHECKS} } } } } }
}`;

/** A merged pull request needs no checks: its verdict is `merged` whatever they say. */
const MERGED = `fragment merged on PullRequest {
  number state isDraft mergeable headRefOid headRefName baseRefName title body createdAt mergedAt updatedAt author { login }
}`;

const mergedConnection = (after: boolean): string =>
  `merged: pullRequests(states: MERGED, first: ${MERGED_PULLS}${after ? ", after: $after" : ""}, orderBy: { field: UPDATED_AT, direction: DESC }) { pageInfo { hasNextPage endCursor } nodes { ...merged } }`;

/** `.agent-control-plane/` on the default branch, three levels down: `work.yaml`, `flows/*.yaml` and `flows/briefs/*.md`. */
const CONFIG = `config: object(expression: "HEAD:.agent-control-plane") {
      ... on Tree { entries { name type oid object { ... on Tree { entries { name type oid object { ... on Tree { entries { name type oid } } } } } } } }
    }`;

/** Open pull requests, by number the ones asked for as `pr<number>`, and what `options` asks for besides. */
export const repositoryQuery = (numbers: readonly number[], options: { merged?: boolean; config?: boolean } = {}): string => `query($owner: String!, $name: String!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    open: pullRequests(states: OPEN, first: ${OPEN_PULLS}, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ...pull } }
${options.merged === true ? `    ${mergedConnection(false)}\n` : ""}${options.config === true ? `    ${CONFIG}\n` : ""}${numbers.map((number) => `    pr${number}: pullRequest(number: ${number}) { ...pull }`).join("\n")}
  }
}
${PULL}${options.merged === true ? `\n${MERGED}` : ""}`;

const stepsQuery = (ids: readonly string[]): string => `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { id }
  nodes(ids: ${JSON.stringify(ids)}) { ... on CheckRun { id steps(first: 1) { totalCount } } }
}`;

const mergedPageQuery = `query($owner: String!, $name: String!, $after: String!) {
  repository(owner: $owner, name: $name) { ${mergedConnection(true)} }
}
${MERGED}`;

const configQuery = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    ${CONFIG}
  }
}`;

const blobsQuery = (oids: readonly string[]): string => `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
${oids.map((oid, at) => `    b${at}: object(oid: "${oid}") { ... on Blob { text isBinary isTruncated } }`).join("\n")}
  }
}`;

const checksPageQuery = (number: number): string => `query($owner: String!, $name: String!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: ${number}) { headRefOid commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100, after: $after) { ${CHECKS} } } } } } }
  }
}`;

const checkRun = z.object({
  __typename: z.literal("CheckRun"),
  id: z.string().optional(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  detailsUrl: z.string().nullable().optional(),
  steps: z.object({ totalCount: z.number().int() }).nullable().optional(),
  checkSuite: z.object({
    app: z.object({ databaseId: z.number().int().nullable().optional() }).nullable().optional(),
    workflowRun: z.object({ databaseId: z.number().int(), workflow: z.object({ databaseId: z.number().int() }).nullable().optional() }).nullable().optional(),
  }).nullable().optional(),
});
const statusContext = z.object({
  __typename: z.literal("StatusContext"),
  context: z.string(),
  state: z.string(),
  createdAt: z.string().nullable(),
  targetUrl: z.string().nullable().optional(),
});
const contexts = z.object({
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
  nodes: z.array(z.discriminatedUnion("__typename", [checkRun, statusContext])),
});
const commits = z.object({
  nodes: z.array(z.object({
    commit: z.object({ oid: z.string(), committedDate: z.string().nullable().optional(), statusCheckRollup: z.object({ contexts }).nullable() }),
  })),
});
const pull = z.object({
  number: z.number().int().positive(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  isDraft: z.boolean(),
  mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
  headRefOid: z.string().min(1),
  headRefName: z.string(),
  baseRefName: z.string(),
  title: z.string(),
  body: z.string(),
  createdAt: z.string(),
  mergedAt: z.string().nullable().optional(),
  updatedAt: z.string().optional(),
  author: z.object({ login: z.string() }).nullable(),
  /** Absent for a merged pull request read from the merged list: its checks are not asked for. */
  commits: commits.optional(),
});
const mergedPage = z.object({ pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }), nodes: z.array(pull) });
const entry = z.object({ name: z.string(), type: z.string(), oid: z.string() });
const subtree = <T extends z.ZodTypeAny>(entries: T) => z.object({ entries: z.array(entries).optional() }).nullable().optional();
const configTree = subtree(entry.extend({ object: subtree(entry.extend({ object: subtree(entry) })) }));
const repositoryAnswer = z.object({
  data: z.object({
    viewer: z.object({ login: z.string().min(1) }),
    repository: z.object({ open: z.object({ nodes: z.array(pull) }), merged: mergedPage.optional(), config: configTree }).catchall(pull.nullable()),
  }),
});
const stepsAnswer = z.object({ data: z.object({ nodes: z.array(z.object({ id: z.string(), steps: z.object({ totalCount: z.number().int() }).nullable() }).nullable()) }) });
const pageAnswer = z.object({
  data: z.object({ repository: z.object({ pullRequest: z.object({ headRefOid: z.string(), commits }) }) }),
});
const mergedPageAnswer = z.object({ data: z.object({ repository: z.object({ merged: mergedPage }) }) });
const configAnswer = z.object({ data: z.object({ repository: z.object({ config: configTree }) }) });
const blobsAnswer = z.object({
  data: z.object({
    repository: z.record(z.string(), z.object({ text: z.string().nullable().optional(), isBinary: z.boolean().nullable().optional(), isTruncated: z.boolean().optional() }).nullable()),
  }),
});
const graphqlErrors = z.object({
  errors: z.array(z.object({ type: z.string().optional(), message: z.string().optional(), path: z.array(z.union([z.string(), z.number()])).optional() })).optional(),
});
const runAnswer = z.object({ run_attempt: z.number().int().positive(), status: z.string(), head_sha: z.string() });

type RawPull = z.infer<typeof pull>;
type RawCheck = z.infer<typeof contexts>["nodes"][number];

/** The first line said, cut, without the request id GitHub puts in some errors, so one problem reads the same each time. */
const short = (text: string): string => {
  const said = text.trim().split("\n").find((one) => one.trim() !== "")?.trim() ?? "";
  const line = said.replace(/`[0-9A-F]+(?::[0-9A-F]+)+`/gu, "`…`");
  return line.length <= REASON_CHARACTERS ? line : `${line.slice(0, REASON_CHARACTERS)}…`;
};

/** Why `result` is no answer, or null when it exited 0. */
const failureOf = (result: GhResult): string | null => {
  if (result.failure !== null) return result.failure;
  if (result.code === 0) return null;
  const said = short(result.stderr) || short(result.stdout);
  return `gh exited ${result.code ?? "by a signal"}${said ? `: ${said}` : ""}`;
};

const checkOf = (node: RawCheck): Check =>
  node.__typename === "CheckRun"
    ? {
      kind: "check",
      name: node.name,
      status: node.status,
      conclusion: node.conclusion,
      startedAt: node.startedAt,
      completedAt: node.completedAt,
      steps: node.steps?.totalCount ?? null,
      runId: node.checkSuite?.workflowRun?.databaseId ?? null,
      workflowId: node.checkSuite?.workflowRun?.workflow?.databaseId ?? null,
      appId: node.checkSuite?.app?.databaseId ?? null,
      url: node.detailsUrl ?? null,
      ...(node.id === undefined ? {} : { id: node.id }),
    }
    : { kind: "status", context: node.context, state: node.state, createdAt: node.createdAt, url: node.targetUrl ?? null };

/** The blobs of a config tree, as paths below `.agent-control-plane/`. */
const entriesOf = (tree: z.infer<typeof configTree>): ConfigEntry[] =>
  (tree?.entries ?? []).flatMap((one) => one.type === "blob" ? [{ path: one.name, oid: one.oid }]
    : one.type === "tree" ? (one.object?.entries ?? []).flatMap((two) => two.type === "blob" ? [{ path: `${one.name}/${two.name}`, oid: two.oid }]
      : two.type === "tree" ? (two.object?.entries ?? []).flatMap((three) => three.type === "blob" ? [{ path: `${one.name}/${two.name}/${three.name}`, oid: three.oid }] : [])
        : [])
      : []);

type GraphqlErrors = z.infer<typeof graphqlErrors>["errors"];

/** The JSON of a GraphQL answer and its errors, or why there is none. */
const answerOf = (result: GhResult): { ok: true; json: unknown; errors: GraphqlErrors } | { ok: false; reason: string } => {
  if (result.failure !== null) return { ok: false, reason: result.failure };
  let json: unknown;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    return { ok: false, reason: failureOf(result) ?? "the answer is not JSON" };
  }
  const errors = graphqlErrors.safeParse(json);
  if (!errors.success) return { ok: false, reason: "the answer is not a GraphQL answer" };
  return { ok: true, json, errors: errors.data.errors };
};

const errorReason = (errors: GraphqlErrors): string | null => {
  const error = errors?.[0];
  return error === undefined ? null : `GitHub answered with an error: ${short(`${error.type ?? "ERROR"}: ${error.message ?? ""}`)}`;
};

export class GhGitHub implements GitHub {
  constructor(private readonly exec: GhExec) {}

  async readRepository(owner: string, name: string, numbers: readonly number[], signal?: AbortSignal, options: ReadOptions = {}): Promise<Read<RepositoryState>> {
    const asked = [...new Set(numbers)].sort((a, b) => a - b);
    const since = options.mergedSince ?? null;
    const result = await this.#graphql(owner, name, repositoryQuery(asked, { merged: since !== null, config: options.config === true }), [], signal);
    const answer = answerOf(result);
    if (!answer.ok) return answer;
    // A number that names no pull request is answered with null and a NOT_FOUND error on its own alias; gh then exits 1.
    // That is an answer about that number. A config folder that does not read is no answer about it, this time only. Any
    // other error makes the answer partial, and a partial answer is no answer.
    const missing: number[] = [];
    let configRead = options.config === true;
    for (const error of answer.errors ?? []) {
      // Anywhere under `config`, however deep, is the config's own problem; a pull request alias is the path's second part.
      const at = error.path?.[0] === "repository" && error.path.length >= 2 ? String(error.path[1]) : null;
      const alias = at === null || error.path!.length !== 2 ? null : /^pr(\d+)$/.exec(at);
      const number = alias ? Number(alias[1]) : NaN;
      if (error.type === "NOT_FOUND" && asked.includes(number)) missing.push(number);
      else if (at === "config") configRead = false;
      else return { ok: false, reason: errorReason([error])! };
    }
    if ((answer.errors?.length ?? 0) === 0 && result.code !== 0) return { ok: false, reason: failureOf(result)! };
    const parsed = repositoryAnswer.safeParse(answer.json);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      return { ok: false, reason: `the answer is not what was asked for (${issue.path.join(".") || "answer"}: ${issue.message})` };
    }
    const repository = parsed.data.data.repository;
    const raws: RawPull[] = [...repository.open.nodes];
    for (const number of asked) {
      const one = repository[`pr${number}`] as RawPull | null | undefined;
      if (one === undefined) return { ok: false, reason: `the answer has no pr${number}` };
      if (one === null) {
        if (!missing.includes(number)) return { ok: false, reason: `the answer has no pr${number}` };
      } else if (one.number !== number) {
        return { ok: false, reason: `pr${number} answered PR ${one.number}` };
      } else raws.push(one);
    }
    let merged: RawPull[] = [];
    let mergedComplete = true;
    let mergedResume: string | null = null;
    if (since !== null) {
      if (repository.merged === undefined) return { ok: false, reason: "the answer has no merged pull requests" };
      ({ pulls: merged, complete: mergedComplete, resume: mergedResume } =
        await this.#mergedSince(owner, name, repository.merged, since, options.mergedAfter ?? null, signal));
    }
    const pulls = new Map<number, PullRequest>();
    const unchecked = new Map<number, string>();
    for (const raw of [...raws, ...merged]) {
      if (pulls.has(raw.number)) continue;
      const read = await this.pullOf(owner, name, raw, signal);
      pulls.set(raw.number, read.pull);
      if (read.unchecked !== null) unchecked.set(raw.number, read.unchecked);
    }
    await this.#countSteps(owner, name, pulls, unchecked, signal);
    return {
      ok: true,
      value: {
        viewer: parsed.data.data.viewer.login,
        open: repository.open.nodes.map((one) => one.number),
        merged: merged.map((one) => one.number),
        mergedComplete,
        mergedResume,
        pulls,
        missing,
        unchecked,
        config: configRead ? entriesOf(repository.config) : null,
      },
    };
  }

  async readConfig(owner: string, name: string, signal?: AbortSignal): Promise<Read<ConfigEntry[]>> {
    const answer = answerOf(await this.#graphql(owner, name, configQuery, [], signal));
    if (!answer.ok) return answer;
    const error = errorReason(answer.errors);
    if (error !== null) return { ok: false, reason: error };
    const parsed = configAnswer.safeParse(answer.json);
    return parsed.success ? { ok: true, value: entriesOf(parsed.data.data.repository.config) } : { ok: false, reason: "the answer is not what was asked for" };
  }

  async readBlobs(owner: string, name: string, oids: readonly string[], signal?: AbortSignal): Promise<Read<Map<string, string | null>>> {
    const texts = new Map<string, string | null>();
    const wanted = [...new Set(oids)];
    if (wanted.some((oid) => !/^[0-9a-f]{40,64}$/u.test(oid))) return { ok: false, reason: "a blob id is not a git object id" };
    for (let from = 0; from < wanted.length; from += BLOBS_PER_QUERY) {
      const chunk = wanted.slice(from, from + BLOBS_PER_QUERY);
      const answer = answerOf(await this.#graphql(owner, name, blobsQuery(chunk), [], signal));
      if (!answer.ok) return answer;
      const error = errorReason(answer.errors);
      if (error !== null) return { ok: false, reason: error };
      const parsed = blobsAnswer.safeParse(answer.json);
      if (!parsed.success) return { ok: false, reason: "the answer is not what was asked for" };
      for (const [at, oid] of chunk.entries()) {
        const blob = parsed.data.data.repository[`b${at}`];
        if (blob === undefined || blob === null) return { ok: false, reason: `blob ${oid} was not found` };
        texts.set(oid, blob.isBinary === true || blob.isTruncated === true || typeof blob.text !== "string" ? null : blob.text);
      }
    }
    return { ok: true, value: texts };
  }

  /**
   * Fills in how many steps the cancelled jobs ran that a verdict hangs on: one that ran none never got a runner. Nothing else of
   * what was read changes. A job without an answer waits as cancelled, and `unchecked` says why.
   */
  async #countSteps(owner: string, name: string, pulls: Map<number, PullRequest>, unchecked: Map<number, string>, signal?: AbortSignal): Promise<void> {
    const waiting = [...pulls.values()].map((pull) => ({ pull, ids: uncounted(pull).flatMap((check) => check.id ?? []) })).filter(({ ids }) => ids.length > 0);
    const ids = waiting.flatMap((one) => one.ids);
    const steps = new Map<string, number>();
    let why = "GitHub gave no count";
    for (let from = 0; from < ids.length; from += STEPS_PER_QUERY) {
      const result = await this.#graphql(owner, name, stepsQuery(ids.slice(from, from + STEPS_PER_QUERY)), [], signal);
      const answer = answerOf(result);
      const parsed = answer.ok ? stepsAnswer.safeParse(answer.json) : null;
      if (parsed?.success) for (const node of parsed.data.data.nodes) if (node?.steps) steps.set(node.id, node.steps.totalCount);
      if (!parsed?.success || result.code !== 0) why = answer.ok ? (failureOf(result) ?? "the answer is not what was asked for") : answer.reason;
    }
    for (const { pull, ids: asked } of waiting) {
      pull.checks = pull.checks!.map((check) => (check.kind === "check" && check.id !== undefined && asked.includes(check.id) ? { ...check, steps: steps.get(check.id) ?? null } : check));
      if (asked.some((id) => !steps.has(id))) unchecked.set(pull.number, `whether a cancelled check of PR ${pull.number} ever got a runner could not be read: ${why}`);
    }
  }

  #graphql(owner: string, name: string, query: string, more: readonly string[], signal?: AbortSignal): Promise<GhResult> {
    return this.exec(
      ["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, ...more],
      { timeoutMs: QUERY_TIMEOUT_MS, maxBytes: QUERY_MAX_BYTES, ...(signal === undefined ? {} : { signal }) },
    );
  }

  /**
   * The merged pull requests updated since `since`, paged while the last one read is still that new. After the first page it
   * goes on from `after`, where an earlier read stopped; stopped short itself (a page that fails, the pages one read reads),
   * it answers where to go on from.
   */
  async #mergedSince(owner: string, name: string, first: z.infer<typeof mergedPage>, since: string, after: string | null, signal?: AbortSignal): Promise<{ pulls: RawPull[]; complete: boolean; resume: string | null }> {
    const from = Date.parse(since);
    const recent = (one: RawPull): boolean => !(Date.parse(one.updatedAt ?? one.mergedAt ?? one.createdAt) < from);
    const pulls: RawPull[] = [];
    let page = first;
    let jump = after;
    for (let pages = 0; ; pages += 1) {
      pulls.push(...page.nodes.filter((one) => typeof one.mergedAt !== "string" || !(Date.parse(one.mergedAt) < from)));
      const last = page.nodes.at(-1);
      if (!page.pageInfo.hasNextPage || last === undefined || !recent(last)) return { pulls, complete: true, resume: null };
      const cursor = jump ?? page.pageInfo.endCursor;
      jump = null;
      if (cursor === null) return { pulls, complete: false, resume: null };
      if (pages >= MAX_MERGED_PAGES) return { pulls, complete: false, resume: cursor };
      const answer = answerOf(await this.#graphql(owner, name, mergedPageQuery, ["-f", `after=${cursor}`], signal));
      const parsed = answer.ok && (answer.errors?.length ?? 0) === 0 ? mergedPageAnswer.safeParse(answer.json) : null;
      if (!parsed?.success) return { pulls, complete: false, resume: cursor };
      page = parsed.data.data.repository.merged;
    }
  }

  /**
   * One pull request, its checks paged when there are more than 100. Checks that cannot be read whole (a page that fails,
   * a head that moves while they are paged, too many pages) are unread: null, with why; the rest of it stands.
   */
  private async pullOf(owner: string, name: string, raw: RawPull, signal?: AbortSignal): Promise<{ pull: PullRequest; unchecked: string | null }> {
    const commit = raw.commits?.nodes[0]?.commit;
    // The checks belong to the head only when the last commit read is the head; otherwise they are unread.
    const head = commit !== undefined && commit.oid === raw.headRefOid ? commit : undefined;
    const pullWith = (checks: Check[] | null): PullRequest => ({
      number: raw.number,
      state: raw.state,
      isDraft: raw.isDraft,
      mergeable: raw.mergeable,
      headRefOid: raw.headRefOid,
      headRefName: raw.headRefName,
      baseRefName: raw.baseRefName,
      title: raw.title,
      body: raw.body,
      createdAt: raw.createdAt,
      mergedAt: raw.mergedAt ?? null,
      committedAt: head?.committedDate ?? null,
      author: raw.author?.login ?? null,
      checks,
    });
    if (head === undefined) return { pull: pullWith(null), unchecked: null };
    const rollup = head.statusCheckRollup;
    const checks = rollup === null ? [] : rollup.contexts.nodes.map(checkOf);
    const unread = (why: string) => ({ pull: pullWith(null), unchecked: why });
    let page = rollup?.contexts.pageInfo;
    for (let pages = 0; page?.hasNextPage === true; pages += 1) {
      if (page.endCursor === null || pages >= MAX_CHECK_PAGES) return unread(`PR ${raw.number} has more checks than can be paged`);
      const more = await this.#graphql(owner, name, checksPageQuery(raw.number), ["-f", `after=${page.endCursor}`], signal);
      const failure = failureOf(more);
      if (failure !== null) return unread(`the checks of PR ${raw.number} could not be paged: ${failure}`);
      let json: unknown;
      try {
        json = JSON.parse(more.stdout);
      } catch {
        return unread(`the checks of PR ${raw.number} could not be paged: the answer is not JSON`);
      }
      const errors = graphqlErrors.safeParse(json);
      const parsed = pageAnswer.safeParse(json);
      const next = parsed.success ? parsed.data.data.repository.pullRequest : null;
      const nextCommit = next?.commits.nodes[0]?.commit;
      if ((errors.success && (errors.data.errors?.length ?? 0) > 0) || next === null || next.headRefOid !== raw.headRefOid ||
        nextCommit?.oid !== raw.headRefOid || nextCommit.statusCheckRollup === null) {
        return unread(`the checks of PR ${raw.number} changed or did not read while they were paged`);
      }
      checks.push(...nextCommit.statusCheckRollup.contexts.nodes.map(checkOf));
      page = nextCommit.statusCheckRollup.contexts.pageInfo;
    }
    return { pull: pullWith(checks), unchecked: null };
  }

  async failedLog(owner: string, name: string, runId: number, signal?: AbortSignal): Promise<Read<string>> {
    const result = await this.exec(
      ["run", "view", String(runId), "--log-failed", "-R", `${owner}/${name}`],
      { timeoutMs: LOG_TIMEOUT_MS, maxBytes: LOG_MAX_BYTES, ...(signal === undefined ? {} : { signal }) },
    );
    const failure = failureOf(result);
    return failure === null ? { ok: true, value: result.stdout } : { ok: false, reason: failure };
  }

  async run(owner: string, name: string, runId: number, signal?: AbortSignal): Promise<Read<RunState>> {
    const result = await this.exec(
      ["api", `repos/${owner}/${name}/actions/runs/${runId}`],
      { timeoutMs: SMALL_TIMEOUT_MS, maxBytes: SMALL_MAX_BYTES, ...(signal === undefined ? {} : { signal }) },
    );
    const failure = failureOf(result);
    if (failure !== null) return { ok: false, reason: failure };
    try {
      const parsed = runAnswer.safeParse(JSON.parse(result.stdout));
      if (parsed.success) return { ok: true, value: { attempt: parsed.data.run_attempt, status: parsed.data.status, headSha: parsed.data.head_sha } };
    } catch {
      /* answered below */
    }
    return { ok: false, reason: `run ${runId} did not read as a workflow run` };
  }

  async rerunFailed(owner: string, name: string, runId: number, signal?: AbortSignal): Promise<Read<null>> {
    const result = await this.exec(
      ["run", "rerun", String(runId), "--failed", "-R", `${owner}/${name}`],
      { timeoutMs: SMALL_TIMEOUT_MS, maxBytes: SMALL_MAX_BYTES, ...(signal === undefined ? {} : { signal }) },
    );
    const failure = failureOf(result);
    return failure === null ? { ok: true, value: null } : { ok: false, reason: failure };
  }

  async pullThere(owner: string, name: string, number: number, signal?: AbortSignal): Promise<Read<boolean>> {
    const result = await this.exec(
      ["api", `repos/${owner}/${name}/pulls/${number}`, "--jq", ".number"],
      { timeoutMs: SMALL_TIMEOUT_MS, maxBytes: SMALL_MAX_BYTES, ...(signal === undefined ? {} : { signal }) },
    );
    const failure = failureOf(result);
    if (failure === null) return { ok: true, value: true };
    return result.failure === null && /\(HTTP 404\)/u.test(result.stderr) ? { ok: true, value: false } : { ok: false, reason: failure };
  }
}
