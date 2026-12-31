import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { boundedSpawnSync } from "../helpers/bounded-sync-child.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const gate = fileURLToPath(new URL("../../scripts/commitlore-gate.sh", import.meta.url));
/** What CommitLore's `init` puts into .git, as far as the gate meets it: its commit-msg hook calls the chained one first. */
const COMMITLORE = `#!/bin/sh
[ "$1" = init ] || exit 1
hooks=$(git rev-parse --git-path hooks); mkdir -p "$hooks"
if [ -f "$hooks/commit-msg" ]; then mv "$hooks/commit-msg" "$hooks/commit-msg.commitlore-chained"; fi
printf '#!/bin/sh\\n# commitlore\\n' > "$hooks/prepare-commit-msg"
printf '#!/bin/sh\\nif [ -x "\${0%%/*}/commit-msg.commitlore-chained" ]; then "\${0%%/*}/commit-msg.commitlore-chained" "$@" || exit $?; fi\\n' > "$hooks/commit-msg"
chmod 755 "$hooks/prepare-commit-msg" "$hooks/commit-msg"
`;

const checkout = (foreign?: string) => {
  const dir = tempDir("acp-gate-");
  const bin = join(dir, "bin");
  const repo = join(dir, "repo");
  mkdirSync(bin);
  mkdirSync(repo);
  writeFileSync(join(bin, "commitlore"), COMMITLORE, { mode: 0o755 });
  const run = (command: string, args: string[], env: NodeJS.ProcessEnv = {}) => boundedSpawnSync(command, args, {
    cwd: repo, encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...env },
  });
  run("git", ["init", "-q", "-b", "main"]);
  run("git", ["config", "user.email", "test@example.invalid"]);
  run("git", ["config", "user.name", "test"]);
  if (foreign !== undefined) {
    writeFileSync(join(repo, ".git/hooks/commit-msg"), foreign);
    chmodSync(join(repo, ".git/hooks/commit-msg"), 0o755);
  }
  const install = () => run("/bin/sh", [gate, "install", "."]);
  expect(install().status).toBe(0);
  const commit = (file: string, lines: number, message: string, env: NodeJS.ProcessEnv = { ACP_PROJECT_ID: "p" }) => {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), Array.from({ length: lines }, (_, i) => `${message.split("\n")[0]} ${i}\n`).join(""));
    run("git", ["add", "-A"]);
    return run("git", ["commit", "-q", "-m", message], env);
  };
  return { repo, run, install, commit };
};

describe("scripts/commitlore-gate.sh", () => {
  it("lets no commit of source pass without a record in a session ACP runs, whatever reason is given", () => {
    const { commit, run } = checkout();
    const refused = commit("src/a.ts", 21, "change a", { ACP_PROJECT_ID: "p", COMMITLORE_NO_RECORD: "nothing the diff does not show" });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("changes 21 lines of source and carries no record");
    expect(run("git", ["rev-parse", "--verify", "-q", "HEAD"]).status).toBe(1);
    expect(commit("src/a.ts", 21, "change a\n\nRuled-out: a flag | two ways to say one thing").status).toBe(0);
  });

  it("takes a reason in place of a record for a small change, tests and documents, and nothing without either", () => {
    const { commit } = checkout();
    const why = { ACP_PROJECT_ID: "p", COMMITLORE_NO_RECORD: "nothing the diff does not show" };
    const silent = commit("src/a.ts", 20, "small");
    expect(silent.status).toBe(1);
    expect(silent.stderr).toContain("COMMITLORE_NO_RECORD=");
    expect(commit("src/a.ts", 20, "small", why).status).toBe(0);
    expect(commit("tests/a.test.ts", 200, "tests", why).status).toBe(0);
    expect(commit("docs/a.md", 200, "documents", why).status).toBe(0);
  });

  it("asks nothing of a merge, or of a person's own commit", () => {
    const { commit, run } = checkout();
    expect(commit("src/a.ts", 200, "first", {}).status).toBe(0);
    expect(commit("src/b.ts", 200, "by hand", {}).status).toBe(0);
    run("git", ["checkout", "-q", "-b", "side", "HEAD~1"]);
    expect(commit("src/c.ts", 200, "side\n\nWarn: kept").status).toBe(0);
    run("git", ["checkout", "-q", "main"]);
    expect(run("git", ["merge", "-q", "--no-ff", "-m", "merge side", "side"], { ACP_PROJECT_ID: "p" }).status).toBe(0);
  });

  it("keeps the hook that was there, and is put in place again without doubling anything", () => {
    const { commit, install, repo } = checkout('#!/bin/sh\necho x >> "$(git rev-parse --git-dir)/called"\n');
    expect(install().status).toBe(0);
    expect(commit("src/a.ts", 1, "small\n\nWarn: kept").status).toBe(0);
    expect(readFileSync(join(repo, ".git/called"), "utf8")).toBe("x\n");
    expect(existsSync(join(repo, ".git/hooks/commit-msg.acp-chained"))).toBe(true);
  });
});
