import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { Db } from "../../db/database.ts";
import { Role, roleKeyFor } from "../../domain/types.ts";
import type { EngineEffect, WorkLedger } from "../ledger.ts";
import type { EffectHandler, EffectOutcome } from "./runner.ts";
import { repositoryOf, type EngineGitHub } from "./github.ts";

/**
 * The `review` step (docs/prd/FLOW_ENGINE_PRD.md §8, ADR-0013): it calls the reviewer (`src/flow/review/index.ts`) and turns its
 * verdict into `pass` or `fail`. A failed reproduction goes back to `build` as `findings`; on `pass` the opinions still go to the
 * CTO, once, asking for nothing. A review that ends without a verdict is neither: it runs again. Its directory survives a
 * restart, so a reviewer a stop left running is the one the next call finds, never a second one.
 */

// The reviewer's interface, as `src/flow/review/index.ts` declares it.
export interface ReviewRequest {
  step: string;
  repository: { checkout: string; name: string };
  pr: number;
  base: string;
  head: string;
  request: string;
  writer: "claude" | "codex" | "unknown";
  /** Earlier reviews of this item, oldest first. */
  previous: ReviewRecord[];
  /** `<state dir>/reviews/<step>`, which survives a restart. */
  dir: string;
}
export interface Finding { title: string; detail: string; repro: { dir: string; command: string } | null; failed: boolean; tail: string | null }
export interface ReviewRecord { step: string; head: string; base: string; patchId: string; ranReviewer: boolean; findings: Finding[]; verdict: "pass" | "fail" }
export type ReviewOutcome = { done: true; record: ReviewRecord } | { done: false; why: string };
export type Reviewer = (request: ReviewRequest) => Promise<ReviewOutcome>;

/**
 * The reviewer the daemon calls: `module`'s `review`, by default `src/flow/review/index` beside this build. Loaded when first
 * called, so a build without it still runs every other step, and a review step says why it cannot go on.
 */
export const loadReviewer = (module?: string): Reviewer => {
  const own = new URL(`../review/index.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url).href;
  return async (request) => {
    const loaded = (await import(module ?? own)) as { review?: Reviewer };
    if (typeof loaded.review !== "function") throw new Error(`${module ?? own} has no review function`);
    return loaded.review(request);
  };
};

/** What the CTO reads back in `build`: each failed reproduction, then the opinions apart. Null when there is nothing. */
export const findingsText = (findings: readonly Finding[]): string | null => {
  const failed = findings.filter((finding) => finding.failed);
  const opinions = findings.filter((finding) => !finding.failed);
  const blocks = [
    ...(failed.length > 0 ? [[
      "failed — each of these fails now; fix it and add the reproduction to the PR as a test:",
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
    const provider = db.get<{ provider: string }>(
      `SELECT s.provider FROM assignments a LEFT JOIN conversational_actors actor ON actor.actor_id = a.actor_id
         JOIN sessions s ON s.session_id = COALESCE(actor.current_session_id, a.session_id)
        WHERE a.role_key = ? AND a.status = 'ACTIVE' ORDER BY a.binding_generation DESC LIMIT 1`,
      [roleKeyFor(Role.PRIMARY_CTO, { projectId: effect.projectId })],
    )?.provider ?? null;
    const previous = db.all<{ output_json: string | null }>(
      "SELECT output_json FROM work_steps WHERE item_id = ? AND id <> ? AND output_json IS NOT NULL ORDER BY rowid",
      [effect.itemId, effect.stepId],
    ).flatMap((row) => {
      const review = (JSON.parse(row.output_json!) as { review?: ReviewRecord }).review;
      return review === undefined ? [] : [review];
    });
    const dir = join(stateDir, "reviews", effect.stepId);
    mkdirSync(dir, { recursive: true });
    const outcome = await reviewer({
      step: effect.stepId,
      repository: { checkout: repo.checkout, name: `${repo.owner}/${repo.name}` },
      pr,
      base: pull.baseRefName,
      head: pull.headRefOid,
      request: String(ledger.get(effect.itemId)?.request ?? effect.input["request"] ?? ""),
      writer: writerOf(provider),
      previous,
      dir,
    });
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
