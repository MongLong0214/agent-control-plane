import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { parseVerificationCommand } from "../../src/contracts/verification-command.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { runVerificationCommand } from "../../src/verify/run-command.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { requireSeatbelt } from "../helpers/seatbelt.ts";

afterAll(() => cleanupTempDirs());

/**
 * A worktree holding the three probe scripts: a loopback TCP connect, a unix socket in the worktree
 * (named relatively, since an absolute temp path can exceed the 103-byte `sun_path`), and a start marker.
 */
const probeWorktree = (): string => {
  const worktree = tempDir("acp-network-deny-");
  writeFileSync(
    join(worktree, "connect.js"),
    "const s = require('node:net').connect(Number(process.argv[2]), '127.0.0.1');\n" +
      "s.on('connect', () => { s.end(); process.exit(0); });\n" +
      "s.on('error', (e) => { console.error(e.code); process.exit(3); });\n",
  );
  writeFileSync(
    join(worktree, "unix.js"),
    "const net = require('node:net');\n" +
      "const path = 'ipc.sock';\n" +
      "const server = net.createServer((c) => c.end('ok'));\n" +
      "server.on('error', (e) => { console.error(e.code); process.exit(5); });\n" +
      "server.listen(path, () => net.connect(path).on('data', (d) => { console.log(String(d)); process.exit(0); })\n" +
      "  .on('error', (e) => { console.error(e.code); process.exit(4); }));\n",
  );
  writeFileSync(join(worktree, "marker.js"), "require('node:fs').writeFileSync('started', 'yes');\n");
  return worktree;
};

const listen = (): Promise<{ server: Server; port: string }> =>
  new Promise((resolveListen) => {
    const server = createServer((socket) => socket.end());
    server.listen(0, "127.0.0.1", () => resolveListen({ server, port: String((server.address() as { port: number }).port) }));
  });

describe("a verification command whose contract says network: deny", () => {
  it("cannot open a loopback TCP connection, while the same command under allow can, and its own unix socket still works", async (ctx) => {
    requireSeatbelt(ctx);
    const worktree = probeWorktree();
    const { server, port } = await listen();
    try {
      const run = (id: string, network: "deny" | "allow", argv: string[]) =>
        runVerificationCommand({ command: parseVerificationCommand({ id, argv, network }), worktreePath: worktree });

      const denied = await run("deny-tcp", "deny", ["node", "connect.js", port]);
      expect(denied.status).toBe("FAIL");
      expect(denied.exitCode).toBe(3);
      expect(denied.stderr).toContain("EPERM");

      const allowed = await run("allow-tcp", "allow", ["node", "connect.js", port]);
      expect(allowed.status).toBe("PASS");

      const ipc = await run("deny-unix", "deny", ["node", "unix.js"]);
      expect(ipc.status, `${String(ipc.exitCode)} ${ipc.stderr}`).toBe("PASS");
      expect(ipc.stdout.trim()).toBe("ok");
    } finally {
      server.close();
    }
  });

  it("is refused before it starts when the network denial cannot be applied", async () => {
    const worktree = probeWorktree();
    const refusing = join(tempDir("acp-network-deny-refusing-"), "sandbox-exec");
    writeFileSync(refusing, "#!/bin/sh\necho 'sandbox-exec: sandbox_apply: Operation not permitted' >&2\nexit 71\n");
    chmodSync(refusing, 0o755);
    const command = parseVerificationCommand({ id: "marker", argv: ["node", "marker.js"], network: "deny" });

    for (const sandboxExec of [join(worktree, "no-such-sandbox-exec"), refusing]) {
      const outcome = await runVerificationCommand({ command, worktreePath: worktree }, { sandboxExec });
      expect(outcome.status).toBe("ERROR");
      expect(outcome.reasonCode).toBe(ReasonCode.SANDBOX_NETWORK_DENIED);
      expect(outcome.stderr).toMatch(/network=deny cannot be enforced, so the command was not started/u);
      expect(existsSync(join(worktree, "started")), "the command ran although its denial was not in force").toBe(false);
    }
  });
});
