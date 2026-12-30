import { describe, expect, it } from "vitest";

import { isRetiredModel } from "../../src/domain/fixed-role-runtime.ts";

const CODEX_MODEL = "gpt-6.3-astra";

describe("Codex runs only the owner-set model", () => {
  it("retires every GPT model but the owner-set one, and no Claude model", () => {
    for (const model of ["gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-5.6-luna-max"]) expect(isRetiredModel(model)).toBe(true);
    for (const model of [CODEX_MODEL, "opus", "sonnet", "claude-cli"]) expect(isRetiredModel(model)).toBe(false);
  });
});
