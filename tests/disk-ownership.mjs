import { renameSync } from "node:fs";
import assert from "node:assert/strict";
import { join } from "node:path";
import { makeCore, makeRepo, gitSync, writeFiles, tempDir, cleanupTempDirs } from "./helpers/fixtures.ts";
import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const spawn = child.spawn;
child.spawn = (bin,args,opts) => {
  if (bin.endsWith("/taskpolicy")) [bin,...args] = args.slice(1);
  if (bin === "nice") [bin,...args] = args.slice(2);
  return bin === "lsof" ? spawn("echo",["n/"],opts) : spawn(bin,args,opts);
};
syncBuiltinESMExports();
const { DiskLook, diskPorts } = await import("../src/disk/disk-look.ts");
process.on("exit", cleanupTempDirs);
const {db} = makeCore();
const repo = makeRepo({".gitignore":"cache/\n"});
db.run("INSERT INTO projects(project_id,name,created_at) VALUES ('p','p','2026-12-31')");
db.run("INSERT INTO repositories(repository_id,identity,project_id,checkout_path,created_at) VALUES ('r','local:test/p','p',?,'2026-12-31')", [repo]);
const ports = diskPorts();
const old = join(tempDir(),"job");
gitSync(repo,["worktree","add","-q","--detach",old]);
renameSync(old,old+"-moved");
gitSync(repo,["init","-q",old]);
writeFiles(old,{".gitignore":"cache/\n","cache/only.blend":"someone else's data"});
const view = await new DiskLook({db, ports, clean: () => ["cache"]}).show();
const project = view.projects[0];
// Nothing of the other repository is this project's: not named (`named` since #1703, `candidates` before), not among the largest.
assert.deepEqual({ named: (project.named ?? project.candidates).filter(f => f.path.startsWith(old)), largest: project.largest },{ named: [], largest: [] });
// The place is not looked at, and that is said.
assert.ok(project.skipped.some(f => f.path.endsWith("/job") && /another repository/.test(f.note)), JSON.stringify(project.skipped));
