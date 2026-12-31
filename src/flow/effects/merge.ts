import type { Db } from "../../db/database.ts";
import { ciVerdict, type PullRequest } from "../ci-verdict.ts";
import type { EngineEffect, WorkLedger } from "../ledger.ts";
import { DEFAULT_HIGH, type WorkSettings } from "../project-settings.ts";
import { itemNamed } from "../pr-reader.ts";
import type { EffectHandler, EffectOutcome } from "./runner.ts";
import { matchesGlob, rateLimited, repositoryOf, type EngineGitHub, type MergeMethod } from "./github.ts";

/**
 * The `merge` step (docs/prd/FLOW_ENGINE_PRD.md §8, §13.12). It reads the pull request first, every time, so a merge a stop cut
 * short is known by what GitHub shows. It merges only the head whose checks pass now (the §8 table read again for it) and, when
 * the step came from `ci`, only the commit CI passed, through `--match-head-commit`. The result is read from the pull request
 * afterwards, never from what `gh` said: merged; conflicting → `conflict`; anything else → `moved`, back to `ci`. While GitHub has
 * not worked out whether it can merge (UNKNOWN), it is read again a few seconds later.
 *
 * Right before the merge, whatever happened before: a pull request the item no longer has is not merged. One that is not
 * `high` yet becomes `high` and goes back through `ci` to its review when it changes a path of the repository's `high` list,
 * or when an item that has, had or was given it, or that it names, is (`riskHigh`): the engine never lowers risk.
 */

const METHODS: readonly MergeMethod[] = ["merge", "squash", "rebase"];

export const mergeHandler = ({ db, ledger, settings, github }: {
  db: Pick<Db, "get">;
  ledger: Pick<WorkLedger, "get" | "riskHigh">;
  settings: (repositoryId: string) => WorkSettings;
  github: EngineGitHub;
}): EffectHandler => ({
  async run(effect: EngineEffect, signal: AbortSignal): Promise<EffectOutcome> {
    const repo = repositoryOf(db, effect.repositoryId);
    if (repo === null) return { fail: `w${effect.itemId} has no GitHub repository to merge in` };
    const pr = Number(effect.input["pr"]);
    const passed = typeof effect.input["head"] === "string" ? effect.input["head"] : null;
    const where = `PR ${pr} of ${repo.owner}/${repo.name}`;
    const merged = (pull: PullRequest, kept: Record<string, unknown> = {}): EffectOutcome =>
      ({ settle: { observation: { pr, head: pull.headRefOid, draft: pull.isDraft, verdict: "merged" }, kept: { merged: pull.headRefOid, ...kept } } });
    const result = (outcome: "moved" | "conflict", note: string, head: string, set?: Record<string, unknown>): EffectOutcome =>
      ({ settle: { result: { outcome, note, head, ...(set === undefined ? {} : { set }) }, kept: { outcome } } });
    // The item went elsewhere while this merge waited or ran: what it found is kept, nothing more is done.
    const stillOpen = (): boolean => ledger.get(effect.itemId)?.open?.id === effect.stepId;

    const read = await github.pull(repo.owner, repo.name, pr, signal);
    if (!read.ok) return { fail: `${where} could not be read: ${read.reason}` };
    const pull = read.value;
    if (pull.state === "MERGED" && ledger.get(effect.itemId)?.pr === pr) return merged(pull);
    if (!effect.stepOpen || !stillOpen()) return { settle: { kept: { skipped: "the step closed before the merge" } } };
    if (pull.mergeable === "CONFLICTING") return result("conflict", `${where} conflicts with ${pull.baseRefName}`, pull.headRefOid);
    const project = settings(effect.repositoryId!);
    if (passed !== null && pull.headRefOid !== passed) {
      return result("moved", `${pull.headRefOid} was pushed after ${passed} passed, so it was not merged`, pull.headRefOid);
    }
    // GitHub works out whether a pull request can merge again each time its base moves: while it has not, it is read again.
    const unknown = pull.mergeable === "UNKNOWN";
    const verdict = ciVerdict(unknown ? { ...pull, mergeable: "MERGEABLE" } : pull, { ciNone: project.ci === "none" }).verdict;
    if (verdict !== "pass") return result("moved", `CI is ${verdict} on ${pull.headRefOid}, so it was not merged`, pull.headRefOid);
    if (unknown) return { wait: {} };

    if (ledger.get(effect.itemId)?.vars["risk"] !== "high") {
      const files = await github.files(repo.owner, repo.name, pr, signal);
      if (!files.ok) return { fail: `the paths ${where} changes could not be read: ${files.reason}` };
      const globs = project.high ?? DEFAULT_HIGH;
      const risky = files.value.find((path) => globs.some((glob) => matchesGlob(path, glob)));
      if (risky !== undefined) {
        return result("moved", `it changes ${risky}, a high-risk path, so it is reviewed before it merges`, pull.headRefOid, { risk: "high" });
      }
    }

    const allowed = await github.methods(repo.owner, repo.name, signal);
    if (!allowed.ok) return { fail: `the merge methods ${repo.owner}/${repo.name} allows could not be read: ${allowed.reason}` };
    const method = METHODS.find((one) => allowed.value[one]);
    if (method === undefined) return { fail: `${repo.owner}/${repo.name} allows no merge method` };
    if (!stillOpen()) return { settle: { kept: { skipped: "the step closed before the merge" } } };
    // With nothing awaited before the merge. The effect's repository is the item's, which is set once.
    const item = ledger.get(effect.itemId)!;
    if (item.pr !== pr) return result("moved", `${where} is no longer w${item.id}'s, so it was not merged`, pull.headRefOid);
    if (item.vars["risk"] !== "high" && ledger.riskHigh(effect.repositoryId!, pr, itemNamed(pull))) {
      return result("moved", `an item that has, had or was given ${where}, or that it names, is high-risk, so it is reviewed before it merges`, pull.headRefOid, { risk: "high" });
    }

    const ran = await github.merge(repo.owner, repo.name, pr, method, pull.headRefOid, { title: pull.title, body: pull.body }, signal);
    const after = await github.pull(repo.owner, repo.name, pr, signal);
    if (!after.ok) return { fail: `${where} could not be read after the merge was asked for, and is read again: ${after.reason}` };
    if (after.value.state === "MERGED") return merged(after.value, { method });
    // No answer at all from gh, or GitHub's rate limit: nothing was said of the pull request, so it is asked again, not sent round.
    if (ran.failure !== null) return { fail: `the merge gave no answer: ${ran.failure}` };
    const said = `${ran.stderr}\n${ran.stdout}`.trim().split("\n").find((line) => line.trim() !== "")?.trim() ?? "";
    if (rateLimited(ran)) return { fail: `GitHub refused the merge for its rate limit: ${said.slice(0, 300)}` };
    if (after.value.mergeable === "CONFLICTING") return result("conflict", `${where} conflicts with ${after.value.baseRefName}`, after.value.headRefOid);
    // A repository that wants the branch up to date refuses it once the base moved on: bringing the base in is sync's work.
    const state = await github.mergeState(repo.owner, repo.name, pr, signal);
    if (!state.ok) return { fail: `whether ${where} is behind its base could not be read: ${state.reason}` };
    if (state.value === "behind") return result("conflict", `${where} is behind ${after.value.baseRefName}, which this repository wants it up to date with`, after.value.headRefOid);
    return result("moved", `${where} was not merged${said ? `; gh said: ${said.slice(0, 300)}` : ""}`, after.value.headRefOid);
  },
});
