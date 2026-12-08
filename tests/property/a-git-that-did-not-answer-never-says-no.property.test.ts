/**
 * Property: ACP reads "git said no" (a nonzero exit, a null from `tryRevParse`, `mergeBase` or `remoteUrl`, a dirty
 * `isClean`) only from a git that exited with its own code inside its time bound. A git killed by the bound or by anything
 * else, one that never started, one whose output overflowed, and one that settled at or after its bound (alone, or under a
 * deadline it shares with another git) is an error, never an answer.
 *
 * Bugs this property covers:
 * - 17f0d6f7 every git call has a time bound, and a killed git is not git saying no (#869)
 * - 152c21c6 a git that settles after its bound, or after a shared deadline, is not counted as answering (#1082 R3-01)
 */
import type * as ChildProcess from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { isAcpError } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { git, isClean, mergeBase, remoteUrl, tryRevParse } from "../../src/git/git.ts";
import { forAll, type Random } from "./random.ts";

type Settlement =
  | { kind: "answer"; elapsed: number; stdout: string }
  | { kind: "no"; elapsed: number; code: number }
  | { kind: "bound-kill"; elapsed: number }
  | { kind: "outside-kill"; elapsed: number; signal: string }
  | { kind: "did-not-run"; elapsed: number; code: string };

