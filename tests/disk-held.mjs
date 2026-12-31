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
const job = join(tempDir(),"job");
gitSync(repo,["worktree","add","-q","--detach",job]);
writeFiles(job,{"cache/frames/data":"in review"});
writeFiles(repo,{"cache/local/data":"reserved"});
const head = gitSync(job,["rev-parse","HEAD"]);
db.run(`INSERT INTO work_items(project_id,repository_id,flow,node,title,request,pr_number,vars_json,created_at,updated_at)
  VALUES ('p','r','code','review','검수 보류','검수가 끝날 때까지 ./cache/local/ 보존',17,?,'2026-12-31','2026-12-31')`,[JSON.stringify({$: {seen:{head}}})]);
// Since #1703 nothing in the answer says what may go: no candidates, no reasons for or against, nothing called removable.
const verdicts = (view) => JSON.stringify(view).match(/"(candidates|left|why)":|candidate|removable|reclaim/giu) ?? [];
const disk = new DiskLook({db, ports, clean: () => ["cache/local","cache/frames"]});
const candidates = async () => verdicts(await disk.show());
const review = await candidates();
db.run("UPDATE work_items SET state='dropped'");
gitSync(repo,["worktree","lock","--reason","hold for recovery",job]);
db.run("UPDATE repositories SET checkout_path=? WHERE repository_id='r'",[job]);
const locked = (await candidates()).length > 0;
assert.deepEqual({review,locked},{review:[],locked:false});
