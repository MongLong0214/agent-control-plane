/**
 * #1540 — the freeze asks git for one repository's deleted files only when that repository's candidate changes a
 * path. An unchanged participating repository is asked nothing and contributes nothing to the lane; a changed one is
 * classified exactly as before.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ManualClock } from "../../src/core/clock.ts";
import type * as GitModule from "../../src/git/git.ts";
import { BlastRadiusLane } from "../../src/snapshot/blast-radius.ts";
import { buildCandidateSnapshot } from "../../src/snapshot/candidate-snapshot.ts";
import { cleanupTempDirs, commitAll, gitSync, makeRepo, writeFiles } from "../helpers/fixtures.ts";

const deletedDiffs = vi.hoisted(() => ({ at: [] as string[] }));

vi.mock("../../src/git/git.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof GitModule>();
  return {
    ...actual,
    git: (async (cwd, args, options) => {
      if (args.includes("--diff-filter=D")) deletedDiffs.at.push(cwd);
      return actual.git(cwd, args, options);
    }) satisfies typeof actual.git,
  };
});

afterAll(cleanupTempDirs);
beforeEach(() => { deletedDiffs.at = []; });

const BASE = { "README.md": "fixture\n", "migrations/0001_init.sql": "CREATE TABLE t (id int);\n", "db/schema.sql": "CREATE TABLE t (id int);\n" };

/** A repository on `dev` whose candidate branch makes `change`, or none. */
const repositoryWith = (change: ((dir: string) => void) | null): string => {
  const dir = makeRepo(BASE);
  if (change !== null) {
    gitSync(dir, ["checkout", "-q", "-b", "task"]);
    change(dir);
    commitAll(dir, "candidate");
  }
  return dir;
};

const freeze = (repositories: ReadonlyArray<{ role: string; checkoutPath: string }>) =>
  buildCandidateSnapshot(
    {
      runId: "run_1540",
      contractDigest: "sha256:contract",
      repositories: repositories.map(({ role, checkoutPath }) => ({
        identity: `github:acme/${role}`, repositoryRole: role, checkoutPath, baseBranch: "dev", baseRef: "dev",
      })),
      blastRadius: { textItems: [] },
    },
    new ManualClock("2026-11-29T00:00:00.000Z"),
  );

describe("#1540 freeze reads deleted files only from repositories whose candidate changes", () => {
  it.each([
    {
      lane: BlastRadiusLane.IRREVERSIBLE,
      change: (dir: string) => gitSync(dir, ["rm", "-q", "migrations/0001_init.sql"]),
      blastRadius: { lane: BlastRadiusLane.IRREVERSIBLE, items: [{ kind: "MIGRATION_DELETED", repositoryRole: "changed", path: "migrations/0001_init.sql" }] },
    },
    {
      lane: BlastRadiusLane.WIDE,
      change: (dir: string) => writeFiles(dir, { "db/schema.sql": "CREATE TABLE t (id int);\nCREATE TABLE u (id int);\n" }),
      blastRadius: { lane: BlastRadiusLane.WIDE, items: [{ kind: "SCHEMA_CHANGE", repositoryRole: "changed", path: "db/schema.sql" }] },
    },
    {
      lane: BlastRadiusLane.CONTAINED,
      change: (dir: string) => writeFiles(dir, { "README.md": "changed\n" }),
      blastRadius: undefined,
    },
  ])("an unchanged repository is not diffed; a $lane change beside it keeps its lane", async ({ change, blastRadius }) => {
    const changed = repositoryWith(change);
    const unchanged = repositoryWith(null);

    const alone = await freeze([{ role: "changed", checkoutPath: changed }]);
    expect(deletedDiffs.at).toEqual([changed]);
    deletedDiffs.at = [];

    const beside = await freeze([{ role: "changed", checkoutPath: changed }, { role: "unchanged", checkoutPath: unchanged }]);
    expect(beside.repositories.find((repository) => repository.repositoryRole === "unchanged")!.touchedPaths).toEqual([]);
    expect(deletedDiffs.at).toEqual([changed]);
    expect(beside.blastRadius).toEqual(blastRadius);
    expect(beside.blastRadius).toEqual(alone.blastRadius);
  });
});
