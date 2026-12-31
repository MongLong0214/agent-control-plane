import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { installCommitGate } from "../../src/project/commit-gate.ts";
import { exec } from "../../src/project/tools.ts";
import { boundedSpawnSync } from "../helpers/bounded-sync-child.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const gate = fileURLToPath(new URL("../../scripts/commitlore-gate.sh", import.meta.url));
const SESSION = { ACP_PROJECT_ID: "p" };
const WHY = { ...SESSION, COMMITLORE_NO_RECORD: "nothing the diff does not show" };
const rows = (count: number, line = (at: number): string => `row(${at})`): string => Array.from({ length: count }, (_, at) => `${line(at)}\n`).join("");

const checkout = (withGate = true) => {
  const dir = tempDir("acp-gate-");
  const git = (args: string[], env: NodeJS.ProcessEnv = {}) => boundedSpawnSync("git", args, {
    cwd: dir, encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...env },
  });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "test@example.invalid"]);
  git(["config", "user.name", "test"]);
  mkdirSync(join(dir, ".git", "hooks"), { recursive: true });
  if (withGate) copyFileSync(gate, join(dir, ".git", "hooks", "commit-msg"));
  const write = (file: string, text: string): void => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
    git(["add", "-A"]);
  };
  const commit = (message: string, env: NodeJS.ProcessEnv = SESSION, more: string[] = []) => git(["commit", "-q", ...more, "-m", message], env);
  return { dir, git, write, commit };
};

