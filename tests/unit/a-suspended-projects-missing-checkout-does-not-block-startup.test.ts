import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { gitSync } from "../helpers/fixtures.ts";

import { afterAll, describe, expect, it } from "vitest";

import { Daemon } from "../../src/daemon/daemon.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { makeHarness, registerFixtureProject } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * A start no longer probes its checkouts before it serves: it opens its doors, then probes them, and a finding that
 * would have refused it is recorded as the stall of a serving daemon (`startStall`, phase SERVING) in health.json.
 */
interface RecordedStall { phase: string; cause: string; findings: Array<{ code: string; scope: string }> }
const startStallOf = (stateDir: string): RecordedStall | null =>
  (JSON.parse(readFileSync(join(stateDir, "health.json"), "utf8")) as { startStall?: RecordedStall | null }).startStall ?? null;

const missingCheckout = async (suspended: boolean) => {
  const harness = makeHarness();
  const { projectId, identity } = await registerFixtureProject(harness);
  const checkoutPath = harness.cp.repositories.list().find((repository) => repository.identity === identity)!.checkoutPath;
  if (suspended) {
    expect(harness.cp.projects.setSuspended(projectId, true, true).allowed).toBe(true);
  }
  rmSync(harness.repoPath, { recursive: true, force: true });
  return { harness, identity, checkoutPath };
};

describe("#1032: a registered checkout disappears", () => {
  it("downgrades the finding for a suspended project and permits daemon startup", async () => {
    const { harness, identity, checkoutPath } = await missingCheckout(true);
    const report = await harness.cp.doctor.run("system");
    const missing = report.findings.filter((finding) =>
      finding.scope === `repository:${identity}` &&
      finding.code === "REPOSITORY_UNREADABLE"
    );
    expect(missing.map((finding) => finding.code).sort()).toEqual(["REPOSITORY_UNREADABLE"]);
    for (const finding of missing) {
      expect(finding).toMatchObject({
        severity: "WARN",
        blocking: false,
        observedEvidence: { projectSuspended: true, checkoutPath },
      });
      expect(finding.recommendedAction).toMatch(/restore.*checkout.*before resuming the project/i);
    }

    const stateDir = tempDir("acp-1032-suspended-");
    const daemon = new Daemon(harness.cp, { stateDir });
    const started = await daemon.start();
    expect(started.allowed).toBe(true);
    if (started.allowed) {
      expect(started.value.doctorStatus).not.toBe("BLOCKED");
      expect(started.value.blockingFindings.map((finding) => finding.code)).not.toContain("REPOSITORY_UNREADABLE");
    }
    // The probes the start ran once serving find the checkout gone and, for a suspended project, record no stall.
    await daemon.startupChecksSettled();
    expect(startStallOf(stateDir)).toBeNull();
    await daemon.stop();
  });

  it("says nothing of a retired repository whose checkout is gone", async () => {
    const { harness, identity } = await missingCheckout(true);
    harness.cp.db.run("UPDATE repositories SET retired_at = '2027-01-01T00:00:00.000Z' WHERE identity = ?", [identity]);
    const report = await harness.cp.doctor.run("system");
    expect(report.findings.filter((finding) => finding.scope === `repository:${identity}`)).toEqual([]);
  });

  it("keeps the finding blocking for an active project, and a start serves and records it as its stall", async () => {
    const { harness, identity } = await missingCheckout(false);
    const report = await harness.cp.doctor.run("system");
    const missing = report.findings.filter((finding) =>
      finding.scope === `repository:${identity}` &&
      finding.code === "REPOSITORY_UNREADABLE"
    );
    expect(missing.map((finding) => finding.code).sort()).toEqual(["REPOSITORY_UNREADABLE"]);
    for (const finding of missing) {
      expect(finding.severity).toBe("ERROR");
      expect(finding.blocking).toBe(true);
      expect(finding.observedEvidence).not.toHaveProperty("projectSuspended");
    }

    const stateDir = tempDir("acp-1032-active-");
    const daemon = new Daemon(harness.cp, { stateDir });
    try {
      expect((await daemon.start()).allowed).toBe(true);
      await daemon.startupChecksSettled();
      const stall = startStallOf(stateDir);
      expect(stall).toMatchObject({ phase: "SERVING", cause: "PERMANENT" });
      expect(stall!.findings.filter((finding) => finding.scope === `repository:${identity}`).map((finding) => finding.code).sort())
        .toEqual(["REPOSITORY_UNREADABLE"]);
    } finally {
      await daemon.stop();
    }
  });

  it("keeps a repository with no project blocking", async () => {
    const harness = makeHarness();
    const repository = await harness.cp.repositories.register({
      checkoutPath: harness.repoPath,
      identity: "local:unassigned",
    });
    expect(repository.allowed).toBe(true);
    rmSync(harness.repoPath, { recursive: true, force: true });

    const report = await harness.cp.doctor.run("system");
    const missing = report.findings.filter((finding) =>
      finding.scope === "repository:local:unassigned" &&
      finding.code === "REPOSITORY_UNREADABLE"
    );
    expect(missing).toHaveLength(1);
    for (const finding of missing) {
      expect(finding.severity).toBe("ERROR");
      expect(finding.blocking).toBe(true);
      expect(finding.observedEvidence).not.toHaveProperty("projectSuspended");
    }
  });

  it.each([
    ["suspended", true, { severity: "WARN", blocking: false }],
    ["active", false, { severity: "ERROR", blocking: true }],
  ])("reports a %s project's failed repository probe accordingly", async (_label, suspended, expected) => {
    const harness = makeHarness();
    const { projectId, identity } = await registerFixtureProject(harness);
    if (suspended) expect(harness.cp.projects.setSuspended(projectId, true, true).allowed).toBe(true);
    // `rev-parse` still answers and `git status` refuses: the probe throws on a checkout that exists.
    gitSync(harness.repoPath, ["config", "core.bare", "true"]);
    const report = await harness.cp.doctor.run("system");
    const failed = report.findings.find((finding) =>
      finding.scope === `repository:${identity}` && finding.code === "REPOSITORY_PROBE_FAILED");
    expect(failed).toMatchObject(expected);
    expect(failed?.observedEvidence["projectSuspended"]).toBe(suspended ? true : undefined);
  });
});
