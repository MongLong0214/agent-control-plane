import { mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { sha256 } from "../../src/core/digest.ts";
import { hasCredentialShape, redactCredentialValues } from "../../src/core/credential-shapes.ts";
import { attemptCheckoutPath, repositoryCheckoutPath } from "../../src/core/repo-factory-paths.ts";
import { residentBootPacket, residentClonePath, residentPrivateKeyFile, residentSessionSocket } from "../../src/core/resident-allocation-paths.ts";
import type { ReviewPacket } from "../../src/review/blind-review.ts";
import { reviewEvidenceBundleSchema } from "../../src/bootstrap/bootstrap-review-evidence.ts";
import { AuditLog, credentialBearingField } from "../../src/db/audit.ts";
import { ArtifactStore, digestArtifactContent } from "../../src/db/artifacts.ts";
import { registryView } from "../../src/db/registry-view.ts";
import { ExecutionMode } from "../../src/domain/types.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import {
  CONFIG_FILE_CHAR_LIMIT,
  type ExecutionEvidence,
  type OutputEvidence,
  candidateEvidenceSection,
  configFileRuleFor,
  executionEvidenceSection,
  outputEvidence,
  readConfigFile,
  readExecutionEvidence,
  receiptRow,
} from "../../src/review/candidate-review-evidence.ts";
import { runtimeEnvironment } from "../../src/runtime/cli-adapters.ts";
import { bootstrapActivationHandoff } from "../../src/bootstrap/bootstrap-plan.ts";
import { bytesDigest, type GenesisBundle } from "../../src/bootstrap/genesis-bundle.ts";
import { WorkerTurnEvent, type WorkerSuccessDigestInputs, workerDiffDigest, workerSuccessDigest } from "../../src/run/worker-turn.ts";
import { candidateSnapshotDigest, type CandidateSnapshot } from "../../src/snapshot/candidate-snapshot.ts";
import type * as SandboxModule from "../../src/verify/sandbox.ts";
import { buildSandboxEnvironment, type SandboxOutcome } from "../../src/verify/sandbox.ts";
import {
  OUTPUT_EXCERPT_HEAD_CHARS,
  OUTPUT_EXCERPT_TAIL_CHARS,
  type VerificationReport,
  type VerificationResultRecord,
  verificationOutputExcerpt,
} from "../../src/verify/verification-engine.ts";
import { cleanupTempDirs, commitAll, gitSync, makeCore, makeRepo, tempDir, writeFiles } from "../helpers/fixtures.ts";
import { bindCeo, bindWorker, fixtureManifest, makeHarness, registerFixtureProject, startWorkBranch } from "../helpers/harness.ts";

const GITHUB_TOKEN_SHAPE = `ghp_${"A1b2C3d4".repeat(5)}`;
/** #1223 review P1: a bare long-base64 value, which the sandbox's own shapes refuse. */
const LONG_BASE64 = "Ab9+/Zq7".repeat(10);
/** #1223 review R3: a whitespace-free value whose only long run is 64 hex, which is not an ACP id. */
const EXPOSED_HEX = `exposed=${"a1b2c3d4".repeat(8)}`;
/** The same shape embedded inside a line, with no prefix to recognise it by. */
const EMBEDDED_LINE = `key=${"Kx7/Lp2+".repeat(9)}== was printed by a test`;
const sandboxOutput = { stdout: "", stderr: "" };

// The official run's process is not under test here: only what the engine stores of its output.
vi.mock("../../src/verify/sandbox.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof SandboxModule>();
  return { ...actual, runSandboxed: vi.fn(async (): Promise<SandboxOutcome> => ({
    status: "PASS", exitCode: 0, signal: null, startedAt: "2026-08-12T00:00:00.000Z",
    endedAt: "2026-08-12T00:00:00.000Z", durationMs: 1, stdout: sandboxOutput.stdout, stderr: sandboxOutput.stderr,
    outputDigest: "sha256:fixture", outputTruncated: false, peakRssMb: 1, reasonCode: null,
    enforcement: { worktreeIsolated: true, secretsStripped: true, networkPolicy: "deny",
      networkEnforced: true, writeConfinement: true, readConfinement: "sensitive-paths",
      processGroupKill: true, resourceLimitsEnforced: true, memoryLimit: "hard",
      childContainmentEnforced: true, childContainmentReason: null, mechanism: "seatbelt" },
  })) };
});

beforeEach(() => {
  sandboxOutput.stdout = "";
  sandboxOutput.stderr = "";
});
afterAll(cleanupTempDirs);

const PACKAGE_JSON = `${JSON.stringify({ name: "fixture", private: true, scripts: { test: "node verify.js" } }, null, 2)}\n`;
const APP_BYTES = "module.exports = () => 2;\n";

const npmCommand = (id: string, argv: string[], cwd = ".") => ({
  ...fixtureManifest("x").verificationCommands[0]!, id, argv, cwd,
});

/** A STANDARD run on the fixture repository, its manifest's commands all in the standard profile. */
const prepareRun = async (
  commands = [npmCommand("test", ["npm", "test"])],
  seed: (repoPath: string) => void = (repoPath) => writeFiles(repoPath, { "package.json": PACKAGE_JSON }),
) => {
  const harness = makeHarness();
  seed(harness.repoPath);
  const baseHead = commitAll(harness.repoPath, "base with config files");
  const ids = commands.map((command) => command.id);
  const { projectId, repositoryId, identity } = await registerFixtureProject(harness, "fixture-project", {
    verificationCommands: commands, verificationProfiles: { simple: ids, standard: ids, guarded: ids },
  });
  bindCeo(harness);
  const created = harness.cp.runs.create({ projectId, executionMode: ExecutionMode.STANDARD,
    contract: { goal: "app returns 2", why: "fixture", scope: ["src/app.js"], nonGoals: [], acceptance: ["app returns 2"],
      priority: "NORMAL", humanGate: [], references: [] },
    repositories: [{ repositoryId, repositoryRole: "primary", baseBranch: "dev" }] });
  if (!created.allowed) throw new Error(created.message);
  const dispatched = await harness.cp.runs.dispatch(created.value.runId);
  if (!dispatched.allowed) throw new Error(dispatched.message);
  return { harness, run: dispatched.value, repositoryId, identity, baseHead };
};

type Prepared = Awaited<ReturnType<typeof prepareRun>>;

/** Opens one task's execution, the way a worker turn does before it commits. */
const openExecution = (setup: Prepared, key: string, extra: { worktreeId?: string } = {}) => {
  const submitted = setup.harness.cp.tasks.submit(setup.run.runId, [{ key, title: key, category: "implementation" }]);
  if (!submitted.allowed) throw new Error(submitted.message);
  const task = setup.harness.cp.tasks.ready(setup.run.runId).find((candidate) => candidate.title === key)!;
  const worker = bindWorker(setup.harness, task.taskId);
  const execution = setup.harness.cp.tasks.startExecution({ runId: setup.run.runId, taskId: task.taskId,
    ownerBindingGeneration: setup.run.ownerBindingGeneration!, workerSessionId: worker,
    provider: "scripted", model: "scripted-worker", repositoryId: setup.repositoryId, ...extra });
  if (!execution.allowed) throw new Error(execution.message);
  return { taskId: task.taskId, executionId: execution.value.executionId, worker };
};

/**
 * The canonical records a worker turn finishes with (worker-turn.ts): the SUCCEEDED audit row whose
 * inputs digest to the execution's resultDigest, and the execution closed with that digest.
 */
const finishWithReceipt = (setup: Prepared, opened: ReturnType<typeof openExecution>, receipt: {
  base: string; commitHead: string; changed: Array<[path: string, bytes: string | Buffer]>; recordedResultDigest?: string;
}) => {
  const diffDigest = workerDiffDigest(receipt.base,
    receipt.changed.map(([path, bytes]) => ({ path, mode: "100644" as const, sha256: sha256(bytes), blob: null })));
  const inputs: WorkerSuccessDigestInputs = { executionId: opened.executionId, workerSessionId: opened.worker,
    sessionIncarnation: "incarnation-1", providerSessionId: "provider-session-1", exitCode: 0,
    stdoutSha256: sha256("worker stdout"), commitHead: receipt.commitHead, diffDigest };
  const resultDigest = workerSuccessDigest(inputs);
  const recorded = setup.harness.cp.audit.record({ kind: WorkerTurnEvent.SUCCEEDED, runId: setup.run.runId,
    evidence: { ...inputs, resultDigest, taskId: opened.taskId, head: receipt.base, paths: receipt.changed.map(([path]) => path), commitlore: { outcome: "empty", recordIds: [], nonce: null } } });
  if (!recorded.allowed) throw new Error(recorded.message);
  setup.harness.cp.tasks.finishExecution(opened.executionId, { status: "SUCCEEDED", resultDigest: receipt.recordedResultDigest ?? resultDigest });
  return diffDigest;
};

const jsonAfter = (prompt: string, heading: string): unknown => {
  const section = prompt.split(`## ${heading}\n`)[1];
  expect(section, heading).toBeDefined();
  return JSON.parse(section!.split("```json\n")[1]!.split("\n```")[0]!);
};

interface RenderedExecution {
  verificationCommands: { total: number; listed: number; commands: Array<Record<string, unknown> & { configFiles: Array<Record<string, unknown>> }> };
  officialResults: { total: number; listed: number; results: Array<Record<string, unknown>> };
  receipts: { repositories: Array<{ linkedExecutionIds: string[] }>; receipts: Array<Record<string, unknown>>; notListed: Record<string, number> };
  cutForSize: boolean;
}

