/**
 * The daemon's own credentials, and how they stay with it. Whatever the daemon starts (a review by another company's
 * model, a project's command, gh, git) gets its environment from the daemon's: a credential in there is one that program can
 * read and print. On 2026-12-31 the key that signs in Buzz was found handed to every review and written into its files.
 */

/** Known by how it is named, not by a list: the list of them lacked two. ACP's own, Buzz's and GitHub's. */
const CREDENTIAL = /^(?:ACP_\w*(?:TOKEN|SECRET|API_KEY|PRIVATE_KEY|PASSWORD)\w*|BUZZ_PRIVATE_KEY|GH_TOKEN|GITHUB_TOKEN)$/u;

/** The environment for a program the daemon starts and does not hand a credential on purpose. */
export const withoutCredentials = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !CREDENTIAL.test(name)));

let held: string | undefined;

/** At the daemon's start: the signing key goes from the environment into this process's memory, so no child inherits it. */
export const holdSigningKey = (): void => {
  held = process.env["BUZZ_PRIVATE_KEY"];
  delete process.env["BUZZ_PRIVATE_KEY"];
};

/** The key this process signs with in Buzz: the environment's in a command, the one held in the daemon. */
export const signingKey = (): string | undefined => process.env["BUZZ_PRIVATE_KEY"] ?? held;
