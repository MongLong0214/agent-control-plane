import { closeSync, readFileSync } from "node:fs";

/**
 * The daemon's own credentials, and how they stay with it. Whatever the daemon starts (a review by another company's
 * model, a project's command, gh, git) gets its environment from the daemon's: a credential in there is one that program can
 * read and print. On 2026-12-31 the key that signs in Buzz was found handed to every review and written into its files, and
 * a review job's wrapper, started with no `env` of its own, was found holding the others.
 *
 * So the daemon holds them in this module's memory and its environment has none: nothing it starts can inherit one,
 * whoever writes the next spawn. Code that needs one asks for it by name (`credential`). This is the only file that reads a
 * credential from `process.env`.
 */

/** Known by how it is named, not by a list: the list of them lacked two. ACP's own, Buzz's and GitHub's. */
const CREDENTIAL = /^(?:ACP_\w*(?:TOKEN|SECRET|API_KEY|PRIVATE_KEY|PASSWORD)\w*|BUZZ_PRIVATE_KEY|GH_TOKEN|GITHUB_TOKEN)$/u;

export const isCredential = (name: string): boolean => CREDENTIAL.test(name);

/** The same rule as an extended regular expression, for `grep -E` in a shell script. */
export const CREDENTIAL_ERE = CREDENTIAL.source.replaceAll("(?:", "(").replaceAll("\\w", "[A-Za-z0-9_]");

/** The environment for a program the daemon starts and does not hand a credential on purpose. */
export const withoutCredentials = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !isCredential(name)));

/**
 * The descriptor the launcher (deploy/install-launchd.sh) hands the daemon its credentials on, one `NAME=value` and a NUL
 * each. Not the environment: `ps -E` shows any program of this user the environment a process was started with, for the
 * whole life of that process, and deleting a variable later does not change what it shows.
 */
const HANDED_ON = "ACP_DAEMON_CREDENTIALS_FD";

let held = new Map<string, string>();

/**
 * At the daemon's start, before anything else: the credentials handed on the launcher's descriptor, which is then closed,
 * and every credential in the environment (a daemon started without the descriptor: a test, by hand) go into this module's
 * memory, and out of `process.env`.
 */
export const holdCredentials = (): void => {
  held = new Map();
  const fd = process.env[HANDED_ON];
  delete process.env[HANDED_ON];
  if (fd !== undefined) {
    const handed = readFileSync(Number(fd), "utf8");
    closeSync(Number(fd));
    for (const entry of handed.split("\0")) {
      const at = entry.indexOf("=");
      if (at > 0) held.set(entry.slice(0, at), entry.slice(at + 1));
    }
  }
  for (const [name, value] of Object.entries(process.env)) {
    if (!isCredential(name)) continue;
    if (!held.has(name) && value !== undefined) held.set(name, value);
    delete process.env[name];
  }
};

/** A credential by its name: in a command (agentctl, a host script) its environment's, in the daemon the one it holds. */
export const credential = (name: string): string | undefined => process.env[name] ?? held.get(name);
