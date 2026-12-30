import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { Db } from "../../src/db/database.ts";
import { cleanupTempDirs, seedActor, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const KILLS = 10;
const NOW = "2026-12-30T00:00:00.000Z";

/**
 * PRD §9.1: a real process plans items, reorders them and ends the CTO's tasks, two at a time too, until it is killed. After
 * every kill the file must show the engine's rule kept: a project whose CTO holds no open task has no planned item it could
 * take, and no item was started twice.
 */
const WORKER = `
import { systemClock } from ${JSON.stringify(join(ROOT, "src/core/clock.ts"))};
import { AuditLog } from ${JSON.stringify(join(ROOT, "src/db/audit.ts"))};
import { Db } from ${JSON.stringify(join(ROOT, "src/db/database.ts"))};
import { FlowSource } from ${JSON.stringify(join(ROOT, "src/flow/flow-source.ts"))};
import { WorkLedger } from ${JSON.stringify(join(ROOT, "src/flow/ledger.ts"))};

const [path, seedText] = process.argv.slice(2);
let seed = Number(seedText);
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (values) => values[Math.floor(random() * values.length)];
const db = new Db(path);
const ledger = new WorkLedger({ db, clock: systemClock, audit: new AuditLog(db, systemClock), flows: new FlowSource({ db, onProblem: () => {} }) });
const ok = (answer) => { if (!answer.allowed) throw new Error(answer.message); return answer.value; };
process.stdout.write("ready\\n");
for (let turn = 0; ; turn += 1) {
  const items = ledger.list({ states: ["planned", "open"] });
  const planned = items.filter((item) => item.state === "planned");
  const working = items.filter((item) => item.open?.roleKey === "PRIMARY_CTO:p1");
  const roll = random();
  if (planned.length < 6 && roll < 0.4) {
    const after = working.length > 0 && random() < 0.2 ? [\`w\${pick(working).id}\`] : [];
    const before = planned.length > 0 && random() < 0.5 ? { before: \`w\${pick(planned).id}\` } : {};
    ok(ledger.plan({ projectId: "p1", title: \`p\${turn}\`, request: "do it", after, ...before }));
  } else if (working.length < 2 && roll < 0.55) {
    ok(ledger.add({ projectId: "p1", title: \`a\${turn}\`, request: "do it" }));
  } else if (planned.length > 1 && roll < 0.65) {
    const [moving, before] = [pick(planned), pick(planned)];
    if (moving.id !== before.id) ok(ledger.reorder(\`w\${moving.id}\`, \`w\${before.id}\`));
  } else if (working.length > 0) {
    // Ends one task, or both of two one right after the other.
    for (const item of random() < 0.5 ? working : [pick(working)]) {
      const now = ledger.get(item.id);
      if (now.open?.roleKey !== "PRIMARY_CTO:p1") continue;
      if (now.open.node === "triage") ok(ledger.done(now.open.id, "answered", { set: { answer: "done" } }));
      else ok(ledger.drop(item.id, "enough"));
    }
  }
}
`;

const runAndKill = async (worker: string, path: string, seed: number, delay: number): Promise<void> => {
  const child = spawn(process.execPath, ["--import", "tsx", worker, path, String(seed)], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exited = new Promise<{ signal: NodeJS.Signals | null; code: number | null }>((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("ready")) resolve();
    });
    void exited.then(({ code }) => reject(new Error(`the worker exited ${code} before it was ready: ${stderr}`)));
  });
  await new Promise((resolve) => setTimeout(resolve, delay));
  child.kill("SIGKILL");
  const { signal } = await exited;
  expect(signal, stderr).toBe("SIGKILL");
};

const check = (path: string): { started: number } => {
  const db = new Db(path);
  try {
    const items = db.all<{ id: number; state: string; open_steps: number; steps: number; waiting: number }>(
      `SELECT i.id, i.state,
              (SELECT COUNT(*) FROM work_steps s WHERE s.item_id = i.id AND s.ended_at IS NULL) AS open_steps,
              (SELECT COUNT(*) FROM work_steps s WHERE s.item_id = i.id) AS steps,
              (SELECT COUNT(*) FROM work_after a JOIN work_items n ON n.id = a.needs_id WHERE a.item_id = i.id AND n.state <> 'done') AS waiting
         FROM work_items i ORDER BY i.id`,
    );
    for (const item of items) {
      if (item.state === "planned") expect(item.steps, `w${item.id}`).toBe(0);
      if (item.state === "open") expect(item.open_steps, `w${item.id}`).toBe(item.waiting === 0 ? 1 : 0);
    }
    const starts = db.all<{ item: string; n: number }>(
      "SELECT json_extract(evidence_json, '$.item') AS item, COUNT(*) AS n FROM audit_events WHERE kind = 'WORK_STARTED' GROUP BY item",
    );
    for (const start of starts) expect(start.n, start.item).toBe(1);
    const busy = db.get("SELECT 1 FROM work_steps WHERE role_key = 'PRIMARY_CTO:p1' AND ended_at IS NULL") !== undefined;
    const takeable = items.filter((item) => item.state === "planned" && item.waiting === 0).map((item) => item.id);
    if (!busy) expect(takeable, "a free project left a planned item it could take").toEqual([]);
    return { started: starts.length };
  } finally {
    db.close();
  }
};

describe("the engine takes the next planned item across kills (PRD §9.1)", () => {
  it("starts each planned item at most once and never leaves a free project with one it could take", { timeout: 300_000 }, async () => {
    const dir = tempDir("acp-roadmap-kill-");
    const path = join(dir, "state.sqlite");
    const worker = join(dir, "worker.mjs");
    writeFileSync(worker, WORKER);
    const db = new Db(path);
    db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('p1', 'p1', ?)", [NOW]);
    db.run(
      "INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r1', 'github:acme/one', ?, 'p1', 'primary', ?)",
      [join(dir, "checkout"), NOW],
    );
    db.run("INSERT INTO sessions (session_id, incarnation, provider, model, lifecycle, created_at, updated_at) VALUES ('s1', 'inc-1', 'claude', 'claude-cli', 'READY', ?, ?)", [NOW, NOW]);
    const actor = seedActor(db, "PRIMARY_CTO", "s1");
    db.run(
      `INSERT INTO assignments (assignment_id, role_key, role, project_id, actor_id, session_id, session_incarnation, binding_generation, mode, status, created_at)
       VALUES ('asg-1', 'PRIMARY_CTO:p1', 'PRIMARY_CTO', 'p1', ?, 's1', 'inc-1', 1, 'PREFERRED', 'ACTIVE', ?)`,
      [actor, NOW],
    );
    db.close();
    let started = 0;
    for (let kill = 1; kill <= KILLS; kill += 1) {
      await runAndKill(worker, path, kill * 7919, 60 + Math.floor(Math.random() * 300));
      started = check(path).started;
    }
    expect(started).toBeGreaterThan(KILLS);
  });
});