/** The settlements the next git processes will have, and the monotonic clock `git()` reads. */
const script = vi.hoisted(() => ({
  next: [] as Array<(timeout: number) => Settlement>,
  now: 1_000,
  spawned: [] as number[],
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  const { promisify } = await import("node:util");
  const execFile = Object.assign(() => {
    throw new Error("only the promisified form is used");
  }, {
    [promisify.custom]: (_file: string, _args: readonly string[], options: { timeout: number }) => {
      script.spawned.push(options.timeout);
      const settlement = script.next.shift()?.(options.timeout);
      if (settlement === undefined) return Promise.reject(new Error("the test scripted no further git"));
      script.now += settlement.elapsed;
      if (settlement.kind === "answer") return Promise.resolve({ stdout: settlement.stdout, stderr: "" });
      const error = Object.assign(new Error(`git ${settlement.kind}`), { stdout: "", stderr: "fatal: scripted" },
        settlement.kind === "no" ? { code: settlement.code, signal: null, killed: false }
          : settlement.kind === "bound-kill" ? { code: null, signal: "SIGTERM", killed: true }
            : settlement.kind === "outside-kill" ? { code: null, signal: settlement.signal, killed: false }
              : { code: settlement.code });
      return Promise.reject(error);
    },
  });
  return { ...actual, execFile };
});

beforeAll(() => {
  vi.spyOn(performance, "now").mockImplementation(() => script.now);
});
afterAll(() => {
  vi.restoreAllMocks();
});

/** One random way a git process can end, given the bound it was started with. */
const settlement = (rng: Random) => (timeout: number): Settlement => {
  const elapsed = rng.pick([0, 1, Math.floor(timeout / 2), timeout - 1, timeout, timeout + 7]);
  const kind = rng.pick(["answer", "answer", "no", "no", "bound-kill", "outside-kill", "did-not-run"] as const);
  if (kind === "answer") return { kind, elapsed, stdout: rng.pick(["", "abc123\n", " M file.ts\n", "?? new.ts\n"]) };
  if (kind === "no") return { kind, elapsed, code: rng.pick([1, 1, 128, 129, 2]) };
  if (kind === "bound-kill") return { kind, elapsed: Math.max(elapsed, timeout) };
  if (kind === "outside-kill") return { kind, elapsed, signal: rng.pick(["SIGTERM", "SIGKILL", "SIGPIPE"]) };
  return { kind, elapsed, code: rng.pick(["ENOENT", "EACCES", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"]) };
};

type Seen = { value: unknown } | { refused: string };
const outcome = async (run: () => Promise<unknown>): Promise<Seen> => {
  try {
    return { value: await run() };
  } catch (error) {
    if (!isAcpError(error)) throw error;
    return { refused: error.reasonCode };
  }
};

/** What one git call must come to: git's own answer (`exit`), or a refusal naming why there is none. */
const expected = (s: Settlement, timeout: number, late = false): { exit: number; stdout: string } | { refused: string } => {
  const overdue = late || s.elapsed >= timeout;
  if (overdue || s.kind === "bound-kill") return { refused: ReasonCode.GIT_TIMEOUT };
  if (s.kind === "answer") return { exit: 0, stdout: s.stdout };
  if (s.kind === "no") return { exit: s.code, stdout: "" };
  return { refused: ReasonCode.INTERNAL_ERROR };
};

describe("a git that did not answer never says no", () => {
  it("git(): an exit code is returned only when git produced it inside its bound", async () => {
    await forAll(400, async (rng) => {
      const timeout = rng.pick([1, 50, 1_000, 120_000]);
      const allowFailure = rng.bool();
      let seen: Settlement | undefined;
      const make = settlement(rng);
      script.next = [(t) => (seen = make(t))];
      const got = await outcome(() => git("/repo", ["status", "--porcelain"], { allowFailure, timeoutMs: timeout }));
      expect(script.next, "the scripted git ran").toHaveLength(0);
      const want = expected(seen!, timeout);
      if ("refused" in want) expect(got, JSON.stringify(seen)).toEqual({ refused: want.refused });
      else if (want.exit === 0 || allowFailure) {
        expect(got, JSON.stringify(seen)).toMatchObject({ value: { exitCode: want.exit } });
      } else expect(got, JSON.stringify(seen)).toEqual({ refused: ReasonCode.INTERNAL_ERROR });
    });
  });

  it("tryRevParse, mergeBase and remoteUrl answer null only for git's own no", async () => {
    await forAll(300, async (rng) => {
      const reader = rng.pick([
        () => tryRevParse("/repo", "HEAD", { timeoutMs: 1_000 }),
        () => mergeBase("/repo", "a", "b"),
        () => remoteUrl("/repo"),
      ]);
      let seen: Settlement | undefined;
      let bound = 0;
      const make = settlement(rng);
      script.next = [(t) => ((bound = t), (seen = make(t)))];
      const got = await outcome(reader);
      const want = expected(seen!, bound);
      if ("refused" in want) expect(got, JSON.stringify(seen)).toEqual(want);
      else expect(got, JSON.stringify(seen)).toEqual({ value: want.exit === 0 ? want.stdout.trim() : null });
    });
  });

  it("isClean answers only when both of its gits answered inside the one deadline they share", async () => {
    await forAll(300, async (rng) => {
      const timeoutMs = rng.pick([2, 40, 1_000]);
      const startedAt = script.now;
      const endsAt = startedAt + timeoutMs;
      const seen: Array<{ s: Settlement; timeout: number; startedAt: number }> = [];
      const make = settlement(rng);
      script.next = [0, 1].map(() => (t: number) => {
        const s = make(t);
        seen.push({ s, timeout: t, startedAt: script.now });
        return s;
      });
      script.spawned = [];
      const got = await outcome(() => isClean("/repo", { timeoutMs }));
      // The first git (configuration discovery) may say no; its no is an answer there.
      const first = seen[0]!;
      const firstWant = expected(first.s, first.timeout, first.startedAt + first.s.elapsed >= endsAt);
      if ("refused" in firstWant) {
        expect(got, JSON.stringify(seen)).toEqual(firstWant);
        expect(script.spawned).toHaveLength(1);
        return;
      }
      const left = Math.floor(endsAt - script.now);
      if (seen.length === 1) {
        // Nothing left of the deadline: the status git is not started, and that is a timeout, not a clean answer.
        expect(left, JSON.stringify(seen)).toBeLessThan(1);
        expect(got).toEqual({ refused: ReasonCode.GIT_TIMEOUT });
        return;
      }
      const second = seen[1]!;
      expect(second.timeout, "the status git gets what is left of the shared deadline").toBe(Math.floor(endsAt - second.startedAt));
      const secondWant = expected(second.s, second.timeout, second.startedAt + second.s.elapsed >= endsAt);
      if ("refused" in secondWant) expect(got, JSON.stringify(seen)).toEqual(secondWant);
      else if (secondWant.exit !== 0) expect(got, JSON.stringify(seen)).toEqual({ refused: ReasonCode.INTERNAL_ERROR });
      else expect(got).toEqual({ value: secondWant.stdout.trim().length === 0 });
    });
  });
});
