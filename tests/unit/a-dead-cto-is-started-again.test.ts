import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { CtoReviver, REVIVE_PAUSES_MS } from "../../src/cto/handover-revive.ts";
import { processStartToken } from "../../src/cto/one-cto-per-project.ts";
import { CLAUDE, CLAUDE_TOKEN, CONVERSATION, PROJECT, canonicalCtoFixture } from "../helpers/canonical-cto-reattach.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

/**
 * 2026-12-30: a CTO session died right after a switch and nothing started it again; the daemon only released its binding.
 * Now the daemon starts it again (the same conversation, `agentctl cto relaunch <p> --apply`, here a real stand-in process)
 * when its bound process is proven gone and nothing explains it: at once, then after 2 and 8 minutes, at most three times an
 * hour, and then the CEO is told once. Not while a start it began still runs, not when the project is suspended, a switch
 * is under way, the conversation is one the role moved away from, or claude exited with code 0 (somebody ended it).
 */

const world = (options: { alive?: boolean } = {}) => {
  const { h } = canonicalCtoFixture();
  h.cp.db.run("INSERT INTO canonical_session_entitlements (session_uuid, project_id, buzz_actor_id, buzz_address) VALUES (?, ?, ?, ?)",
    [CONVERSATION, PROJECT, "a".repeat(64), "room"]);
  const stateDir = dirname(h.cp.config.databasePath);
  let clock = Date.parse("2026-12-30T06:00:00Z");
  const started: Array<{ project: string; child: ChildProcess }> = [];
  const told: Array<{ key: string; text: string }> = [];
  let alive = options.alive ?? false;
  const reviver = new CtoReviver({
    db: h.cp.db, stateDir, now: () => clock,
    // The bound process is the fixture's stated one: alive with its token, or gone. Every other pid is the kernel's own.
    startToken: (pid) => (pid === CLAUDE ? (alive ? CLAUDE_TOKEN : null) : processStartToken(pid)),
    gone: (pid) => (pid === CLAUDE ? !alive : (() => { try { process.kill(pid, 0); return false; } catch { return true; } })()),
    relaunch: (project) => {
      // What `agentctl cto relaunch --apply` is here: a real process that runs a moment and ends.
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300)"], { stdio: "ignore" });
      children.push(child);
      started.push({ project, child });
      return child.pid ?? null;
    },
    tellCeo: (_project, key, text) => { told.push({ key, text }); },
    report: () => undefined,
  });
  const ended = async (): Promise<void> => {
    await Promise.all(started.map(({ child }) => (child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((done) => child.once("exit", done)))));
  };
  return { h, stateDir, reviver, started, told, ended, advance: (ms: number) => { clock += ms; }, setAlive: (value: boolean) => { alive = value; } };
};

describe("the daemon starts a CTO whose process died", () => {
  it("at once, then after a growing pause, at most three times an hour, then tells the CEO once", async () => {
    const w = world();
    w.reviver.pass();
    expect(w.started.map((one) => one.project)).toEqual([PROJECT]);
    // While the start it began still runs, it is not asked again.
    w.reviver.pass();
    expect(w.started).toHaveLength(1);
    await w.ended();
    w.advance(REVIVE_PAUSES_MS[1]! - 1_000);
    w.reviver.pass();
    expect(w.started).toHaveLength(1);
    w.advance(1_000);
    w.reviver.pass();
    expect(w.started).toHaveLength(2);
    await w.ended();
    w.advance(REVIVE_PAUSES_MS[2]!);
    w.reviver.pass();
    expect(w.started).toHaveLength(3);
    await w.ended();
    w.advance(20 * 60_000);
    w.reviver.pass();
    w.reviver.pass();
    expect(w.started).toHaveLength(3);
    expect(w.told).toHaveLength(1);
    expect(w.told[0]!.text).toContain(`${PROJECT}'s CTO (conversation ${CONVERSATION}) died and was started again 3 times within an hour`);
    // A short life in between does not start the count again: within the hour of its first start, a next death waits.
    w.setAlive(true);
    w.reviver.pass();
    w.setAlive(false);
    w.reviver.pass();
    expect(w.started).toHaveLength(3);
    // Once the hour of those starts has passed, it is started again.
    w.advance(31 * 60_000);
    w.reviver.pass();
    expect(w.started).toHaveLength(4);
  });

  it("does nothing for a CTO that runs", () => {
    const w = world({ alive: true });
    w.reviver.pass();
    expect(w.started).toEqual([]);
  });

  it("does not start one somebody ended on purpose: claude exited with code 0", () => {
    const w = world();
    writeFileSync(join(w.stateDir, `cto-launch-${PROJECT}.sh`), "#!/bin/sh\n# launch-id: l\n");
    writeFileSync(join(w.stateDir, `cto-exit-${PROJECT}.json`), JSON.stringify({ launch: "l", exitCode: 0, at: Math.floor(Date.now() / 1000) + 3600 }));
    w.reviver.pass();
    expect(w.started).toEqual([]);
    // Killed by a signal is a death, not an end.
    writeFileSync(join(w.stateDir, `cto-exit-${PROJECT}.json`), JSON.stringify({ launch: "l", exitCode: 143, at: Math.floor(Date.now() / 1000) }));
    w.reviver.pass();
    expect(w.started).toHaveLength(1);
  });

  it("does not start one whose end a switch, a finished handover or a suspension explains", () => {
    const moved = world();
    moved.h.cp.db.run(`INSERT INTO cto_handovers (conversation, project_id, next_conversation, transcript, created_at, moved_at)
      VALUES (?, ?, ?, '/t.jsonl', ?, ?)`, [CONVERSATION, PROJECT, "99999999-9999-4999-8999-999999999999", "2026-12-30T05:00:00Z", "2026-12-30T05:01:00Z"]);
    moved.reviver.pass();
    expect(moved.started).toEqual([]);

    const suspended = world();
    suspended.h.cp.db.run("UPDATE projects SET suspended = 1 WHERE project_id = ?", [PROJECT]);
    suspended.reviver.pass();
    expect(suspended.started).toEqual([]);
  });

  it("keeps its count across a daemon restart: a new reviver over the same state does not start it again at once", async () => {
    const w = world();
    w.reviver.pass();
    await w.ended();
    mkdirSync(w.stateDir, { recursive: true });
    const second: string[] = [];
    const again = new CtoReviver({
      db: w.h.cp.db, stateDir: w.stateDir, now: () => Date.parse("2026-12-30T06:00:30Z"), startToken: () => null, gone: () => true,
      relaunch: (project) => { second.push(project); return null; }, tellCeo: () => undefined, report: () => undefined,
    });
    again.pass();
    expect(second).toEqual([]);
  });
});
