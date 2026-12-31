import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import type { GhExec, GhResult } from "../../src/flow/github-state.ts";

/**
 * A GitHub held in memory, answering the `gh` calls the flow engine makes with the shapes the real one answers: the GraphQL
 * repository query (aliases `pr<number>`, NOT_FOUND for a number that names nothing, checks paged), a pull request by REST
 * (404 for none), a workflow run, its failed log and a rerun. In-process through `fakeExec`; as a program, `gh` on a daemon's PATH, over a state file named by
 * `FAKE_GH_STATE`, each call appended as a JSON line to `<state>.calls`. It never reaches the real GitHub.
 */

export interface FakePull {
  number: number;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  headRefOid: string;
  headRefName: string;
  baseRefName?: string;
  title: string;
  body: string;
  createdAt: string;
  author: string | null;
  /** The head commit's checks as GraphQL nodes; null for a commit with none. */
  checks: unknown[] | null;
  /** The last commit GitHub answers with, when it is not the head yet. */
  commitOid?: string;
  /** The head commit's committer date; absent, GitHub says nothing of it. */
  committedDate?: string;
  /** When it merged; absent, GitHub answers null. */
  mergedAt?: string;
  /** When it last changed; `mergedAt` or `createdAt` when absent. */
  updatedAt?: string;
}

export interface FakeRun {
  attempt: number;
  status: string;
  headSha: string;
  log?: string;
}

export interface FakeGitHub {
  viewer: string;
  /** By `owner/name`. */
  repositories: Record<string, FakePull[]>;
  /** By run id. */
  runs: Record<string, FakeRun>;
  /** Checks per page; 100 when absent. */
  pageSize?: number;
  /** Merged pull requests per page; 100 when absent. */
  mergedPageSize?: number;
  /** The files under `.agent-control-plane/` on each repository's default branch, by `owner/name`, then by path below it. */
  files?: Record<string, Record<string, string>>;
}

/** A blob's id as git makes it. */
export const blobId = (text: string): string => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");

/** `.agent-control-plane/` as GitHub's GraphQL answers the tree three levels down; null with no files. */
const configTreeOf = (files: Record<string, string> | undefined): unknown => {
  const paths = Object.keys(files ?? {});
  if (paths.length === 0) return null;
  const level = (prefix: string, depth: number): unknown[] => {
    const names = [...new Set(paths.filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length).split("/")[0]!))].sort();
    return names.map((name) => {
      const path = `${prefix}${name}`;
      const blob = files![path];
      if (blob !== undefined) return { name, type: "blob", oid: blobId(blob), object: {} };
      return { name, type: "tree", oid: blobId(path), ...(depth < 3 ? { object: { entries: level(`${path}/`, depth + 1) } } : {}) };
    });
  };
  return { entries: level("", 1) };
};

const ok = (value: unknown): GhResult => ({ code: 0, stdout: JSON.stringify(value), stderr: "", failure: null });
const fail = (code: number, stderr: string, stdout = ""): GhResult => ({ code, stdout, stderr, failure: null });

const option = (args: readonly string[], name: string): string | undefined => {
  for (let at = 0; at < args.length - 1; at += 1) {
    if ((args[at] === "-f" || args[at] === "-F") && args[at + 1]!.startsWith(`${name}=`)) return args[at + 1]!.slice(name.length + 1);
  }
  return undefined;
};

const contextsOf = (gh: FakeGitHub, pull: FakePull, after: string | undefined) => {
  const size = gh.pageSize ?? 100;
  const all = pull.checks ?? [];
  const from = after === undefined ? 0 : Number(after.replace(/^c/u, ""));
  const nodes = all.slice(from, from + size);
  const more = from + size < all.length;
  return { pageInfo: { hasNextPage: more, endCursor: more ? `c${from + size}` : null }, nodes };
};

