/**
 * Property: an MCP mutation's idempotency key runs its handler at most once, and a later call with the key gets the first
 * call's stored answer only when it is the same request from the same principal under the same authority; anything else
 * is refused without running. Only a handler that certifies it did nothing frees the key.
 *
 * Bugs this property covers:
 * - d9dffdf8 a key replays only the request and principal it was reserved for, under current authority (#1193)
 * - 968eeca5 a refusal the handler throws is stored and replayed, not left an unknown outcome (#1254, #1255)
 */
import { describe, expect, it } from "vitest";

import { acpError, allow, deny } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { McpMutationNotExecuted } from "../../src/ingress/ingress-guard.ts";
import { idempotentMcpMutation, ok, type AuthenticatedMcpPeer, type ToolResult } from "../../src/mcp/shared.ts";
import { makeCore } from "../helpers/fixtures.ts";
import { forAll, type Random } from "./random.ts";

type Outcome = "ok" | "refused" | "not-executed" | "crash";

/** What the model expects a key to hold. */
type Slot =
  | { state: "done"; actor: string; fingerprint: string; result: ToolResult }
  | { state: "unknown"; actor: string; fingerprint: string }
  | { state: "running"; actor: string; fingerprint: string };

interface Call {
  key: string;
  actor: string;
  session: string;
  args: Record<string, unknown>;
  generation: number;
  authorityAllowed: boolean;
  outcome: Outcome;
}

const reasonOf = (result: ToolResult): string => String(result.structuredContent?.["reasonCode"]);

const fingerprintOf = (call: Call): string =>
  JSON.stringify([call.actor, call.session, call.generation, Object.entries(call.args).sort(([a], [b]) => (a < b ? -1 : 1))]);

const randomCall = (rng: Random, generation: number): Call => ({
  key: rng.pick([`${rng.seed}:k1`, `${rng.seed}:k2`, `${rng.seed}:k3`, "", "  "].slice(0, rng.bool(0.95) ? 3 : 5)),
  actor: rng.pick(["cto-a", "cto-a", "cto-b"]),
  session: rng.pick(["s1", "s1", "s2"]),
  args: rng.pick([{ runId: "run_1", text: "a" }, { runId: "run_1", text: "a\r\n" }, { runId: "run_2", text: "a" }, { text: "a", runId: "run_1" }]),
  generation,
  authorityAllowed: rng.bool(0.9),
  outcome: rng.pick<Outcome>(["ok", "ok", "ok", "refused", "not-executed", "crash"]),
});

