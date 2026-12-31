import assert from "node:assert/strict";
import { makeCore, makeRepo, gitSync, writeFiles, cleanupTempDirs } from "./helpers/fixtures.ts";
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
writeFiles(repo,{"assets/scene.blend":"tracked"});
gitSync(repo,["add","assets"]);
gitSync(repo,["commit","-qm","track assets"]);
gitSync(repo,["rm","-q","--cached","assets/scene.blend"]);
writeFiles(repo,{".gitignore":"assets/\n*.tmp\n","assets/scene.blend":"new local work","reports/data.tmp":"x"});
// Since #1703 nothing in the answer says what may go: no candidates, no reasons for or against, nothing called removable.
const verdicts = (view) => JSON.stringify(view).match(/"(candidates|left|why)":|candidate|removable|reclaim/giu) ?? [];
const view = await new DiskLook({db, ports, clean: () => ["assets","reports"]}).show();
assert.deepEqual(verdicts(view),[]);
