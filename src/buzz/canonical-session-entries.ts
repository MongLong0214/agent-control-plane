import { z } from "zod";

import {
  MAX_CANONICAL_ADOPTABLE_SESSIONS,
  assertCanonicalSessionsValid,
  type CanonicalAdoptableSession,
} from "../registry/canonical-self-claim.ts";
import type { SkippedConfigEntry } from "./config-entries.ts";

const entrySchema = z
  .object({ sessionUuid: z.string(), projectId: z.string(), buzzActorId: z.string(), buzzAddress: z.string().optional() })
  .strict();

const UNIQUE_FIELDS = ["sessionUuid", "projectId", "buzzActorId"] as const;

/**
 * `ACP_CANONICAL_SESSIONS_JSON`, entry by entry. An entry that is not of the entry's shape or form, repeats an earlier
 * entry's session, project or identity, names a project the registry does not hold, or conflicts with an entitlement the
 * database holds is skipped and named; every other entry is used. A value that is not a JSON array is no list at all.
 */
export const usableCanonicalSessions = (
  raw: string,
  checks: { registered: (projectId: string) => boolean; conflicts: (entry: CanonicalAdoptableSession) => boolean },
): {
  sessions: CanonicalAdoptableSession[]; skipped: SkippedConfigEntry[];
  /** The variable's entry count, and a used entry's place in it (-1 for one not from it), so one skipped later is named where the operator wrote it. */
  count: number; positionOf: (entry: CanonicalAdoptableSession) => number;
} => {
  const variable = "ACP_CANONICAL_SESSIONS_JSON";
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    decoded = undefined;
  }
  if (!Array.isArray(decoded)) {
    return { sessions: [], skipped: [{ variable, index: 0, count: 1, reason: "the value is not a JSON array" }], count: 1, positionOf: () => -1 };
  }
  const count = decoded.length;
  const sessions: CanonicalAdoptableSession[] = [];
  const positions = new Map<CanonicalAdoptableSession, number>();
  const skipped: SkippedConfigEntry[] = [];
  const seen = new Map<string, Set<string>>(UNIQUE_FIELDS.map((field) => [field, new Set<string>()]));
  decoded.forEach((value: unknown, index) => {
    const skip = (reason: string): void => void skipped.push({ variable, index, count, reason });
    const parsed = entrySchema.safeParse(value);
    if (!parsed.success) return skip("it is not an object of sessionUuid, projectId, buzzActorId and an optional buzzAddress");
    const entry: CanonicalAdoptableSession = parsed.data.buzzAddress === undefined
      ? { sessionUuid: parsed.data.sessionUuid, projectId: parsed.data.projectId, buzzActorId: parsed.data.buzzActorId }
      : { ...parsed.data, buzzAddress: parsed.data.buzzAddress };
    try {
      assertCanonicalSessionsValid([entry]);
    } catch {
      return skip("a field is blank, padded or not in its form");
    }
    const repeated = UNIQUE_FIELDS.find((field) => seen.get(field)!.has(entry[field]));
    if (repeated !== undefined) return skip(`its ${repeated} repeats an earlier entry's`);
    if (sessions.length >= MAX_CANONICAL_ADOPTABLE_SESSIONS) return skip(`a claim reads at most ${MAX_CANONICAL_ADOPTABLE_SESSIONS} entries`);
    if (!checks.registered(entry.projectId)) return skip("it names a project that is not registered");
    if (checks.conflicts(entry)) return skip("it conflicts with an entitlement the database holds");
    for (const field of UNIQUE_FIELDS) seen.get(field)!.add(entry[field]);
    sessions.push(entry);
    positions.set(entry, index);
  });
  return { sessions, skipped, count, positionOf: (entry) => positions.get(entry) ?? -1 };
};
