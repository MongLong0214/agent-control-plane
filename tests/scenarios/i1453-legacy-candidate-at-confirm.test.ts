import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import type { ProjectManifest } from "../../src/contracts/manifest.ts";
import { acpError } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { ApprovedRunFinalizer } from "../../src/daemon/finalizer.ts";
import type { AuditRecord } from "../../src/db/audit.ts";
import { ExecutionMode, Role, RunState, roleKeyFor } from "../../src/domain/types.ts";
import type * as BlastRadiusModule from "../../src/snapshot/blast-radius.ts";
import type { CandidateSnapshot } from "../../src/snapshot/candidate-snapshot.ts";
import type { VerificationReport } from "../../src/verify/verification-engine.ts";
import type { GitHubClient } from "../../src/github/github-kernel.ts";
import { FakeGitHub } from "../helpers/fake-github.ts";
import { cleanupTempDirs, commitAll, gitSync, makeRepo, writeFiles } from "../helpers/fixtures.ts";
import {
  type Harness, bindCeo, bindWorker, fixtureManifest, makeHarness, registerFixtureProject, reviewerPass, startWorkBranch,
} from "../helpers/harness.ts";

/**
 * #1453 — a candidate the build before this change froze carries no `blastRadius`, and its freeze row names no lane.
 * Its missing lane is unknown, not CONTAINED: CONFIRM refuses it until a FINAL_REVISE has it frozen and classified
 * again, and a run the old build already confirmed is returned for revision before anything merges. The old build is
 * reproduced by this build with only what this change added switched off: the lane at the freeze, and the CONFIRM
 * check.
 */
const oldBuild = vi.hoisted(() => ({ on: false }));
vi.mock("../../src/snapshot/blast-radius.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof BlastRadiusModule>();
  return { ...actual, snapshotBlastRadius: (radius: Parameters<typeof actual.snapshotBlastRadius>[0]) => (oldBuild.on ? undefined : actual.snapshotBlastRadius(radius)) };
});

afterAll(cleanupTempDirs);
afterEach(() => {
  oldBuild.on = false;
  vi.restoreAllMocks();
});

const WORK_BRANCH = "feature/F1-users";
const base = fixtureManifest("fixture-project");
/** A GUARDED profile that runs one command more, so the mode a candidate is verified under can be read off its report. */
const GUARDED_PROFILE: Partial<ProjectManifest> = {
  verificationProfiles: { simple: ["verify"], standard: ["verify"], guarded: ["verify", "verify-guarded"] },
  verificationCommands: [base.verificationCommands[0]!, { ...base.verificationCommands[0]!, id: "verify-guarded" }],
};

/**
 * A STANDARD run whose one task commits `files` on `WORK_BRANCH`. `baseFiles` are committed on dev first. `submit`
 * freezes, verifies and reviews it (as the old build when `legacy`); `decide` is the bound CEO's decision on the
 * current candidate.
 */
