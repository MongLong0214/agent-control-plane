import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { JobEnd } from "./jobs.ts";

/**
 * The two reviewer CLIs: which one reviews whose work, how each is started non-interactively in its own sandbox, and what
 * a finished run left behind (the answer, the session to ask again in, the tokens it used, or why it gave none).
 */

export type Provider = "codex" | "claude";

export interface ReviewerSettings {
  command: string;
  model: string;
  effort: string;
}

/** Another company's model than the writer's. This Mac overrides any cell with `ACP_REVIEW_<PROVIDER>_<COMMAND|MODEL|EFFORT>`. */
export const REVIEWERS: Readonly<Record<Provider, ReviewerSettings>> = Object.freeze({
  codex: { command: "codex", model: "gpt-6.3-astra", effort: "high" },
  claude: { command: "claude", model: "claude-opus-5-6", effort: "xhigh" },
});

/** How long one reviewer run (and the setup before it) may take; `ACP_REVIEW_CLI_MINUTES` overrides it. */
export const REVIEWER_MINUTES = 40;

export const reviewerSettings = (provider: Provider, env: NodeJS.ProcessEnv = process.env): ReviewerSettings => {
  const key = `ACP_REVIEW_${provider.toUpperCase()}_`;
  const pick = (name: keyof ReviewerSettings): string => env[`${key}${name.toUpperCase()}`]?.trim() || REVIEWERS[provider][name];
  return { command: pick("command"), model: pick("model"), effort: pick("effort") };
};

export const reviewerMinutes = (env: NodeJS.ProcessEnv = process.env): number => {
  const minutes = Number(env["ACP_REVIEW_CLI_MINUTES"]);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : REVIEWER_MINUTES;
};

/** The reviewer to try first, then the one to use when it has no quota or does not start. */
export const reviewersFor = (writer: "claude" | "codex" | "unknown"): [Provider, Provider] =>
  writer === "codex" ? ["claude", "codex"] : ["codex", "claude"];

/** The answer's shape, given to the CLI so that the model is held to it. */
export const REPLY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["findings"],
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "detail", "files", "command"],
        properties: {
          title: { type: "string" },
          detail: { type: "string" },
          files: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["path", "content"],
              properties: { path: { type: "string" }, content: { type: "string" } },
            },
          },
          command: { type: ["string", "null"] },
        },
      },
    },
  },
} as const;

/** Codex's own sandbox: the worktree is the one place its commands may write; not even the temporary directories. */
const CODEX_SANDBOX = [
  "-c", 'sandbox_mode="workspace-write"',
  "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
  "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
  "-c", 'approval_policy="never"',
];

/**
 * The engine's own run of a reproduction, in the same codex sandbox: writes only in the worktree and in /tmp, where ACP's
 * own tests make their private HOME; network on, since a daemon's unix socket needs it. ACP's state and the temporary
 * directory point into the worktree, so nothing reaches the live ACP.
 */
export const REPRO_SANDBOX = [
  "-c", 'sandbox_mode="workspace-write"',
  "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
  "-c", "sandbox_workspace_write.network_access=true",
];

/** Claude Code's own sandbox for its shell, edits only inside the working directory, nothing that would ask. */
const CLAUDE_SETTINGS = JSON.stringify({
  sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false },
  hooks: {},
  enabledPlugins: {},
});

export interface RunFiles {
  worktree: string;
  schema: string;
  /** Where codex writes its last message. */
  last: string;
}

/** The first run: a new session in the worktree; the prompt comes on standard input. */
export const firstArgs = (provider: Provider, settings: ReviewerSettings, files: RunFiles, session: string): string[] =>
  provider === "codex"
    ? [
      "exec", "--json", "--color", "never", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check",
      "-m", settings.model, "--effort", settings.effort, ...CODEX_SANDBOX, "-C", files.worktree,
      "--output-schema", files.schema, "-o", files.last, "-",
    ]
    : [...claudeArgs(settings, files), "--session-id", session];

/** Asking once more in the same session. */
export const againArgs = (provider: Provider, settings: ReviewerSettings, files: RunFiles, session: string): string[] =>
  provider === "codex"
    ? [
      "exec", "resume", "--json", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check",
      "-m", settings.model, "--effort", settings.effort, ...CODEX_SANDBOX,
      "--output-schema", files.schema, "-o", files.last, session, "-",
    ]
    : [...claudeArgs(settings, files), "--resume", session];

const claudeArgs = (settings: ReviewerSettings, files: RunFiles): string[] => [
  "-p", "--output-format", "json", "--model", settings.model, "--effort", settings.effort,
  "--permission-mode", "acceptEdits", "--permission-prompts", "none",
  "--settings", CLAUDE_SETTINGS, "--setting-sources", "project,local",
  "--mcp-config", JSON.stringify({ mcpServers: {} }), "--strict-mcp-config",
  "--json-schema", readFileSync(files.schema, "utf8"),
];

