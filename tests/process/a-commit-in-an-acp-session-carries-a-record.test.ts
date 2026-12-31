import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
    for (const empty of ["Warn:", "Warn:   ", "Record-Id: r-123456789abc"]) expect(commit(`rows\n\n${empty}`, WHY).status, empty).toBe(1);
    expect(git(["rev-parse", "--verify", "-q", "HEAD"]).status).toBe(1);
    // The record stands where CommitLore wrote it, whatever paragraph follows.
    expect(commit("rows\n\nWarn: ids start at one\nRecord-Id: r-123456789abc\n\nCo-authored-by: A <a@example.invalid>").status).toBe(0);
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
    expect(git(["log", "-1", "--format=%B"]).stdout).toContain("Warn: ids start at one");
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
  /** What CommitLore's `init` puts into .git, as far as the gate meets it: its commit-msg hook calls the chained one first. */
  const fake = (dir: string, body: string): string => {
    const file = join(dir, "commitlore");
    writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };
  const INIT = `[ "$1" = init ] || exit 2
printf '#!/bin/sh\\n' > .git/hooks/prepare-commit-msg
printf '#!/bin/sh\\n"\${0%%/*}/commit-msg.commitlore-chained" "$@" || exit $?\\n' > .git/hooks/commit-msg
chmod 755 .git/hooks/prepare-commit-msg .git/hooks/commit-msg; exit 1`;

  it("gets CommitLore's hooks and the gate behind them, once", () => {
    const { dir, write, commit } = checkout(false);
    const said: string[] = [];
    const io = { run: exec, say: (line: string) => void said.push(line) };
    installCommitGate(dir, fake(tempDir("acp-gate-bin-"), INIT), io);
    installCommitGate(dir, "/nowhere/commitlore", io);
    expect(said).toEqual(["commitlore: set up; a commit of source needs a record", "commitlore: a commit-msg hook is there, left as it is"]);
    write("src/a.ts", rows(21));
    expect(commit("rows", WHY).status).toBe(1);
    expect(commit("rows\n\nWarn: ids start at one").status).toBe(0);
  });

  it("goes on without them when CommitLore cannot set them up, which is said, and keeps a hook that is there", () => {
    const { dir } = checkout(false);
    const said: string[] = [];
    const io = { run: exec, say: (line: string) => void said.push(line) };
    installCommitGate(dir, "/nowhere/commitlore", io);
    expect(said[0]).toContain("commitlore: not set up (/nowhere/commitlore was not found)");
    expect(existsSync(join(dir, ".git/hooks/commit-msg.commitlore-chained"))).toBe(false);
    writeFileSync(join(dir, ".git/hooks/commit-msg"), "#!/bin/sh\n# theirs\n");
    installCommitGate(dir, fake(tempDir("acp-gate-bin-"), INIT), io);
    expect(readFileSync(join(dir, ".git/hooks/commit-msg"), "utf8")).toContain("# theirs");
  });
});
