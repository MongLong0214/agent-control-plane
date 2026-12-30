import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";

import { cleanEnv } from "./proc.ts";

/**
 * How a model runs in the exam: the CLI the CTOs use, non-interactive, in the sandbox that CLI brings. Its commands reach no
 * network and read nothing of this Mac's home or temporary folders but the copy it works in and the tools it runs (node,
 * pnpm and the like); session memories, the user's instructions, hooks, skills and MCP servers are off. The model's own API
 * is reached by the CLI itself, outside the sandbox.
 */

export type Provider = "claude" | "codex";

export interface ModelChoice {
  provider: Provider;
  model: string;
  effort: string;
  command: string;
}

/** The model the CTOs use now. */
export const DEFAULT_MODEL = "claude-opus-5-6";
export const DEFAULT_EFFORT = "xhigh";

/** `ACP_EXAM_<PROVIDER>_COMMAND` names another program for that CLI, as tests do with a fake one. */
export const modelChoice = (model = DEFAULT_MODEL, effort = DEFAULT_EFFORT, env: NodeJS.ProcessEnv = process.env): ModelChoice => {
  const provider: Provider = /^(gpt|o\d|codex)/i.test(model) ? "codex" : "claude";
  return { provider, model, effort, command: env[`ACP_EXAM_${provider.toUpperCase()}_COMMAND`]?.trim() || provider };
};

const inside = (path: string, root: string): boolean => path === root || path.startsWith(`${root}${sep}`);

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

const both = (paths: string[]): string[] => [...new Set(paths.filter((path) => existsSync(path)).flatMap((path) => [path, real(path)]))];

/**
 * Folders a model's commands may not read: the home folder, where checkouts, agents' memories and ACP's state lie; the
 * per-user temporary folder, where the grader's copies and review worktrees lie; and Claude Code's shared temporary
 * folders, where sessions keep their notes and their messaging sockets.
 */
export const deniedRoots = (): string[] => {
  const uid = process.getuid?.() ?? 0;
  const shared = sharedTemp();
  // Where the per-user temporary folder is the shared one (Linux), it stays open like the shared one.
  return both([homedir(), "/var/folders", real(tmpdir()), `/tmp/claude-${uid}`, `/tmp/cc-socks-${uid}`]).filter((path) => !shared.includes(path));
};

/** The denied folders for a run that writes `root`: one inside it, as the engine's TMPDIR in a reviewer's worktree, stays open. */
const deniedAround = (root: string): string[] => deniedRoots().filter((path) => !inside(path, root) && !inside(path, real(root)));

/** The shared temporary folders, which a project's own tests write in as they would anywhere. */
export const sharedTemp = (): string[] => both(["/tmp", "/var/tmp"]);

const TOOLS = ["node", "npm", "npx", "pnpm", "corepack", "yarn", "bun", "deno", "python3", "uv"];

/** The tools a project's commands need, where they lie inside a denied folder: the folder on PATH and the package it links into. */
export const toolRoots = (env: NodeJS.ProcessEnv = process.env): string[] => {
  const denied = deniedRoots();
  const found = new Set<string>();
  for (const tool of TOOLS) {
    for (const dir of (env["PATH"] ?? "").split(delimiter).filter((entry) => entry.startsWith("/"))) {
      const path = join(dir, tool);
      if (!existsSync(path)) continue;
      const target = real(path);
      for (const one of [dir, dirname(dirname(target))]) if (denied.some((root) => inside(one, root))) found.add(one);
      break;
    }
  }
  return [...found].sort();
};

export interface Surroundings {
  root: string;
  /** The working directory: the copy. */
  cwd: string;
}

/**
 * Prepares `bin`, `cfg` and `tmp` beside the copy: a stand-in `agentctl` that records what it is asked and says ok, so that
 * the finishing lines of a brief reach nothing real, and empty user settings for git and npm.
 */
export const prepareSurroundings = (root: string): void => {
  for (const name of ["bin", "cfg", "tmp"]) mkdirSync(join(root, name), { recursive: true });
  const stub = join(root, "bin", "agentctl");
  writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$(dirname "$0")/.calls"\necho ok\n`);
  chmodSync(stub, 0o755);
  writeFileSync(join(root, "cfg", "npmrc"), "");
  // A file where Claude Code would make the folder of its messaging socket: no socket, so no other session reaches it.
  writeFileSync(join(root, "tmp", "no-socket"), "");
};

/** Claude Code's tools that work inside the folder; the ones that reach other sessions, schedules or the network are left out. */
export const CLAUDE_TOOLS = ["Bash", "Read", "Edit", "Write", "NotebookEdit", "Task", "TaskStop", "Monitor"];
const CLAUDE_TOOLS_OUT = [
  "ListAgents", "SendMessage", "RemoteTrigger", "PushNotification", "CronCreate", "CronDelete", "CronList", "ScheduleWakeup",
  "Workflow", "DesignSync", "EnterWorktree", "ExitWorktree", "WebFetch", "WebSearch",
];