const pullNode = (gh: FakeGitHub, pull: FakePull) => ({
  number: pull.number,
  state: pull.state,
  isDraft: pull.isDraft,
  mergeable: pull.mergeable,
  headRefOid: pull.headRefOid,
  headRefName: pull.headRefName,
  baseRefName: pull.baseRefName ?? "main",
  title: pull.title,
  body: pull.body,
  createdAt: pull.createdAt,
  mergedAt: pull.mergedAt ?? null,
  updatedAt: pull.updatedAt ?? pull.mergedAt ?? pull.createdAt,
  author: pull.author === null ? null : { login: pull.author },
  commits: {
    nodes: [{
      commit: {
        oid: pull.commitOid ?? pull.headRefOid,
        committedDate: pull.committedDate ?? null,
        statusCheckRollup: pull.checks === null ? null : { contexts: contextsOf(gh, pull, undefined) },
      },
    }],
  },
});

/** One page of the merged pull requests, newest update first. */
const mergedOf = (gh: FakeGitHub, pulls: FakePull[], after: string | undefined) => {
  const size = gh.mergedPageSize ?? 100;
  const all = pulls.filter((pull) => pull.state === "MERGED").map((pull) => pullNode(gh, pull)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const from = after === undefined ? 0 : Number(after.replace(/^m/u, ""));
  const more = from + size < all.length;
  return { pageInfo: { hasNextPage: more, endCursor: more ? `m${from + size}` : null }, nodes: all.slice(from, from + size) };
};

/** What `gh <args>` answers. A rerun changes `gh`: the run's attempt goes up and it is queued. */
export const answer = (gh: FakeGitHub, args: readonly string[]): GhResult => {
  const [first, second] = args;
  if (first === "api" && second === "graphql") {
    const query = option(args, "query") ?? "";
    // As GitHub answers: a check has an id, and its steps are answered by that id alone.
    const repo = `${option(args, "owner")}/${option(args, "name")}`;
    const pulls = gh.repositories[repo]?.map((pull) => (pull.checks === null ? pull
      : { ...pull, checks: pull.checks.map((check, at) => ({ ...(check as Record<string, unknown>), id: `${repo}/${pull.number}/${at}`, steps: undefined })) }));
    const ids = /nodes\(ids: (\[[^\]]*\])\)/u.exec(query)?.[1];
    if (ids !== undefined) {
      const stepsOf = (id: string): unknown => {
        const [, number, at] = /\/(\d+)\/(\d+)$/u.exec(id) ?? [];
        return (gh.repositories[repo]?.find((one) => one.number === Number(number))?.checks?.[Number(at)] as { steps?: unknown } | undefined)?.steps ?? null;
      };
      return ok({ data: { repository: { id: repo }, nodes: (JSON.parse(ids) as string[]).map((id) => ({ id, steps: stepsOf(id) })) } });
    }
    if (pulls === undefined) {
      return fail(1, "gh: Could not resolve to a Repository", JSON.stringify({ data: { repository: null }, errors: [{ type: "NOT_FOUND", path: ["repository"], message: "Could not resolve to a Repository" }] }));
    }
    const after = option(args, "after");
    const files = gh.files?.[`${option(args, "owner")}/${option(args, "name")}`];
    if (query.includes("object(oid:")) {
      const texts = new Map(Object.values(files ?? {}).map((text) => [blobId(text), text]));
      const repository: Record<string, unknown> = {};
      for (const match of query.matchAll(/(b\d+): object\(oid: "([0-9a-f]+)"\)/gu)) {
        const text = texts.get(match[2]!);
        repository[match[1]!] = text === undefined ? null : { text, isBinary: false, isTruncated: false };
      }
      return ok({ data: { repository } });
    }
    if (!query.includes("viewer") && query.includes("config: object")) return ok({ data: { repository: { config: configTreeOf(files) } } });
    if (after !== undefined && query.includes("merged: pullRequests")) return ok({ data: { repository: { merged: mergedOf(gh, pulls, after) } } });
    if (after !== undefined) {
      const number = Number(/pullRequest\(number: (\d+)\)/u.exec(query)?.[1]);
      const pull = pulls.find((one) => one.number === number);
      if (!pull) return fail(1, "gh: no such pull request");
      return ok({ data: { repository: { pullRequest: { headRefOid: pull.headRefOid, commits: { nodes: [{ commit: { oid: pull.commitOid ?? pull.headRefOid, statusCheckRollup: { contexts: contextsOf(gh, pull, after) } } }] } } } } });
    }
    const repository: Record<string, unknown> = {
      ...(query.includes("open: pullRequests") ? { open: { nodes: pulls.filter((pull) => pull.state === "OPEN").map((pull) => pullNode(gh, pull)) } } : {}),
      ...(query.includes("merged: pullRequests") ? { merged: mergedOf(gh, pulls, undefined) } : {}),
      ...(query.includes("config: object") ? { config: configTreeOf(files) } : {}),
    };
    const errors: unknown[] = [];
    for (const match of query.matchAll(/(pr\d+): pullRequest\(number: (\d+)\)/gu)) {
      const pull = pulls.find((one) => one.number === Number(match[2]));
      repository[match[1]!] = pull ? pullNode(gh, pull) : null;
      if (!pull) errors.push({ type: "NOT_FOUND", path: ["repository", match[1]], message: `Could not resolve to a PullRequest with the number of ${match[2]}.` });
    }
    const body = { data: { viewer: { login: gh.viewer }, repository }, ...(errors.length > 0 ? { errors } : {}) };
    return errors.length > 0 ? fail(1, "gh: Could not resolve to a PullRequest", JSON.stringify(body)) : ok(body);
  }
  if (first === "api" && /^repos\/[^/]+\/[^/]+\/actions\/runs\/\d+$/u.test(second ?? "")) {
    const run = gh.runs[second!.split("/").pop()!];
    return run ? ok({ id: Number(second!.split("/").pop()), run_attempt: run.attempt, status: run.status, head_sha: run.headSha }) : fail(1, "gh: Not Found (HTTP 404)");
  }
  const rest = /^repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/u.exec(second ?? "");
  if (first === "api" && rest) {
    const pull = gh.repositories[rest[1]!]?.find((one) => one.number === Number(rest[2]));
    return pull ? { code: 0, stdout: `${pull.number}\n`, stderr: "", failure: null } : fail(1, "gh: Not Found (HTTP 404)");
  }
  if (first === "run" && second === "view" && args.includes("--log-failed")) {
    const run = gh.runs[args[2]!];
    return run ? { code: 0, stdout: run.log ?? "", stderr: "", failure: null } : fail(1, "could not find any workflow run");
  }
  if (first === "run" && second === "rerun" && args.includes("--failed")) {
    const run = gh.runs[args[2]!];
    if (!run) return fail(1, "could not find any workflow run");
    if (run.status !== "completed") return fail(1, `run ${args[2]} cannot be rerun; it is ${run.status}`);
    run.attempt += 1;
    run.status = "queued";
    return { code: 0, stdout: "", stderr: "", failure: null };
  }
  return fail(1, `fake gh: unknown command ${args.join(" ")}`);
};

/** `gh` in this process, over `gh`; every call is recorded in `calls`. */
export const fakeExec = (gh: FakeGitHub, calls: string[][] = []): GhExec => async (args) => {
  calls.push([...args]);
  return answer(gh, args);
};

// As a program: the daemon's `gh`.
if (process.env["FAKE_GH_STATE"] && process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = process.env["FAKE_GH_STATE"];
  const args = process.argv.slice(2);
  appendFileSync(`${path}.calls`, `${JSON.stringify(args)}\n`);
  const gh = JSON.parse(readFileSync(path, "utf8")) as FakeGitHub;
  const result = answer(gh, args);
  if (args[0] === "run" && args[1] === "rerun" && result.code === 0) writeFileSync(path, JSON.stringify(gh));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code ?? 1;
}
