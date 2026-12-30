import type { AuditLog } from "../db/audit.ts";

/**
 * One entry of a configuration list the daemon left out, and why. Named by its variable and position, never by its
 * contents: the value may hold a session, a project or a key path.
 */
export interface SkippedConfigEntry {
  readonly variable: string;
  readonly index: number;
  readonly count: number;
  readonly reason: string;
}

export const skippedConfigLine = (entry: SkippedConfigEntry): string =>
  `${entry.variable}: entry ${entry.index} of ${entry.count} skipped: ${entry.reason}`;

/** Lines already reported by this process, so a list read again on a later pass is not reported again. */
const reported = new Set<string>();

/**
 * Says each skipped entry once per process: one stderr line, and one audit record when an audit log is open. A bad
 * entry never stops the daemon; the rest of its list is used.
 */
export const reportSkippedConfigEntries = (skipped: readonly SkippedConfigEntry[], audit?: Pick<AuditLog, "record">): void => {
  for (const entry of skipped) {
    const line = skippedConfigLine(entry);
    if (reported.has(line)) continue;
    reported.add(line);
    process.stderr.write(`${line}\n`);
    try {
      audit?.record({ kind: "CONFIG_ENTRY_SKIPPED", evidence: { ...entry } });
    } catch {
      /* the stderr line stands */
    }
  }
};
