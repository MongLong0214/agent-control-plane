import { describe, expect, it } from "vitest";

import { DEFAULT_REVIEWER } from "../../src/app/control-plane.ts";
import { reviewerSelectionOrder, type ReviewerPreference } from "../../src/review/blind-review.ts";
import { CODEX_MODEL } from "../../src/runtime/cli-adapters.ts";

/**
 * CEO 2026-12-12: Codex work never falls back to another model. When the Codex reviewer cannot run, the review is
 * blocked; nothing else is invoked in its place. A reviewer configured on another provider keeps its fallbacks.
 */
const codex: ReviewerPreference = { provider: "gpt", model: CODEX_MODEL, effort: "xhigh" };
const opus: ReviewerPreference = { provider: "claude", model: "opus", effort: null };

describe("a Codex reviewer has no fallback", () => {
  it("tries only the Codex reviewer, even when a configuration names fallbacks", () => {
    expect(reviewerSelectionOrder(codex, [opus])).toEqual([codex]);
    expect(reviewerSelectionOrder(codex, [])).toEqual([codex]);
  });

  it("keeps the fallbacks of a reviewer on another provider", () => {
    expect(reviewerSelectionOrder(opus, [codex])).toEqual([opus, codex]);
  });

  it("ships a default reviewer on the Codex model at xhigh with no fallback", () => {
    expect(DEFAULT_REVIEWER).toEqual({ preferred: codex, fallbacks: [] });
  });
});
