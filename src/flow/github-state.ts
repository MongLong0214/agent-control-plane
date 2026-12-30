import { execFile } from "node:child_process";

import { z } from "zod";

import type { Check, PullRequest } from "./ci-verdict.ts";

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

export interface RepositoryState {
  /** The login `gh` is signed in as: the owner's account. */
  viewer: string;
  /** Open pull requests, newest update first, at most 50. */
  open: number[];
  /** Every pull request read: the open ones and the ones asked for by number that exist. */
  pulls: Map<number, PullRequest>;
  /** Numbers asked for that GitHub says name no pull request. */
  missing: number[];
}

export interface RunState {
  /** GitHub's own `run_attempt`. */
  attempt: number;
  status: string;
  headSha: string;
}

export interface GitHub {
  readRepository(owner: string, name: string, numbers: readonly number[], signal?: AbortSignal): Promise<Read<RepositoryState>>;
  /** `gh run view <run> --log-failed`. */
  failedLog(owner: string, name: string, runId: number, signal?: AbortSignal): Promise<Read<string>>;
  run(owner: string, name: string, runId: number, signal?: AbortSignal): Promise<Read<RunState>>;
  /** `gh run rerun <run> --failed`. */
  rerunFailed(owner: string, name: string, runId: number, signal?: AbortSignal): Promise<Read<null>>;
}

const QUERY_TIMEOUT_MS = 60_000;
const QUERY_MAX_BYTES = 32 * 1024 * 1024;
const LOG_TIMEOUT_MS = 120_000;
const LOG_MAX_BYTES = 64 * 1024 * 1024;
const SMALL_TIMEOUT_MS = 30_000;
const SMALL_MAX_BYTES = 1024 * 1024;
const OPEN_PULLS = 50;
const MAX_CHECK_PAGES = 20;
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

const CHECKS = `pageInfo { hasNextPage endCursor }
      nodes {
        __typename
        ... on CheckRun { name status conclusion startedAt completedAt detailsUrl steps(first: 1) { totalCount } checkSuite { workflowRun { databaseId workflow { databaseId } } } }
        ... on StatusContext { context state createdAt targetUrl }
      }`;

const PULL = `fragment pull on PullRequest {
  number state isDraft mergeable headRefOid headRefName baseRefName title body createdAt author { login }
  commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100) { ${CHECKS} } } } } }
}`;

/** Open pull requests and, by number, the ones asked for, as `pr<number>`. */
export const repositoryQuery = (numbers: readonly number[]): string => `query($owner: String!, $name: String!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    open: pullRequests(states: OPEN, first: ${OPEN_PULLS}, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ...pull } }
${numbers.map((number) => `    pr${number}: pullRequest(number: ${number}) { ...pull }`).join("\n")}
  }
}
${PULL}`;

const checksPageQuery = (number: number): string => `query($owner: String!, $name: String!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: ${number}) { headRefOid commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100, after: $after) { ${CHECKS} } } } } } }
  }
}`;

