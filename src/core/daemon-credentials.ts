/**
 * The daemon's own credentials, and how they stay with it. Whatever the daemon starts (a review by another company's
 * model, a project's command, gh, git) gets its environment from the daemon's: a credential in there is one that program can
 * read and print. On 2026-12-31 the key that signs in Buzz was found handed to every review and written into its files.
 */

/** Read by the daemon alone; `withoutCredentials` takes them out of what a child gets. */
const DAEMON_ONLY = [
  "BUZZ_PRIVATE_KEY", "ACP_OPERATOR_TOKEN", "ACP_OPERATOR_TOKEN_FILE", "ACP_MCP_TOKEN", "ACP_BUZZ_INGRESS_SECRET", "GH_TOKEN", "GITHUB_TOKEN",
];

export const withoutCredentials = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const given: NodeJS.ProcessEnv = { ...env };
  for (const name of DAEMON_ONLY) delete given[name];
  return given;
};

let held: string | undefined;

/** At the daemon's start: the signing key goes from the environment into this process's memory, so no child inherits it. */
export const holdSigningKey = (): void => {
  held = process.env["BUZZ_PRIVATE_KEY"];
  delete process.env["BUZZ_PRIVATE_KEY"];
};

/** The key this process signs with in Buzz: the environment's in a command, the one held in the daemon. */
export const signingKey = (): string | undefined => process.env["BUZZ_PRIVATE_KEY"] ?? held;
