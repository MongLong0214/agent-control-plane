import { spawnSync } from "node:child_process";
import { dirname, isAbsolute, join } from "node:path";

import { CLAUDE_TOOLS, claudeSettings, codexProfile, modelEnv, prepareSurroundings } from "./model.ts";
import { isolation } from "./review.ts";

/**
 * The stand-in the engine's reviewer starts in place of `codex` or `claude` during an exam (`review.ts`): the same
 * arguments with the reviewer's own sandbox replaced by the exam's, which also keeps it from reading other checkouts.
 * It writes in its worktree, the working folder, and reads the copy the worktree was made from.
 *
 *   node review-cli.(ts|js) <codex|claude> <real command> <arguments...>
 */

const [provider, real, ...args] = process.argv.slice(2);
const cwd = process.cwd();
const common = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd, encoding: "utf8" }).stdout.trim();
const copyRoot = common === "" ? null : dirname(dirname(isAbsolute(common) ? common : join(cwd, common)));
const reads = copyRoot === null ? [] : [copyRoot];

const rewritten: string[] = [];
if (provider === "codex") {
  for (let at = 0; at < args.length; at += 1) {
    const value = args[at + 1] ?? "";
    if (args[at] === "-c" && /^(sandbox_mode|sandbox_workspace_write)/.test(value)) {
      at += 1;
      continue;
    }
    rewritten.push(args[at]!);
  }
  // `codex sandbox` runs the engine's reproductions: in the exam's profile too, so that they read nothing of this Mac's
  // home and its live ACP state, with the network the engine gives them (a daemon's unix socket needs it).
  const network = rewritten[0] === "sandbox" ? ["-c", "permissions.box.network.enabled=true"] : [];
  rewritten.splice(rewritten[1] === "resume" ? 2 : 1, 0, ...codexProfile(cwd, reads), ...network);
} else {
  // Restricted, as an exam's own model: no messaging socket, no settings files; the tools named, the rest left out.
  rewritten.push("--restricted", "--tools", CLAUDE_TOOLS.join(","));
  for (let at = 0; at < args.length; at += 1) {
    if (args[at] === "--setting-sources") {
      at += 1;
      continue;
    }
    rewritten.push(args[at]!);
    if (args[at] === "--settings") {
      rewritten.push(claudeSettings(cwd, reads));
      at += 1;
    }
  }
}

prepareSurroundings(join(cwd, ".acp-tmp"));
// ACP's state and TMPDIR inside the worktree, built here from it whoever starts the call: the engine at the change, the
// exam at the fix (review.ts). Without them an agentctl in a reproduction would look for the live state.
const env = { ...modelEnv(join(cwd, ".acp-tmp")), ...isolation(cwd) };
const result = spawnSync(real!, rewritten, { stdio: "inherit", env, cwd });
process.exit(result.status ?? 1);