describe("an idempotency key runs its mutation at most once", () => {
  it("answers every later call from the stored first answer, or refuses it, and never runs the handler again", async () => {
    // One database for every seed (a schema per seed is most of the cost); each seed's keys are its own.
    const core = makeCore();
    await forAll(80, async (rng) => {
      const model = new Map<string, Slot>();
      const executions = new Map<string, number>();
      let generation = 1;
      let produced = 0;

      /** Issues one call; `hold` keeps its handler running until the returned release is called. */
      const issue = (call: Call, hold = false) => {
        let release: () => void = () => undefined;
        const held = hold ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve();
        const peer: AuthenticatedMcpPeer = { actor: call.actor, sessionId: call.session, sessionIncarnation: "inc-1" };
        const pending = idempotentMcpMutation(core, peer, call.key, async () => {
          executions.set(call.key, (executions.get(call.key) ?? 0) + 1);
          await held;
          if (call.outcome === "refused") throw acpError(ReasonCode.CONFLICT, "the handler refused this request", { at: "handler" });
          if (call.outcome === "not-executed") throw new McpMutationNotExecuted("refused before any effect");
          if (call.outcome === "crash") throw new Error("the handler died after its effect");
          produced += 1;
          return ok({ produced, key: call.key });
        }, {
          toolName: "fixture_mutation",
          arguments: { idempotencyKey: call.key, ...call.args },
          authority: () => (call.authorityAllowed
            ? allow(ReasonCode.OK, { roleKey: "PRIMARY_CTO:demo", bindingGeneration: call.generation })
            : deny(ReasonCode.CLAIM_OWNER_GENERATION_REVOKED, "the caller's binding is no longer current")),
        });
        return { pending: pending.then((result) => ({ result, error: null }), (error: unknown) => ({ result: null, error })), release };
      };

      /** The answer the model expects for a call made while the key holds `slot`; null when the handler must run. */
      const expectedFor = (call: Call, slot: Slot | undefined): string | ToolResult | null => {
        if (call.key.trim() === "") return ReasonCode.INVALID_ARGUMENT;
        if (!call.authorityAllowed) return ReasonCode.CLAIM_OWNER_GENERATION_REVOKED;
        if (slot === undefined) return null;
        if (slot.actor !== call.actor) return ReasonCode.MCP_PEER_UNAUTHENTICATED;
        if (slot.fingerprint !== fingerprintOf(call)) return ReasonCode.CONFLICT;
        if (slot.state === "done") return slot.result;
        return slot.state === "running" ? ReasonCode.INGRESS_REPLAY_IGNORED : ReasonCode.MCP_MUTATION_OUTCOME_UNKNOWN;
      };

      const check = (call: Call, expected: string | ToolResult | null, got: { result: ToolResult | null; error: unknown }, ranBefore: number) => {
        const ran = (executions.get(call.key) ?? 0) - ranBefore;
        const what = `${JSON.stringify(call)} expected ${typeof expected === "string" ? expected : JSON.stringify(expected)}`;
        if (expected === null) {
          expect(ran, what).toBe(1);
          if (call.outcome === "ok") {
            expect(got.result?.isError, what).toBeUndefined();
            model.set(call.key, { state: "done", actor: call.actor, fingerprint: fingerprintOf(call), result: got.result! });
          } else if (call.outcome === "refused") {
            expect(got.error, `${what}: a thrown refusal is answered, not rethrown`).toBeNull();
            expect(reasonOf(got.result!), what).toBe(ReasonCode.CONFLICT);
            model.set(call.key, { state: "done", actor: call.actor, fingerprint: fingerprintOf(call), result: got.result! });
          } else if (call.outcome === "not-executed") {
            expect(got.error, what).toBeInstanceOf(McpMutationNotExecuted);
            model.delete(call.key);
          } else {
            expect((got.error as Error | null)?.message, what).toBe("the handler died after its effect");
            model.set(call.key, { state: "unknown", actor: call.actor, fingerprint: fingerprintOf(call) });
          }
          return;
        }
        expect(ran, `${what}: the handler ran again`).toBe(0);
        expect(got.error, what).toBeNull();
        if (typeof expected === "string") expect(reasonOf(got.result!), what).toBe(expected);
        else expect(got.result, what).toEqual(expected);
      };

      for (let step = 0; step < 40; step += 1) {
        if (rng.bool(0.1)) generation += 1;
        const call = randomCall(rng, rng.bool(0.85) ? generation : generation - 1);
        if (rng.bool(0.2) && call.key.trim() !== "" && call.authorityAllowed && !model.has(call.key)) {
          // Two calls overlap: the second arrives while the first one's handler is still running.
          const ranBefore = executions.get(call.key) ?? 0;
          const first = issue(call, true);
          await new Promise((resolve) => setImmediate(resolve));
          const second = randomCall(rng, generation);
          second.key = call.key;
          const secondRanBefore = executions.get(call.key) ?? 0;
          const expectedSecond = expectedFor(second, { state: "running", actor: call.actor, fingerprint: fingerprintOf(call) });
          const secondGot = await issue(second).pending;
          check(second, expectedSecond === null ? ReasonCode.INGRESS_REPLAY_IGNORED : expectedSecond, secondGot, secondRanBefore);
          first.release();
          check(call, null, await first.pending, ranBefore);
          continue;
        }
        const ranBefore = executions.get(call.key) ?? 0;
        const expected = expectedFor(call, model.get(call.key));
        check(call, expected, await issue(call).pending, ranBefore);
      }

      // Each stored answer was produced by exactly one run, and no key ran more often than it was freed plus once.
      for (const [key, slot] of model) {
        if (slot.state === "done" && slot.result.isError !== true) {
          expect((slot.result.structuredContent?.["value"] as { key: string }).key).toBe(key);
        }
      }
    });
    core.db.close();
  });
});
