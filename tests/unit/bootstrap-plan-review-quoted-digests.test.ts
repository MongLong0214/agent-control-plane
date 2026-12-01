import { afterAll, describe, expect, it } from "vitest";

import { currentBootstrapPlan } from "../../src/bootstrap/bootstrap-plan.ts";
import { genesisDigest } from "../../src/bootstrap/genesis-bundle.ts";
import { sha256 } from "../../src/core/digest.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { ExecutionMode, RunKind } from "../../src/domain/types.ts";
import type { ReviewPacket } from "../../src/review/blind-review.ts";
import type { TaskContract } from "../../src/run/run-engine.ts";
import type { CandidateSnapshot } from "../../src/snapshot/candidate-snapshot.ts";
import { bootstrapCoverageKeys, reviewBootstrapPlan } from "../helpers/bootstrap-plan.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { genesisPlanFixture } from "../helpers/genesis-github.ts";
import { bindCeo, dispatchBootstrapRun, makeHarness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * run_f4dda52a — a BOOTSTRAP_PLAN reviewer answered REVISE quoting a `sha256:<64hex>` from its packet in
 * `omittedItems`, and the review was refused as a credential (`inPacket: false`), its findings lost: the
 * BOOTSTRAP_PLAN review handed the artifact store no packet digests at all. A digest ACP computed or
 * checked from the PLAN's structured fields is exempt; any other value of that shape, and every other
 * credential shape, is refused exactly as before.
 */
const CONTRACT: TaskContract = {
  goal: "bootstrap a new project", why: "the owner asked for a repository", scope: [], nonGoals: [],
  acceptance: ["the planned repository is what the manifest describes"], priority: "NORMAL", humanGate: [], references: [],
};

/** A reviewed genesis bootstrap: attached as exact bytes unless `inline`, with `overrides` on the submitted PLAN. */
const fixture = async (options: { inline?: boolean; overrides?: Record<string, unknown> } = {}) => {
  const h = makeHarness();
  bindCeo(h);
  const created = h.cp.runs.create({ kind: RunKind.PROJECT_BOOTSTRAP, executionMode: ExecutionMode.STANDARD, contract: CONTRACT });
  if (!created.allowed) throw new Error(created.message);
  const runId = created.value.runId;
  await dispatchBootstrapRun(h.cp, h.clock, runId);
  // Attached, the PLAN carries the bootstrapPlanDigest of the bytes ACP stored.
  await reviewBootstrapPlan(h, runId, { ...genesisPlanFixture().artifact.content, ...options.overrides }, options.inline !== true);
  const plan = h.cp.artifacts.latest<Record<string, unknown>>(runId, "PLAN")!;
  const current = currentBootstrapPlan(runId, plan);
  if (!current.allowed) throw new Error(current.message);
  return { h, runId, plan: plan.content, current: current.value };
};
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** One BOOTSTRAP_PLAN review of the run's current candidate, answered REVISE with `omitted` as its omittedItems. */
const review = async ({ h, runId }: Fixture, omitted: readonly string[]) => {
  h.scripted.script({ match: /Bootstrap plan review/, text: JSON.stringify({
    verdict: "REVISE", coveredFiles: bootstrapCoverageKeys(h, runId), omittedItems: omitted,
    findings: [{ category: "evidence", severity: "MAJOR", repository: "github:acme/fixture", path: null, line: null,
      summary: "original records are owed", detail: "the packet attaches no original gate records", evidence: "MISSING" }],
  }) });
  const snapshot = h.cp.artifacts.latest<CandidateSnapshot>(runId, "CANDIDATE_SNAPSHOT")!.content;
  return h.cp.review.controlPlaneInvoker()({ kind: "BOOTSTRAP_PLAN", runId, snapshot, contract: CONTRACT, contractDigest: snapshot.contractDigest });
};

const refusals = ({ h, runId }: Fixture) => h.cp.audit.forRun(runId).filter((row) => row.kind === "BLIND_REVIEW_STORAGE_REFUSED");

const expectRefused = async (f: Fixture, item: string, rule: string, form: string, value: string, inPacket = false) => {
  const before = refusals(f).length;
  const result = await review(f, [item]);
  expect(result, item).toMatchObject({ allowed: false, reasonCode: ReasonCode.TRUSTED_CREDENTIAL_LEAK_BLOCKED,
    evidence: { field: "omittedItems", rule, form, inPacket } });
  expect(refusals(f)).toHaveLength(before + 1);
  expect(JSON.stringify([result, refusals(f).at(-1)])).not.toContain(value);
};

describe("run_f4dda52a: a BOOTSTRAP_PLAN review quoting a digest of the PLAN it reviews", () => {
  it("is stored when it quotes the PLAN's genesisDigest, and each other digest ACP computed or checked from its structured fields", async () => {
    const f = await fixture();
    try {
      const { binding, outputs } = f.current;
      const quoted = {
        genesisDigest: genesisDigest(outputs.genesis!),
        planDigest: binding.planDigest,
        projectManifestDigest: binding.projectManifestDigest,
        plannedOutputsDigest: binding.plannedOutputsDigest,
        bootstrapPlanDigest: f.plan["bootstrapPlanDigest"] as string,
        approvedDigest: outputs.ciWorkflows![0]!.approvedDigest,
        ...Object.fromEntries(outputs.genesis!.files.map((file) => [`file ${file.path}`, file.sha256])),
      };
      expect(f.plan["genesisDigest"]).toBe(quoted.genesisDigest);
      for (const digest of Object.values(quoted)) expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      const omitted = Object.entries(quoted).map(([name, digest]) => `could not read the original behind ${name} ${digest}`);
      const result = await review(f, omitted);
      // A REVISE on missing evidence alone is the review's decision, stored as an evidence gap: not a storage refusal.
      expect(result.reasonCode, JSON.stringify(result.evidence).slice(0, 400)).toBe(ReasonCode.REVIEW_EVIDENCE_INSUFFICIENT);
      expect(f.h.cp.artifacts.list<ReviewPacket>(f.runId, "BLIND_REVIEW")).toHaveLength(2);
      const stored = f.h.cp.artifacts.list<ReviewPacket>(f.runId, "BLIND_REVIEW").at(-1)!.content;
      expect(stored.verdict).toBe("REVISE");
      expect(stored.omittedItems).toEqual(omitted);
      expect(stored.findings).toHaveLength(1);
      expect(refusals(f)).toEqual([]);
    } finally {
      f.h.cp.close();
    }
  }, 60_000);

  it("still refuses a sha256-shaped value that is not one of those digests, and every other credential shape", async () => {
    const f = await fixture();
    try {
      const unknown = sha256("a value that is no digest ACP computed or checked");
      const genesis = genesisDigest(f.current.outputs.genesis!);
      await expectRefused(f, `could not read ${unknown}`, "long_base64_run", "sha256-64hex", unknown.slice(7));
      // The exemption is the exact token: a verified digest beside an unknown one does not carry it.
      await expectRefused(f, `could not read ${genesis} or ${unknown}`, "long_base64_run", "sha256-64hex", unknown.slice(7));
      const token = `ghp_${"A1b2C3d4".repeat(5)}`;
      const base64 = "Ab9+/Zq7".repeat(10);
      await expectRefused(f, `the log printed ${token}`, "github_token", "other", token);
      await expectRefused(f, `the log printed ${base64}`, "long_base64_run", "base64", base64);
      // Only the PASS review of the fixture was stored.
      expect(f.h.cp.artifacts.list<ReviewPacket>(f.runId, "BLIND_REVIEW")).toHaveLength(1);
    } finally {
      f.h.cp.close();
    }
  }, 60_000);

  it("refuses a requestDigest the PLAN only states: ACP neither computes nor checks it", async () => {
    const synthetic = sha256("an arbitrary synthetic value submitted as requestDigest");
    const f = await fixture({ inline: true, overrides: { requestDigest: synthetic } });
    try {
      expect(f.current.outputs.requestDigest).toBe(synthetic);
      await expectRefused(f, `could not trace request ${synthetic}`, "long_base64_run", "sha256-64hex", synthetic.slice(7));
      expect(f.h.cp.artifacts.list<ReviewPacket>(f.runId, "BLIND_REVIEW")).toHaveLength(1);
    } finally {
      f.h.cp.close();
    }
  }, 60_000);

  it("exempts a verified digest only as its full sha256: token, never as its bare hex", async () => {
    const f = await fixture();
    try {
      const file = f.current.outputs.genesis!.files[0]!.sha256;
      const genesis = genesisDigest(f.current.outputs.genesis!);
      expect(await review(f, [`could not read ${file}`]).then((result) => result.reasonCode)).toBe(ReasonCode.REVIEW_EVIDENCE_INSUFFICIENT);
      await expectRefused(f, `could not read ${file.slice(7)}`, "long_base64_run", "hex64", file.slice(7), true);
      await expectRefused(f, `could not read ${genesis.slice(7)}`, "long_base64_run", "hex64", genesis.slice(7), true);
    } finally {
      f.h.cp.close();
    }
  }, 60_000);
});
