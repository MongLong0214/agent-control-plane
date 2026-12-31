import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { type Exec, why } from "./tools.ts";

const GATE = fileURLToPath(new URL("../../scripts/commitlore-gate.sh", import.meta.url));

/**
 * The gate that lets no session of ACP commit without a record or a reason (scripts/commitlore-gate.sh), and CommitLore's hooks
 * before it, in the checkout of a new project. The gate goes in first, as the commit-msg hook; CommitLore's `init` keeps a hook
 * it finds and calls it. A run stopped in between leaves the gate, and the next one goes on from there. Only where git's hooks
 * of this checkout are its own and no commit-msg hook of somebody else stands. Without it the project goes on, and that is said.
 */
export const installCommitGate = (checkout: string, commitlore: string, io: { run: Exec; say: (line: string) => void }): void => {
  const asked = io.run("git", ["-C", checkout, "rev-parse", "--path-format=absolute", "--git-common-dir", "--git-path", "hooks"]);
  const [common, hooks] = asked.stdout.trim().split("\n");
  if (asked.status !== 0 || !common || !hooks) return io.say(`commitlore: not set up (${why("git", asked)})`);
  if (!hooks.startsWith(common + sep)) return io.say(`commitlore: not set up: git's hooks of this checkout are at ${hooks}, which others may share`);
  const gate = readFileSync(GATE, "utf8");
  const is = (name: string): boolean => existsSync(join(hooks, name)) && readFileSync(join(hooks, name), "utf8") === gate;
  if (is("commit-msg.commitlore-chained")) return io.say("commitlore: set up");
  if (existsSync(join(hooks, "commit-msg")) && !is("commit-msg")) return io.say("commitlore: a commit-msg hook is there, left as it is");
  try {
    mkdirSync(hooks, { recursive: true });
    copyFileSync(GATE, join(hooks, "commit-msg"));
    chmodSync(join(hooks, "commit-msg"), 0o755);
  } catch (error) {
    return io.say(`commitlore: not set up (${error instanceof Error ? error.message : String(error)})`);
  }
  // `init` exits 1 when its last check found something to say; whether its hooks stand is what counts.
  const made = io.run(commitlore, ["init", "--mcp-scope", "none", "--no-agent-hooks", "--no-unattended"], { cwd: checkout, timeoutMs: 120_000 });
  io.say(is("commit-msg.commitlore-chained") ? "commitlore: set up; a commit of source needs a record"
    : `commitlore: a commit of source needs a record, but CommitLore's hooks, which write it in, are not there (${why(commitlore, made)}): run \`commitlore init\` in ${checkout}`);
};