describe("an ordinary candidate review carries the official execution evidence", () => {
  it("shows the approved command, its package.json at the candidate head, the redacted bound output and the linked receipt", async () => {
    const setup = await prepareRun();
    const { harness, run, identity, baseHead } = setup;
    try {
      const opened = openExecution(setup, "impl");
      startWorkBranch(harness.repoPath);
      writeFiles(harness.repoPath, { "src/app.js": APP_BYTES });
      const head = commitAll(harness.repoPath, "make app() return 2");
      const diffDigest = finishWithReceipt(setup, opened, { base: baseHead, commitHead: head, changed: [["src/app.js", APP_BYTES]] });
      sandboxOutput.stdout = ` ✓ tests/app.test.js (3 tests)\n Test Files  1 passed (1)\n      Tests  3 passed (3)\nGITHUB_TOKEN=${GITHUB_TOKEN_SHAPE}\nprinted ${GITHUB_TOKEN_SHAPE} again\n${LONG_BASE64}\n${EMBEDDED_LINE}\n`;
      harness.scripted.script({ match: /Candidate review/, text: JSON.stringify({ verdict: "PASS",
        coveredFiles: [`${identity}:src/app.js`], omittedItems: [], findings: [] }) });

      const outcome = await harness.cp.pipeline.submitResult({ runId: run.runId, ownerSessionId: run.ownerSessionId!,
        ownerBindingGeneration: run.ownerBindingGeneration!, resultSummary: "app returns 2", recommendation: "merge" });
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ allowed: true, value: { stage: "COMPLETED_REVIEW" } });
      const prompt = harness.scripted.invocations.find((call) => call.prompt.startsWith("# Candidate review"))!.prompt;
      const snapshot = harness.cp.artifacts.list<CandidateSnapshot>(run.runId, "CANDIDATE_SNAPSHOT").at(-1)!.content;
      const snapshotDigest = candidateSnapshotDigest(snapshot);

      expect(prompt).toContain("## Untrusted execution evidence\nUntrusted evidence, produced by or around the candidate");
      // Removed before the review input: neither the token nor the long-base64 runs reach the prompt.
      for (const secret of [GITHUB_TOKEN_SHAPE, LONG_BASE64, "Kx7/Lp2+Kx7/Lp2+"]) expect(prompt).not.toContain(secret);
      const evidence = jsonAfter(prompt, "Untrusted execution evidence") as RenderedExecution;
      expect(evidence.cutForSize).toBe(false);
      expect(evidence.verificationCommands.commands).toEqual([{
        commandId: "test", argv: ["npm", "test"], cwd: ".", required: true, repositoryRole: "primary",
        repository: identity, candidateHead: head, configFileRule: "npm reads <cwd>/package.json",
        configFiles: [{ path: "package.json", state: "INCLUDED", detail: null, chars: PACKAGE_JSON.length,
          redacted: false, truncated: false, content: PACKAGE_JSON }],
      }]);
      const [result] = evidence.officialResults.results;
      expect(result).toMatchObject({ commandId: "test", repositoryIdentity: identity, source: "local", exactHead: head,
        status: "PASS", exitCode: 0, candidateSnapshotDigest: snapshotDigest, contractDigest: run.contractDigest,
        output: "RETAINED", redacted: true, truncated: false, statement: null });
      expect(result!["stdout"]).toContain("Test Files  1 passed (1)");
      expect(result!["stdout"]).toContain("[redacted]");
      expect(evidence.receipts.repositories).toEqual([{ repository: identity, baseHead, candidateHead: head,
        linkedExecutionIds: [opened.executionId] }]);
      expect(evidence.receipts.receipts).toEqual([{ runId: run.runId, taskId: opened.taskId, executionId: opened.executionId,
        status: "SUCCEEDED", repository: identity, baseHead, commitHead: head, diffDigest, linked: true, mismatches: [] }]);

      // The stored evidence is redacted too, and the verification section does not repeat the output.
      const stored = harness.cp.artifacts.list<VerificationReport>(run.runId, "VERIFICATION").at(-1)!.content;
      // Removed before storage: the VERIFICATION artifact holds none of them either.
      for (const secret of [GITHUB_TOKEN_SHAPE, LONG_BASE64, "Kx7/Lp2+Kx7/Lp2+"]) expect(JSON.stringify(stored)).not.toContain(secret);
      expect(stored.results[0]!.output).toMatchObject({ candidateSnapshotDigest: snapshotDigest, contractDigest: run.contractDigest,
        commandId: "test", exactHead: head, redacted: true });
      expect(stored.results[0]!.output!.stdout).toContain("key=[redacted] was printed by a test");
      const verificationSection = prompt.split("## Deterministic verification evidence\n")[1]!.split("\n```\n")[0]!;
      expect(verificationSection).not.toContain("\"output\"");
    } finally { harness.cp.close(); }
  }, 60_000);

  it("never shows another commit's or a disagreeing receipt as this candidate's", async () => {
    const setup = await prepareRun();
    const { harness, run, identity, baseHead } = setup;
    try {
      // An unrelated commit outside the candidate's history.
      gitSync(harness.repoPath, ["checkout", "-q", "-b", "elsewhere"]);
      writeFiles(harness.repoPath, { "src/app.js": "module.exports = () => 9;\n" });
      const elsewhere = commitAll(harness.repoPath, "another candidate");
      gitSync(harness.repoPath, ["checkout", "-q", "dev"]);
      // The candidate: two commits, so an earlier commit sits in its history.
      startWorkBranch(harness.repoPath);
      writeFiles(harness.repoPath, { "src/app.js": "module.exports = () => 4;\n" });
      const earlier = commitAll(harness.repoPath, "first attempt");
      writeFiles(harness.repoPath, { "src/app.js": APP_BYTES });
      const head = commitAll(harness.repoPath, "make app() return 2");

      // A receipt for a commit outside the candidate's history. Since #1236 a SUCCEEDED task's own
      // receipt there stops the freeze before any review (the next test); this one reaches the review
      // evidence because the freeze reads it as naming nothing: its execution's stored resultDigest is
      // another. The review evidence must still never list it as this candidate's.
      const otherCandidate = openExecution(setup, "other-candidate");
      finishWithReceipt(setup, otherCandidate, { base: baseHead, commitHead: elsewhere, changed: [["src/app.js", "module.exports = () => 9;\n"]],
        recordedResultDigest: sha256("the execution's own result") });
      const inHistory = openExecution(setup, "earlier-attempt");
      finishWithReceipt(setup, inHistory, { base: baseHead, commitHead: earlier, changed: [["src/app.js", "module.exports = () => 4;\n"]] });
      const wrongBytes = openExecution(setup, "wrong-bytes");
      finishWithReceipt(setup, wrongBytes, { base: baseHead, commitHead: head, changed: [["src/app.js", "module.exports = () => 3;\n"]] });
      const wrongBase = openExecution(setup, "wrong-base");
      finishWithReceipt(setup, wrongBase, { base: earlier, commitHead: head, changed: [["src/app.js", APP_BYTES]] });
      const unreproduced = openExecution(setup, "unreproduced");
      finishWithReceipt(setup, unreproduced, { base: baseHead, commitHead: head, changed: [["src/app.js", APP_BYTES]],
        recordedResultDigest: sha256("some other result") });

      const frozen = await harness.cp.pipeline.freeze(run.runId);
      if (!frozen.allowed) throw new Error(frozen.message);
      const evidence = await readExecutionEvidence(harness.cp.db, { runId: run.runId, snapshot: frozen.value,
        snapshotDigest: candidateSnapshotDigest(frozen.value), contractDigest: run.contractDigest,
        verification: { results: [] } as unknown as VerificationReport, checkoutOf: () => harness.repoPath });

      expect(evidence.repositories).toEqual([{ repository: identity, baseHead, candidateHead: head, linkedExecutionIds: [] }]);
      expect(evidence.receipts.every((receipt) => !receipt.linked)).toBe(true);
      const byExecution = new Map(evidence.receipts.map((receipt) => [receipt.executionId, receipt]));
      expect(byExecution.has(otherCandidate.executionId)).toBe(false);
      expect(evidence.receiptsNotListed.outsideCandidateHistory).toBe(1);
      expect(byExecution.get(inHistory.executionId)!.mismatches).toEqual([
        "commitHead is an earlier commit in the candidate's history, not the candidate head; containment does not link a receipt"]);
      expect(byExecution.get(wrongBytes.executionId)!.mismatches).toEqual(["the receipt's diffDigest is not the frozen change's"]);
      expect(byExecution.get(wrongBase.executionId)!.mismatches).toEqual([`the receipt's base head is not the snapshot's baseHead ${baseHead}`]);
      expect(byExecution.get(unreproduced.executionId)!.mismatches).toEqual(["no success record of this execution reproduces its resultDigest"]);
      // #1410: each receipt also carries its worker session and the comparisons linkage made, as booleans.
      for (const receipt of evidence.receipts) expect(receipt.workerSessionId).toMatch(/\S/);
      expect(byExecution.get(inHistory.executionId)!.checks).toMatchObject({ commitIsCandidateHead: false, diffDigestAgrees: null });
      expect(byExecution.get(wrongBytes.executionId)!.checks).toMatchObject({ commitIsCandidateHead: true, baseIsSnapshotBase: true, diffDigestAgrees: false });
      expect(byExecution.get(wrongBase.executionId)!.checks).toMatchObject({ baseIsSnapshotBase: false });
      expect(byExecution.get(unreproduced.executionId)!.checks).toMatchObject({ resultReproduced: false });
    } finally { harness.cp.close(); }
  }, 60_000);

  it("a receipt past the ancestry-read bound is listed with its place unchecked, never dropped (#1410 review P1)", async () => {
    const setup = await prepareRun();
    const { harness, run, baseHead } = setup;
    try {
      startWorkBranch(harness.repoPath);
      writeFiles(harness.repoPath, { "src/app.js": "module.exports = () => 4;\n" });
      const earlier = commitAll(harness.repoPath, "first attempt");
      writeFiles(harness.repoPath, { "src/app.js": APP_BYTES });
      const head = commitAll(harness.repoPath, "make app() return 2");
      // 51 successful receipts for an ancestor of the candidate, one more than the 50 ancestry reads a review makes.
      const ancestors = Array.from({ length: 51 }, (_, i) => {
        const opened = openExecution(setup, `ancestor-${i}`);
        finishWithReceipt(setup, opened, { base: baseHead, commitHead: earlier, changed: [["src/app.js", "module.exports = () => 4;\n"]] });
        return opened;
      });
      const own = openExecution(setup, "candidate-head");
      finishWithReceipt(setup, own, { base: baseHead, commitHead: head, changed: [["src/app.js", APP_BYTES]] });

      const frozen = await harness.cp.pipeline.freeze(run.runId);
      if (!frozen.allowed) throw new Error(frozen.message);
      const evidence = await readExecutionEvidence(harness.cp.db, { runId: run.runId, snapshot: frozen.value,
        snapshotDigest: candidateSnapshotDigest(frozen.value), contractDigest: run.contractDigest,
        verification: { results: [] } as unknown as VerificationReport, checkoutOf: () => harness.repoPath });

      const ids = new Set(evidence.receipts.map((receipt) => receipt.executionId));
      expect(evidence.receipts).toHaveLength(52);
      for (const opened of [...ancestors, own]) expect(ids.has(opened.executionId), opened.executionId).toBe(true);
      expect(evidence.receiptsNotListed.unchecked).toBe(0);
      const unchecked = evidence.receipts.filter((receipt) => receipt.checks?.ancestryChecked === false);
      expect(unchecked).toHaveLength(1);
      expect(unchecked[0]!.linked).toBe(false);
      expect(unchecked[0]!.mismatches[0]).toContain("was not checked");
      expect(evidence.receipts.filter((receipt) => receipt.checks?.ancestryChecked === true)).toHaveLength(51);
      // The reviewer's row says so too.
      expect(receiptRow(unchecked[0]!)).toMatchObject({ linked: false, checks: { ancestryChecked: false, commitIsCandidateHead: false } });
    } finally { harness.cp.close(); }
  }, 120_000);

  it("a SUCCEEDED task's own receipt for a commit outside the candidate never reaches review: the freeze refuses the candidate (#1236)", async () => {
    const setup = await prepareRun();
    const { harness, run, identity, baseHead } = setup;
    try {
      gitSync(harness.repoPath, ["checkout", "-q", "-b", "elsewhere"]);
      writeFiles(harness.repoPath, { "src/app.js": "module.exports = () => 9;\n" });
      const elsewhere = commitAll(harness.repoPath, "another candidate");
      gitSync(harness.repoPath, ["checkout", "-q", "dev"]);
      startWorkBranch(harness.repoPath);
      writeFiles(harness.repoPath, { "src/app.js": APP_BYTES });
      const head = commitAll(harness.repoPath, "make app() return 2");
      const candidate = openExecution(setup, "candidate");
      finishWithReceipt(setup, candidate, { base: baseHead, commitHead: head, changed: [["src/app.js", APP_BYTES]] });
      const otherCandidate = openExecution(setup, "other-candidate");
      finishWithReceipt(setup, otherCandidate, { base: baseHead, commitHead: elsewhere, changed: [["src/app.js", "module.exports = () => 9;\n"]] });
      harness.scripted.script({ match: /Candidate review/, text: JSON.stringify({ verdict: "PASS",
        coveredFiles: [`${identity}:src/app.js`], omittedItems: [], findings: [] }) });

      const frozen = await harness.cp.pipeline.freeze(run.runId);
      expect(frozen).toMatchObject({ allowed: false, reasonCode: ReasonCode.CANDIDATE_MISSING_TASK_COMMIT,
        evidence: { missing: [{ taskId: otherCandidate.taskId, commitHead: elsewhere, repositoryIdentity: identity }] } });
      const outcome = await harness.cp.pipeline.submitResult({ runId: run.runId, ownerSessionId: run.ownerSessionId!,
        ownerBindingGeneration: run.ownerBindingGeneration!, resultSummary: "app returns 2", recommendation: "merge" });
      expect(outcome.allowed, JSON.stringify(outcome)).toBe(false);
      // No candidate was frozen and no review ran, so no review input ever carried the receipt.
      expect(harness.cp.artifacts.list(run.runId, "CANDIDATE_SNAPSHOT")).toEqual([]);
      expect(harness.scripted.invocations.filter((call) => call.prompt.startsWith("# Candidate review"))).toEqual([]);
    } finally { harness.cp.close(); }
  }, 60_000);

  it("#1223 R3: a binary change links by its raw committed bytes; other bytes still do not", async () => {
    const setup = await prepareRun();
    const { harness, run, baseHead } = setup;
    try {
      const bytes = Buffer.from([0, 255, 1, 2]);
      const linked = openExecution(setup, "binary");
      const other = openExecution(setup, "binary-other-bytes");
      startWorkBranch(harness.repoPath);
      writeFileSync(join(harness.repoPath, "src", "image.bin"), bytes);
      const head = commitAll(harness.repoPath, "add a binary file");
      finishWithReceipt(setup, linked, { base: baseHead, commitHead: head, changed: [["src/image.bin", bytes]] });
      finishWithReceipt(setup, other, { base: baseHead, commitHead: head, changed: [["src/image.bin", Buffer.from([0, 255, 1, 3])]] });
      const frozen = await harness.cp.pipeline.freeze(run.runId);
      if (!frozen.allowed) throw new Error(frozen.message);
      const evidence = await readExecutionEvidence(harness.cp.db, { runId: run.runId, snapshot: frozen.value,
        snapshotDigest: candidateSnapshotDigest(frozen.value), contractDigest: run.contractDigest,
        verification: { results: [] } as unknown as VerificationReport, checkoutOf: () => harness.repoPath });
      const byExecution = new Map(evidence.receipts.map((receipt) => [receipt.executionId, receipt]));
      expect(byExecution.get(linked.executionId)).toMatchObject({ linked: true, mismatches: [] });
      expect(byExecution.get(other.executionId)).toMatchObject({ linked: false, mismatches: ["the receipt's diffDigest is not the frozen change's"] });
      expect(evidence.repositories[0]!.linkedExecutionIds).toEqual([linked.executionId]);
    } finally { harness.cp.close(); }
  }, 60_000);

  it("reads config files only inside the frozen tree, and names what it does not read", async () => {
    const setup = await prepareRun([
      npmCommand("linked", ["npm", "test"]),
      npmCommand("through-link", ["pnpm", "test"], "pkg"),
      npmCommand("status", ["git", "status", "--porcelain"]),
    ], (repoPath) => {
      // package.json is a link to a host file, and pkg/ a link out of the tree.
      symlinkSync("/etc/hosts", join(repoPath, "package.json"));
      symlinkSync("..", join(repoPath, "pkg"));
    });
    const { harness, run } = setup;
    try {
      startWorkBranch(harness.repoPath);
      writeFiles(harness.repoPath, { "src/app.js": APP_BYTES });
      commitAll(harness.repoPath, "make app() return 2");
      const frozen = await harness.cp.pipeline.freeze(run.runId);
      if (!frozen.allowed) throw new Error(frozen.message);
      const evidence = await readExecutionEvidence(harness.cp.db, { runId: run.runId, snapshot: frozen.value,
        snapshotDigest: candidateSnapshotDigest(frozen.value), contractDigest: run.contractDigest,
        verification: { results: [] } as unknown as VerificationReport, checkoutOf: () => harness.repoPath });
      const files = Object.fromEntries(evidence.commands.map((command) => [command.commandId, command.configFiles]));
      expect(files["linked"]).toMatchObject([{ path: "package.json", state: "NOT_A_REGULAR_FILE", content: "",
        detail: "a symbolic link; it is not followed" }]);
      // pkg/ is a link, so pkg/package.json is not in the tree; with it absent pnpm would search parents.
      expect(files["through-link"]).toEqual([]);
      expect(evidence.commands.find((command) => command.commandId === "through-link")!.configFileRule)
        .toBe("config file not resolved: pnpm searches parent directories");
      expect(files["status"]).toEqual([]);
      expect(evidence.commands.find((command) => command.commandId === "status")!.configFileRule)
        .toBe("no config-file rule for this command; its config files are omitted, not guessed");
      expect(JSON.stringify(evidence)).not.toMatch(/localhost|broadcasthost/);
    } finally { harness.cp.close(); }
  }, 60_000);

  it("#1223 R4: a package manager moved to another directory claims no config file, and says why", () => {
    expect(configFileRuleFor(["npm", "--prefix", "sub", "test"])).toEqual({ rule: "config file not resolved: argv selects a directory with --prefix", files: [] });
    expect(configFileRuleFor(["pnpm", "--filter=web", "test"])).toEqual({ rule: "config file not resolved: argv selects a directory with --filter", files: [] });
    expect(configFileRuleFor(["pnpm", "-C", "sub", "run", "lint"]).files).toEqual([]);
    // The plain forms are unchanged; arguments after `--` belong to the script.
    expect(configFileRuleFor(["npm", "test"])).toMatchObject({ rule: "npm reads <cwd>/package.json", files: ["package.json"] });
    expect(configFileRuleFor(["pnpm", "run", "lint", "--", "--prefix", "x"])).toMatchObject({ rule: "pnpm reads <cwd>/package.json", files: ["package.json"] });
  });

  it("refuses a '..' or absolute path before any read; a pinned manifest cannot carry one, a run-scoped command can", async () => {
    const repo = makeRepo({ "README.md": "fixture\n", "inner/run.js": "console.log(1);\n",
      "inner/token.js": `module.exports = "${GITHUB_TOKEN_SHAPE}";\n`,
      // A token across the stored cut: redacted whole first, so the cut keeps no prefix of it.
      "inner/long.js": `${"a ".repeat((CONFIG_FILE_CHAR_LIMIT - 10) / 2)}${GITHUB_TOKEN_SHAPE}\n` });
    const head = gitSync(repo, ["rev-parse", "HEAD"]);
    expect(await readConfigFile(repo, head, ".", "../outside.js")).toMatchObject({ state: "OUTSIDE_CANDIDATE_TREE", content: "",
      detail: "a '..' segment can leave the candidate tree" });
    expect(await readConfigFile(repo, head, "inner", "../../etc/hosts")).toMatchObject({ state: "OUTSIDE_CANDIDATE_TREE", content: "" });
    expect(await readConfigFile(repo, head, ".", "/etc/hosts")).toMatchObject({ state: "OUTSIDE_CANDIDATE_TREE", content: "",
      detail: "an absolute path is outside the candidate tree" });
    expect(await readConfigFile(repo, head, "inner", "./run.js")).toMatchObject({ path: "inner/run.js", state: "INCLUDED", content: "console.log(1);\n" });
    expect(await readConfigFile(repo, head, "inner", "token.js")).toMatchObject({ state: "INCLUDED", redacted: true,
      content: "module.exports = \"[redacted]\";\n" });
    const long = await readConfigFile(repo, head, "inner", "long.js");
    expect(long).toMatchObject({ state: "INCLUDED", redacted: true });
    expect(long.content).not.toContain(GITHUB_TOKEN_SHAPE.slice(0, 8));
  });
});

