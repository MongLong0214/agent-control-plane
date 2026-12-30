import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * The PATH of what the engine starts for a project: a `run` node's command, a review's setup and reproductions, the reviewer's
 * CLIs, and `agentctl` itself. The daemon's own PATH stays as short as the launcher makes it (deploy/install-launchd.sh says
 * why); these programs live where the owner installs his tools, so their PATH is the daemon's own and after it those
 * directories: node's, the reviewer binaries' the launcher names (`ACP_CODEX_BINARY`, `ACP_CLAUDE_BINARY`), `~/.local/bin`
 * (agentctl, pnpm, codex, claude, buzz, commitlore, heavy) and Homebrew's. The daemon's own comes first, so what it already
 * finds, a test's stand-ins too, stays what is found.
 */
export const projectPath = (env: NodeJS.ProcessEnv = process.env): string => {
  const home = env["HOME"] || homedir();
  const binaries = ["ACP_CODEX_BINARY", "ACP_CLAUDE_BINARY"].flatMap((name) => (env[name] ? [dirname(env[name]!)] : []));
  const dirs = [
    ...(env["PATH"] ?? "").split(":"),
    dirname(process.execPath),
    ...binaries,
    join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  return [...new Set(dirs.filter((dir) => dir !== ""))].join(":");
};

/** The daemon's own credentials: a project's command has no use for them, and its output is shown to a CTO. */
const DAEMON_ONLY = ["ACP_OPERATOR_TOKEN", "ACP_OPERATOR_TOKEN_FILE", "ACP_MCP_TOKEN", "ACP_BUZZ_INGRESS_SECRET", "GH_TOKEN", "GITHUB_TOKEN"];

/** This process's environment with `projectPath` as its PATH, and without the daemon's own credentials. */
export const projectEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => {
  const given: NodeJS.ProcessEnv = { ...env, PATH: projectPath(env) };
  for (const name of DAEMON_ONLY) delete given[name];
  return given;
};
