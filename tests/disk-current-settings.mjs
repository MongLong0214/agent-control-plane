import assert from "node:assert/strict";
import { Server } from "node:net";
import { Duplex } from "node:stream";
import { join } from "node:path";
import { realpathSync, writeFileSync } from "node:fs";
import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { makeRepo, tempDir, writeFiles, cleanupTempDirs } from "./helpers/fixtures.ts";

const home = tempDir();
process.on("exit", cleanupTempDirs);
Object.assign(process.env, { HOME: home, ACP_STATE_DIR: home, ACP_BUZZ_BINARY: "/usr/bin/false", ACP_OPERATOR_ACTOR: "test", ACP_OPERATOR_TOKEN: "op", ACP_MCP_TOKEN: "mcp" });
// In-process sockets, no host process inventory or priority change.
let work;
Server.prototype.listen = function(path, ready) {
  assert.ok(path.startsWith(home + "/"));
  writeFileSync(path, "", { flag: "wx" });
  if (path.endsWith("/agentcpd.work.sock")) work = this;
  ready();
  return this;
};
const spawn = child.spawn;
child.spawn = (bin, args, opts) => {
  if (bin.endsWith("/taskpolicy")) [bin, ...args] = args.slice(1);
  if (bin === "nice") [bin, ...args] = args.slice(2);
  if (bin === "lsof") return spawn("echo", ["n/"], opts);
  return spawn(bin, args, opts);
};
syncBuiltinESMExports();
const { main } = await import("../src/daemon/agentcpd.ts");
const { defaultConfig } = await import("../src/app/control-plane.ts");
async function candidates() {
  const reply = await new Promise(resolve => {
    const socket = new Duplex({ read() {}, write(chunk, _, done) { resolve(JSON.parse(String(chunk))); done(); } });
    work.emit("connection", socket);
    socket.push('{"method":"disk.show","params":{}}\n');
  });
  assert.equal(reply.allowed, true);
  // What the project named, `named` since #1703 (`candidates` before): only what its settings say now; compared by real path.
  return reply.value.projects.flatMap(p => (p.named ?? p.candidates).map(c => realpathSync(c.path)));
}
await main({ config: { ...defaultConfig(home), ghProgram: "/usr/bin/false" }, waitForShutdown: async (_, {cp}) => {
  const repo = makeRepo({".gitignore": "cache/\n"});
  const file = ".agent-control-plane/work.yaml";
  writeFiles(repo, { [file]: "clean: [cache]\n", "cache/data": "x" });
  cp.db.run("INSERT INTO projects(project_id,name,created_at) VALUES ('p','p','2026-12-31')");
  cp.db.run("INSERT INTO repositories(repository_id,identity,project_id,checkout_path,created_at) VALUES ('r','local:test/p','p',?,'2026-12-31')", [repo]);
  assert.deepEqual(await candidates(), [realpathSync(join(repo, "cache"))]);
  writeFiles(repo, { [file]: "clean: [\n" });
  const brokenLocal = await candidates();
  cp.db.run("UPDATE repositories SET identity = 'github:test/repo' WHERE repository_id='r'");
  writeFiles(join(home,"repo-config/r"), {"work.yaml":"clean: [cache]\n","ids.json": JSON.stringify({files:{"work.yaml":"a"},broken:{"work.yaml":"b"}})});
  assert.deepEqual({ brokenLocal, brokenCopy: await candidates() }, { brokenLocal: [], brokenCopy: [] });
  process.exit(0);
}});