const world = async (files: Record<string, string>, options: { baseFiles?: Record<string, string>; github?: FakeGitHub } = {}) => {
  const harness = makeHarness(options.github === undefined ? {} : { githubClient: options.github });
  if (options.github !== undefined) harness.cp.credentials.install({ token: "test-token", creatorIdentity: "acp-trusted-app" });
  if (options.baseFiles !== undefined) {
    writeFiles(harness.repoPath, options.baseFiles);
    commitAll(harness.repoPath, "base");
  }
  const { projectId, repositoryId, identity } = await registerFixtureProject(harness, "fixture-project", GUARDED_PROFILE);
  bindCeo(harness);
  const created = harness.cp.runs.create({
    projectId,
    executionMode: ExecutionMode.STANDARD,
    contract: {
      goal: "refactor users", why: "readability", scope: ["src"], nonGoals: [], acceptance: ["verify.js exits 0"],
      priority: "NORMAL", humanGate: [], references: [],
    },
    repositories: [{ repositoryId, repositoryRole: "primary", baseBranch: "dev" }],
  });
  if (!created.allowed) throw new Error(created.message);
  const runId = created.value.runId;
  const dispatched = await harness.cp.runs.dispatch(runId);
  if (!dispatched.allowed) throw new Error(dispatched.message);
  const run = dispatched.value;
  const tasks = harness.cp.tasks.submit(runId, [{ key: "impl", title: "change users", category: "implementation" }]);
  if (!tasks.allowed) throw new Error(tasks.message);
  const impl = harness.cp.tasks.ready(runId)[0]!;
  const execution = harness.cp.tasks.startExecution({
    runId, taskId: impl.taskId, ownerBindingGeneration: run.ownerBindingGeneration!,
    workerSessionId: bindWorker(harness, impl.taskId), provider: "scripted", model: "scripted-worker", repositoryId,
  });
  if (!execution.allowed) throw new Error(execution.message);
  startWorkBranch(harness.repoPath, WORK_BRANCH);
  writeFiles(harness.repoPath, files);
  const head = commitAll(harness.repoPath, "change users");
  harness.cp.tasks.finishExecution(execution.value.executionId, { status: "SUCCEEDED", resultDigest: `sha256:${head}` });

  const submit = async (legacy: boolean) => {
    if (legacy) {
      oldBuild.on = true;
      // The old build's freeze row named no lane either.
      const record = harness.cp.audit.record.bind(harness.cp.audit);
      vi.spyOn(harness.cp.audit, "record").mockImplementation((entry: AuditRecord) => {
        if (entry.kind !== "CANDIDATE_FROZEN") return record(entry);
        const { blastRadiusLane: _lane, ...evidence } = (entry.evidence ?? {}) as Record<string, unknown>;
        return record({ ...entry, evidence });
      });
    }
    harness.scripted.script({ match: /Candidate review/, text: reviewerPass(Object.keys(files).map((path) => `${identity}:${path}`)) });
    const owner = harness.cp.runs.require(runId);
    const outcome = await harness.cp.pipeline.submitResult({
      runId, ownerSessionId: owner.ownerSessionId!, ownerBindingGeneration: owner.ownerBindingGeneration!,
      resultSummary: "users refactored", recommendation: "merge",
    });
    oldBuild.on = false;
    vi.restoreAllMocks();
    return outcome;
  };
  const candidate = () => harness.cp.runs.currentCandidate(runId)!;
  const decide = (decision: "CONFIRM" | "FINAL_REVISE") => harness.cp.ceo.submitCeoDecision({
    runId, decision, candidateSnapshotDigest: candidate(),
    ceoSessionId: harness.cp.bindings.active(roleKeyFor(Role.CEO))!.sessionId,
    rationale: decision === "CONFIRM" ? "exact packet accepted" : "freeze it again so its blast radius is classified",
  });
  const frozen = () => harness.cp.artifacts.latestForSnapshot<CandidateSnapshot>(runId, "CANDIDATE_SNAPSHOT", candidate())!.content;
  const report = () => harness.cp.artifacts.latestForSnapshot<VerificationReport>(runId, "VERIFICATION", candidate())?.content;
  const freezeRows = () => harness.cp.audit.forRun(runId).filter((row) => row.kind === "CANDIDATE_FROZEN");
  return { harness, runId, submit, decide, frozen, report, freezeRows, candidate };
};

const PASSING = { "src/app.js": "module.exports = () => 2;\n" };
const DROP_USERS = { "src/db/migrations.ts": 'raw.exec("DROP TABLE users");\n' };

