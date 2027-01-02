import { createHash } from "node:crypto";
import { globSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import { openDaemonDb } from "../../src/buzz/buzz-channel-daemon-reads.ts";
import { openCtoState } from "../../src/cli/cto-command.ts";
import { Db } from "../../src/db/database.ts";
import { openForReading } from "../../src/db/open-for-reading.ts";
import { HarnessLog } from "../../src/exam/log.ts";

let root: string;
let file: string;
const sha = (): string => createHash("sha256").update(readFileSync(file)).digest("hex");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "acp-readers-"));
  file = join(root, "state.sqlite");
  const db = new Db(file);
  db.run("INSERT INTO projects(project_id, name, created_at) VALUES ('p', 'p', '2027-01-01')");
  db.close();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("a read of a stopped daemon's database leaves no side files and the same bytes", async () => {
  const before = { files: readdirSync(root), sha: sha() };

  (await openCtoState(file)).projects();
  expect({ files: readdirSync(root), sha: sha() }, "cto").toEqual(before);

  const log = new HarnessLog(file, { readonly: true });
  log.list();
  log.close();
  expect({ files: readdirSync(root), sha: sha() }, "exam").toEqual(before);

  const channel = openDaemonDb(root)!;
  expect(channel.reads.get("SELECT name FROM projects")).toEqual({ name: "p" });
  channel.close();
  expect({ files: readdirSync(root), sha: sha() }, "channel").toEqual(before);
});

it("reads beside a running daemon, and never writes", () => {
  const daemon = new Db(file);
  try {
    daemon.run("INSERT INTO projects(project_id, name, created_at) VALUES ('q', 'q', '2027-01-01')");
    const db = openForReading(file);
    expect(db.prepare("SELECT count(*) AS n FROM projects").get()).toEqual({ n: 2 });
    expect(() => db.prepare("DELETE FROM projects").run()).toThrow();
    db.close();
  } finally {
    daemon.close();
  }
  const offline = openForReading(file);
  expect(() => offline.prepare("DELETE FROM projects").run()).toThrow();
  offline.close();
});

it("outside src/db, nothing opens a database read-only by itself", () => {
  const sources = globSync("src/**/*.ts", { cwd: join(import.meta.dirname, "../..") });
  expect(sources.length).toBeGreaterThan(100);
  const own = sources.filter((file) => !file.startsWith("src/db/") &&
    /new Database\([^;]*\breadonly\b/u.test(readFileSync(join(import.meta.dirname, "../..", file), "utf8")));
  expect(own, "use openForReading (src/db/open-for-reading.ts)").toEqual([]);
});