describe("official output is bounded, redacted and bound to its execution", () => {
  const binding = { candidateSnapshotDigest: `sha256:${"1".repeat(64)}`, contractDigest: `sha256:${"2".repeat(64)}`,
    commandId: "test", repositoryIdentity: "github:acme/fixture", exactHead: "a".repeat(40) };

  it("replaces a credential-shaped value before anything is stored", () => {
    const excerpt = verificationOutputExcerpt(binding, `ok ${GITHUB_TOKEN_SHAPE}\n`, `key sk-${"x".repeat(24)}\n`, false);
    expect(JSON.stringify(excerpt)).not.toContain(GITHUB_TOKEN_SHAPE);
    expect(JSON.stringify(excerpt)).not.toContain(`sk-${"x".repeat(24)}`);
    expect(excerpt).toMatchObject({ stdout: "ok [redacted]\n", stderr: "key [redacted]\n", redacted: true, truncated: false });
    // A cut through a credential keeps no part of it: the whole stream is redacted before any cut.
    const straddling = `${"x ".repeat((OUTPUT_EXCERPT_HEAD_CHARS - 10) / 2)} ${GITHUB_TOKEN_SHAPE} ${"y ".repeat(10_000)}\n`;
    const cut = verificationOutputExcerpt(binding, straddling, "", false);
    expect(cut.truncated).toBe(true);
    expect(cut.stdout).not.toContain(GITHUB_TOKEN_SHAPE.slice(0, 8));
  });

  it("#1223 P1: replaces a bare long-base64 value and one embedded in a line", () => {
    const bare = verificationOutputExcerpt(binding, LONG_BASE64, "", false);
    expect(bare).toMatchObject({ stdout: "[redacted]", redacted: true });
    const embedded = verificationOutputExcerpt(binding, "", `${EMBEDDED_LINE}\n`, false);
    expect(embedded).toMatchObject({ stderr: "key=[redacted] was printed by a test\n", redacted: true });
    // Hex digests have the same shape and are replaced too: over-redaction, marked as redaction.
    expect(verificationOutputExcerpt(binding, `digest ${"0a".repeat(32)}\n`, "", false)).toMatchObject({ stdout: "digest [redacted]\n", redacted: true });
  });

  it("#1223 P1-B: withholds the fragment at the sandbox's capture cut, which no shape can see whole", () => {
    // maxOutputBytes 1024: 965 bytes ending in whitespace, then the 60-character run cut to 59.
    const filler = `${"x ".repeat(482)} `;
    const run = `${"Ab9+/Zq7".repeat(7)}Ab9+`;
    const captured = `${filler}${run}`.slice(0, 1024);
    expect(captured.endsWith(run.slice(0, 59))).toBe(true);
    const excerpt = verificationOutputExcerpt(binding, captured, "partial stderr Ab9+", true);
    expect(excerpt).toMatchObject({ boundaryFragmentWithheld: true, stderr: "partial stderr " });
    expect(excerpt.stdout).not.toContain(run.slice(0, 8));
    expect(excerpt.stdout.endsWith("x  ")).toBe(true);
    // The sandbox's capture budget is shared by both streams, so a host's own stderr moves where stdout is
    // cut. At every cut through or before the run, the stored stdout is the captured prefix with its
    // trailing credential-alphabet run withheld: no fragment of the run survives.
    const printed = `${filler}${run}\nafter the cut\n`;
    for (let cut = filler.length - 10; cut <= filler.length + run.length; cut += 1) {
      const swept = verificationOutputExcerpt(binding, printed.slice(0, cut), "host warning\n", true).stdout;
      expect(swept, String(cut)).toBe(printed.slice(0, cut).replace(/\S+$/, ""));
      expect(swept, String(cut)).not.toMatch(/Ab9|Zq7/);
    }
    // #1223 R5: every character a shape accepts is in the cut alphabet, `~` of a bearer token included.
    const bearer = verificationOutputExcerpt(binding, "Bearer abcdefghij~klm", "", true);
    expect(bearer).toMatchObject({ boundaryFragmentWithheld: true, stdout: "Bearer " });
    // Uncut output keeps its last word.
    expect(verificationOutputExcerpt(binding, "Tests 3 passed", "", false)).toMatchObject({ stdout: "Tests 3 passed", boundaryFragmentWithheld: false });
  });

  it("the sandbox still drops a long-base64 environment value, now from the shared list", () => {
    const command = { ...fixtureManifest("x").verificationCommands[0]!, envAllowlist: ["TZ"] };
    expect(buildSandboxEnvironment(command, tempDir("acp-env-"), { TZ: "Ab9+/Zq7".repeat(8) }).TZ).toBeUndefined();
    expect(buildSandboxEnvironment(command, tempDir("acp-env-"), { TZ: "Etc/UTC" }).TZ).toBe("Etc/UTC");
  });

  it("an agent CLI's environment drops the same shapes, from the shared list", () => {
    vi.stubEnv("ACP_TEST_LONG_VALUE", "Ab9+/Zq7".repeat(8));
    vi.stubEnv("ACP_TEST_EMBEDDED_VALUE", `prefix ${GITHUB_TOKEN_SHAPE}`);
    vi.stubEnv("ACP_TEST_PLAIN_VALUE", "/opt/tools/bin");
    try {
      const env = runtimeEnvironment(["ACP_TEST_LONG_VALUE", "ACP_TEST_EMBEDDED_VALUE", "ACP_TEST_PLAIN_VALUE"], tempDir("acp-runtime-env-"));
      expect(env["ACP_TEST_LONG_VALUE"]).toBeUndefined();
      expect(env["ACP_TEST_EMBEDDED_VALUE"]).toBeUndefined();
      expect(env["ACP_TEST_PLAIN_VALUE"]).toBe("/opt/tools/bin");
    } finally { vi.unstubAllEnvs(); }
  });

  it("keeps the head and tail of oversized output and marks the cut", () => {
    const long = `HEAD-LINE\n${"x ".repeat(10_000)}\nTest Files  4 passed (4)\n`;
    const excerpt = verificationOutputExcerpt(binding, long, "", false);
    expect(excerpt.truncated).toBe(true);
    expect(excerpt.stdoutChars).toBe(long.length);
    expect(excerpt.stdout.startsWith("HEAD-LINE\n")).toBe(true);
    expect(excerpt.stdout.endsWith("Test Files  4 passed (4)\n")).toBe(true);
    expect(excerpt.stdout).toMatch(/\[\.\.\. \d+ characters omitted \.\.\.\]/);
    expect(excerpt.stdout.length).toBeLessThan(OUTPUT_EXCERPT_HEAD_CHARS + OUTPUT_EXCERPT_TAIL_CHARS + 64);
  });

  it("redacts a stored excerpt again before the review input, whatever it was stored with", () => {
    const stored = { ...verificationOutputExcerpt(binding, "PASS\n", "", false), stdout: `PASS ${LONG_BASE64}\n` };
    expect(shown(stored)).toMatchObject({ output: "RETAINED", stdout: "PASS [redacted]\n", redacted: true });
  });

  const report = (results: VerificationResultRecord[]): VerificationReport => ({ runId: "run", candidateSnapshotDigest: binding.candidateSnapshotDigest,
    contractDigest: binding.contractDigest, expectedInputs: results.length, observedInputs: results.length, results, status: "PASS", reasonCode: "OK", gaps: [] });
  const snapshot = { repositories: [{ identity: binding.repositoryIdentity, candidateHead: binding.exactHead }] } as unknown as CandidateSnapshot;
  const record = (output?: VerificationResultRecord["output"]): VerificationResultRecord => ({ commandId: "test", repositoryIdentity: binding.repositoryIdentity,
    source: "local", exactHead: binding.exactHead, startedAt: "t", endedAt: "t", exitCode: 0, outputDigest: "sha256:o", outputTruncated: false,
    status: "PASS", reasonCode: null, ...(output === undefined ? {} : { output }) });
  const shown = (output?: VerificationResultRecord["output"]): OutputEvidence => {
    const result = record(output);
    return outputEvidence({ snapshot, snapshotDigest: binding.candidateSnapshotDigest, contractDigest: binding.contractDigest, verification: report([result]) }, result);
  };

  it("says not retained for a result stored without output, and shows none", () => {
    expect(shown()).toMatchObject({ output: "NOT_RETAINED", stdout: "", stderr: "",
      statement: "output not retained: this result was recorded without its output, and none is shown or reconstructed" });
  });

  it("omits output bound to another snapshot, contract or head", () => {
    const own = verificationOutputExcerpt(binding, "PASS 3 tests\n", "", false);
    expect(shown(own)).toMatchObject({ output: "RETAINED", stdout: "PASS 3 tests\n" });
    for (const other of [{ candidateSnapshotDigest: `sha256:${"9".repeat(64)}` }, { contractDigest: `sha256:${"8".repeat(64)}` },
      { exactHead: "b".repeat(40) }, { commandId: "lint" }]) {
      expect(shown({ ...own, ...other }), JSON.stringify(other)).toMatchObject({ output: "NOT_THIS_EXECUTION", stdout: "", stderr: "",
        statement: "the stored output is not bound to this snapshot, contract, command and candidate head; it is omitted" });
    }
  });
});