describe("#1453 a candidate frozen before blast radius was classified", () => {
  it("a legacy candidate with a DROP TABLE in src/db/migrations.ts is not confirmed as CONTAINED", async () => {
    const w = await world({ ...PASSING, ...DROP_USERS });
    expect(await w.submit(true)).toMatchObject({ allowed: true, value: { stage: "COMPLETED_REVIEW" } });
    expect(Object.prototype.hasOwnProperty.call(w.frozen(), "blastRadius")).toBe(false);

    expect(w.decide("CONFIRM")).toMatchObject({ allowed: false, reasonCode: "EVIDENCE_STALE", evidence: { refusal: "BLAST_RADIUS_UNCLASSIFIED" } });
    expect(w.harness.cp.runs.require(w.runId).state).toBe(RunState.READY_FOR_CEO_REVIEW);
  });

  it("a CONTAINED candidate this build froze is confirmed", async () => {
    const w = await world(PASSING);
    expect(await w.submit(false)).toMatchObject({ allowed: true, value: { stage: "COMPLETED_REVIEW" } });
    expect(Object.prototype.hasOwnProperty.call(w.frozen(), "blastRadius")).toBe(false);

    expect(w.decide("CONFIRM")).toMatchObject({ allowed: true });
    expect(w.harness.cp.runs.require(w.runId).state).toBe(RunState.CEO_APPROVED);
  });

  it("recovers in the same run: CONFIRM refused, FINAL_REVISE, resubmitted, classified, verified GUARDED and ruled on again", async () => {
    // The base already passes verify.js, so the destructive change can stand alone.
    const w = await world(DROP_USERS, { baseFiles: PASSING });
    expect(await w.submit(true)).toMatchObject({ allowed: true, value: { stage: "COMPLETED_REVIEW" } });
    const legacy = w.candidate();
    expect(w.report()).toMatchObject({ expectedInputs: 1, status: "PASS" });
    expect(w.decide("CONFIRM")).toMatchObject({ allowed: false, evidence: { refusal: "BLAST_RADIUS_UNCLASSIFIED" } });

    expect(w.decide("FINAL_REVISE")).toMatchObject({ allowed: true });
    expect(w.harness.cp.runs.require(w.runId).state).toBe(RunState.REVISION_REQUIRED);
    // A FINAL_REVISE waits for the CEO's dispatch, as every one does (Hermes `run_dispatch`).
    expect(await w.harness.cp.runs.dispatch(w.runId)).toMatchObject({ allowed: true });
    expect(w.harness.cp.runs.require(w.runId).state).toBe(RunState.ACTIVE);

    // The CTO resubmits the same change; this build freezes it again and classifies it.
    expect(await w.submit(false)).toMatchObject({ allowed: true, value: { stage: "COMPLETED_REVIEW" } });
    expect(w.candidate()).not.toBe(legacy);
    expect(w.frozen().blastRadius).toEqual({
      lane: "IRREVERSIBLE", items: [{ kind: "DROP_TABLE", repositoryRole: "primary", path: "src/db/migrations.ts", line: 1, name: "users" }],
    });
    expect(w.freezeRows().at(-1)!.evidence).toMatchObject({ candidateSnapshotDigest: w.candidate(), blastRadiusLane: "IRREVERSIBLE" });
    expect(w.harness.cp.runs.require(w.runId).executionMode).toBe(ExecutionMode.GUARDED);
    expect(w.report()).toMatchObject({ expectedInputs: 2, status: "PASS" });
    expect(w.harness.cp.runs.require(w.runId).state).toBe(RunState.READY_FOR_CEO_REVIEW);

    // The CEO can rule on it again; PR A adds no approval beyond CONFIRM for a path-only IRREVERSIBLE candidate.
    expect(w.decide("CONFIRM")).toMatchObject({ allowed: true });
    expect(w.harness.cp.runs.require(w.runId).state).toBe(RunState.CEO_APPROVED);
  });

  it("a legacy candidate the old build already confirmed is returned for revision before anything merges", async () => {
    const github = new FakeGitHub();
    const w = await world({ ...PASSING, ...DROP_USERS }, { github });
    const owner = w.harness.cp.runs.require(w.runId);
    const claimed = w.harness.cp.claims.acquire({
      runId: w.runId, ownerSessionId: owner.ownerSessionId!, ownerBindingGeneration: owner.ownerBindingGeneration!,
      ownerRoleKey: owner.ownerRoleKey!, repositoryIdentity: "github:acme/fixture", branch: WORK_BRANCH,
    });
    if (!claimed.allowed) throw new Error(claimed.message);
    expect(await w.submit(true)).toMatchObject({ allowed: true, value: { stage: "COMPLETED_REVIEW" } });
    const repository = w.frozen().repositories[0]!;
    github.setBranch("dev", repository.baseHead);
    github.setBranch("main", "m".repeat(40));
    github.setBranch(WORK_BRANCH, repository.candidateHead);
    github.nextMergeSha = repository.candidateHead;
    // The old build's CONFIRM: without the lane check.
    vi.spyOn(w.harness.cp.ceo as unknown as { unclassifiedCandidate: () => null }, "unclassifiedCandidate").mockReturnValue(null);
    expect(w.decide("CONFIRM")).toMatchObject({ allowed: true });
    vi.restoreAllMocks();
    const legacy = w.candidate();

    const finalized = await new ApprovedRunFinalizer(w.harness.cp).finalizeApprovedRun(w.runId);

    expect(finalized).toMatchObject({ allowed: false, reasonCode: "EVIDENCE_STALE", evidence: { refusal: "BLAST_RADIUS_UNCLASSIFIED" } });
    expect(github.mergeCount).toBe(0);
    const invalidated = w.harness.cp.audit.forRun(w.runId).filter((row) => row.kind === "CEO_APPROVAL_INVALIDATED");
    expect(invalidated).toHaveLength(1);
    expect(invalidated[0]).toMatchObject({ reasonCode: "EVIDENCE_STALE", evidence: { candidateSnapshotDigest: legacy, disposition: "REVISION" } });
    expect(w.harness.cp.runs.require(w.runId).state).toBe(RunState.ACTIVE);
    expect(w.harness.cp.runs.currentCandidate(w.runId)).toBeNull();
  });

  it("a merge receipt that proves no merge landed does not exempt a legacy candidate: a leftover PENDING reservation is refused", async () => {
    const github = new FakeGitHub();
    const w = await confirmedByOldBuild(github);
    const legacy = w.candidate();
    // A reservation the old build left, of a merge request never sent: PENDING, and nothing landed.
    w.harness.cp.db.run(`INSERT INTO github_receipts (receipt_id, idempotency_key, operation, run_id, repository_identity, resource_type,
        resource_identity, preexisting, before_state_digest, after_state_digest, request_digest, response_json, created_at, reread_at,
        verified, status)
      VALUES (?, ?, 'merge_execute', ?, 'github:acme/fixture', 'merge', 'acme/fixture#99', 0, 'sha256:before', NULL, 'sha256:req',
        '{"pending":true}', ?, NULL, 0, 'PENDING')`, [`rcpt_${w.runId}`, `merge_execute:github:acme/fixture:99`, w.runId, w.harness.clock.nowIso()]);

    const finalized = await new ApprovedRunFinalizer(w.harness.cp).finalizeApprovedRun(w.runId);

    // Refused for its unknown lane before anything is published or merged; the run holds a receipt, so it goes the way
    // every run holding one goes when refused: compensation, for the CEO, with the receipt named.
    expect(finalized).toMatchObject({
      allowed: false, reasonCode: "FINALIZATION_COMPENSATION_REQUIRED",
      evidence: { failureReasonCode: "EVIDENCE_STALE", compensation: [{ receiptStatus: "PENDING", requiredAction: "reconcile pending merge receipt before compensation" }] },
    });
    expect(github.mergeCount).toBe(0);
    expect(mergePuts(github)).toBe(0);
    expect(publications(w)).toBe(0);
    expect(w.harness.cp.runs.currentCandidate(w.runId)).toBe(legacy);
  });

  it("a legacy merge request held unknown and proven unmerged by settlement is refused before it is published or merged again", async () => {
    const github = new FakeGitHub();
    let fail = true;
    const request = github.request.bind(github);
    github.request = async <T>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T> => {
      if (isMergePut(method, path) && fail) {
        fail = false;
        github.calls.push({ method, path, body });
        throw acpError(ReasonCode.PROBE_FAILED, "GitHub App API request failed", { operation: method, status: 502 });
      }
      return request<T>(method, path, body);
    };
    const w = await confirmedByOldBuild(github);
    // The old build's finalizer, without the lane check: its merge request is answered 502 and held.
    vi.spyOn(w.harness.cp.ceo, "blastRadiusClassified").mockReturnValue({ allowed: true, reasonCode: ReasonCode.OK, value: undefined, evidence: {} } as never);
    await new ApprovedRunFinalizer(w.harness.cp).finalizeApprovedRun(w.runId);
    vi.restoreAllMocks();
    expect(w.harness.cp.runs.require(w.runId).state).toBe(RunState.MERGING);
    expect(w.harness.cp.db.get<{ status: string }>(`SELECT status FROM github_receipts WHERE run_id = ? AND operation = 'merge_execute'`, [w.runId]))
      .toMatchObject({ status: "PENDING" });
    const publishedBefore = publications(w);
    expect(mergePuts(github)).toBe(1);

    // This build's attempt settles the PENDING receipt (the pull reads back unmerged), then must refuse the candidate.
    w.harness.clock.advance(60_000);
    const finalized = await new ApprovedRunFinalizer(w.harness.cp).finalizeApprovedRun(w.runId);

    expect(finalized).toMatchObject({ allowed: false, reasonCode: "EVIDENCE_STALE", evidence: { refusal: "BLAST_RADIUS_UNCLASSIFIED" } });
    expect(mergePuts(github)).toBe(1);
    expect(github.mergeCount).toBe(0);
    expect(publications(w)).toBe(publishedBefore);
    expect(w.harness.cp.db.get(`SELECT 1 FROM github_receipts WHERE run_id = ? AND operation = 'merge_execute'`, [w.runId])).toBeUndefined();
  });
});