describe("scripts/commitlore-gate.sh", () => {
  it("lets no commit of source pass without a record in a session ACP runs, whatever reason is given", () => {
    const { git, write, commit } = checkout();
    write("src/a.ts", rows(21));
    const refused = commit("rows", WHY);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("changes 21 lines of source and carries no record");
    for (const none of ["rows\n\nWarn:", "rows\n\nWarn:   ", "rows\n\nRecord-Id: r-123456789abc", "Warn: before a deletion", "rows\n\nIt prints\nWarn: low disk",
      "rows\n\nWarn: low disk\n\nis what it prints"]) expect(commit(none, WHY).status, none).toBe(1);
    expect(git(["rev-parse", "--verify", "-q", "HEAD"]).status).toBe(1);
    // The record stands where CommitLore wrote it, whatever paragraph follows.
    expect(commit("rows\n\nWarn: ids start at one\nRecord-Id: r-123456789abc\n\nCo-authored-by: A <a@example.invalid>").status).toBe(0);
    write("src/b.ts", rows(21));
    expect(commit("more\n\nWarn:\n  ids start at one").status).toBe(0);
  });

  it("counts source whatever .gitattributes says of showing it, and what is committed while a rebase stands still", () => {
    const { dir, git, write, commit } = checkout();
    write(".gitattributes", "src/** -diff\n");
    expect(commit("attributes", WHY).status).toBe(0);
    write("src/a.ts", rows(30));
    expect(commit("rows", WHY).status).toBe(1);
    git(["reset", "-q", "--hard"]);
    mkdirSync(join(dir, ".git", "rebase-merge"));
    write("src/a.ts", rows(30));
    expect(commit("rows", WHY).status).toBe(1);
  });

  it("takes a reason in place of a record for a small change, tests and documents, and nothing without either", () => {
    const { write, commit } = checkout();
    write("src/a.ts", rows(20) + "\n".repeat(30));
    expect(commit("small").status).toBe(1);
    expect(commit("small", { ...SESSION, COMMITLORE_NO_RECORD: " ".repeat(20) }).status).toBe(1);
    expect(commit("small", WHY).status).toBe(0);
    write("tests/예제.py", rows(200));
    write("docs/a.md", rows(200));
    write("src/a.test.ts", rows(200));
    expect(commit("tests and documents", WHY).status).toBe(0);
  });

  it("counts what a move adds, and a change of indentation", () => {
    const { git, write, commit } = checkout();
    write("docs/example.py", rows(100));
    write("app.py", `if enabled:\n    pass\n${rows(25)}`);
    expect(commit("base", {}).status).toBe(0);
    git(["mv", "docs/example.py", "main.py"]);
    write("main.py", rows(130));
    expect(commit("moved out of the documents", WHY).status).toBe(1);
    git(["reset", "-q", "--hard"]);
    write("app.py", `if enabled:\n    pass\n${rows(25, (at) => `    row(${at})`)}`);
    expect(commit("into the condition", WHY).status).toBe(1);
  });

  it("does not let a record be amended away", () => {
    const { git, write, commit } = checkout();
    expect(commit("base", {}, ["--allow-empty"]).status).toBe(0);
    write("src/a.ts", rows(30));
    expect(commit("rows\n\nWarn: ids start at one").status).toBe(0);
    expect(commit("number the rows", WHY, ["--amend"]).status).toBe(1);
    write("src/a.ts", rows(31));
    expect(commit("number the rows", WHY, ["--amend"]).status).toBe(1);
    git(["reset", "-q", "--hard"]);
    // Time passes: an empty commit is no amended one.
    expect(commit("again", { ...WHY, GIT_AUTHOR_DATE: "2027-01-01T00:00:00Z" }, ["--allow-empty"]).status).toBe(0);
    git(["reset", "-q", "--hard", "HEAD^"]);
    expect(git(["log", "-1", "--format=%B"]).stdout).toContain("Warn: ids start at one");
  });

  it("tells an amended commit from an empty one made in the same second, where ps may not be used too", () => {
    const { git, write, commit } = checkout();
    const bin = tempDir("acp-gate-bin-");
    writeFileSync(join(bin, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    for (const env of [WHY, { ...WHY, PATH: `${bin}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin` }]) {
      const at = { GIT_AUTHOR_DATE: "2027-01-01T00:00:00Z" };
      write("src/a.ts", rows(30));
      expect(commit("rows\n\nWarn: ids start at one", { ...env, ...at }, ["--allow-empty"]).status).toBe(0);
      expect(commit("release", { ...env, ...at }, ["--allow-empty"]).status).toBe(0);
      git(["reset", "-q", "--hard", "HEAD^"]);
      write("src/a.ts", rows(31));
      expect(commit("rows", env, ["--amend"]).status).toBe(1);
      git(["update-ref", "-d", "HEAD"]);
    }
  });

  it("asks nothing of a merge, or of a person's own commit", () => {
    const { git, write, commit } = checkout();
    write("src/a.ts", rows(200));
    expect(commit("by hand", {}).status).toBe(0);
    git(["checkout", "-q", "-b", "side"]);
    write("src/b.ts", rows(200));
    expect(commit("side\n\nWarn: kept").status).toBe(0);
    git(["checkout", "-q", "main"]);
    write("src/c.ts", rows(1));
    expect(commit("main", WHY).status).toBe(0);
    expect(git(["merge", "-q", "--no-ff", "-m", "merge side", "side"], SESSION).status).toBe(0);
  });
});

describe("a new project's checkout", () => {
  /** What CommitLore's `init` puts where git's hooks are: it keeps a commit-msg hook it finds and calls it first. */
  const INIT = `[ "$1" = init ] || exit 2
h=$(git rev-parse --git-path hooks)
[ ! -e "$h/commit-msg" ] || mv "$h/commit-msg" "$h/commit-msg.commitlore-chained"
printf '#!/bin/sh\\n' > "$h/prepare-commit-msg"
printf '#!/bin/sh\\n"\${0%%/*}/commit-msg.commitlore-chained" "$@" || exit $?\\n' > "$h/commit-msg"
chmod 755 "$h/prepare-commit-msg" "$h/commit-msg"; exit 1`;
  const commitlore = (body: string): string => {
    const file = join(tempDir("acp-gate-bin-"), "commitlore");
    writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };
  const install = (dir: string, program: string): string => {
    const said: string[] = [];
    installCommitGate(dir, program, { run: exec, say: (line) => void said.push(line) });
    return said.join("\n");
  };

  it("gets the gate and CommitLore's hooks before it, once, where git keeps this checkout's hooks", () => {
    for (const path of [null, ".git/custom-hooks"]) {
      const { dir, git, write, commit } = checkout(false);
      if (path !== null) { git(["config", "core.hooksPath", path]); }
      expect(install(dir, commitlore(INIT))).toBe("commitlore: set up; a commit of source needs a record");
      expect(install(dir, "/nowhere/commitlore")).toBe("commitlore: set up");
      write("src/a.ts", rows(21));
      expect(commit("rows", WHY).status).toBe(1);
      expect(commit("rows\n\nWarn: ids start at one").status).toBe(0);
    }
  });

  it("goes on when something fails, which is said, and is finished by the next run", () => {
    const { dir, write, commit } = checkout(false);
    expect(install(dir, "/nowhere/commitlore")).toContain("CommitLore's hooks, which write it in, are not there (/nowhere/commitlore was not found)");
    write("src/a.ts", rows(21));
    expect(commit("rows", WHY).status).toBe(1);
    expect(install(dir, commitlore(INIT))).toBe("commitlore: set up; a commit of source needs a record");
    const other = checkout(false);
    rmSync(join(other.dir, ".git", "hooks"), { recursive: true });
    writeFileSync(join(other.dir, ".git", "hooks"), "");
    expect(install(other.dir, commitlore(INIT))).toContain("commitlore: not set up (");
  });

  it("leaves a hook that is there, and hooks that others may share", () => {
    const { dir, git } = checkout(false);
    writeFileSync(join(dir, ".git/hooks/commit-msg"), "#!/bin/sh\n# theirs\n");
    expect(install(dir, commitlore(INIT))).toBe("commitlore: a commit-msg hook is there, left as it is");
    expect(readFileSync(join(dir, ".git/hooks/commit-msg"), "utf8")).toContain("# theirs");
    git(["config", "core.hooksPath", ".githooks"]);
    expect(install(dir, commitlore(INIT))).toContain("which others may share");
    expect(existsSync(join(dir, ".githooks"))).toBe(false);
  });
});
