import { expect, it } from "vitest";

import { usableCanonicalSessions } from "../../src/buzz/canonical-session-entries.ts";

/** One bad entry of `ACP_CANONICAL_SESSIONS_JSON` is left out and named by its position; every other entry is used. */
const entry = (n: number, overrides: Record<string, unknown> = {}) => ({
  sessionUuid: `${n}${n}${n}${n}${n}${n}${n}${n}-1111-4111-8111-111111111111`,
  projectId: `prj_${n}`,
  buzzActorId: `buzz:cto-${n}`,
  ...overrides,
});

it("uses the good entries and skips each bad one with its index and reason, never its contents", () => {
  const raw = JSON.stringify([
    entry(1),
    entry(2, { surplus: true }),
    entry(3, { projectId: "   " }),
    entry(4, { sessionUuid: entry(1).sessionUuid }),
    entry(5),
    entry(6),
    entry(7),
  ]);
  const { sessions, skipped } = usableCanonicalSessions(raw, {
    registered: (projectId) => projectId !== "prj_5",
    conflicts: (one) => one.projectId === "prj_6",
  });
  expect(sessions.map((one) => one.projectId)).toEqual(["prj_1", "prj_7"]);
  expect(skipped.map((one) => [one.index, one.reason])).toEqual([
    [1, "it is not an object of sessionUuid, projectId, buzzActorId and an optional buzzAddress"],
    [2, "a field is blank, padded or not in its form"],
    [3, "its sessionUuid repeats an earlier entry's"],
    [4, "it names a project that is not registered"],
    [5, "it conflicts with an entitlement the database holds"],
  ]);
  expect(JSON.stringify(skipped)).not.toContain("prj_");
});

it("reads a value that is not a JSON array as no entries, and says so", () => {
  expect(usableCanonicalSessions("{not json", { registered: () => true, conflicts: () => false })).toEqual({
    sessions: [],
    skipped: [{ variable: "ACP_CANONICAL_SESSIONS_JSON", index: 0, count: 1, reason: "the value is not a JSON array" }],
    count: 1,
    positionOf: expect.any(Function),
  });
});