describe("#1453 a legacy candidate in a run that merged one of its repositories", () => {
  it("the repository not yet merged is refused before it is published or merged again; the merged one keeps its proven merge", async () => {
    const w = await twoRepositoriesConfirmedByOldBuild();
    // The old build's daemon, without the lane check, merges and verifies `first`, then dies reading `second`'s pull for
    // its merge, before reserving it: its attempt is left RUNNING, and `second` holds no merge receipt.
    vi.spyOn(w.harness.cp.ceo, "blastRadiusClassified").mockReturnValue({ allowed: true, reasonCode: ReasonCode.OK, value: undefined, evidence: {} } as never);
    void new ApprovedRunFinalizer(w.harness.cp).finalizeApprovedRun(w.runId);
    await vi.waitFor(() => expect(w.died()).toBe(true), { timeout: 60_000, interval: 50 });
    vi.restoreAllMocks();
    expect(w.lastStep()).toBe("MERGE:github:acme/second");
    expect(w.harness.cp.runs.require(w.runId).state).toBe(RunState.MERGING);
    expect(w.receipt("github:acme/first")).toMatchObject({ status: "APPLIED", verified: 1 });
    expect(w.receipt("github:acme/second")).toBeUndefined();
    expect([w.first.mergeCount, w.second.mergeCount, mergePuts(w.second)]).toEqual([1, 0, 0]);
    const published = publications(w);

    // This build's daemon takes over the dead attempt once its lease lapses.
    w.harness.clock.advance(31 * 60_000);
    const finalized = await new ApprovedRunFinalizer(w.harness.cp).finalizeApprovedRun(w.runId);

    // `second` holds no proven merge, so the unknown lane is asked before it is published or merged: refused.
    expect(finalized).toMatchObject({ allowed: false, evidence: { failureReasonCode: "EVIDENCE_STALE" } });
    expect([w.second.mergeCount, mergePuts(w.second)]).toEqual([0, 0]);
    expect(w.receipt("github:acme/second")).toBeUndefined();
    expect(publications(w)).toBe(published);
    // `first`'s merge stays proven, and the run holds it for review as every partially merged refusal does.
    expect(w.receipt("github:acme/first")).toMatchObject({ status: "APPLIED", verified: 1 });
    expect(w.first.mergeCount).toBe(1);
    expect(w.harness.cp.runs.require(w.runId).state).toBe(RunState.BLOCKED_POST_MERGE);
    const attempt = w.harness.cp.db.get<{ compensation_plan_json: string }>(
      `SELECT compensation_plan_json FROM finalization_attempts WHERE run_id = ?`, [w.runId]);
    expect(JSON.parse(attempt!.compensation_plan_json)).toEqual([
      expect.objectContaining({ repositoryIdentity: "github:acme/first", receiptStatus: "APPLIED", verified: true, requiredAction: "halt and review rollback plan" }),
    ]);
  });
});