describe("the execution evidence stays inside the reviewer budget", () => {
  const big = (): ExecutionEvidence => ({
    commandSource: "the pinned manifest sha256:x, profile standard",
    commands: Array.from({ length: 6 }, (_, i) => ({ commandId: `c${i}`, argv: ["npm", "run", `c${i}`], cwd: ".", required: true,
      repositoryRole: "primary", repository: "github:acme/fixture", candidateHead: "a".repeat(40), configFileRule: "npm reads <cwd>/package.json",
      configFiles: [{ path: "package.json", state: "INCLUDED" as const, detail: null, chars: 7_000, redacted: false, truncated: false, content: "p\"\n".repeat(2_000) }] })),
    results: Array.from({ length: 6 }, (_, i) => ({ commandId: `c${i}`, repositoryIdentity: "github:acme/fixture", source: "local", exactHead: "a".repeat(40),
      status: "PASS", exitCode: 0, reasonCode: null, candidateSnapshotDigest: "s", contractDigest: "c", outputDigest: "o", captureTruncated: false,
      boundaryFragmentWithheld: false,
      output: "RETAINED" as const, statement: null, stdoutChars: 4_000, stderrChars: 0, redacted: false, truncated: false,
      stdout: `start\n${"t".repeat(3_990)}\nTests 9 passed\n`, stderr: "" })),
    repositories: [{ repository: "github:acme/fixture", baseHead: "b".repeat(40), candidateHead: "a".repeat(40), linkedExecutionIds: ["e0"] }],
    receipts: Array.from({ length: 30 }, (_, i) => ({ runId: "run", taskId: `t${i}`, executionId: `e${i}`, status: "SUCCEEDED",
      repository: "github:acme/fixture", baseHead: "b".repeat(40), commitHead: "a".repeat(40), diffDigest: "d", linked: i === 0, mismatches: i === 0 ? [] : ["m"] })),
    receiptsNotListed: { outsideCandidateHistory: 0, notACandidateRepository: 0, noCommitReceipt: 0, overListLimit: 0, unchecked: 0 },
  });

  it("charges no more than its budget beyond its budget-0 rendering, and marks every cut", () => {
    const evidence = big();
    const bare = executionEvidenceSection(evidence, 0);
    expect(bare.used).toBe(0);
    expect(bare.lines.join("\n")).toContain("This execution evidence is incomplete: it was cut for size.");
    for (const budget of [50, 400, 2_000, 9_000, 24_000]) {
      const section = executionEvidenceSection(evidence, budget);
      expect(section.lines.join("\n").length - bare.lines.join("\n").length, `budget ${budget}`).toBeLessThanOrEqual(budget);
      expect(section.used).toBeLessThanOrEqual(budget);
      const doc = JSON.parse(section.lines.join("\n").split("```json\n")[1]!.split("\n```")[0]!) as RenderedExecution;
      expect(doc.cutForSize).toBe(true);
      expect(section.lines).toContain("This execution evidence is incomplete: it was cut for size. The listed and total counts and every truncated mark say what is missing; it establishes nothing about what is not shown.");
      const cutText = [...doc.officialResults.results, ...doc.verificationCommands.commands.flatMap((command) => command.configFiles)]
        .some((item) => item["truncated"] === true);
      expect(cutText || doc.officialResults.listed < 6 || doc.receipts.receipts.length < 30).toBe(true);
    }
  });

  it("is whole and unmarked when it fits", () => {
    const evidence = big();
    const section = executionEvidenceSection(evidence, 1_000_000);
    const doc = JSON.parse(section.lines.join("\n").split("```json\n")[1]!.split("\n```")[0]!) as RenderedExecution;
    expect(doc.cutForSize).toBe(false);
    expect(doc.officialResults.results.map((result) => result["stdout"])).toEqual(evidence.results.map((result) => result.stdout));
    expect(section.lines.join("\n")).not.toContain("cut for size");
  });

  it("leaves the rest of the packet's room to the tree and task listings", async () => {
    const setup = await prepareRun();
    try {
      const evidence = big();
      const bare = candidateEvidenceSection(setup.harness.cp.db, setup.run.runId, [], evidence, 0).join("\n").length;
      for (const budget of [1_000, 30_000, 64_000]) {
        const full = candidateEvidenceSection(setup.harness.cp.db, setup.run.runId, [], evidence, budget).join("\n").length;
        expect(full - bare, `budget ${budget}`).toBeLessThanOrEqual(budget);
      }
    } finally { setup.harness.cp.close(); }
  });
});

