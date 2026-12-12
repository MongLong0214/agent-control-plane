import { describe, expect, it } from "vitest";

import { systemClock } from "../../src/core/clock.ts";
import { isRetiredModel } from "../../src/domain/fixed-role-runtime.ts";
import { CODEX_MODEL, CodexCliAdapter } from "../../src/runtime/cli-adapters.ts";

/**
 * Owner, 2026-12-12: Codex runs one model. A caller, binding or receipt that names any other is refused at the
 * adapter, so no older model is reached through a path `isRetiredModel` does not cover. Claude models are untouched.
 */
const adapter = () => new CodexCliAdapter({ clock: systemClock, capacityFile: "/nonexistent/gpt.json", binary: process.execPath });

describe("Codex runs only the owner-set model", () => {
  it("refuses a session on any other model", async () => {
    await expect(adapter().startSession({ model: "gpt-6.2-astra", workdir: "/tmp", purpose: "worker:task" }))
      .rejects.toThrow(/not allowed/u);
    await expect(adapter().startSession({ model: "gpt-6.2-sol", workdir: "/tmp", purpose: "worker:task" }))
      .rejects.toThrow(/not allowed/u);
  });

  it("refuses a turn that names any other model, before anything is spawned", async () => {
    const result = await adapter().invoke({ prompt: "x", workdir: "/tmp", readOnly: true, model: "gpt-6.2-astra", timeoutMs: 1_000, correlationId: "t" });
    expect(result).toMatchObject({ ok: false, model: "gpt-6.2-astra" });
    expect(result.error).toMatch(/not allowed/u);
  });

  it("opens a session on the owner-set model", async () => {
    const handle = await adapter().startSession({ model: CODEX_MODEL, workdir: "/tmp", purpose: "worker:task" });
    expect(handle.model).toBe(CODEX_MODEL);
  });

  it("retires every GPT model but the owner-set one, and no Claude model", () => {
    for (const model of ["gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-5.6-luna-max"]) expect(isRetiredModel(model)).toBe(true);
    for (const model of [CODEX_MODEL, "opus", "sonnet", "claude-cli"]) expect(isRetiredModel(model)).toBe(false);
  });
});
