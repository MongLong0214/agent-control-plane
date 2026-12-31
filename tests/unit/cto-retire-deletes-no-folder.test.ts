import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { executeCtoPlan, retirePlan, type CtoPorts, type CtoRecord } from "../../src/cli/cto-command.ts";
import { residentWorkerCheckoutPath } from "../../src/core/resident-allocation-paths.ts";
import { cleanupTempDirs, gitSync, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/** Every file under `root` by its path there, with its bytes and mtime. */
const files = (root: string): Record<string, string> => {
  const seen: Record<string, string> = {};
  const walk = (path: string): void => {
    const stat = lstatSync(path);
    if (stat.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
    else seen[relative(root, path)] = `${createHash("sha256").update(readFileSync(path)).digest("hex")} ${stat.mtimeMs}`;
  };
  walk(root);
  return seen;
};

describe("cto retire deletes no local folder", () => {
  for (const deleteRepo of [null, "owner/fixture"]) {
    it(`moves a worker checkout holding only git-ignored files beside the archived clone, whole, ${deleteRepo ? "with" : "without"} --delete-repo`, async () => {
      const home = tempDir("acp-retire-home-");
      const clone = join(home, "projects", "fixture");
      mkdirSync(clone, { recursive: true });
      gitSync(clone, ["init", "-q", "-b", "main"]);
      writeFileSync(join(clone, ".gitignore"), "*.blend\n.build/\n");
      gitSync(clone, ["add", "-A"]);
      gitSync(clone, ["commit", "-q", "-m", "seed"]);
      const worker = residentWorkerCheckoutPath(clone, "r1");
      mkdirSync(dirname(worker), { recursive: true });
      gitSync(home, ["clone", "-q", clone, worker]);
      gitSync(worker, ["config", "acp.residentClone", clone]);
      // Clean and pushed as git status sees it: all that is in it is git-ignored.
      writeFileSync(join(worker, "scene.blend"), "months of work\n");
      mkdirSync(join(worker, ".build"));
      writeFileSync(join(worker, ".build", "App"), "a kept build\n");
      expect(gitSync(worker, ["status", "--porcelain"])).toBe("");
      const before = files(worker);
      // What project retire leaves: the clone moved to ~/projects/.retired.
      const archive = join(home, "projects", ".retired", "fixture-p1");
      mkdirSync(dirname(archive), { recursive: true });
      renameSync(clone, archive);

      // A second repository's checkout, which project retire does not move.
      const extra = join(home, "projects", "extra");
      mkdirSync(extra);
      const record = { projectId: "p1", retiredAt: "2026-12-31T00:00:00.000Z", resident: null, repositories: [
        { repositoryId: "r1", identity: "github:owner/fixture", checkoutPath: clone },
        { repositoryId: "r2", identity: "github:owner/extra", checkoutPath: extra },
      ] } as unknown as CtoRecord;
      const lines: Record<string, unknown>[] = [];
      const ports = {
        home,
        state: { project: () => record },
        run: (bin: string, args: readonly string[]) => {
          const result = spawnSync(bin, [...args], { encoding: "utf8" });
          return { status: result.status, stdout: result.stdout, stderr: result.stderr };
        },
        files: {
          exists: existsSync,
          move: (from: string, to: string) => { mkdirSync(dirname(to), { recursive: true }); renameSync(from, to); },
          remove: (path: string) => { throw new Error(`removed ${path}`); },
        },
        write: (line: Record<string, unknown>) => lines.push(line),
      } as unknown as CtoPorts;
      const plan = retirePlan(ports, record, { reason: "test", deleteRepo });
      expect(plan.map((step) => step.id).slice(-3)).toEqual(deleteRepo ? ["worker-checkouts", "stays", "github-repo"] : ["tmux", "worker-checkouts", "stays"]);

      expect(await executeCtoPlan(ports, {}, plan.filter((step) => ["worker-checkouts", "stays"].includes(step.id)), true, "")).toBe(0);
      const movedTo = `${archive}.worker-r1`;
      expect(existsSync(worker)).toBe(false);
      expect(files(movedTo)).toEqual(before);
      expect(existsSync(join(archive, ".gitignore"))).toBe(true);
      expect(lines).toContainEqual({ step: "worker-checkouts", result: "done", detail: { moved: [{ path: worker, movedTo }] } });
      expect(lines).toContainEqual({ step: "stays", result: "done", detail: { stays: [archive, movedTo, extra] } });
    });
  }
});
