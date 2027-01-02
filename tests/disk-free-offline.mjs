import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { Db } from "../src/db/database.ts";

const root = mkdtempSync(join(process.cwd(), ".disk-offline-"));
try {
  const file = join(root, "state.sqlite");
  const owner = userInfo().username;
  writeFileSync(join(root, "owner-identities"), `cli:${owner}\n`);
  const db = new Db(file);
  try {
    db.run("INSERT INTO projects(project_id,name,created_at) VALUES ('p','p','2027-01-01')");
    db.run("INSERT INTO repositories(repository_id,identity,project_id,checkout_path,created_at) VALUES ('r','local:test/p','p',?,'2027-01-01')", [root]);
  } finally {
    db.close();
  }

  const run = (...args) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", ...args], {
      encoding: "utf8", env: { ...process.env, HOME: root, TMPDIR: root, ACP_STATE_DIR: root },
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    return result.stdout;
  };
  assert.equal(JSON.parse(run("src/cli/agentctl.ts", "disk", "--free", "--json")).free.path, root);
  run("src/db/state-admin.ts", "suspend-project", "--database", file, "--project-id", "p",
    "--approved-by", owner, "--confirm-suspend");
} finally {
  rmSync(root, { recursive: true, force: true });
}
