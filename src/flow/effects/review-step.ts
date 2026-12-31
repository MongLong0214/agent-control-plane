import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { Db } from "../../db/database.ts";
import { Role, roleKeyFor } from "../../domain/types.ts";
import type { EngineEffect, WorkLedger } from "../ledger.ts";
import { review, type Finding, type ReviewOutcome, type ReviewRecord, type ReviewRequest } from "../review/index.ts";
import type { EffectHandler, EffectOutcome } from "./runner.ts";
import { repositoryOf, type EngineGitHub } from "./github.ts";

/**
 * The `review` step (docs/prd/FLOW_ENGINE_PRD.md §8, ADR-0013): it calls the reviewer (`src/flow/review/index.ts`) and turns its
 * verdict into `pass` or `fail`. A failed reproduction goes back to `build` as `findings`; on `pass` the opinions still go to the
 * CTO, once, asking for nothing. A review that ends without a verdict is neither: it runs again. Its directory survives a
 * restart, so a reviewer a stop left running is the one the next call finds, never a second one.
 */

export type { Finding, ReviewOutcome, ReviewRecord, ReviewRequest } from "../review/index.ts";
export type Reviewer = (request: ReviewRequest) => Promise<ReviewOutcome>;

/** The reviewer the daemon calls: `src/flow/review/index`'s, or `module`'s `review` when one is named (a test's). */
export const loadReviewer = (module?: string): Reviewer => {
  if (module === undefined) return review;
  return async (request) => {
    const loaded = (await import(module)) as { review?: Reviewer };
    if (typeof loaded.review !== "function") throw new Error(`${module} has no review function`);
    return loaded.review(request);
  };
};

/** What the CTO reads back in `build`: each failed reproduction, then the opinions apart. Null when there is nothing. */
export const findingsText = (findings: readonly Finding[]): string | null => {
  const failed = findings.filter((finding) => finding.failed);
  const opinions = findings.filter((finding) => !finding.failed);
  const blocks = [
    ...(failed.length > 0 ? [[
      "failed — each of these fails now; fix it and add the reproduction to the PR as a test, at its own path (the next review runs the PR's file there in place of the old one):",
      ...failed.map((finding, at) => [
        `${at + 1}. ${finding.title}`,
        `   ${finding.detail}`,
        ...(finding.repro === null ? [] : [`   command: ${finding.repro.command}`, `   reproduction: ${finding.repro.dir}`]),
        ...(finding.tail === null ? [] : [`   end of its output:\n${finding.tail.split("\n").map((line) => `     ${line}`).join("\n")}`]),
      ].join("\n")),
    ].join("\n")] : []),
    ...(opinions.length > 0 ? [[
      "opinions — they do not hold the merge:",
      ...opinions.map((finding) => `- ${finding.title}: ${finding.detail}`),
    ].join("\n")] : []),
  ];
  return blocks.length === 0 ? null : blocks.join("\n\n");
};

const writerOf = (provider: string | null): ReviewRequest["writer"] =>
  provider === null ? "unknown" : /claude|anthropic/iu.test(provider) ? "claude" : /gpt|codex|openai/iu.test(provider) ? "codex" : "unknown";

