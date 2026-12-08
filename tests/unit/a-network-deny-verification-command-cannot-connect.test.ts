import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { defaultConfig, verificationProtectedRoots } from "../../src/app/control-plane.ts";
import { parseVerificationCommand } from "../../src/contracts/verification-command.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { runVerificationCommand } from "../../src/verify/run-command.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { requireSeatbelt } from "../helpers/seatbelt.ts";

afterAll(() => cleanupTempDirs());

/**
 * A worktree holding the probe scripts: a loopback TCP connect, a unix socket in the worktree (named
 * relatively, since an absolute temp path can exceed the 103-byte `sun_path`), a connect to a unix
 * socket named by its argument, and a start marker.
 */
const probeWorktree = (worktree: string = tempDir("acp-network-deny-")): string => {
  mkdirSync(worktree, { recursive: true });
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
  writeFileSync(
    join(worktree, "connect-unix.js"),
    "const s = require('node:net').connect(process.argv[2]);\n" +
      "s.on('data', (d) => { console.log(String(d)); process.exit(0); });\n" +
      "s.on('error', (e) => { console.error(e.code); process.exit(3); });\n",
  );
  writeFileSync(join(worktree, "marker.js"), "require('node:fs').writeFileSync('started', 'yes');\n");
  writeFileSync(
    join(worktree, "write.js"),
    "try { require('node:fs').writeFileSync(process.argv[2], 'written'); } catch (e) { console.error(e.code); process.exit(3); }\n",
  );
  return worktree;
};

const listen = (): Promise<{ server: Server; port: string }> =>
  new Promise((resolveListen) => {
    const server = createServer((socket) => socket.end());
    server.listen(0, "127.0.0.1", () => resolveListen({ server, port: String((server.address() as { port: number }).port) }));
  });

describe("a verification command under the verification sandbox", () => {
  it("cannot open a loopback TCP connection, while the same command under allow can, and its own unix socket still works", async (ctx) => {
    requireSeatbelt(ctx);
    const worktree = probeWorktree();
    const { server, port } = await listen();
    try {
      const run = (id: string, network: "deny" | "allow", argv: string[]) =>
        runVerificationCommand({ command: parseVerificationCommand({ id, argv, network }), worktreePath: worktree, protectedRoots: [] });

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

  /**
   * The unix-socket exception covers the run's own worktree and scratch only. A listener elsewhere
   * stands in for the daemon's and Hermes's sockets, which sit directly in the state root, outside
   * every verification worktree and scratch. A symlink to it from inside the worktree does not bring
   * it in: seatbelt judges the socket by where it was bound.
   */
  it("cannot connect to a unix socket outside its worktree and scratch, even through a link in its worktree", async (ctx) => {
    requireSeatbelt(ctx);
    const worktree = probeWorktree();
    const outside = join(tempDir("acp-network-deny-outside-"), "daemon.sock");
    const server = createServer((socket) => socket.end("daemon"));
    await new Promise<void>((resolveListen) => server.listen(outside, () => resolveListen()));
    symlinkSync(outside, join(worktree, "linked.sock"));
    try {
      const run = (id: string, network: "deny" | "allow", argv: string[]) =>
        runVerificationCommand({ command: parseVerificationCommand({ id, argv, network }), worktreePath: worktree, protectedRoots: [] });

      const direct = await run("deny-outside", "deny", ["node", "connect-unix.js", outside]);
      expect(direct.status).toBe("FAIL");
      expect(direct.stderr).toContain("EPERM");

      const linked = await run("deny-linked", "deny", ["node", "connect-unix.js", "linked.sock"]);
      expect(linked.status).toBe("FAIL");
      expect(linked.stderr).toContain("EPERM");

      // The listener is live: the same connect under allow reaches it.
      const allowed = await run("allow-outside", "allow", ["node", "connect-unix.js", outside]);
      expect(allowed.status, allowed.stderr).toBe("PASS");
      expect(allowed.stdout.trim()).toBe("daemon");

      const inside = await run("deny-inside", "deny", ["node", "unix.js"]);
      expect(inside.status, inside.stderr).toBe("PASS");
    } finally {
      server.close();
    }
  });

  /**
   * The state root comes from the same config the daemon uses (`defaultConfig` pointed at a temp stand-in),
   * and the worktree sits inside it as a real verification worktree does. Writes below the state root are
   * refused except in the run's own worktree; a directory outside it, standing in for a toolchain cache,
   * stays writable.
   */
  it("cannot write below the daemon's state root except in its own worktree, under deny or allow", async (ctx) => {
    requireSeatbelt(ctx);
    const stateRoot = tempDir("acp-state-standin-");
    const protectedRoots = verificationProtectedRoots(defaultConfig(stateRoot));
    expect(protectedRoots).toContain(stateRoot);
    const worktree = probeWorktree(join(stateRoot, "worktrees", "verify-1"));
    const cache = tempDir("acp-toolchain-cache-standin-");
    for (const network of ["deny", "allow"] as const) {
      const run = (id: string, target: string) =>
        runVerificationCommand({
          command: parseVerificationCommand({ id, argv: ["node", "write.js", target], network }),
          worktreePath: worktree,
          protectedRoots,
        });
      const state = await run(`${network}-state`, join(stateRoot, "state.sqlite"));
      expect(state.status).toBe("FAIL");
      expect(state.stderr).toContain("EPERM");
      expect(existsSync(join(stateRoot, "state.sqlite"))).toBe(false);

      const inside = await run(`${network}-worktree`, join(worktree, `${network}.txt`));
      expect(inside.status, inside.stderr).toBe("PASS");
      expect(readFileSync(join(worktree, `${network}.txt`), "utf8")).toBe("written");

      const elsewhere = await run(`${network}-cache`, join(cache, `${network}.txt`));
      expect(elsewhere.status, elsewhere.stderr).toBe("PASS");
    }
  });

  it("is refused before it starts when the sandbox cannot be applied", async () => {
    const worktree = probeWorktree();
    const refusing = join(tempDir("acp-network-deny-refusing-"), "sandbox-exec");
    writeFileSync(refusing, "#!/bin/sh\necho 'sandbox-exec: sandbox_apply: Operation not permitted' >&2\nexit 71\n");
    chmodSync(refusing, 0o755);
    const command = parseVerificationCommand({ id: "marker", argv: ["node", "marker.js"], network: "deny" });

    for (const sandboxExec of [join(worktree, "no-such-sandbox-exec"), refusing]) {
      const outcome = await runVerificationCommand({ command, worktreePath: worktree, protectedRoots: [] }, { sandboxExec });
      expect(outcome.status).toBe("ERROR");
      expect(outcome.reasonCode).toBe(ReasonCode.SANDBOX_NETWORK_DENIED);
      expect(outcome.stderr).toMatch(/the verification sandbox cannot be applied, so the command was not started/u);
      expect(existsSync(join(worktree, "started")), "the command ran although its denial was not in force").toBe(false);
    }
  });
});