describe("#1223 P1-A: the audit log and artifact store exempt only exact ACP-generated field shapes", () => {
  const hex64 = "0123456789abcdef".repeat(4);
  const body = Buffer.from("x".repeat(120)).toString("base64");

  it("refuses a long-base64 run in any other string, free text included", () => {
    expect(credentialBearingField({ detail: LONG_BASE64 })).toBe("detail");
    expect(credentialBearingField({ detail: `printed ${LONG_BASE64} here` })).toBe("detail");
    // A digest embedded in free text is not an exact field: it is checked like any text.
    expect(credentialBearingField({ detail: `digest sha256:${hex64}` })).toBe("detail");
    // A staged body anywhere but its known key path is not exempt either.
    expect(credentialBearingField({ nested: { bodyBase64: body } })).toBe("bodyBase64");
  });

  it("accepts the exact generated shapes, and only those skip only the long-base64 shape", () => {
    expect(credentialBearingField({ digest: `sha256:${hex64}`, head: hex64.slice(0, 40), eventId: hex64, bodyBase64: body,
      context: { originalRecords: { files: [{ bodyBase64: body }] } } })).toBeNull();
    // Identifiers ACP builds around a 64-hex digest, as whole values.
    for (const id of [`acp-notice:${hex64}`, `repair:sha256:${hex64}`, `fixture-project:#manifest/sha256:${hex64}`, `buzz:buzz-message:${hex64}#1`]) {
      expect(credentialBearingField({ id }), id).toBeNull();
    }
    expect(credentialBearingField({ id: `acp-notice:${LONG_BASE64}` })).toBe("id");
    // A handoff decision ACP serializes is read as a record: its genesis bodies pass, other text does not.
    const decision = (extra: Record<string, unknown>) => JSON.stringify({ genesis: { files: [{ contentBase64: body }] }, ...extra });
    expect(credentialBearingField({ handoff: { recentDecisions: [decision({ genesisDigest: `sha256:${hex64}` })] } })).toBeNull();
    expect(credentialBearingField({ handoff: { recentDecisions: [decision({ note: LONG_BASE64 })] } })).toBe("recentDecisions");
    // Every other shape still applies to an exempt field shape.
    expect(credentialBearingField({ bodyBase64: Buffer.from(GITHUB_TOKEN_SHAPE).toString("base64") })).toBeNull();
    expect(credentialBearingField({ bodyBase64: `${body}${GITHUB_TOKEN_SHAPE}` })).toBe("bodyBase64");
  });

  it("reads the egress proxy's own log as records: its exact digest field passes, anything else is checked whole", () => {
    const start = JSON.stringify({ t: 1, verdict: "START", port: 9000, pid: 1, allowlistDigest: `sha256:${hex64}` });
    expect(credentialBearingField({ egress: `${start}\n` })).toBeNull();
    expect(credentialBearingField({ egressEvidence: [{ jsonl: `${start}\n` }] })).toBeNull();
    expect(credentialBearingField({ egress: `${start}\n${JSON.stringify({ t: 2, verdict: "ALLOW", host: LONG_BASE64 })}\n` })).toBe("egress");
    expect(credentialBearingField({ egress: `${start}\nnot json ${LONG_BASE64}\n` })).toBe("egress");
    // The same text under any other key is free text.
    expect(credentialBearingField({ note: `${start}\n` })).toBe("note");
  });

  it("#1223 R3: a 64-hex run inside a whitespace-free free-text value gets every shape; an exact id does not", () => {
    expect(hasCredentialShape(EXPOSED_HEX)).toBe(true);
    expect(credentialBearingField({ detail: EXPOSED_HEX })).toBe("detail");
    expect(credentialBearingField({ digest: `sha256:${hex64}`, eventId: hex64 })).toBeNull();
    const core = makeCore();
    try {
      expect(core.audit.record({ kind: "TEST_EXPOSED_HEX", evidence: { detail: EXPOSED_HEX, digest: `sha256:${hex64}` } }).allowed).toBe(true);
      expect(core.audit.byKind("TEST_EXPOSED_HEX")[0]!.evidence).toEqual({ detail: "exposed=[redacted]", digest: `sha256:${hex64}` });
    } finally { core.db.close(); }
  });

  it("#1223 R4: an ACP id's caller-named part is checked against every shape; a real manifest id still stores", async () => {
    const forged = `${"Ab9Zq7x2".repeat(10)}:#manifest/sha256:${hex64}`;
    const real = `myeotnyeon:#manifest/sha256:${hex64}`;
    expect(credentialBearingField({ detail: forged })).toBe("detail");
    expect(credentialBearingField({ id: real })).toBeNull();
    // Each other format's variable part is bounded to ACP's own grammar.
    expect(credentialBearingField({ id: `bootstrap-review-retry:run_${"a".repeat(24)}:1:sha256:${hex64}:29` })).toBeNull();
    expect(credentialBearingField({ id: `bootstrap-review-retry:run_${"a".repeat(64)}:1:sha256:${hex64}:29` })).toBe("id");
    expect(credentialBearingField({ id: `buzz:buzz-message:${hex64}#${"1".repeat(60)}` })).toBe("id");
    const core = makeCore();
    try {
      expect(core.audit.record({ kind: "TEST_FORGED_ID", evidence: { detail: forged, digest: real } }).allowed).toBe(true);
      expect(core.audit.byKind("TEST_FORGED_ID")[0]!.evidence).toEqual({ detail: `[redacted]:#manifest/sha256:[redacted]`, digest: real });
    } finally { core.db.close(); }
  });

  it("#1223 CI: a canonical CTO restore challenge id is an ACP id; a secret in that field is still refused", () => {
    const core = makeCore();
    try {
      // The id agentcpd's restoreChallengeId makes, recorded under the unknown audit key `challengeId`.
      const challengeId = `acp-restore-challenge:sha256:${hex64}`;
      expect(core.audit.record({ kind: "TEST_RESTORE_CHALLENGE", evidence: { challengeId } }).allowed).toBe(true);
      expect(core.audit.byKind("TEST_RESTORE_CHALLENGE")[0]!.evidence).toEqual({ challengeId });
      for (const secret of [`acp-restore-challenge:${LONG_BASE64}`, `acp-restore-challenge:sha256:${hex64}${"A".repeat(8)}`]) {
        expect(core.audit.record({ kind: "TEST_RESTORE_CHALLENGE_FORGED", evidence: { challengeId: secret } }).allowed, secret).toBe(false);
      }
      expect(JSON.stringify(core.audit.byKind("TEST_RESTORE_CHALLENGE_FORGED").map((row) => row.evidence))).not.toContain(LONG_BASE64);
    } finally { core.db.close(); }
  });

  it("#1223 review P1: a location is read per segment only against the store's own configuration and stored facts, never a caller's", async () => {
    // The macOS runner's temp root has no `-` or `_`, so `/private/var/folders/nj/<30>/T/acp` is a
    // 60-character base64-alphabet run, while no segment of it is.
    const ciRoot = "/private/var/folders/nj/vtw8zd2j31d1gdrtntc5y4600000gn/T/acp-repo-Y0VU07";
    const other = "/private/var/folders/nj/vtw8zd2j31d1gdrtntc5y4600000gn/T/acp-other-Q1W2E3";
    const nonexistent = `/${LONG_BASE64}`; // the reviewer's R: "/" + "Ab9+/Zq7".repeat(10)
    const gateId = `acp:run_${"a".repeat(24)}:sha256:${hex64}:sha256:${hex64}`;
    const runId = `run_${"a".repeat(24)}`;
    const otherRun = `run_${"b".repeat(24)}`;
    const workRoot = join(ciRoot, "factory");
    const core = makeCore();
    try {
      // Stored facts the stores read themselves: registry rows (one of them a run's temporary binding).
      const register = (identity: string, checkout: string, temporaryForRun: string | null = null) => core.db.run(
        `INSERT INTO repositories (repository_id, identity, checkout_path, registration, temporary_for_run, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [`repo_${identity.length}_${checkout.length}_${temporaryForRun ?? "x"}`, identity, checkout,
          temporaryForRun === null ? "REGISTERED" : "TEMPORARY", temporaryForRun, core.clock.nowIso()]);
      register(`local:${ciRoot}`, ciRoot, runId);
      register("github:acme/fixture", join(other, "clone"));
      const facts = registryView(core.db);
      const site = (writer: string, extra: Record<string, unknown> = {}) =>
        ({ writer, runId, registry: facts, locations: { repoFactoryWorkRoot: workRoot }, ...extra });

      // REPO_FACTORY_RESULT: the producer's builder under the configured work root and the result's run,
      // or the registry's stored record of the result's identity there. Nothing a caller hands over.
      const factory = (path: string, identity = "github:acme/other") => ({ repositories: [{ role: "primary", identity, proposedCheckoutPath: path }] });
      const workDir = join(workRoot, runId);
      for (const path of [repositoryCheckoutPath(workDir, "primary"), attemptCheckoutPath(workDir, "primary", 2)]) {
        expect(credentialBearingField(factory(path), 0, [], site("REPO_FACTORY_RESULT")), path).toBeNull();
      }
      expect(credentialBearingField(factory(join(other, "clone"), "github:acme/fixture"), 0, [], site("REPO_FACTORY_RESULT"))).toBeNull();
      for (const [content, at] of [
        [factory(`${nonexistent}/repositories/primary`, "github:other/unregistered"), site("REPO_FACTORY_RESULT")], // the reviewer's repro
        [factory(repositoryCheckoutPath(workDir, "primary")), site("REPO_FACTORY_RESULT", { locations: {} })], // no work root configured
        [factory(repositoryCheckoutPath(join(other, runId), "primary")), site("REPO_FACTORY_RESULT")], // another work root
        [factory(repositoryCheckoutPath(join(workRoot, otherRun), "primary")), site("REPO_FACTORY_RESULT")], // another run's
        [factory(join(workDir, "elsewhere")), site("REPO_FACTORY_RESULT")], // under it, not a checkout the producer builds
        [factory(join(other, "clone"), "github:other/unregistered"), site("REPO_FACTORY_RESULT")], // an unregistered identity
        [factory(repositoryCheckoutPath(workDir, "primary")), site("HANDOFF")], // another writer
      ] as const) {
        expect(credentialBearingField(content, 0, [], at), JSON.stringify(content)).toBe("proposedCheckoutPath");
      }

      // Activation bindings and frozen or verified identities: the registry's stored rows.
      const binding = (identity: string, checkoutPath: string) => ({ localBindings: [{ identity, checkoutPath, repositoryRole: "primary" }] });
      expect(credentialBearingField(binding(`local:${ciRoot}`, ciRoot), 0, [], site("BOOTSTRAP_ACTIVATION_RESULT"))).toBeNull();
      expect(credentialBearingField(binding(`local:${other}`, ciRoot), 0, [], site("BOOTSTRAP_ACTIVATION_RESULT"))).toBe("identity");
      expect(credentialBearingField(binding("github:acme/fixture", ciRoot), 0, [], site("BOOTSTRAP_ACTIVATION_RESULT"))).toBe("checkoutPath");
      const snapshot = { repositories: [{ identity: `local:${ciRoot}` }] };
      const verification = { results: [{ repositoryIdentity: `local:${ciRoot}`, output: { repositoryIdentity: `local:${ciRoot}` } }] };
      expect(credentialBearingField(snapshot, 0, [], site("CANDIDATE_SNAPSHOT"))).toBeNull();
      expect(credentialBearingField(verification, 0, [], site("VERIFICATION"))).toBeNull();
      expect(credentialBearingField(snapshot, 0, [], site("CANDIDATE_SNAPSHOT", { runId: otherRun }))).toBe("identity");
      expect(credentialBearingField({ repositories: [{ identity: `local:${other}` }] }, 0, [], site("CANDIDATE_SNAPSHOT"))).toBe("identity");
      expect(credentialBearingField({ results: [{ repositoryIdentity: `local:${nonexistent}` }] }, 0, [], site("VERIFICATION"))).toBe("repositoryIdentity");

      // The allocation's clone and the observations that must equal it: under the configured resident home.
      const home = join(ciRoot, "home");
      const provisioning = (clone: string) => ({ provisioning: {
        allocation: { projectId: "resident-test", repositoryIdentity: "github:acme/fixture", clonePath: clone },
        observations: { checkout: { path: clone }, resident: { cwd: clone } } } });
      const clone = residentClonePath(home, "github:acme/fixture");
      const atHome = (residentHome: string | null, path: string, writer = "BOOTSTRAP_ACTIVATION_RESULT") =>
        ({ writer, locations: { residentHome }, record: provisioning(path) });
      expect(credentialBearingField(provisioning(clone), 0, [], atHome(home, clone))).toBeNull();
      for (const [path, at] of [[clone, atHome(null, clone)], [clone, atHome(join(other, "home"), clone)],
        [join(home, "projects", "other"), atHome(home, join(home, "projects", "other"))], [clone, atHome(home, clone, "HANDOFF")]] as const) {
        expect(credentialBearingField(provisioning(path), 0, [], at), path).toBe("clonePath");
      }

      // No bypass by name: any `*Path`/`*File` field elsewhere is read whole.
      expect(credentialBearingField({ fooPath: nonexistent }, 0, [], { writer: "HANDOFF" })).toBe("fooPath");
      expect(credentialBearingField({ keyFile: nonexistent }, 0, [], { writer: "BOOTSTRAP_ACTIVATION_RESULT" })).toBe("keyFile");

      // Through the stores themselves, which take no location from their caller.
      const artifacts = new ArtifactStore(core.db, core.clock, { repoFactoryWorkRoot: workRoot });
      const audit = new AuditLog(core.db, core.clock, { repoFactoryWorkRoot: workRoot });
      const repro = factory(`${nonexistent}/repositories/primary`, "github:other/unregistered");
      expect(() => artifacts.put(runId, "REPO_FACTORY_RESULT", repro)).toThrow("contains a credential");

      const stored = (kind: string) => audit.byKind(kind).at(-1)!.evidence;
      // A consumed grant: inside a root stored for its repository (here the registry's checkout).
      const grant = (resolvedPath: string, targetWorktreeId: string, repositoryIdentity: string) =>
        ({ resolvedPath, targetWorktreeId, repositoryIdentity });
      const normal = grant(join(ciRoot, "src", "app.js"), ciRoot, `local:${ciRoot}`);
      expect(audit.record({ kind: "MANAGED_WRITE_GUARD_CONSUMED", runId, evidence: normal }).allowed).toBe(true);
      expect(stored("MANAGED_WRITE_GUARD_CONSUMED")).toEqual(normal);
      for (const evidence of [
        grant(nonexistent, nonexistent, `local:${nonexistent}`), // the reviewer's repro
        grant(join(other, "x"), other, `local:${other}`), // an unregistered identity, so no stored root
        grant(`${ciRoot}/../acp-other-Q1W2E3/x`, `${ciRoot}/../acp-other-Q1W2E3`, `local:${ciRoot}/..`), // not normalized
      ]) {
        expect(audit.record({ kind: "MANAGED_WRITE_GUARD_CONSUMED", runId, evidence }).allowed).toBe(true);
        for (const [key, value] of Object.entries(stored("MANAGED_WRITE_GUARD_CONSUMED"))) expect(value, key).toContain("[redacted]");
      }
      // Containment is at a `/` boundary of the stored root string: a sibling sharing its prefix is outside.
      expect(audit.record({ kind: "MANAGED_WRITE_GUARD_CONSUMED", runId,
        evidence: grant(`${ciRoot}-sibling/x`, `${ciRoot}-sibling`, `local:${ciRoot}`) }).allowed).toBe(true);
      expect(stored("MANAGED_WRITE_GUARD_CONSUMED")["resolvedPath"]).toContain("[redacted]");
      expect(stored("MANAGED_WRITE_GUARD_CONSUMED")["targetWorktreeId"]).toContain("[redacted]");
      expect(audit.record({ kind: "MANAGED_WRITE_GUARD", runId, evidence: normal }).allowed).toBe(true);
      expect(stored("MANAGED_WRITE_GUARD")["resolvedPath"]).toContain("[redacted]"); // another writer

      // A registration: the toplevel the registry stored, and `local:` with it.
      const registration = { identity: `local:${ciRoot}`, checkoutPath: ciRoot };
      for (const kind of ["REPOSITORY_REGISTERED", "REPOSITORY_TEMPORARY_BINDING"]) {
        expect(audit.record({ kind, evidence: registration }).allowed).toBe(true);
        expect(stored(kind)).toEqual(registration);
        expect(audit.record({ kind, evidence: { identity: `local:${other}`, checkoutPath: other } }).allowed).toBe(true);
        expect(stored(kind)).toEqual({ identity: expect.stringContaining("[redacted]"), checkoutPath: expect.stringContaining("[redacted]") });
        expect(audit.record({ kind, evidence: { identity: `local:${nonexistent}`, checkoutPath: ciRoot } }).allowed).toBe(true);
        expect(stored(kind)["identity"]).toContain("[redacted]");
      }

      // The gate's external id stores only as the exact whole value; extra tokens make it free text.
      expect(audit.record({ kind: "GATE_REJECTED", evidence: { observedExternalId: gateId } }).allowed).toBe(true);
      expect(audit.byKind("GATE_REJECTED")[0]!.evidence).toEqual({ observedExternalId: gateId });
      for (const forged of [`${gateId} extra`, `x ${gateId}`, `${gateId}:sha256:${hex64}`, `acp:${LONG_BASE64}`]) {
        expect(audit.record({ kind: "GATE_REJECTED_FORGED", evidence: { observedExternalId: forged } }).allowed, forged).toBe(false);
      }
      expect(audit.record({ kind: "TEST_UNVERIFIED_PATH", evidence: { fooPath: nonexistent } }).allowed).toBe(false);
      expect(audit.record({ kind: "TEST_UNVERIFIED_PATH", evidence: { lock: nonexistent } }).allowed).toBe(false);
    } finally { core.db.close(); }

    // The earlier second bypass, through the real registry: a remote-less checkout registered under a
    // declared `local:` identity naming another directory that holds the secret. The registry still admits
    // the declaration; its audit record does not keep the identity, which is not `local:` and that checkout.
    const setup = await prepareRun();
    const { harness, run } = setup;
    try {
      // The reviewer's repro: an execution admitted with a worktree that does not exist. A task
      // execution's worktree is a path its caller supplied, so naming that receipt gives a grant no root.
      const opened = openExecution(setup, "receipt-root", { worktreeId: nonexistent });
      expect(harness.cp.db.get<{ worktree_id: string }>(`SELECT worktree_id FROM task_executions WHERE execution_id = ?`,
        [opened.executionId])?.worktree_id).toBe(nonexistent);
      const consumed = (evidence: Record<string, unknown>) => {
        expect(harness.cp.audit.record({ kind: "MANAGED_WRITE_GUARD_CONSUMED", runId: run.runId, evidence }).allowed).toBe(true);
        return harness.cp.audit.byKind("MANAGED_WRITE_GUARD_CONSUMED").at(-1)!.evidence;
      };
      const viaReceipt = consumed({ repositoryIdentity: setup.identity, taskReceiptId: opened.executionId,
        resolvedPath: `${nonexistent}/src/a.js`, targetWorktreeId: nonexistent });
      expect(viaReceipt["resolvedPath"]).toContain("[redacted]");
      expect(viaReceipt["targetWorktreeId"]).toContain("[redacted]");
      // A verification tree the engine recorded for the run is a root: a grant inside it is kept whole.
      const tree = join(other, "worktrees", `verify-${run.runId}-test`);
      harness.cp.db.run(
        `INSERT INTO verification_worktrees
           (worktree_id, run_id, command_id, candidate_snapshot_digest, repository_identity, repository_checkout_path,
            worktree_path, head, owner_session_id, owner_binding_generation, owner_role_key, state, created_at)
         VALUES (?, ?, 'test', 'sha256:test', ?, ?, ?, 'head', ?, ?, 'owner', 'CREATING', ?)`,
        [`verify-${run.runId}-test`, run.runId, setup.identity, harness.repoPath, tree, run.ownerSessionId,
          run.ownerBindingGeneration, harness.cp.clock.nowIso()]);
      const inTree = { repositoryIdentity: setup.identity, resolvedPath: tree, targetWorktreeId: tree };
      expect(consumed(inTree)).toEqual(inTree);
      // ...for that run only.
      expect(harness.cp.audit.record({ kind: "MANAGED_WRITE_GUARD_CONSUMED", runId: otherRun, evidence: inTree }).allowed).toBe(true);
      expect(harness.cp.audit.byKind("MANAGED_WRITE_GUARD_CONSUMED").at(-1)!.evidence["targetWorktreeId"]).toContain("[redacted]");

      // The reviewer's symlink swap: a registered checkout P renamed and replaced by a link to T, a path
      // that holds the secret. The root is the string the registry stored, never resolved again, so T
      // gains nothing, before the swap or after it.
      const swapped = makeRepo({ "README.md": "# swapped\n" });
      const registeredSwap = await harness.cp.repositories.register({ checkoutPath: swapped });
      expect(registeredSwap.allowed).toBe(true);
      const swapIdentity = registeredSwap.allowed ? registeredSwap.value.identity : "";
      const target = join(realpathSync(tempDir("acp-swap-target-")), ...LONG_BASE64.split("/"));
      mkdirSync(join(target, "src"), { recursive: true });
      const viaSwap = { repositoryIdentity: swapIdentity, resolvedPath: join(target, "src", "a.js"), targetWorktreeId: target };
      for (const phase of ["before", "after"]) {
        if (phase === "after") {
          renameSync(swapped, `${swapped}.moved`);
          symlinkSync(target, swapped, "dir");
        }
        const kept = consumed(viaSwap);
        expect(kept["resolvedPath"], phase).toContain("[redacted]");
        expect(kept["targetWorktreeId"], phase).toContain("[redacted]");
      }
      // The stored checkout string itself still is a root.
      const inCheckout = { repositoryIdentity: swapIdentity, resolvedPath: join(registeredSwap.allowed ? registeredSwap.value.checkoutPath : "", "src", "a.js") };
      expect(consumed(inCheckout)).toEqual(inCheckout);

      // No laundering through an identical stored row: a row a raw writer left is not admission, and
      // every put is checked before an identical row is looked up.
      const repro = { repositories: [{ role: "primary", identity: "github:other/unregistered", proposedCheckoutPath: `${nonexistent}/repositories/primary` }] };
      expect(() => harness.cp.artifacts.put(run.runId, "REPO_FACTORY_RESULT", repro)).toThrow("contains a credential");
      harness.cp.db.run(
        `INSERT INTO run_artifacts (artifact_id, run_id, kind, digest, candidate_snapshot_digest, content_json, produced_by, created_at)
         VALUES ('art_raw_repro', ?, 'REPO_FACTORY_RESULT', ?, NULL, ?, 'service', ?)`,
        [run.runId, digestArtifactContent("REPO_FACTORY_RESULT", repro, null), JSON.stringify(repro), harness.cp.clock.nowIso()]);
      expect(() => harness.cp.artifacts.put(run.runId, "REPO_FACTORY_RESULT", repro)).toThrow("contains a credential");

      const secretDir = join(realpathSync(tempDir("acp-secret-")), ...LONG_BASE64.split("/"));
      mkdirSync(secretDir, { recursive: true });
      const unrelated = makeRepo({ "README.md": "# unrelated\n" });
      expect((await harness.cp.repositories.register({ checkoutPath: unrelated, identity: `local:${secretDir}` })).allowed).toBe(true);
      const registered = harness.cp.audit.byKind("REPOSITORY_REGISTERED").at(-1)!.evidence;
      expect(JSON.stringify(registered)).not.toContain(LONG_BASE64);
      expect(registered["identity"]).toContain("[redacted]");
      // A checkout whose own canonical toplevel is a long run registers, and its record is kept whole.
      const longRun = join(realpathSync(tempDir("acp-long-")), "abcdefghij1234567890", "abcdefghij1234567890", "abcdefghij1234567890");
      mkdirSync(longRun, { recursive: true });
      gitSync(longRun, ["init", "-q"]);
      expect(longRun).toMatch(/[A-Za-z0-9+/]{60,}/);
      expect((await harness.cp.repositories.register({ checkoutPath: longRun })).allowed).toBe(true);
      expect(harness.cp.audit.byKind("REPOSITORY_REGISTERED").at(-1)!.evidence)
        .toEqual({ identity: `local:${longRun}`, checkoutPath: longRun, role: "primary" });
    } finally { harness.cp.close(); }
  });

  it("#1223 CEO: an approved writer-field pair reads per segment only at the location its production contract computes", () => {
    const ciRoot = "/private/var/folders/nj/vtw8zd2j31d1gdrtntc5y4600000gn/T/acp-harness-Y0VU07";
    const secretRoot = `/opt/${"Ab9+Zq7x".repeat(8)}`;
    // The allocator's socket, under the state root, for the `projectId` beside it (built by the allocator's own function).
    const allocation = (root: string, projectId = "resident-test") =>
      ({ provisioning: { allocation: { projectId: "resident-test", socketPath: residentSessionSocket(root, projectId) } } });
    const activation = (stateRoot: string | null) => ({ writer: "BOOTSTRAP_ACTIVATION_RESULT", locations: { stateRoot } });
    expect(credentialBearingField(allocation(ciRoot), 0, [], activation(ciRoot))).toBeNull();
    // No provenance: no state root known, another root, another project's name, another writer, a secret segment.
    expect(credentialBearingField(allocation(ciRoot), 0, [], activation(null))).toBe("socketPath");
    expect(credentialBearingField(allocation(ciRoot), 0, [], activation(`${ciRoot}x`))).toBe("socketPath");
    expect(credentialBearingField(allocation(ciRoot, "other"), 0, [], activation(ciRoot))).toBe("socketPath");
    expect(credentialBearingField(allocation(ciRoot), 0, [], { writer: "HANDOFF", locations: { stateRoot: ciRoot } })).toBe("socketPath");
    expect(credentialBearingField(allocation(secretRoot), 0, [], activation(secretRoot))).toBe("socketPath");

    // The resident's key file (its location only) and boot packet, under the resident home, for the `projectId` beside them.
    const home = join(ciRoot, "home");
    const atHome = (residentHome: string | null) => ({ writer: "BOOTSTRAP_ACTIVATION_RESULT", locations: { residentHome } });
    const resident = (root: string, projectId = "resident-test") => ({ provisioning: { allocation: { projectId: "resident-test",
      privateKeyFile: residentPrivateKeyFile(root, projectId), bootPacket: residentBootPacket(root, projectId) } } });
    expect(resident(home).provisioning.allocation.privateKeyFile).toMatch(/[A-Za-z0-9+/]{60,}/);
    expect(credentialBearingField(resident(home), 0, [], atHome(home))).toBeNull();
    for (const field of ["privateKeyFile", "bootPacket"] as const) {
      const only = (root: string, projectId?: string) =>
        ({ provisioning: { allocation: { projectId: "resident-test", [field]: resident(root, projectId).provisioning.allocation[field] } } });
      // No provenance: no home known, another home, another project's name, another writer, a secret segment.
      expect(credentialBearingField(only(home), 0, [], atHome(null)), field).toBe(field);
      expect(credentialBearingField(only(home), 0, [], atHome(`${home}x`)), field).toBe(field);
      expect(credentialBearingField(only(home, "other"), 0, [], atHome(home)), field).toBe(field);
      expect(credentialBearingField(only(home), 0, [], { writer: "HANDOFF", locations: { residentHome: home } }), field).toBe(field);
      expect(credentialBearingField(only(secretRoot), 0, [], atHome(secretRoot)), field).toBe(field);
    }

    // A run's GitHub ledger, `<work root>/<runId>/github-ledger/<role>.json`, for the run the record is filed under.
    const workRoot = join(ciRoot, "repo-factory");
    const runId = `run_${"a".repeat(24)}`;
    const otherRun = `run_${"b".repeat(24)}`;
    const ledger = join(workRoot, runId, "github-ledger", "primary.json");
    const receipt = (ledgerPath: string) => ({ preconditionsChecked: [{ precondition: "p", satisfied: true, evidence: { ledgerPath } }] });
    const repair = (run: string | null, root: string | null) => ({ writer: "REPAIR_RECEIPT", runId: run, locations: { repoFactoryWorkRoot: root } });
    expect(credentialBearingField(receipt(ledger), 0, [], repair(runId, workRoot))).toBeNull();
    // No provenance: another run, no work root known, another work root, not a ledger name, a secret segment.
    expect(credentialBearingField(receipt(ledger), 0, [], repair(otherRun, workRoot))).toBe("ledgerPath");
    expect(credentialBearingField(receipt(ledger), 0, [], repair(runId, null))).toBe("ledgerPath");
    expect(credentialBearingField(receipt(ledger), 0, [], repair(runId, ciRoot))).toBe("ledgerPath");
    expect(credentialBearingField(receipt(join(workRoot, runId, "github-ledger", "primary.txt")), 0, [], repair(runId, workRoot))).toBe("ledgerPath");
    expect(credentialBearingField(receipt(join(secretRoot, runId, "github-ledger", "primary.json")), 0, [], repair(runId, secretRoot))).toBe("ledgerPath");

    const core = makeCore();
    try {
      const audit = new AuditLog(core.db, core.clock, { repoFactoryWorkRoot: workRoot });
      const refusal = (ledgerPath: string) => ({ operationId: "release_bootstrap_reservation",
        preconditions: [{ precondition: "p", satisfied: false, evidence: { cause: "LEDGER_MISSING", ledgerPath } }] });
      expect(audit.record({ kind: "REPAIR_REFUSED", runId, evidence: refusal(ledger) }).allowed).toBe(true);
      expect(audit.byKind("REPAIR_REFUSED")[0]!.evidence).toEqual(refusal(ledger));
      // The same value filed under another run, by a store with no work root, or by another writer.
      expect(audit.record({ kind: "REPAIR_REFUSED", runId: otherRun, evidence: refusal(ledger) }).allowed).toBe(false);
      expect(core.audit.record({ kind: "REPAIR_REFUSED", runId, evidence: refusal(ledger) }).allowed).toBe(false);
      expect(audit.record({ kind: "TEST_REPAIR_REFUSED", runId, evidence: refusal(ledger) }).allowed).toBe(false);

      // The served entrypoint: exactly the one the daemon resolved for itself at startup and the store was
      // constructed with, whose file still has the `entrypointSha256` recorded beside it.
      const canonical = join(realpathSync(tempDir("acp-served-")), "abcdefghij1234567890", "abcdefghij1234567890", "abcdefghij1234567890");
      const daemonDir = join(canonical, `generation-${hex64.slice(0, 40)}`, "dist", "daemon");
      mkdirSync(daemonDir, { recursive: true });
      const entrypoint = join(daemonDir, "agentcpd.js");
      writeFileSync(entrypoint, "served bytes");
      expect(entrypoint).toMatch(/[A-Za-z0-9+/]{60,}/);
      // A link whose path is a long run only across its segments, as the canonical path is.
      const linkParent = join(realpathSync(tempDir("acp-served-link-")), "abcdefghij1234567890", "abcdefghij1234567890");
      mkdirSync(linkParent, { recursive: true });
      const linked = join(linkParent, "abcdefghij1234567890");
      symlinkSync(daemonDir, linked);
      // A file at a secret path, recorded beside its own digest: consistent, but not the daemon's entrypoint.
      const secretFile = join(realpathSync(tempDir("acp-served-secret-")), ...LONG_BASE64.split("/"), "agentcpd.js");
      mkdirSync(dirname(secretFile), { recursive: true });
      writeFileSync(secretFile, "served bytes");
      const served = new AuditLog(core.db, core.clock, { servingEntrypoint: entrypoint });
      const observed = (resolvedPath: string, bytes = "served bytes") => ({ entrypointSha256: sha256(bytes), resolvedPath });
      expect(served.record({ kind: "DAEMON_RUNTIME_OBSERVED", evidence: observed(entrypoint) }).allowed).toBe(true);
      expect(served.byKind("DAEMON_RUNTIME_OBSERVED")[0]!.evidence).toEqual(observed(entrypoint));
      // No provenance: other bytes' digest, a missing file, a link to the file, a self-consistent file elsewhere,
      // another writer, and a store with no serving entrypoint configured. Read whole, redacted.
      for (const [store, kind, evidence] of [
        [served, "DAEMON_RUNTIME_OBSERVED", observed(entrypoint, "other bytes")],
        [served, "DAEMON_RUNTIME_OBSERVED", observed(join(daemonDir, "missing.js"))],
        [served, "DAEMON_RUNTIME_OBSERVED", observed(join(linked, "agentcpd.js"))],
        [served, "DAEMON_RUNTIME_OBSERVED", observed(secretFile)],
        [served, "DAEMON_START_REFUSED", observed(entrypoint)],
        [audit, "DAEMON_RUNTIME_OBSERVED", observed(entrypoint)],
      ] as const) {
        expect(store.record({ kind, evidence }).allowed, evidence.resolvedPath).toBe(true);
        expect(store.byKind(kind).at(-1)!.evidence["resolvedPath"], evidence.resolvedPath).toContain("[redacted]");
      }
    } finally { core.db.close(); }
  });

  it("the audit log stores a long-base64 run in free text redacted", () => {
    const core = makeCore();
    try {
      const recorded = core.audit.record({ kind: "TEST_FREE_TEXT", evidence: { detail: `kept ${LONG_BASE64}`, digest: `sha256:${hex64}` } });
      expect(recorded.allowed).toBe(true);
      const row = core.audit.byKind("TEST_FREE_TEXT")[0]!;
      expect(row.evidence).toEqual({ detail: "kept [redacted]", digest: `sha256:${hex64}` });
    } finally { core.db.close(); }
  });

  it("an audit reason keeps an exact digest token, and a served path keeps its generation id; nothing else around them", () => {
    const core = makeCore();
    try {
      const hex40 = hex64.slice(0, 40);
      const served = `/opt/acp/generations/generation-${hex40}/dist/daemon/agentcpd.js`;
      const cases: Array<[Record<string, string>, Record<string, string>]> = [
        // Preserved: the narrow forms the CEO decision names.
        [{ reason: `superseded by PLAN sha256:${hex64}` }, { reason: `superseded by PLAN sha256:${hex64}` }],
        [{ resolvedPath: served }, { resolvedPath: served }],
        // Removed: a secret beside the token, glued to it, or in another path segment.
        [{ reason: `superseded by PLAN sha256:${hex64} after ${LONG_BASE64}` }, { reason: `superseded by PLAN sha256:${hex64} after [redacted]` }],
        [{ reason: `superseded by PLAN sha256:${hex64}${"A".repeat(8)}` }, { reason: "superseded by PLAN sha256:[redacted]" }],
        [{ reason: `MY_TOKEN=sha256:${hex64}` }, { reason: "[redacted]" }],
        // Read whole, the run a secret forms with its neighbouring segments goes; the generation id stays.
        [{ resolvedPath: `/opt/${"Ab9+Zq7x".repeat(8)}/generation-${hex40}/dist/daemon/agentcpd.js` },
          { resolvedPath: `[redacted]-${hex40}/dist/daemon/agentcpd.js` }],
        // Not exempt under any other key: the exceptions are per field, never a whole kind of value.
        [{ detail: `superseded by PLAN sha256:${hex64}` }, { detail: "superseded by PLAN sha256:[redacted]" }],
        [{ detail: served }, { detail: "/opt/acp/generations/generation-[redacted].js" }],
      ];
      for (const [index, [evidence, expected]] of cases.entries()) {
        const kind = `TEST_AUDIT_TOKEN_${index}`;
        expect(core.audit.record({ kind, evidence }).allowed, kind).toBe(true);
        expect(core.audit.byKind(kind)[0]!.evidence, kind).toEqual(expected);
      }
      // An unknown audit field with that path is refused rather than stored.
      expect(core.audit.record({ kind: "TEST_AUDIT_TOKEN_UNKNOWN", evidence: { servedFrom: served } }).allowed).toBe(false);
      // The audit-only token is not an artifact exemption.
      expect(credentialBearingField({ reason: `superseded by PLAN sha256:${hex64}` })).toBe("reason");
    } finally { core.db.close(); }
  });

  it("the artifact store refuses VERIFICATION evidence carrying one", async () => {
    const setup = await prepareRun();
    try {
      startWorkBranch(setup.harness.repoPath);
      writeFiles(setup.harness.repoPath, { "src/app.js": APP_BYTES });
      commitAll(setup.harness.repoPath, "make app() return 2");
      const frozen = await setup.harness.cp.pipeline.freeze(setup.run.runId);
      if (!frozen.allowed) throw new Error(frozen.message);
      const digest = candidateSnapshotDigest(frozen.value);
      const repository = frozen.value.repositories[0]!;
      const report = (detail: string): VerificationReport => ({ runId: setup.run.runId, candidateSnapshotDigest: digest,
        contractDigest: setup.run.contractDigest, expectedInputs: 1, observedInputs: 1, status: "FAIL", reasonCode: "VERIFICATION_COMMAND_FAILED", gaps: [],
        results: [{ commandId: "test", repositoryIdentity: repository.identity, source: "local", exactHead: repository.candidateHead,
          startedAt: "t", endedAt: "t", exitCode: 1, outputDigest: `sha256:${hex64}`, outputTruncated: false, status: "FAIL", reasonCode: detail }] });
      const writer = setup.harness.cp.evidenceWritersForTests().VERIFICATION;
      expect(() => setup.harness.cp.artifacts.putEvidence(writer, setup.run.runId, "VERIFICATION", report(LONG_BASE64), digest))
        .toThrow(/contains a credential/);
      // #1223 R4: nor is a manifest id whose project part is itself a credential run.
      expect(() => setup.harness.cp.artifacts.putEvidence(writer, setup.run.runId, "VERIFICATION",
        report(`${"Ab9Zq7x2".repeat(10)}:#manifest/sha256:${hex64}`), digest)).toThrow(/contains a credential/);
      // #1223 R3: a 64-hex run inside a whitespace-free free-text value is not an id.
      expect(() => setup.harness.cp.artifacts.putEvidence(writer, setup.run.runId, "VERIFICATION", report(EXPOSED_HEX), digest))
        .toThrow(/contains a credential/);
      // The exact `sha256:<64hex>` outputDigest field of the stored report is an id and stores.
      expect(setup.harness.cp.artifacts.putEvidence(writer, setup.run.runId, "VERIFICATION", report("VERIFICATION_COMMAND_FAILED"), digest).digest)
        .toMatch(/^sha256:/);
    } finally { setup.harness.cp.close(); }
  }, 60_000);
});

describe("#1223: a repository path is read per segment at every path-typed evidence field", () => {
  const JAVA_PATH = "src/main/java/org/apache/commons/collections4/iterators/ObjectArrayIterator.java";
  /** One segment that is itself a long-base64 run, with no `/` of its own. */
  const SECRET_SEGMENT = "Ab9+Zq7x".repeat(8);
  const secretPath = `src/${SECRET_SEGMENT}.txt`;

  it("(a) a long Java path: the snapshot freezes and the review stores", async () => {
    const setup = await prepareRun();
    const { harness, run, identity } = setup;
    try {
      // Read whole, the path is one 75-character run of the base64 alphabet.
      expect(JAVA_PATH.replace(/\.java$/, "")).toMatch(/^[A-Za-z0-9+/]{60,}$/);
      startWorkBranch(harness.repoPath);
      writeFiles(harness.repoPath, { [JAVA_PATH]: "class ObjectArrayIterator {}\n" });
      commitAll(harness.repoPath, "add a java file");
      harness.scripted.script({ match: /Candidate review/, text: JSON.stringify({ verdict: "PASS",
        coveredFiles: [`${identity}:${JAVA_PATH}`], omittedItems: [], findings: [{ category: "correctness", severity: "MINOR",
          repository: identity, path: JAVA_PATH, line: 1, summary: "fine", detail: "nothing to fix", evidence: "class ObjectArrayIterator {}" }] }) });
      const outcome = await harness.cp.pipeline.submitResult({ runId: run.runId, ownerSessionId: run.ownerSessionId!,
        ownerBindingGeneration: run.ownerBindingGeneration!, resultSummary: "java", recommendation: "merge" });
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ allowed: true, value: { stage: "COMPLETED_REVIEW" } });
      const snapshot = harness.cp.artifacts.list<CandidateSnapshot>(run.runId, "CANDIDATE_SNAPSHOT").at(-1)!.content;
      expect(snapshot.repositories[0]!.touchedPaths).toEqual([JAVA_PATH]);
      const review = harness.cp.artifacts.list<ReviewPacket>(run.runId, "BLIND_REVIEW").at(-1)!.content;
      expect(review.coveredFiles).toEqual([`${identity}:${JAVA_PATH}`]);
      expect(review.findings[0]).toMatchObject({ path: JAVA_PATH, detail: "nothing to fix" });
      expect(review.findings[0]!.redacted).toBeUndefined();
    } finally { harness.cp.close(); }
  }, 60_000);

  it("(b) a path whose one segment is a long-base64 secret is still refused at both sites", async () => {
    const setup = await prepareRun();
    const { harness, run, identity } = setup;
    try {
      startWorkBranch(harness.repoPath);
      writeFiles(harness.repoPath, { [secretPath]: "x\n" });
      commitAll(harness.repoPath, "a file named by a secret");
      const frozen = await harness.cp.pipeline.freeze(run.runId).catch((error: unknown) => ({ allowed: false, thrown: String(error) }));
      expect(frozen, JSON.stringify(frozen)).toMatchObject({ allowed: false });
      expect(JSON.stringify(frozen)).toMatch(/credential/);
      expect(harness.cp.artifacts.list(run.runId, "CANDIDATE_SNAPSHOT")).toEqual([]);
      expect(credentialBearingField({ repositories: [{ touchedPaths: [secretPath] }] })).toBe("touchedPaths");
      expect(credentialBearingField({ coveredFiles: [`${identity}:${secretPath}`] })).toBe("coveredFiles");
      // Redacted where ACP derives the text: only the secret segment goes.
      expect(redactCredentialValues({ path: secretPath }, { path: ["findings"], store: "artifact" }).value).toEqual({ path: "src/[redacted].txt" });
    } finally { harness.cp.close(); }
  }, 60_000);

  it("leaves path-escape validation as it was: absolute, '..' and control-character paths are still refused", () => {
    const file = (path: string) => ({ runId: "run", contractDigest: `sha256:${"0".repeat(64)}`, missing: [], files: [{ path,
      sha256: `sha256:${"1".repeat(64)}`, origin: "o", grade: "execution-log", bodyBase64: "" }] });
    expect(reviewEvidenceBundleSchema.safeParse(file(JAVA_PATH)).success).toBe(true);
    for (const escape of ["/etc/hosts", "src/../../etc/hosts", "src/a\u0001b.java"]) {
      expect(reviewEvidenceBundleSchema.safeParse(file(escape)).success, escape).toBe(false);
    }
  });
});

