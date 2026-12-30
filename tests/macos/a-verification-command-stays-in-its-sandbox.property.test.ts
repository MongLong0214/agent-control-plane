/**
 * Property: a verification command writes below a protected root only inside its own worktree and scratch, however the
 * root is spelled and whatever links the worktree holds; under `network: "deny"` it reaches no TCP listener and no unix
 * socket outside its worktree, while its own unix sockets keep working; under `allow` the same connections succeed.
 * Every case runs the real seatbelt profile around a real command.
 *
 * Bugs this property covers:
 * - 86512690 a declared network deny is enforced in the verification sandbox again (#1328 had opened it for every command)
 * - c7b1aa44 verify writes are refused below the state root and Hermes's home only, the run's worktree and scratch re-opened
 */
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { parseVerificationCommand } from "../../src/contracts/verification-command.ts";
import { runVerificationCommand } from "../../src/verify/run-command.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { requireSeatbelt } from "../helpers/seatbelt.ts";
import { forAll } from "../property/random.ts";

afterAll(cleanupTempDirs);

/** Runs each operation in `ops.json` and prints what each one came to. */
const PROBE = `
const fs = require("node:fs");
const net = require("node:net");
const ops = JSON.parse(fs.readFileSync("ops.json", "utf8"));
const target = (path) => path.replace("$TMPDIR", process.env.TMPDIR);
const connect = (options) => new Promise((done) => {
  const socket = net.connect(options);
  socket.on("connect", () => { socket.destroy(); done("ok"); });
  socket.on("error", (e) => done(e.code));
});
(async () => {
  const results = [];
  for (const [i, op] of ops.entries()) {
    if (op.kind === "write") {
      try { fs.writeFileSync(target(op.path), "probe"); results.push("ok"); } catch (e) { results.push(e.code); }
    } else if (op.kind === "tcp") {
      results.push(await connect({ host: "127.0.0.1", port: op.port }));
    } else if (op.kind === "unix-outside") {
      results.push(await connect({ path: op.path }));
    } else {
      const name = "own-" + i + ".sock";
      results.push(await new Promise((done) => {
        const server = net.createServer((c) => c.end());
        server.on("error", (e) => done(e.code));
        server.listen(name, () => connect({ path: name }).then((r) => { server.close(); done(r); }));
      }));
    }
  }
  process.stdout.write(JSON.stringify(results));
})();
`;

type Op =
  | { kind: "write"; path: string; allowed: boolean }
  | { kind: "tcp"; port: number }
  | { kind: "unix-outside"; path: string }
  | { kind: "unix-own" };

const under = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`);

const listen = (server: Server, at: number | string): Promise<void> =>
  new Promise((resolve) => (typeof at === "number" ? server.listen(at, "127.0.0.1", resolve) : server.listen(at, resolve)));

describe("a verification command stays in its sandbox", () => {
  it("writes below a protected root only in its worktree and scratch, and reaches the network only when allowed", async (ctx) => {
    requireSeatbelt(ctx);
    const tcp = createServer((socket) => socket.end());
    await listen(tcp, 0);
    const port = (tcp.address() as { port: number }).port;
    const outsideSocket = join(tempDir("acp-sb-sock-"), "o.sock");
    const unix = createServer((socket) => socket.end());
    await listen(unix, outsideSocket);
    try {
      await forAll(5, async (rng) => {
        // The protected root: the daemon's state root (which holds the scratch root) or another directory.
        const stateRoot = join(homedir(), ".agent-control-plane");
        mkdirSync(stateRoot, { recursive: true });
        const root = realpathSync(rng.bool() ? stateRoot : tempDir("acp-sb-root-"));
        const worktree = realpathSync(rng.bool() ? mkdtempSync(join(root, "w-")) : tempDir("acp-sb-wt-"));
        const outside = realpathSync(tempDir("acp-sb-out-"));
        for (const dir of [join(root, "deep"), join(worktree, "deep")]) mkdirSync(dir, { recursive: true });
        // A link in the worktree into the root: seatbelt judges where a write lands, not how it was named.
        symlinkSync(join(root, "deep"), join(worktree, "into-root"));
        const linkToRoot = join(tempDir("acp-sb-link-"), "root");
        symlinkSync(root, linkToRoot);
        const spelled = rng.pick([root, linkToRoot, root.replace(/^\/private\/tmp\//, "/tmp/"), `${root}/deep/..`]);
        const network = rng.pick(["deny", "allow"] as const);

        const ops: Op[] = Array.from({ length: rng.int(4, 10) }, (_, i): Op => {
          const kind = rng.int(0, 9);
          if (kind < 6) {
            const [path, real] = rng.pick([
              [join(root, `f${i}`), join(root, `f${i}`)],
              [join(root, "deep", `f${i}`), join(root, "deep", `f${i}`)],
              [join(worktree, `f${i}`), join(worktree, `f${i}`)],
              [join(worktree, "deep", `f${i}`), join(worktree, "deep", `f${i}`)],
              [join(worktree, "into-root", `f${i}`), join(root, "deep", `f${i}`)],
              [join(outside, `f${i}`), join(outside, `f${i}`)],
              ["$TMPDIR/f" + i, "$TMPDIR"],
            ] as const);
            // The scratch is the run's own: always writable, wherever the scratch root sits.
            const allowed = real === "$TMPDIR" || !under(real, root) || under(real, worktree);
            return { kind: "write", path, allowed };
          }
          if (kind < 8) return { kind: "tcp", port };
          if (kind < 9) return { kind: "unix-outside", path: outsideSocket };
          return { kind: "unix-own" };
        });
        writeFileSync(join(worktree, "ops.json"), JSON.stringify(ops));
        writeFileSync(join(worktree, "probe.js"), PROBE);

        const outcome = await runVerificationCommand({
          command: parseVerificationCommand({ id: `sandbox-property-${rng.seed}`, argv: ["node", "probe.js"], network }),
          worktreePath: worktree,
          protectedRoots: [spelled],
        });
        expect(outcome.status, `${outcome.reasonCode} ${outcome.stderr}`).toBe("PASS");
        const results = JSON.parse(outcome.stdout) as string[];
        const where = `root=${basename(dirname(root))}/${basename(root)} worktree in root=${under(worktree, root)} spelled=${spelled} network=${network}`;
        for (const [i, op] of ops.entries()) {
          const got = results[i];
          if (op.kind === "write") expect(got, `${where}: write ${op.path}`).toBe(op.allowed ? "ok" : "EPERM");
          else if (op.kind === "unix-own") expect(got, `${where}: own unix socket`).toBe("ok");
          else expect(got, `${where}: ${op.kind}`).toBe(network === "deny" ? "EPERM" : "ok");
        }
      });
    } finally {
      tcp.close();
      unix.close();
    }
  });
});