export const reviewHandler = ({ db, ledger, stateDir, github, reviewer, tellCto }: {
  db: Pick<Db, "get" | "all">;
  ledger: Pick<WorkLedger, "get">;
  stateDir: string;
  github: EngineGitHub;
  reviewer: Reviewer;
  /** The opinions of a passed review, to the project's CTO, once per step. */
  tellCto: (step: string, projectId: string, text: string) => void;
}): EffectHandler => ({
  async run(effect: EngineEffect, signal: AbortSignal): Promise<EffectOutcome> {
    // The item went elsewhere: no review is started for it.
    if (!effect.stepOpen) return { settle: { kept: { skipped: "the step closed before the review" } } };
    const repo = repositoryOf(db, effect.repositoryId);
    if (repo === null) return { fail: `w${effect.itemId} has no GitHub repository to review` };
    const pr = Number(effect.input["pr"]);
    const read = await github.pull(repo.owner, repo.name, pr, signal);
    if (!read.ok) return { fail: `PR ${pr} of ${repo.owner}/${repo.name} could not be read: ${read.reason}` };
    const pull = read.value;
    // The head ci passed is the one reviewed, and later merged: a commit pushed since goes through ci first.
    const passed = typeof effect.input["head"] === "string" ? effect.input["head"] : null;
    if (passed !== null && pull.headRefOid !== passed) {
      return { settle: { back: `${pull.headRefOid} was pushed after ${passed} passed ci, so it goes through ci first`, kept: { head: pull.headRefOid } } };
    }
    const ctoKey = roleKeyFor(Role.PRIMARY_CTO, { projectId: effect.projectId });
    // Who wrote it: the CTO who held the role when its last task closed, whoever holds it now.
    const built = db.get<{ ended_at: string }>(
      "SELECT ended_at FROM work_steps WHERE item_id = ? AND role_key = ? AND ended_at IS NOT NULL ORDER BY rowid DESC LIMIT 1",
      [effect.itemId, ctoKey],
    )?.ended_at ?? null;
    // The session that ran the role then: its binding's first one, or the last a runtime move under that binding put in
    // before the build ended; a move in the build's own millisecond came after it.
    const provider = (built === null ? undefined : db.get<{ provider: string }>(
      `SELECT s.provider FROM assignments a JOIN sessions s ON s.session_id = COALESCE(
           (SELECT m.session_id FROM audit_events m
             WHERE m.kind = 'BINDING_RUNTIME_MOVED' AND m.role_key = a.role_key AND m.session_id IS NOT NULL AND m.at < ?
               AND json_extract(m.evidence_json, '$.generation') = a.binding_generation
             ORDER BY m.event_id DESC LIMIT 1),
           a.session_id)
        WHERE a.role_key = ? AND a.created_at <= ? AND (a.revoked_at IS NULL OR a.revoked_at >= ?) ORDER BY a.binding_generation LIMIT 1`,
      [built, ctoKey, built, built],
    ))?.provider ?? db.get<{ provider: string }>(
      `SELECT s.provider FROM assignments a LEFT JOIN conversational_actors actor ON actor.actor_id = a.actor_id
         JOIN sessions s ON s.session_id = COALESCE(actor.current_session_id, a.session_id)
        WHERE a.role_key = ? AND a.status = 'ACTIVE' ORDER BY a.binding_generation DESC LIMIT 1`,
      [ctoKey],
    )?.provider ?? null;
    // Earlier reviews are the records of the item's review steps, not a value some task named review.
    const previous = db.all<{ output_json: string | null }>(
      `SELECT s.output_json FROM work_steps s JOIN work_effects e ON e.step_id = s.id AND e.kind = 'review'
        WHERE s.item_id = ? AND s.id <> ? AND s.output_json IS NOT NULL ORDER BY s.rowid`,
      [effect.itemId, effect.stepId],
    ).flatMap((row) => {
      const review = (JSON.parse(row.output_json!) as { review?: ReviewRecord }).review;
      return review === undefined ? [] : [review];
    });
    const dir = join(stateDir, "reviews", effect.stepId);
    mkdirSync(dir, { recursive: true });
    // The review is a job of its own: a daemon that stops does not wait for it, and the next one finds it by its directory.
    const stopped = new Promise<"stopped">((resolve) => {
      if (signal.aborted) resolve("stopped");
      else signal.addEventListener("abort", () => resolve("stopped"), { once: true });
    });
    const outcome = await Promise.race([stopped, reviewer({
      step: effect.stepId,
      repository: { checkout: repo.checkout, name: `${repo.owner}/${repo.name}` },
      pr,
      base: pull.baseRefName,
      head: passed ?? pull.headRefOid,
      request: String(ledger.get(effect.itemId)?.request ?? effect.input["request"] ?? ""),
      writer: writerOf(provider),
      previous,
      dir,
    })]);
    if (outcome === "stopped") return { wait: {} };
    if (!outcome.done) return { fail: `the review ended without a verdict and runs again: ${outcome.why}` };
    const record = outcome.record;
    const opinions = findingsText(record.findings.filter((finding) => !finding.failed));
    if (record.verdict === "pass" && opinions !== null) tellCto(effect.stepId, effect.projectId, opinions);
    return {
      settle: {
        result: {
          outcome: record.verdict,
          head: record.head,
          note: `${record.findings.filter((finding) => finding.failed).length} failed, ${record.findings.filter((finding) => !finding.failed).length} opinions`,
          // `findings` is what build reads next; after a pass it holds the opinions only.
          set: { findings: record.verdict === "pass" ? opinions : findingsText(record.findings) },
          output: { review: record },
        },
        kept: { verdict: record.verdict, head: record.head },
      },
    };
  },
});
