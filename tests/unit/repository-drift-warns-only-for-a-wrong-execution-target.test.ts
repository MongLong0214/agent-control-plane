import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { cleanupTempDirs, commitAll, gitSync } from "../helpers/fixtures.ts";
import { makeHarness, registerFixtureProject } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/** #1593 (CEO ruling) — REPOSITORY_DRIFT stays, for a checkout that would send execution elsewhere, and only for that. */
describe("REPOSITORY_DRIFT", () => {
  it("is silent while the work checkout moves normally, and names a wrong repository or a diverged base", async () => {
    const h = makeHarness();
    const { repositoryId, identity } = await registerFixtureProject(h);
    const base = h.cp.repositories.byId(repositoryId)!.lastObservedHead;
    const drift = async () => (await h.cp.doctor.run("system")).findings
      .filter((finding) => finding.code === "REPOSITORY_DRIFT" && finding.scope === `repository:${identity}`);

    // A feature branch with a commit of its own and uncommitted work: the CTO's normal day.
    gitSync(h.repoPath, ["checkout", "-q", "-b", "feature/x"]);
    writeFileSync(join(h.repoPath, "README.md"), "# moved on\n");
    commitAll(h.repoPath, "work");
    writeFileSync(join(h.repoPath, "scratch.txt"), "uncommitted\n");
    gitSync(h.repoPath, ["remote", "add", "origin", "https://github.com/acme/fixture.git"]);
    expect(await drift()).toEqual([]);

    // The origin names another repository.
    gitSync(h.repoPath, ["remote", "set-url", "origin", "https://github.com/acme/elsewhere.git"]);
    expect((await drift()).map((finding) => finding.observedEvidence["causes"])).toEqual([["REPOSITORY_MISMATCH"]]);
    gitSync(h.repoPath, ["remote", "set-url", "origin", "git@github.com:acme/fixture.git"]);

    // The registered branch no longer contains the approved base.
    gitSync(h.repoPath, ["checkout", "-q", "--orphan", "unrelated"]);
    commitAll(h.repoPath, "unrelated history");
    gitSync(h.repoPath, ["branch", "-f", "dev", "unrelated"]);
    const diverged = await drift();
    expect(diverged.map((finding) => finding.observedEvidence["causes"])).toEqual([["BASE_DIVERGED"]]);
    expect(diverged[0]!.observedEvidence["acknowledgedHead"]).toBe(base);
    // The finding never moves the approved base to silence itself.
    expect(h.cp.repositories.byId(repositoryId)!.lastObservedHead).toBe(base);
  });
});