/** A fake GitHub whose merged pull moves its base, as GitHub's does. */
const mergingGitHub = (): FakeGitHub => {
  const github = new FakeGitHub();
  const request = github.request.bind(github);
  github.request = async <T>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T> => {
    const response = await request<T>(method, path, body);
    if (isMergePut(method, path) && response && typeof response === "object") {
      const merged = response as { merged?: unknown; sha?: unknown };
      const pull = github.pulls.find((entry) => entry.number === Number(/\/pulls\/(\d+)\/merge$/.exec(path)?.[1]));
      if (merged.merged === true && typeof merged.sha === "string" && pull) {
        pull.merge_commit_sha = merged.sha;
        github.setBranch(pull.base.ref, merged.sha);
      }
    }
    return response;
  };
  return github;
};

/**
 * Two repositories merged in order, `first` then `second`, with a legacy candidate (frozen by the old build) whose
 * `first` adds a DROP TABLE to src/db/migrations.ts, confirmed by the old build's CONFIRM. The first read of
 * `second`'s pull once `first` has merged is never answered: the daemon that sent it is gone (`died`).
 */
const twoRepositoriesConfirmedByOldBuild = async () => {
  const first = mergingGitHub();
  const second = mergingGitHub();
  let died = false;
  const secondRequest = second.request.bind(second);
  second.request = async <T>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T> => {
    if (!died && first.mergeCount === 1 && method === "GET" && /\/repos\/acme\/second\/pulls\/\d+$/.test(path)) {
      died = true;
      return new Promise<T>(() => {});
    }
    return secondRequest<T>(method, path, body);
  };
  const router: GitHubClient = {
    request: async <T>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown) =>
      (path.includes("/repos/acme/second/") ? second : first).request<T>(method, path, body),
  };
  const harness = makeHarness({ githubClient: router });
  harness.cp.credentials.install({ token: "test-token", creatorIdentity: "acp-trusted-app" });
  const secondPath = makeRepo({ "README.md": "# second\n", "src/app.js": "module.exports = () => 1;\n", "verify.js": "process.exit(0);\n" });
  const projectId = "two-repository-project";
  const manifest = fixtureManifest(projectId, {
    repositories: [
      { role: "first", remote: "github:acme/first", manifestRoot: "." },
      { role: "second", remote: "github:acme/second", manifestRoot: "." },
    ],
    verificationCommands: [{ ...base.verificationCommands[0]!, repositoryRole: "first" }],
  });
  const project = harness.cp.projects.register({ projectId, name: "two", manifest, authorization: harness.cp.manifestAuthorizationForTests(manifest) });
  if (!project.allowed) throw new Error(project.message);
  const repositories: Array<{ repositoryId: string; repositoryRole: string }> = [];
  for (const [role, checkoutPath] of [["first", harness.repoPath], ["second", secondPath]] as const) {
    const registered = await harness.cp.repositories.register({
      checkoutPath, projectId, repositoryRole: role, activeManifestDigest: project.value.activeManifestDigest, identity: `github:acme/${role}`,
    });
    if (!registered.allowed) throw new Error(registered.message);
    repositories.push({ repositoryId: registered.value.repositoryId, repositoryRole: role });
  }
  bindCeo(harness);
  const created = harness.cp.runs.create({
    projectId,
    executionMode: ExecutionMode.STANDARD,
    contract: {
      goal: "refactor users", why: "readability", scope: ["src"], nonGoals: [], acceptance: ["verify.js exits 0"],
      priority: "NORMAL", humanGate: [], references: [],
    },
    repositories: repositories.map((repository, mergeOrder) => ({
      repositoryId: repository.repositoryId, repositoryRole: repository.repositoryRole, baseBranch: "dev", mergeOrder,
    })),
  });
  if (!created.allowed) throw new Error(created.message);
  const runId = created.value.runId;
  const dispatched = await harness.cp.runs.dispatch(runId);
  if (!dispatched.allowed) throw new Error(dispatched.message);
  const run = dispatched.value;
  const tasks = harness.cp.tasks.submit(runId, [{ key: "impl", title: "change users", category: "implementation" }]);
  if (!tasks.allowed) throw new Error(tasks.message);
  const impl = harness.cp.tasks.ready(runId)[0]!;
  const execution = harness.cp.tasks.startExecution({
    runId, taskId: impl.taskId, ownerBindingGeneration: run.ownerBindingGeneration!,
    workerSessionId: bindWorker(harness, impl.taskId), provider: "scripted", model: "scripted-worker", repositoryId: repositories[0]!.repositoryId,
  });
  if (!execution.allowed) throw new Error(execution.message);
  const branches = { "github:acme/first": "feature/F1-first", "github:acme/second": "feature/F1-second" } as const;
  for (const [path, branch, files] of [
    [harness.repoPath, branches["github:acme/first"], { ...PASSING, ...DROP_USERS }],
    [secondPath, branches["github:acme/second"], PASSING],
  ] as const) {
    gitSync(path, ["checkout", "-q", "-b", branch]);
    writeFiles(path, files);
    commitAll(path, `change ${branch}`);
  }
  harness.cp.tasks.finishExecution(execution.value.executionId, { status: "SUCCEEDED", resultDigest: "sha256:done" });
  for (const [identity, branch] of Object.entries(branches)) {
    const claimed = harness.cp.claims.acquire({
      runId, ownerSessionId: run.ownerSessionId!, ownerBindingGeneration: run.ownerBindingGeneration!,
      ownerRoleKey: harness.cp.runs.require(runId).ownerRoleKey!, repositoryIdentity: identity, branch,
    });
    if (!claimed.allowed) throw new Error(claimed.message);
  }

  // The old build froze and reviewed it: no lane in the snapshot or its freeze row.
  oldBuild.on = true;
  const record = harness.cp.audit.record.bind(harness.cp.audit);
  vi.spyOn(harness.cp.audit, "record").mockImplementation((entry: AuditRecord) => {
    if (entry.kind !== "CANDIDATE_FROZEN") return record(entry);
    const { blastRadiusLane: _lane, ...evidence } = (entry.evidence ?? {}) as Record<string, unknown>;
    return record({ ...entry, evidence });
  });
  harness.scripted.script({ match: /Candidate review/, text: reviewerPass([
    "github:acme/first:src/app.js", "github:acme/first:src/db/migrations.ts", "github:acme/second:src/app.js",
  ]) });
  const submitted = await harness.cp.pipeline.submitResult({
    runId, ownerSessionId: run.ownerSessionId!, ownerBindingGeneration: run.ownerBindingGeneration!,
    resultSummary: "users refactored", recommendation: "merge",
  });
  oldBuild.on = false;
  vi.restoreAllMocks();
  expect(submitted).toMatchObject({ allowed: true, value: { stage: "COMPLETED_REVIEW" } });
  const candidate = harness.cp.runs.currentCandidate(runId)!;
  const frozen = harness.cp.artifacts.latestForSnapshot<CandidateSnapshot>(runId, "CANDIDATE_SNAPSHOT", candidate)!.content;
  expect(Object.prototype.hasOwnProperty.call(frozen, "blastRadius")).toBe(false);
  for (const [github, repository] of [[first, frozen.repositories.find((r) => r.identity === "github:acme/first")!],
    [second, frozen.repositories.find((r) => r.identity === "github:acme/second")!]] as const) {
    github.setBranch("dev", repository.baseHead);
    github.setBranch("main", "m".repeat(40));
    github.setBranch(branches[repository.identity as keyof typeof branches], repository.candidateHead);
    github.nextMergeSha = repository.candidateHead;
  }
  // The old build's CONFIRM: without the lane check.
  vi.spyOn(harness.cp.ceo as unknown as { unclassifiedCandidate: () => null }, "unclassifiedCandidate").mockReturnValue(null);
  const confirmed = harness.cp.ceo.submitCeoDecision({
    runId, decision: "CONFIRM", candidateSnapshotDigest: candidate,
    ceoSessionId: harness.cp.bindings.active(roleKeyFor(Role.CEO))!.sessionId, rationale: "exact packet accepted",
  });
  vi.restoreAllMocks();
  expect(confirmed).toMatchObject({ allowed: true });
  const receipt = (identity: string) => harness.cp.db.get<{ status: string; verified: number }>(
    `SELECT status, verified FROM github_receipts WHERE run_id = ? AND operation = 'merge_execute' AND repository_identity = ?`, [runId, identity]);
  const lastStep = () => harness.cp.db.get<{ last_step: string }>(`SELECT last_step FROM finalization_attempts WHERE run_id = ?`, [runId])?.last_step;
  return { harness, runId, first, second, receipt, lastStep, died: () => died };
};

