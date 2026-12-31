import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { boundedSpawnSync } from "../helpers/bounded-sync-child.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const script = fileURLToPath(new URL("../../scripts/buzz-send.mjs", import.meta.url));
const RECIPIENT = "ab".repeat(32);

/** scripts/buzz-send.mjs in a session with `env`; the stand-in CLI writes down the key it was given. */
const send = (env: NodeJS.ProcessEnv): { status: number | null; stderr: string; signedWith: string | null } => {
  const home = tempDir("acp-buzz-send-");
  const keys = join(home, ".hermes", "bridge", "keys");
  mkdirSync(keys, { recursive: true });
  writeFileSync(join(keys, "cto-p.priv"), "key-of-cto-p\n");
  writeFileSync(join(keys, "cto-p.v2.priv"), "key-of-cto-p.v2\n");
  const buzz = join(home, "buzz");
  const log = join(home, "signed-with");
  writeFileSync(buzz, `#!/bin/sh\ncat >/dev/null\nprintf %s "$BUZZ_PRIVATE_KEY" > "${log}"\necho '{"event_id":"e","mention_pubkeys":["${RECIPIENT}"]}'\n`, { mode: 0o700 });
  const run = boundedSpawnSync(process.execPath, [script, "--channel", "room", "--to", RECIPIENT, "--binary", buzz],
    { encoding: "utf8", input: "hello", env: { HOME: home, PATH: "/usr/bin:/bin", ...env } });
  return { status: run.status, stderr: run.stderr, signedWith: existsSync(log) ? readFileSync(log, "utf8") : null };
};

describe("scripts/buzz-send.mjs", () => {
  it("signs with the key file of the identity a CTO's session names, or with the key it is given", () => {
    expect(send({ BUZZ_IDENTITY: "cto-p" })).toMatchObject({ status: 0, signedWith: "key-of-cto-p" });
    expect(send({ BUZZ_IDENTITY: "cto-p.v2" })).toMatchObject({ status: 0, signedWith: "key-of-cto-p.v2" });
    expect(send({ BUZZ_IDENTITY: "cto-p", BUZZ_PRIVATE_KEY: "given" })).toMatchObject({ status: 0, signedWith: "given" });
  });

  it("sends nothing when no signer is named, or the one named has no key file", () => {
    for (const env of [{}, { BUZZ_IDENTITY: "cto-other" }, { BUZZ_IDENTITY: "../keys/cto-p" }]) {
      const refused = send(env);
      expect(refused).toMatchObject({ status: 1, signedWith: null });
      expect(refused.stderr).toContain("neither BUZZ_PRIVATE_KEY nor a BUZZ_IDENTITY");
    }
  });
});
