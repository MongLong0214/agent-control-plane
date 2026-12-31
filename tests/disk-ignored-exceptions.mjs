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
const repo = makeRepo({".gitignore":"cache/*\n!cache/scene.blend\nscratch/\n"});
writeFiles(repo,{"cache/scene.blend":"only copy","cache/a":"temp","scratch/data":"temp"});
assert.equal(gitSync(repo,["ls-files","--others","--exclude-standard","--","cache"]),"cache/scene.blend");
seedRun({...core,repoPath:repo});
// Since #1703 nothing in the answer says what may go: no candidates, no reasons for or against, nothing called removable.
const verdicts = (view) => JSON.stringify(view).match(/"(candidates|left|why)":|candidate|removable|reclaim/giu) ?? [];
const view = await new DiskLook({db:core.db,ports:diskPorts(),clean:()=>["cache","scratch"]}).show();
assert.deepEqual(verdicts(view),[]);
