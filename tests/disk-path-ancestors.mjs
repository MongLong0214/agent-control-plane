import assert from "node:assert/strict";
import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { makeCore, seedRun, makeRepo, gitSync, writeFiles, cleanupTempDirs } from "./helpers/fixtures.ts";
process.on("exit",cleanupTempDirs);
const spawn = child.spawn;
child.spawn = (bin,args,opts) => {
  if (bin.endsWith("/taskpolicy")) [bin,...args] = args.slice(1);
  if (bin === "nice") [bin,...args] = args.slice(2);
  return bin === "lsof" ? spawn("echo",["n/"],opts) : spawn(bin,args,opts);
};
syncBuiltinESMExports();
const { DiskLook, diskPorts } = await import("../src/disk/disk-look.ts");
const core = makeCore();
const repo = makeRepo({".gitignore":"cache/\n"});
writeFiles(repo,{"cache/검수/dist/scene.blend":"only copy","cache/other/dist/file.blend":"another project","cache/ok/data":"temp"});
const nested = join(repo,"cache/other");
gitSync(nested,["init","-q"]);
gitSync(nested,["add","-f","dist/file.blend"]);
gitSync(nested,["commit","-qm","artwork"]);
seedRun({...core,repoPath:repo});
const clean = () => ["cache/검수/dist","cache/other/dist","cache/ok"];
// Since #1703 nothing in the answer says what may go: no candidates, no reasons for or against, nothing called removable.
const verdicts = (view) => JSON.stringify(view).match(/"(candidates|left|why)":|candidate|removable|reclaim/giu) ?? [];
const view = await new DiskLook({db:core.db,ports:diskPorts(),clean}).show();
assert.deepEqual(verdicts(view),[]);