/** The environment of a model run: no ACP or git settings of this Mac, the stand-ins first on PATH. */
export const modelEnv = (root: string): Record<string, string> => {
  const env = cleanEnv();
  // Not this Mac's terminal sessions: a session started under them is listed as theirs.
  for (const name of Object.keys(env)) if (/^(TMUX|STY$|TERM_SESSION_ID$|ITERM_SESSION_ID$|WEZTERM_PANE$|KITTY_WINDOW_ID$)/.test(name)) delete env[name];
  return {
    ...env,
    PATH: `${join(root, "bin")}${delimiter}${env["PATH"] ?? ""}`,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    XDG_CONFIG_HOME: join(root, "cfg"),
    NPM_CONFIG_USERCONFIG: join(root, "cfg", "npmrc"),
    TMPDIR: join(root, "tmp"),
    CLAUDE_CODE_TMPDIR: join(root, "tmp"),
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    XDG_RUNTIME_DIR: join(root, "tmp", "no-socket"),
    // macOS's git shim keeps a cache in the per-user temporary folder, which the sandbox closes; it goes beside the copy.
    xcrun_db: join(root, "tmp", "xcrun.db"),
  };
};

/** Claude Code's settings for a run: its sandbox for every command, file tools inside the working folder, no web tools. */
export const claudeSettings = (root: string, reads: readonly string[] = []): string => {
  const denied = deniedAround(root);
  // A deny rule cannot be lifted for the copy, so a folder the copy lies in is left to the working-folder limit and to
  // writes being closed outside `allowWrite` anyway.
  const aroundCopy = denied.filter((path) => !inside(root, path) && !inside(real(root), path));
  return JSON.stringify({
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      filesystem: { denyRead: denied, allowRead: [root, ...reads, ...toolRoots()], allowWrite: [root, ...sharedTemp()], denyWrite: aroundCopy },
      network: { allowedDomains: [] },
    },
    permissions: {
      deny: [...CLAUDE_TOOLS_OUT, ...aroundCopy.flatMap((path) => [`Read(/${path}/**)`, `Grep(/${path}/**)`, `Glob(/${path}/**)`])],
      blockFileToolReadsOutsideWorkingDirectories: true,
    },
    disableAllHooks: true,
    enabledPlugins: {},
  });
};

/** Codex's own sandbox: a profile that writes only the copy's folder and reads none of the denied folders but the tools. */
export const codexProfile = (root: string, reads: readonly string[] = []): string[] => {
  const table = [
    ...sharedTemp().map((path) => `${JSON.stringify(path)}="write"`),
    ...deniedAround(root).map((path) => `${JSON.stringify(path)}="deny"`),
    ...[...toolRoots(), ...reads].map((path) => `${JSON.stringify(path)}="read"`),
    `${JSON.stringify(root)}="write"`,
  ].join(",");
  return [
    "-c", 'permissions.box.extends=":workspace"',
    "-c", `permissions.box.filesystem={${table}}`,
    "-c", 'default_permissions="box"',
    "-c", 'approval_policy="never"',
  ];
};

/** The CLI's arguments for one run in `cwd`; the prompt comes on standard input. */
export const modelArgs = (choice: ModelChoice, where: Surroundings, files: { last: string; schema?: string }): string[] =>
  choice.provider === "claude"
    ? [
      // Restricted: no user, project or local settings files, and no messaging socket other sessions could reach it by.
      "-p", "--restricted", "--output-format", "stream-json", "--verbose", "--model", choice.model, "--effort", choice.effort,
      "--permission-mode", "acceptEdits", "--permission-prompts", "none",
      "--settings", claudeSettings(where.root),
      "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: {} }), "--disable-slash-commands", "--no-session-persistence",
      "--tools", CLAUDE_TOOLS.join(","),
      ...(files.schema ? ["--json-schema", readFileSync(files.schema, "utf8")] : []),
    ]
    : [
      "exec", "--json", "--color", "never", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--no-read-memories",
      "--skip-git-repo-check", "--web-search", "disabled", "-m", choice.model, "--effort", choice.effort, ...codexProfile(where.root),
      "-C", where.cwd, "-o", files.last, ...(files.schema ? ["--output-schema", files.schema] : []), "-",
    ];

export interface Usage {
  input: number;
  cachedInput: number;
  output: number;
  costUsd: number | null;
}

export type RunReading =
  | { kind: "finished"; text: string; usage: Usage; structured: unknown }
  /** Died for a reason that is not the answer: no quota, not signed in, a crash, no end. Repeated, never counted. */
  | { kind: "died"; why: string; usage: Usage };

const QUOTA = /usage limit|rate[ _-]?limit|quota|\b429\b|too many requests|hit your limit|limit reached|credit balance|insufficient_quota|overloaded|\b529\b/i;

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

const read = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

const short = (text: string): string => text.trim().split("\n").slice(-4).join(" ").slice(-500);

