/**
 * The trailer keys this project records, named once.
 *
 * Not exhaustive of what CommitLore writes: `Provenance:` and `Unverified:` appear in records on
 * `main` (see d0d885f) and are absent here, exactly as they were absent from the regex. Anything
 * that must not lose a record should preserve by default and exclude by name, rather than keep
 * only what this list happens to mention.
 */
export const RECORD_TRAILER_KEYS = Object.freeze([
  "Limit",
  "Ruled-out",
  "Warn",
  "Supersedes",
  "Refs",
  "Record-Id",
]);

/** The same set as the anchored line matcher the callers used before it had a name. */
export const RECORD_TRAILER_KEY_PATTERN = new RegExp(`^(${RECORD_TRAILER_KEYS.join("|")}):`);