const checkRun = z.object({
  __typename: z.literal("CheckRun"),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  detailsUrl: z.string().nullable().optional(),
  steps: z.object({ totalCount: z.number().int() }).nullable().optional(),
  checkSuite: z.object({
    workflowRun: z.object({ databaseId: z.number().int(), workflow: z.object({ databaseId: z.number().int() }).nullable().optional() }).nullable(),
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
  nodes: z.array(z.object({ commit: z.object({ oid: z.string(), statusCheckRollup: z.object({ contexts }).nullable() }) })),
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
  author: z.object({ login: z.string() }).nullable(),
  commits,
});
const repositoryAnswer = z.object({
  data: z.object({
    viewer: z.object({ login: z.string().min(1) }),
    repository: z.object({ open: z.object({ nodes: z.array(pull) }) }).catchall(pull.nullable()),
  }),
});
const pageAnswer = z.object({
  data: z.object({ repository: z.object({ pullRequest: z.object({ headRefOid: z.string(), commits }) }) }),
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
      url: node.detailsUrl ?? null,
    }
    : { kind: "status", context: node.context, state: node.state, createdAt: node.createdAt, url: node.targetUrl ?? null };

export class GhGitHub implements GitHub {
  constructor(private readonly exec: GhExec) {}

  async readRepository(owner: string, name: string, numbers: readonly number[], signal?: AbortSignal): Promise<Read<RepositoryState>> {
    const asked = [...new Set(numbers)].sort((a, b) => a - b);
    const result = await this.exec(
      ["api", "graphql", "-f", `query=${repositoryQuery(asked)}`, "-f", `owner=${owner}`, "-f", `name=${name}`],
      { timeoutMs: QUERY_TIMEOUT_MS, maxBytes: QUERY_MAX_BYTES, ...(signal === undefined ? {} : { signal }) },
    );
    if (result.failure !== null) return { ok: false, reason: result.failure };
    let json: unknown;
    try {
      json = JSON.parse(result.stdout);
    } catch {
      return { ok: false, reason: failureOf(result) ?? "the answer is not JSON" };
    }
    // A number that names no pull request is answered with null and a NOT_FOUND error on its own alias; gh then exits 1.
    // That is an answer about that number. Any other error makes the answer partial, and a partial answer is no answer.
    const missing: number[] = [];
    const errors = graphqlErrors.safeParse(json);
    for (const error of (errors.success ? errors.data.errors : undefined) ?? []) {
      const alias = error.path?.length === 2 && error.path[0] === "repository" ? /^pr(\d+)$/.exec(String(error.path[1])) : null;
      const number = alias ? Number(alias[1]) : NaN;
      if (error.type === "NOT_FOUND" && asked.includes(number)) missing.push(number);
      else return { ok: false, reason: `GitHub answered with an error: ${short(`${error.type ?? "ERROR"}: ${error.message ?? ""}`)}` };
    }
    if (!errors.success) return { ok: false, reason: "the answer is not a GraphQL answer" };
    if (missing.length === 0 && result.code !== 0) return { ok: false, reason: failureOf(result)! };
    const parsed = repositoryAnswer.safeParse(json);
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
    const pulls = new Map<number, PullRequest>();
    for (const raw of raws) {
      if (pulls.has(raw.number)) continue;
      const read = await this.pullOf(owner, name, raw, signal);
      if (!read.ok) return read;
      pulls.set(raw.number, read.value);
    }
    return { ok: true, value: { viewer: parsed.data.data.viewer.login, open: repository.open.nodes.map((one) => one.number), pulls, missing } };
  }

  /** One pull request, its checks paged when there are more than 100. */
  private async pullOf(owner: string, name: string, raw: RawPull, signal?: AbortSignal): Promise<Read<PullRequest>> {
    const commit = raw.commits.nodes[0]?.commit;
    let checks: Check[] | null = null;
    // The checks belong to the head only when the last commit read is the head; otherwise they are unread.
    if (commit !== undefined && commit.oid === raw.headRefOid) {
      const rollup = commit.statusCheckRollup;
      checks = rollup === null ? [] : rollup.contexts.nodes.map(checkOf);
      let page = rollup?.contexts.pageInfo;
      for (let pages = 0; page?.hasNextPage === true; pages += 1) {
        if (page.endCursor === null || pages >= MAX_CHECK_PAGES) return { ok: false, reason: `PR ${raw.number} has more checks than can be paged` };
        const more = await this.exec(
          ["api", "graphql", "-f", `query=${checksPageQuery(raw.number)}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `after=${page.endCursor}`],
          { timeoutMs: QUERY_TIMEOUT_MS, maxBytes: QUERY_MAX_BYTES, ...(signal === undefined ? {} : { signal }) },
        );
        const failure = failureOf(more);
        if (failure !== null) return { ok: false, reason: `the checks of PR ${raw.number} could not be paged: ${failure}` };
        let json: unknown;
        try {
          json = JSON.parse(more.stdout);
        } catch {
          return { ok: false, reason: `the checks of PR ${raw.number} could not be paged: the answer is not JSON` };
        }
        const errors = graphqlErrors.safeParse(json);
        const parsed = pageAnswer.safeParse(json);
        const next = parsed.success ? parsed.data.data.repository.pullRequest : null;
        const nextCommit = next?.commits.nodes[0]?.commit;
        if ((errors.success && (errors.data.errors?.length ?? 0) > 0) || next === null || next.headRefOid !== raw.headRefOid ||
          nextCommit?.oid !== raw.headRefOid || nextCommit.statusCheckRollup === null) {
          return { ok: false, reason: `the checks of PR ${raw.number} changed or did not read while they were paged` };
        }
        checks.push(...nextCommit.statusCheckRollup.contexts.nodes.map(checkOf));
        page = nextCommit.statusCheckRollup.contexts.pageInfo;
      }
    }
    return {
      ok: true,
      value: {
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
        author: raw.author?.login ?? null,
        checks,
      },
    };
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
}
