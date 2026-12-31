import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const home = mkdtempSync(resolve(".resident-send-"));
const state = join(home, "state");
const dist = join(state, "current/dist");
const recipient = "ab".repeat(32);
const allocation = {
  projectId: "p.v2", clonePath: join(home, "projects/p"), repositoryIdentity: "github:example/p",
  head: "a".repeat(40), sessionUuid: "11111111-1111-4111-8111-111111111111",
  roomId: "22222222-2222-4222-8222-222222222222", tmuxName: "acp-702e7632",
  socketPath: join(state, "cc-session-p.v2.sock"), fleetName: "acp-p.v2",
  bootPacket: join(home, ".claude/watchers/fleet/acp-p.v2.boot.txt"),
  identityName: "cto-p.v2", privateKeyFile: join(home, ".hermes/bridge/keys/cto-p.v2.priv"),
};
const stub = (name, script) => writeFileSync(join(home, name), "#!/bin/sh\n" + script + "\n", { mode: 0o700 });
try {
  for (const dir of [allocation.clonePath, dirname(allocation.privateKeyFile), join(dist, "bin"), join(dist, "cli")])
    mkdirSync(dir, { recursive: true });
  writeFileSync(allocation.privateKeyFile, "11".repeat(32) + "\n", { mode: 0o600 });
  stub("state/current/dist/bin/node", 'exec "$NODE" "$@"');
  writeFileSync(join(dist, "cli/agentctl.js"), "");
  stub("git", 'if [ "$1" = remote ]; then echo https://github.com/example/p.git; else echo ' + allocation.head + '; fi');
  stub("ps", 'echo "$PPID 1 0 S Thu Dec 31 00:00:00 2026 node"');
  // Run the real session command synchronously, then stop before the interactive channel check.
  stub("tmux", 'if [ "$1" = new-session ]; then for arg do last=$arg; done; /bin/sh "$last"; fi; exit 1');
  stub("buzz", `cat >/dev/null
echo '{"event_id":"sent","mention_pubkeys":["${recipient}"]}'`);
  stub("claude", `if [ "$1" = mcp ]; then
  echo "acp-cto ${dist}/bin/node ${dist}/cli/agentctl.js attach resident-cto --claimed-session-id ${allocation.sessionUuid} --project-id p.v2"
  exit 0
fi
echo hello | "$NODE" "$SEND" --channel ${allocation.roomId} --to ${recipient} --binary "$HOME/buzz" > "$HOME/receipt" 2> "$HOME/error"`);
  const run = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/host-project-provisioner.mjs"], {
    input: JSON.stringify({ version: 1, operation: "ensure-resident", allocation, packet: null }),
    encoding: "utf8", timeout: 15000,
    env: { HOME: home, PATH: home + ":/usr/bin:/bin", ACP_STATE_DIR: state, NODE: process.execPath,
      ACP_CLAUDE_BINARY: join(home, "claude"), ACP_BUZZ_BINARY: join(home, "buzz"), SEND: resolve("scripts/buzz-send.mjs") },
  });
  if (run.error) throw run.error;
  const result = readFileSync(join(home, "receipt"), "utf8");
  assert.ok(result, readFileSync(join(home, "error"), "utf8") || run.stderr);
  assert.equal(JSON.parse(result).eventId, "sent");
} finally {
  rmSync(home, { recursive: true, force: true });
}
