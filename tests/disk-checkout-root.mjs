import assert from "node:assert/strict";
import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { makeCore, seedRun, makeRepo, writeFiles, cleanupTempDirs } from "./helpers/fixtures.ts";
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
const outer = makeRepo({".gitignore":"job/\n","personal/archive":"other project"});
const job = join(outer,"job");
writeFiles(job,{"cache/data":"only copy"});
seedRun({...core,repoPath:job});
const view = await new DiskLook({db:core.db,ports:diskPorts(),clean:()=>["cache"]}).show();
const project = view.projects[0];
// Nothing outside the registered folder, and nothing named from it (`named` since #1703, `candidates` before).
assert.deepEqual({outside:project.largest.filter(f=>!f.path.startsWith(job+"/")),named:project.named ?? project.candidates},{outside:[],named:[]});
// The registered folder is not looked at, and that is said.
assert.ok(project.skipped.some(f=>f.path===job && /as its top level/.test(f.note)),JSON.stringify(project.skipped));