describe("#1223 R5: a serialized handoff path and an absent package.json", () => {
  const JAVA_PATH = "src/main/java/org/apache/commons/collections4/iterators/ObjectArrayIterator.java";

  const genesisWith = (path: string): GenesisBundle => {
    const content = Buffer.from("class ObjectArrayIterator {}\n");
    return { schema: "acp.genesis-bundle.v1", commitMessage: "Create runnable project",
      files: [{ path, mode: "100644", contentBase64: content.toString("base64"), sha256: bytesDigest(content) }],
      branches: { main: "main", integration: "dev", genesis: "genesis" }, labels: [],
      // #1241: a genesis tracks its work as at least one issue in at least one milestone.
      milestones: [{ key: "m1", title: "First increment", description: "first increment" }],
      issues: [{ key: "i1", title: "Implement the iterator", body: "Implement ObjectArrayIterator", labels: [], milestoneKey: "m1" }],
      productIntent: { summary: "fixture", references: [], ownerInstructions: [] } } as GenesisBundle;
  };

  it("activation's HANDOFF stores a genesis with a long Java path; a credential-shaped segment there is still refused", async () => {
    const setup = await prepareRun();
    try {
      const handoff = bootstrapActivationHandoff(fixtureManifest("fixture-project"), genesisWith(JAVA_PATH));
      expect(handoff.recentDecisions[0]).toContain(JAVA_PATH);
      const stored = setup.harness.cp.artifacts.put(setup.run.runId, "HANDOFF",
        { handoffId: "handoff-java", projectId: "fixture-project", toSessionId: "ses", handoff, at: "t" });
      expect(stored.digest).toMatch(/^sha256:/);
      // The same record with one credential-shaped segment in its genesis path.
      const forged = { ...handoff, recentDecisions: [handoff.recentDecisions[0]!.replace(JAVA_PATH, `src/${"Ab9+Zq7x".repeat(8)}.java`)] };
      expect(() => setup.harness.cp.artifacts.put(setup.run.runId, "HANDOFF",
        { handoffId: "handoff-forged", projectId: "fixture-project", toSessionId: "ses", handoff: forged, at: "t" })).toThrow(/credential/);
    } finally { setup.harness.cp.close(); }
  }, 60_000);

  it("an extensionless or flagged `node <file>` claims no file; the exact path is unchanged", async () => {
    const setup = await prepareRun([npmCommand("bare", ["node", "verify"]), npmCommand("exact", ["node", "verify.js"])],
      (repoPath) => writeFiles(repoPath, { "package.json": PACKAGE_JSON }));
    const { harness, run } = setup;
    try {
      startWorkBranch(harness.repoPath);
      writeFiles(harness.repoPath, { "src/app.js": APP_BYTES });
      commitAll(harness.repoPath, "make app() return 2");
      const frozen = await harness.cp.pipeline.freeze(run.runId);
      if (!frozen.allowed) throw new Error(frozen.message);
      const evidence = await readExecutionEvidence(harness.cp.db, { runId: run.runId, snapshot: frozen.value,
        snapshotDigest: candidateSnapshotDigest(frozen.value), contractDigest: run.contractDigest,
        verification: { results: [] } as unknown as VerificationReport, checkoutOf: () => harness.repoPath });
      const byId = new Map(evidence.commands.map((command) => [command.commandId, command]));
      // The fixture holds only verify.js, which `node verify` runs.
      expect(byId.get("bare")).toMatchObject({ configFileRule: "config file not resolved: node resolves verify by extension or directory index", configFiles: [] });
      expect(byId.get("exact")).toMatchObject({ configFileRule: "node <file> runs <cwd>/<file>",
        configFiles: [{ path: "verify.js", state: "INCLUDED" }] });
    } finally { harness.cp.close(); }
    for (const flag of ["--require", "-r", "--import", "--loader", "-e", "--eval", "-p"]) {
      expect(configFileRuleFor(["node", flag, "x", "verify.js"]), flag).toEqual({ rule: `config file not resolved: node is given ${flag} before its file`, files: [] });
    }
    expect(configFileRuleFor(["node", "--import=x", "verify.js"]).files).toEqual([]);
  }, 60_000);

  it("npm at a cwd without package.json claims no file, because npm searches parent directories", async () => {
    const setup = await prepareRun([npmCommand("tools", ["npm", "test"], "tools"), npmCommand("root", ["npm", "test"])],
      (repoPath) => writeFiles(repoPath, { "package.json": PACKAGE_JSON, "tools/run.js": "console.log(1);\n" }));
    const { harness, run } = setup;
    try {
      startWorkBranch(harness.repoPath);
      writeFiles(harness.repoPath, { "src/app.js": APP_BYTES });
      commitAll(harness.repoPath, "make app() return 2");
      const frozen = await harness.cp.pipeline.freeze(run.runId);
      if (!frozen.allowed) throw new Error(frozen.message);
      const evidence = await readExecutionEvidence(harness.cp.db, { runId: run.runId, snapshot: frozen.value,
        snapshotDigest: candidateSnapshotDigest(frozen.value), contractDigest: run.contractDigest,
        verification: { results: [] } as unknown as VerificationReport, checkoutOf: () => harness.repoPath });
      const byId = new Map(evidence.commands.map((command) => [command.commandId, command]));
      expect(byId.get("tools")).toMatchObject({ configFileRule: "config file not resolved: npm searches parent directories", configFiles: [] });
      // Present at cwd: unchanged.
      expect(byId.get("root")).toMatchObject({ configFileRule: "npm reads <cwd>/package.json",
        configFiles: [{ path: "package.json", state: "INCLUDED", content: PACKAGE_JSON }] });
    } finally { harness.cp.close(); }
  }, 60_000);
});
