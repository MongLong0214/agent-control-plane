/**
 * What the DOCTOR_REPORT records of a serving daemon's checks say about one failure, read in SQL over `audit_events`:
 * the evidence a failure's episode is counted from (`Daemon`'s `servingEpisodeOf`) and a serving incident is resolved by
 * (`ceo-incident-notices.ts`).
 */

/** The records of the system doctors that probed the repositories: a daemon start's own doctor (HOST_PROBES_DEFERRED) did not. */
export const PROBING_DOCTOR_REPORT = `kind = 'DOCTOR_REPORT' AND json_valid(evidence_json)
  AND json_extract(evidence_json, '$.scope') = 'system'
  AND NOT EXISTS (SELECT 1 FROM json_each(evidence_json, '$.findings') AS h
                   WHERE json_extract(h.value, '$.code') = 'HOST_PROBES_DEFERRED')`;

/**
 * A probing doctor's record that shows one failure gone: it reached the failure's scope and did not find it blocking. A
 * repository the sweep did not reach (REPOSITORY_PROBE_NOT_REACHED) is never evidence that it recovered. Parameters:
 * the failure's code, its scope, its scope again.
 */
export const FAILURE_CLEARED_REPORT = `${PROBING_DOCTOR_REPORT}
  AND NOT EXISTS (SELECT 1 FROM json_each(evidence_json, '$.findings') AS f
                   WHERE json_extract(f.value, '$.code') = ? AND json_extract(f.value, '$.scope') = ?
                     AND json_extract(f.value, '$.blocking') = 1)
  AND NOT EXISTS (SELECT 1 FROM json_each(evidence_json, '$.findings') AS u
                   WHERE json_extract(u.value, '$.code') = 'REPOSITORY_PROBE_NOT_REACHED'
                     AND json_extract(u.value, '$.scope') = ?)`;

/** A probing doctor's record that reached every repository: no REPOSITORY_PROBE_NOT_REACHED at all. */
export const EVERY_REPOSITORY_REACHED = `NOT EXISTS (SELECT 1 FROM json_each(evidence_json, '$.findings') AS u
  WHERE json_extract(u.value, '$.code') = 'REPOSITORY_PROBE_NOT_REACHED')`;
