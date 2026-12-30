import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { Db } from "../../src/db/database.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const KILLS = 30;
const NOW = "2026-12-30T00:00:00.000Z";

/**
 * The worker: a real process running real transitions on a real file until it is killed. Each start picks up where
 * the file says the work is. It journals what each committed call answered, after the call returned, so everything
 * in the journal must be in the file after any kill.
 */
const WORKER = `
import { appendFileSync } from "node:fs";
import { systemClock } from ${JSON.stringify(join(ROOT, "src/core/clock.ts"))};
import { AuditLog } from ${JSON.stringify(join(ROOT, "src/db/audit.ts"))};
import { Db } from ${JSON.stringify(join(ROOT, "src/db/database.ts"))};
import { FlowSource } from ${JSON.stringify(join(ROOT, "src/flow/flow-source.ts"))};
import { WorkLedger } from ${JSON.stringify(join(ROOT, "src/flow/ledger.ts"))};

const [path, journal, seedText] = process.argv.slice(2);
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
const note = (entry) => appendFileSync(journal, JSON.stringify(entry) + "\\n");
const parts = [
  { title: "A", request: "a", paths: ["src/a"] },
  { title: "B", request: "b", paths: ["src/a/b.ts"] },
  { title: "C", request: "c", paths: ["docs"] },
];
process.stdout.write("ready\\n");
for (let turn = 0; ; turn += 1) {
  const head = \`h\${process.pid}-\${turn}\`;
  const working = ledger.list({ state: "open" }).filter((item) => item.open !== null);
  if (working.length < 12 && (working.length === 0 || random() < 0.1)) {
    const origin = \`proc:\${ledger.list().filter((item) => item.origin?.startsWith("proc:")).length + 1}\`;
    const added = ledger.add({ projectId: "p1", title: origin, request: "fix it", origin });
    if (!added.allowed) throw new Error(added.message);
    note({ call: "add", item: added.value.id, origin, step: added.value.open?.id ?? null, state: added.value.state });
    // The same origin again is the same item.
    const again = ledger.add({ projectId: "p1", title: "again", request: "again", origin });
    if (!again.allowed || again.value.id !== added.value.id) throw new Error("an origin made a second item");
    continue;
  }
  const item = pick(working);
  const step = item.open.id;
  const roll = random();
  let answer;
  if (roll < 0.03) answer = ledger.drop(item.id, "enough");
  else if (roll < 0.06) answer = ledger.edit(item.id, \`request \${head}\`);
  else if (item.open.node === "triage") {
    const outcome = item.splitStep ? "one" : pick(["one", "one", "many", "answered"]);
    answer = ledger.done(step, outcome, outcome === "answered" ? { set: { answer: "it is fixed" } } : {});
  } else if (item.open.node === "plan") {
    answer = item.splitStep || random() < 0.4 ? ledger.done(step, "one") : ledger.done(step, "many", { set: { parts } });
  } else if (item.open.node === "build") {
    answer = random() < 0.5
      ? ledger.done(step, "ok", { set: { pr: item.id } })
      : ledger.observePr(item.id, { pr: item.id, head, draft: false, verdict: "pending" });
  } else if (item.open.node === "ci") {
    answer = ledger.observePr(item.id, { pr: item.pr, head, draft: false, verdict: pick(["pass", "pass", "fail", "conflict"]), log: "log" });
  } else if (item.open.node === "landing") {
    answer = ledger.observePr(item.id, { pr: item.pr, head, draft: false, verdict: "merged" });
  } else if (item.open.node === "sync") {
    answer = ledger.done(step, "ok");
  } else if (item.open.node === "ceo") {
    answer = ledger.move(step, "build", "try again");
  } else {
    continue;
  }
  if (answer.allowed) note({ call: "transition", item: item.id, step: answer.value.open?.id ?? null, state: answer.value.state });
  for (const effect of ledger.pendingEffects()) {
    if (effect.state === "pending" && !ledger.startEffect(effect.id).allowed) throw new Error("an effect did not start");
    if (!ledger.finishEffect(effect.id).allowed) throw new Error("an effect did not finish");
    note({ call: "effect", effect: effect.id });
  }
}
`;

interface Entry {
  call: "add" | "transition" | "effect";
  item?: number;
  step?: string | null;
  state?: string;
  effect?: number;
}

/** Starts the worker, waits until it has opened the file, lets it run for a random while and kills it. */
const runAndKill = async (worker: string, path: string, journal: string, seed: number, delay: number): Promise<void> => {
  const child = spawn(process.execPath, ["--import", "tsx", worker, path, journal, String(seed)], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("ready")) resolve();
    });
    void exited.then(({ code }) => reject(new Error(`the worker exited ${code} before it was ready: ${stderr}`)));
  });
  await new Promise((resolve) => setTimeout(resolve, delay));
  child.kill("SIGKILL");
  const { signal } = await exited;
  // A worker that stopped by itself found something wrong.
  expect(signal, stderr).toBe("SIGKILL");
};

