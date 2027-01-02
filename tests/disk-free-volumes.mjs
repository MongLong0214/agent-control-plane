import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Db } from "../src/db/database.ts";

const root = fs.mkdtempSync(join(process.cwd(), ".disk-free-"));
try {
  const state = join(root, "state");
  const checkout = join(root, "checkout");
  process.env.ACP_STATE_DIR = state;
  process.env.HOME = root;
  fs.mkdirSync(checkout);
  const db = new Db(join(state, "state.sqlite"));
  try {
    db.run("INSERT INTO projects(project_id,name,created_at) VALUES ('p','p','2027-01-01')");
    db.run("INSERT INTO repositories(repository_id,identity,project_id,checkout_path,created_at) VALUES ('r','local:test/p','p',?,'2027-01-01')", [checkout]);
  } finally {
    db.close();
  }

  // Simulate a checkout on a nearly full volume and a roomy state volume.
  const stats = (path) => {
    const available = String(path) === checkout ? 3 : 80;
    return { bsize: 4096, blocks: 100, bavail: available, bfree: available };
  };
  fs.statfsSync = stats;
  fs.promises.statfs = async (path) => stats(path);
  syncBuiltinESMExports();

  const { main } = await import("../src/cli/agentctl.ts");
  const write = process.stdout.write;
  let output = "";
  try {
    process.stdout.write = (chunk) => { output += chunk; return true; };
    assert.equal(await main(["disk", "--free", "--json"]), 0);
  } finally {
    process.stdout.write = write;
  }
  assert.equal(JSON.parse(output).free.ratio, 0.03, output);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
