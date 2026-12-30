import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../scripts/merge-pr.mjs", import.meta.url));
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const MERGE = "c".repeat(40);

// A fake `gh` answering `pr view` from a state file and turning `pr merge` into MERGED when the head
// matches, as GitHub's --match-head-commit does; fake `git` and `commitlore` only record their calls.
const FAKE_GH = `#!/usr/bin/env node
const fs = require("node:fs");
const dir = process.env.FAKE_DIR;
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(dir + "/state.json", "utf8"));
const stdin = args.includes("-") ? fs.readFileSync(0, "utf8") : "";
fs.appendFileSync(dir + "/calls.log", JSON.stringify({ argv: ["gh", ...args], stdin }) + "\\n");
if (args[0] === "pr" && args[1] === "view") process.stdout.write(JSON.stringify(state.pr));
else if (args[0] === "pr" && args[1] === "merge") {
  if (args[args.indexOf("--match-head-commit") + 1] !== state.pr.headRefOid) {
    process.stderr.write("Head branch was modified. Review and try the merge again.");
    process.exit(1);
  }
  if (!state.mergeIgnored) Object.assign(state.pr, { state: "MERGED", mergeCommit: { oid: "${MERGE}" } });
  fs.writeFileSync(dir + "/state.json", JSON.stringify(state));
} else process.exit(3);
`;
const recorder = (name: string) => `#!/bin/sh
printf '%s\\n' "{\\"argv\\":[\\"${name}\\",\\"$1\\"]}" >> "$FAKE_DIR/calls.log"
if [ "$FAKE_FAIL" = "${name}" ]; then echo "${name} refused: rejected ref" >&2; exit 1; fi
`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const merge = (args: string[], options: { mergeIgnored?: boolean; fail?: string } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "acp-merge-pr-"));
  dirs.push(dir);
  for (const [name, body] of [["gh", FAKE_GH], ["git", recorder("git")], ["commitlore", recorder("commitlore")]] as const) {
    writeFileSync(join(dir, name), body);
    chmodSync(join(dir, name), 0o755);
  }
  const pr = { state: "OPEN", headRefOid: HEAD, baseRefName: "main", title: "A change" };
  writeFileSync(join(dir, "state.json"), JSON.stringify({ pr, mergeIgnored: options.mergeIgnored === true }));
  writeFileSync(join(dir, "calls.log"), "");
  writeFileSync(join(dir, "body.md"), "Why it changed.\n");
  const child = spawnSync(process.execPath, [SCRIPT, "7", "--subject", "A change (#7)", "--body-file", join(dir, "body.md"), ...args], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, PATH: `${dir}${delimiter}${process.env["PATH"] ?? ""}`, FAKE_DIR: dir, FAKE_FAIL: options.fail ?? "" },
  });
  const calls = readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { argv: string[]; stdin?: string });
  return { status: child.status, out: child.stdout + child.stderr, calls };
};

describe("pnpm merge", () => {
  it("merges the head it read as a merge commit with the subject and body, and reads it back merged at that head", () => {
    const { status, out, calls } = merge([]);
    expect(status, out).toBe(0);
    const merged = calls.find((c) => c.argv[2] === "merge")!;
    expect(merged.argv).toEqual(["gh", "pr", "merge", "7", "--merge", "--match-head-commit", HEAD, "--subject", "A change (#7)", "--body-file", "-"]);
    expect(merged.stdin).toBe("Why it changed.\n");
    expect(calls.map((c) => c.argv.slice(0, 2).join(" "))).toEqual(["gh pr", "gh pr", "gh pr", "git fetch", "commitlore sync"]);
    expect(out).toContain(`RESULT: PASS — #7 merged at ${HEAD.slice(0, 7)} as ${MERGE.slice(0, 7)}.`);
  });

  it("merges the commit --head names or nothing", () => {
    const { status, out, calls } = merge(["--head", OTHER]);
    expect(status).toBe(1);
    expect(out).toContain("Nothing was merged");
    expect(calls.some((c) => c.argv[2] === "merge")).toBe(false);
  });

  it("merges nothing with --dry-run", () => {
    const { status, calls } = merge(["--dry-run"]);
    expect(status).toBe(0);
    expect(calls.some((c) => c.argv[2] === "merge")).toBe(false);
  });

  it("fails when GitHub does not read the pull request back as merged", () => {
    const { status, out } = merge([], { mergeIgnored: true });
    expect(status).toBe(1);
    expect(out).toContain("reads it back as OPEN");
  });

  it("warns with the reason when the notes do not sync, and still reports the merge", () => {
    const { status, out, calls } = merge([], { fail: "commitlore" });
    expect(status).toBe(0);
    expect(calls.at(-1)!.argv).toEqual(["commitlore", "sync"]);
    expect(out).toContain("WARN  `commitlore sync` failed");
    expect(out).toContain("commitlore refused: rejected ref");
    expect(out).toContain("(notes not synced)");
  });
});