const isMergePut = (method: string, path: string): boolean => method === "PUT" && /\/pulls\/\d+\/merge$/.test(path);
const mergePuts = (github: FakeGitHub): number => github.calls.filter((call) => isMergePut(call.method, call.path)).length;
const publications = (w: { harness: Harness; runId: string }): number =>
  w.harness.cp.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM github_receipts WHERE run_id = ? AND operation IN ('branch_publish','pr_prepare')`, [w.runId])!.n;

/** A legacy candidate (frozen by the old build) with a DROP TABLE beside other code, confirmed by the old build's CONFIRM. */
const confirmedByOldBuild = async (github: FakeGitHub) => {
  const w = await world({ ...PASSING, ...DROP_USERS }, { github });
  const owner = w.harness.cp.runs.require(w.runId);
  const claimed = w.harness.cp.claims.acquire({
    runId: w.runId, ownerSessionId: owner.ownerSessionId!, ownerBindingGeneration: owner.ownerBindingGeneration!,
    ownerRoleKey: owner.ownerRoleKey!, repositoryIdentity: "github:acme/fixture", branch: WORK_BRANCH,
  });
  if (!claimed.allowed) throw new Error(claimed.message);
  expect(await w.submit(true)).toMatchObject({ allowed: true, value: { stage: "COMPLETED_REVIEW" } });
  const repository = w.frozen().repositories[0]!;
  github.setBranch("dev", repository.baseHead);
  github.setBranch("main", "m".repeat(40));
  github.setBranch(WORK_BRANCH, repository.candidateHead);
  github.nextMergeSha = repository.candidateHead;
  vi.spyOn(w.harness.cp.ceo as unknown as { unclassifiedCandidate: () => null }, "unclassifiedCandidate").mockReturnValue(null);
  expect(w.decide("CONFIRM")).toMatchObject({ allowed: true });
  vi.restoreAllMocks();
  return w;
};