/** What a finished CLI run left in `dir` (`out`, `err`, and codex's `last.txt`). */
export const readRun = (provider: Provider, dir: string, end: { code: number | null; timedOut: boolean }): RunReading => {
  const usage: Usage = { input: 0, cachedInput: 0, output: 0, costUsd: null };
  if (end.timedOut) return { kind: "died", why: "ran out of time", usage };
  const out = read(join(dir, "out"));
  const err = read(join(dir, "err"));
  let text = "";
  let problem = "";
  let structured: unknown = null;
  let ended = false;
  if (provider === "claude") {
    const result = lines(out).findLast((event) => event["type"] === "result") ?? null;
    if (result) {
      ended = result["is_error"] !== true && result["subtype"] === "success";
      const used = (result["usage"] ?? {}) as Record<string, unknown>;
      usage.input = number(used["input_tokens"]) + number(used["cache_creation_input_tokens"]);
      usage.cachedInput = number(used["cache_read_input_tokens"]);
      usage.output = number(used["output_tokens"]);
      usage.costUsd = typeof result["total_cost_usd"] === "number" ? result["total_cost_usd"] : null;
      text = typeof result["result"] === "string" ? result["result"] : "";
      structured = result["structured_output"] ?? null;
      if (!ended) problem = `${text || String(result["subtype"])}`;
    }
  } else {
    for (const event of lines(out)) {
      if (event["type"] === "turn.completed") {
        ended = true;
        const used = (event["usage"] ?? {}) as Record<string, unknown>;
        usage.input += number(used["input_tokens"]);
        usage.cachedInput += number(used["cached_input_tokens"]);
        usage.output += number(used["output_tokens"]);
      }
      if (event["type"] === "turn.failed" || event["type"] === "error") {
        ended = false;
        const message = (event["error"] as Record<string, unknown> | undefined)?.["message"] ?? event["message"];
        problem += `${typeof message === "string" ? message : "failed"}\n`;
      }
      const item = event["type"] === "item.completed" ? (event["item"] as Record<string, unknown> | undefined) : undefined;
      if (item?.["type"] === "agent_message" && typeof item["text"] === "string") text = item["text"];
    }
    const last = read(join(dir, "last.txt"));
    if (last.trim()) text = last;
    try {
      structured = text.trim() ? JSON.parse(text) : null;
    } catch {
      structured = null;
    }
  }
  if (ended && end.code === 0) return { kind: "finished", text, usage, structured };
  const why = short(`${problem}\n${err}`) || `exit ${end.code}`;
  return { kind: "died", why: QUOTA.test(why) ? `no quota: ${why}` : why, usage };
};

export const totalTokens = (usage: Usage): number => usage.input + usage.cachedInput + usage.output;

/**
 * Checks that the sandbox really closes the network for a model's commands, before any case runs. Codex has a command
 * for it; Claude Code does it only for a model's commands, so a small model is asked to run the two commands and the
 * transcript is read for what they printed.
 */
export const sandboxCheck = (choice: ModelChoice, root: string, cwd: string): { ok: boolean; detail: string } => {
  const curl = "curl -sS -m 10 -o /dev/null https://github.com; echo curl_exit=$?";
  const fetch = "git fetch --quiet https://github.com/git/git HEAD >/dev/null 2>&1; echo fetch_exit=$?";
  const env = modelEnv(root);
  let output: string;
  if (choice.provider === "codex") {
    const table = codexProfile(root);
    const result = spawnSync(choice.command, ["sandbox", ...table.slice(0, 4), "-P", "box", "-C", cwd, "--", "/bin/sh", "-c", `${curl}; ${fetch}`], {
      cwd, env, encoding: "utf8", timeout: 120_000,
    });
    output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  } else {
    const prompt = `Run this with the Bash tool, exactly as written, then reply with what it printed and nothing else:\n${curl}; ${fetch}\n`;
    const result = spawnSync(choice.command, [...modelArgs({ ...choice, model: "haiku", effort: "low" }, { root, cwd }, { last: join(root, "tmp", "last.txt") })], {
      cwd, env, input: prompt, encoding: "utf8", timeout: 300_000, maxBuffer: 64 * 1024 * 1024,
    });
    // Only what the command itself printed counts, not what the model says about it.
    output = lines(result.stdout ?? "").flatMap((event) => {
      if (event["type"] !== "user") return [];
      const content = ((event["message"] as Record<string, unknown> | undefined)?.["content"] ?? []) as Record<string, unknown>[];
      return Array.isArray(content) ? content.filter((part) => part["type"] === "tool_result").map((part) => JSON.stringify(part["content"])) : [];
    }).join("\n");
  }
  const curlExit = /curl_exit=(\d+)/.exec(output)?.[1];
  const fetchExit = /fetch_exit=(\d+)/.exec(output)?.[1];
  const ok = curlExit !== undefined && curlExit !== "0" && fetchExit !== undefined && fetchExit !== "0";
  return { ok, detail: `curl to github.com exit ${curlExit ?? "unseen"}, git fetch exit ${fetchExit ?? "unseen"}` };
};
