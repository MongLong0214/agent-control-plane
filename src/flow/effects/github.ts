import { parseGitHubIdentity } from "../../core/ids.ts";
import type { Db } from "../../db/database.ts";
import type { PullRequest } from "../ci-verdict.ts";
import { GhGitHub, type GhExec, type GhResult, type Read } from "../github-state.ts";

/**
 * What the engine's merge and review read and write on GitHub through the owner's `gh`, beside what `github-state.ts` reads:
 * one pull request, the paths it changes, the merge methods the repository allows, and the merge itself.
 */

export type MergeMethod = "merge" | "squash" | "rebase";

export interface EngineGitHub {
  pull(owner: string, name: string, pr: number, signal?: AbortSignal): Promise<Read<PullRequest>>;
  files(owner: string, name: string, pr: number, signal?: AbortSignal): Promise<Read<string[]>>;
  methods(owner: string, name: string, signal?: AbortSignal): Promise<Read<Record<MergeMethod, boolean>>>;
  /** GitHub's `mergeable_state` of the pull request: `behind` where the base moved on and the branch must be brought up to date. */
  mergeState(owner: string, name: string, pr: number, signal?: AbortSignal): Promise<Read<string>>;
  /** The merge by REST, at `head` (`sha`); what it says is kept for a person, the result is read from the pull request. */
  merge(owner: string, name: string, pr: number, method: MergeMethod, head: string, message: { title: string; body: string }, signal?: AbortSignal): Promise<GhResult>;
}

const SMALL = { timeoutMs: 30_000, maxBytes: 1024 * 1024 };
const FILES = { timeoutMs: 60_000, maxBytes: 16 * 1024 * 1024 };
const MERGE = { timeoutMs: 120_000, maxBytes: 1024 * 1024 };

const failureOf = (result: GhResult): string | null => {
  if (result.failure !== null) return result.failure;
  if (result.code === 0) return null;
  const said = `${result.stderr}\n${result.stdout}`.trim().split("\n").find((line) => line.trim() !== "")?.trim() ?? "";
  return `gh exited ${result.code ?? "by a signal"}${said ? `: ${said.slice(0, 300)}` : ""}`;
};

const withSignal = <T extends object>(options: T, signal?: AbortSignal): T & { signal?: AbortSignal } =>
  signal === undefined ? options : { ...options, signal };

export class GhEngineGitHub implements EngineGitHub {
  readonly #exec: GhExec;
  readonly #reader: GhGitHub;

  constructor(exec: GhExec) {
    this.#exec = exec;
    this.#reader = new GhGitHub(exec);
  }

  async pull(owner: string, name: string, pr: number, signal?: AbortSignal): Promise<Read<PullRequest>> {
    const read = await this.#reader.readRepository(owner, name, [pr], signal);
    if (!read.ok) return read;
    const pull = read.value.pulls.get(pr);
    return pull ? { ok: true, value: pull } : { ok: false, reason: `PR ${pr} does not exist` };
  }

  async files(owner: string, name: string, pr: number, signal?: AbortSignal): Promise<Read<string[]>> {
    const result = await this.#exec(["api", "--paginate", `repos/${owner}/${name}/pulls/${pr}/files?per_page=100`, "--jq", ".[] | .filename, (.previous_filename // empty)"], withSignal(FILES, signal));
    const failure = failureOf(result);
    return failure === null ? { ok: true, value: result.stdout.split("\n").filter((line) => line !== "") } : { ok: false, reason: failure };
  }

  async methods(owner: string, name: string, signal?: AbortSignal): Promise<Read<Record<MergeMethod, boolean>>> {
    const result = await this.#exec(["api", `repos/${owner}/${name}`, "--jq", "{merge: .allow_merge_commit, squash: .allow_squash_merge, rebase: .allow_rebase_merge}"], withSignal(SMALL, signal));
    const failure = failureOf(result);
    if (failure !== null) return { ok: false, reason: failure };
    try {
      const value = JSON.parse(result.stdout) as Record<string, unknown>;
      // A field GitHub does not show (no admin rights) is not a refusal: only `false` is.
      return { ok: true, value: { merge: value["merge"] !== false, squash: value["squash"] !== false, rebase: value["rebase"] !== false } };
    } catch {
      return { ok: false, reason: "the repository's merge settings did not read as JSON" };
    }
  }

  async mergeState(owner: string, name: string, pr: number, signal?: AbortSignal): Promise<Read<string>> {
    const result = await this.#exec(["api", `repos/${owner}/${name}/pulls/${pr}`, "--jq", ".mergeable_state"], withSignal(SMALL, signal));
    const failure = failureOf(result);
    return failure === null ? { ok: true, value: result.stdout.trim() } : { ok: false, reason: failure };
  }

  merge(owner: string, name: string, pr: number, method: MergeMethod, head: string, message: { title: string; body: string }, signal?: AbortSignal): Promise<GhResult> {
    return this.#exec([
      "api", "-X", "PUT", `repos/${owner}/${name}/pulls/${pr}/merge`, "-f", `merge_method=${method}`, "-f", `sha=${head}`,
      // A rebase makes no commit of its own to carry a message.
      ...(method === "rebase" ? [] : ["-f", `commit_title=${message.title}`, "-f", `commit_message=${message.body}`]),
    ], withSignal(MERGE, signal));
  }
}

/** Whether GitHub refused for its rate limit, primary or secondary: an answer that says nothing of the pull request. */
export const rateLimited = (result: GhResult): boolean => /rate limit|HTTP 429/iu.test(`${result.stderr}\n${result.stdout}`);

/** The item's repository on GitHub and its checkout; null for one with no GitHub remote. */
export const repositoryOf = (db: Pick<Db, "get">, repositoryId: string | null): { owner: string; name: string; checkout: string } | null => {
  if (repositoryId === null) return null;
  const row = db.get<{ identity: string; checkout_path: string }>("SELECT identity, checkout_path FROM repositories WHERE repository_id = ?", [repositoryId]);
  const remote = row ? parseGitHubIdentity(row.identity) : null;
  return row && remote ? { owner: remote.owner, name: remote.repo, checkout: row.checkout_path } : null;
};

/**
 * Whether `path` matches `glob`: `**` is any run of directories, none included, `*` any characters but `/`, `?` one of them.
 */
export const matchesGlob = (path: string, glob: string): boolean => {
  let pattern = "";
  for (let at = 0; at < glob.length; at += 1) {
    const char = glob[at]!;
    if (char === "*" && glob[at + 1] === "*") {
      const slash = glob[at + 2] === "/";
      pattern += slash ? "(?:.*/)?" : ".*";
      at += slash ? 2 : 1;
    } else if (char === "*") pattern += "[^/]*";
    else if (char === "?") pattern += "[^/]";
    else pattern += char.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  }
  return new RegExp(`^${pattern}$`, "u").test(path);
};
