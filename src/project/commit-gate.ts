import { chmodSync, copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { type Exec, why } from "./tools.ts";

const GATE = fileURLToPath(new URL("../../scripts/commitlore-gate.sh", import.meta.url));

/**
 * CommitLore's hooks, and behind them the gate that lets no session of ACP commit without a record or a reason
 * (scripts/commitlore-gate.sh), in the checkout of a new project. Only where no commit-msg hook stands: a clone brings none, and
 * hooks somebody put there are theirs. Only `.git` is written. Without it the project goes on all the same, and that is said.
 */
export const installCommitGate = (checkout: string, commitlore: string, io: { run: Exec; say: (line: string) => void }): void => {
  const hooks = join(checkout, ".git", "hooks");
  if (existsSync(join(hooks, "commit-msg"))) return io.say("commitlore: a commit-msg hook is there, left as it is");
  const made = io.run(commitlore, ["init", "--mcp-scope", "none", "--no-agent-hooks", "--no-unattended"], { cwd: checkout, timeoutMs: 120_000 });
  // `init` exits 1 when its last check found something to say; whether the hooks stand is what counts.
  if (!existsSync(join(hooks, "commit-msg")) || !existsSync(join(hooks, "prepare-commit-msg"))) {
    return io.say(`commitlore: not set up (${why(commitlore, made)}); commits here are not asked for a record until \`commitlore init\` has run`);
  }
  const gate = join(hooks, "commit-msg.commitlore-chained");
  copyFileSync(GATE, gate);
  chmodSync(gate, 0o755);
  io.say("commitlore: set up; a commit of source needs a record");
};
