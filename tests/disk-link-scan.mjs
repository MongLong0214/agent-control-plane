import assert from "node:assert/strict";
import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { makeCore, seedRun, makeRepo, writeFiles, tempDir, cleanupTempDirs } from "./helpers/fixtures.ts";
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
import { symlinkSync } from "node:fs";
const repo = makeRepo();
const other = tempDir();
writeFiles(other,{"renders/clip":"x".repeat(262144)});
symlinkSync(other,join(repo,"shared"));
seedRun({...core,repoPath:repo});
const clean = () => ["shared/renders"];
// Since #1703 nothing in the answer says what may go: no candidates, no reasons for or against, nothing called removable.
const verdicts = (view) => JSON.stringify(view).match(/"(candidates|left|why)":|candidate|removable|reclaim/giu) ?? [];
const view = await new DiskLook({db:core.db,ports:diskPorts(),clean}).show();
const project = view.projects[0];
// Named (`named` since #1703, `left` before), and not measured through the link.
const row = (project.named ?? project.left).find(f=>f.path===join(repo,"shared/renders"));
assert.ok(row && (row.bytes ?? 0) < 262144, JSON.stringify(row));
assert.deepEqual(verdicts(view),[]);