export interface Usage {
  input: number;
  cachedInput: number;
  output: number;
}

export type RunReading =
  | { kind: "answer"; text: string; session: string | null; usage: Usage }
  /** No quota, not signed in, or the CLI would not start: the other reviewer is used. */
  | { kind: "unstarted"; why: string }
  | { kind: "none"; why: string };

const QUOTA = /usage limit|rate[ _-]?limit|quota|\b429\b|too many requests|hit your limit|limit reached|credit balance|insufficient_quota/i;
const UNSTARTED = /not logged in|log ?in again|unauthori[sz]ed|\b401\b|\b403\b|authenticat|invalid api key|unknown model|model\b[^\n]{0,80}\b(not found|not supported|does not exist|unavailable)|unexpected argument|unknown option|unrecognized option/i;

const read = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

const lines = (text: string): Record<string, unknown>[] =>
  text.split("\n").flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line);
      return value !== null && typeof value === "object" ? [value as Record<string, unknown>] : [];
    } catch {
      return [];
    }
  });

const number = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

const short = (text: string): string => text.trim().split("\n").slice(-4).join(" ").slice(-600);

/** What a finished run of `provider` in `dir` came to. */
export const readRun = (provider: Provider, dir: string, end: JobEnd, minutes: number): RunReading => {
  if (end.error !== null && end.signal === null) return { kind: "unstarted", why: end.error };
  if (end.timedOut) return { kind: "none", why: `timed out after ${minutes} minutes` };
  const out = read(join(dir, "out"));
  const err = read(join(dir, "err"));
  let text = "";
  let session: string | null = null;
  let problem = "";
  let begun = false;
  const usage: Usage = { input: 0, cachedInput: 0, output: 0 };
  if (provider === "codex") {
    for (const event of lines(out)) {
      if (event["type"] === "thread.started" && typeof event["thread_id"] === "string") session = event["thread_id"];
      if (event["type"] === "turn.started") begun = true;
      if (event["type"] === "turn.completed") {
        const used = (event["usage"] ?? {}) as Record<string, unknown>;
        usage.input += number(used["input_tokens"]);
        usage.cachedInput += number(used["cached_input_tokens"]);
        usage.output += number(used["output_tokens"]);
      }
      if (event["type"] === "error" && typeof event["message"] === "string") problem += `${event["message"]}\n`;
      const failure = event["type"] === "turn.failed" ? (event["error"] as Record<string, unknown> | undefined) : undefined;
      if (typeof failure?.["message"] === "string") problem += `${failure["message"]}\n`;
      const item = event["type"] === "item.completed" ? (event["item"] as Record<string, unknown> | undefined) : undefined;
      if (item?.["type"] === "agent_message" && typeof item["text"] === "string") text = item["text"];
    }
    const last = read(join(dir, "last.txt"));
    if (last.trim().length > 0) text = last;
  } else {
    const envelope = lines(out).find((event) => event["type"] === "result") ?? null;
    if (envelope) {
      session = typeof envelope["session_id"] === "string" ? envelope["session_id"] : null;
      begun = number(envelope["num_turns"]) > 0;
      const used = (envelope["usage"] ?? {}) as Record<string, unknown>;
      usage.input = number(used["input_tokens"]) + number(used["cache_creation_input_tokens"]);
      usage.cachedInput = number(used["cache_read_input_tokens"]);
      usage.output = number(used["output_tokens"]);
      if (envelope["is_error"] === true) problem += `${typeof envelope["result"] === "string" ? envelope["result"] : envelope["subtype"]}\n`;
      else if (envelope["structured_output"] !== undefined && envelope["structured_output"] !== null) text = JSON.stringify(envelope["structured_output"]);
      else if (typeof envelope["result"] === "string") text = envelope["result"];
    }
  }
  if (end.code === 0 && problem.length === 0 && text.trim().length > 0) return { kind: "answer", text, session, usage };
  problem += err;
  if (QUOTA.test(problem) || UNSTARTED.test(problem) || (!begun && end.signal === null && end.code !== 0)) {
    return { kind: "unstarted", why: short(problem) || `exit ${end.code}` };
  }
  if (end.signal !== null) return { kind: "none", why: `was killed (${end.signal})` };
  if (end.code !== 0) return { kind: "none", why: `crashed (exit ${end.code})${problem.trim() ? `: ${short(problem)}` : ""}` };
  // Ended well and said nothing readable: that is asked once more.
  return { kind: "answer", text, session, usage };
};