/** What must hold of the file after any kill. */
const check = (path: string, journal: string): { items: number; done: number; steps: number } => {
  const db = new Db(path);
  try {
    const items = db.all<{ id: number; state: string; evidence: string | null; split_step: string | null; open_steps: number; waiting: number }>(
      `SELECT i.id, i.state, i.evidence, i.split_step,
              (SELECT COUNT(*) FROM work_steps s WHERE s.item_id = i.id AND s.ended_at IS NULL) AS open_steps,
              (SELECT COUNT(*) FROM work_after a JOIN work_items n ON n.id = a.needs_id
                WHERE a.item_id = i.id AND n.state <> 'done') AS waiting
         FROM work_items i ORDER BY i.id`,
    );
    for (const item of items) {
      // Every open item that waits for nothing has exactly one open step; a waiting or closed one has none.
      expect(item.open_steps, `w${item.id} is ${item.state} and waits for ${item.waiting}`).toBe(item.state === "open" && item.waiting === 0 ? 1 : 0);
      // Its steps are w<id>.1 to w<id>.n: none lost, none twice.
      const ids = db.all<{ id: string }>("SELECT id FROM work_steps WHERE item_id = ? ORDER BY rowid", [item.id]).map((row) => row.id);
      expect(ids).toEqual(ids.map((_, n) => `w${item.id}.${n + 1}`));
      if (item.state !== "open" && item.split_step === null) {
        // A finished item someone asked for has its evidence and the one notice of its end.
        if (item.state === "done") expect(item.evidence).toMatch(/\S/);
        const kind = item.state === "done" ? "tell_done" : "tell_dropped";
        const notices = db.all<{ n: number }>(
          "SELECT COUNT(*) AS n FROM work_effects e JOIN work_steps s ON s.id = e.step_id WHERE s.item_id = ? AND e.kind = ?",
          [item.id, kind],
        )[0]!.n;
        expect(notices, `w${item.id} ${item.state}`).toBe(1);
      }
    }
    const origins = db.all<{ origin: string }>("SELECT origin FROM work_items WHERE origin LIKE 'proc:%' ORDER BY id").map((row) => row.origin);
    expect(origins).toEqual(origins.map((_, n) => `proc:${n + 1}`));
    // Everything a call answered before the kill is in the file.
    const entries = existsSync(journal)
      ? readFileSync(journal, "utf8").split("\n").filter((line) => line.trim() !== "").flatMap((line) => {
        try {
          return [JSON.parse(line) as Entry];
        } catch {
          return []; // the line the kill cut short
        }
      })
      : [];
    for (const entry of entries) {
      if (entry.step) expect(db.get("SELECT 1 FROM work_steps WHERE id = ? AND item_id = ?", [entry.step, entry.item]), entry.step).toBeTruthy();
      if (entry.state && entry.state !== "open") {
        expect(db.get<{ state: string }>("SELECT state FROM work_items WHERE id = ?", [entry.item])?.state).toBe(entry.state);
      }
      if (entry.effect !== undefined) {
        expect(db.get<{ state: string }>("SELECT state FROM work_effects WHERE id = ?", [entry.effect])?.state).toBe("done");
      }
    }
    return {
      items: items.length,
      done: items.filter((item) => item.state === "done").length,
      steps: db.get<{ n: number }>("SELECT COUNT(*) AS n FROM work_steps")!.n,
    };
  } finally {
    db.close();
  }
};

describe("the flow ledger across kills (PRD §13.1)", () => {
  it("loses and repeats nothing when a process running transitions is killed at random moments", { timeout: 300_000 }, async () => {
    const dir = tempDir("acp-ledger-kill-");
    const path = join(dir, "state.sqlite");
    const journal = join(dir, "journal.jsonl");
    const worker = join(dir, "worker.mjs");
    writeFileSync(worker, WORKER);
    const db = new Db(path);
    db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('p1', 'p1', ?)", [NOW]);
    db.run(
      `INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at)
       VALUES ('r1', 'github:acme/one', ?, 'p1', 'primary', ?)`,
      [join(dir, "checkout"), NOW],
    );
    db.close();

    let progress = { items: 0, done: 0, steps: 0 };
    for (let kill = 1; kill <= KILLS; kill += 1) {
      await runAndKill(worker, path, journal, kill * 7919, 40 + Math.floor(Math.random() * 260));
      const now = check(path, journal);
      expect(now.steps).toBeGreaterThanOrEqual(progress.steps);
      progress = now;
    }
    // The kills landed on a process doing real work, not on one still starting.
    expect(progress.steps).toBeGreaterThan(KILLS * 3);
    expect(progress.done).toBeGreaterThan(0);
  });
});
