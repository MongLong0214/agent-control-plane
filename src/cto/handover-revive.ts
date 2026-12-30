import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Db } from "../db/database.ts";

/**
 * A project's CTO whose process died is started again by the daemon (2026-12-30: a CTO that died right after a switch
 * stayed down, and the daemon only released its binding). The same conversation, the way `agentctl cto relaunch <p>
 * --apply` starts it: that command is what runs. At once the first time, then after a growing pause, at most three times
 * an hour; after that the CEO is told once, with the reason.
 *
 * Nothing is started when the end is explained: the project is retired or suspended, a switch is under way (a pending
 * transfer), the dead conversation is one the role moved away from (`cto_handovers`), or somebody ended it on purpose. On
 * purpose is told by the launcher's own record of claude's exit: exit code 0 is a person's /exit or a normal quit; a
 * signal (a stray pkill), a crash, or no record at all (the launcher's shell or tmux itself was killed, the Mac
 * restarted) is not.
 */

export interface ReviverPorts {
  db: Pick<Db, "get" | "all">;
  stateDir: string;
  now(): number;
  startToken(pid: number): string | null;
  /** Whether the kernel has no such pid. */
  gone(pid: number): boolean;
  /** Starts `agentctl cto relaunch <project> --apply` in a process of its own and returns its pid, never waiting for it. */
  relaunch(projectId: string): number | null;
  /** Tells the CEO once that the CTO stays down; `key` makes it once. */
  tellCeo(projectId: string, key: string, text: string): void;
  report(line: string): void;
}

/** The pauses before the first, second and third start within an hour. */
export const REVIVE_PAUSES_MS = [0, 2 * 60_000, 8 * 60_000];
const HOUR_MS = 60 * 60_000;
/** How long a switch under way explains a holder that is not running. */
export const SWITCH_EXPLAINS_MS = 30 * 60_000;

interface ReviveRecord { attempts: string[]; spawned?: { pid: number; token: string | null }; told?: string }

const recordOf = (stateDir: string, projectId: string): string => join(stateDir, "cto-revive", `${projectId}.json`);
const readRecord = (path: string): ReviveRecord => {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as ReviveRecord;
    return Array.isArray(value.attempts) ? value : { attempts: [] };
  } catch { return { attempts: [] }; }
};
const writeRecord = (path: string, record: ReviveRecord): void => {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  renameSync(tmp, path);
};

/** The id of the launch that started the present process: the canonical launcher's, or a resident's launch marker. */
const presentLaunchOf = (stateDir: string, projectId: string): string | null => {
  try {
    const script = readFileSync(join(stateDir, `cto-launch-${projectId}.sh`), "utf8");
    const id = /^# launch-id: (\S+)$/m.exec(script)?.[1] ?? /"--launch-id","([^"]+)"/.exec(script)?.[1];
    if (id) return id;
  } catch { /* none written by a canonical launch */ }
  try {
    const marker = JSON.parse(readFileSync(join(stateDir, `launched-${projectId}`), "utf8")) as { launch?: unknown };
    if (typeof marker.launch === "string") return marker.launch;
  } catch { /* none written by a resident launch */ }
  return null;
};

/**
 * What the launcher recorded of the present launch's claude exit: the canonical launcher's or a resident's. A record of
 * another launch (an old window closed after a switch) says nothing about the present one.
 */
const exitOf = (stateDir: string, projectId: string): { exitCode: number; at: number | null } | null => {
  const present = presentLaunchOf(stateDir, projectId);
  for (const file of [`cto-exit-${projectId}.json`, `resident-${projectId}.exit.json`]) {
    const path = join(stateDir, file);
    if (!existsSync(path)) continue;
    try {
      const value = JSON.parse(readFileSync(path, "utf8")) as { exitCode?: unknown; at?: unknown; launch?: unknown };
      if (typeof value.exitCode !== "number" || present === null || value.launch !== present) continue;
      return { exitCode: value.exitCode, at: typeof value.at === "number" ? value.at * 1000 : null };
    } catch { /* unreadable says nothing */ }
  }
  return null;
};

interface Holder { project_id: string; status: string; pid: number | null; started: string | null; conversation: string | null; session_started: string | null }

export class CtoReviver {
  readonly #ports: ReviverPorts;
  constructor(ports: ReviverPorts) { this.#ports = ports; }

  pass(): void {
    let rows: Holder[];
    try {
      rows = this.#ports.db.all<Holder>(
        `SELECT a.project_id, a.status, s.os_pid AS pid, s.os_process_started_at AS started, tb.target_locator AS conversation, s.created_at AS session_started
           FROM assignments a
           JOIN projects p ON p.project_id = a.project_id AND p.retired_at IS NULL AND p.suspended = 0
           LEFT JOIN conversational_actors c ON c.actor_id = a.actor_id
           LEFT JOIN sessions s ON s.session_id = COALESCE(c.current_session_id, a.session_id)
           LEFT JOIN actor_target_bindings tb ON tb.target_actor_id = a.actor_id
          WHERE a.role = 'PRIMARY_CTO' AND a.binding_generation = (
            SELECT MAX(b.binding_generation) FROM assignments b WHERE b.role_key = a.role_key)`);
    } catch (error) {
      this.#ports.report(`revive: the CTO bindings could not be read: ${(error as Error).message}`);
      return;
    }
    for (const row of rows) {
      try { this.#one(row); } catch (error) { this.#ports.report(`revive: ${row.project_id}: ${(error as Error).message}`); }
    }
  }

  #alive(pid: number | null, started: string | null): boolean {
    if (pid === null) return false;
    const token = this.#ports.startToken(pid);
    if (token !== null) return started === null || token === started;
    return !this.#ports.gone(pid);
  }

  /** Why a dead CTO is not started again, or null when nothing explains its end. */
  #explained(row: Holder): string | null {
    const ports = this.#ports;
    const has = (sql: string, params: unknown[]): boolean => { try { return ports.db.get(sql, params) !== undefined; } catch { return false; } };
    // A switch explains a dead holder only while it is young: one that has not finished in 30 minutes explains nothing.
    const young = new Date(ports.now() - SWITCH_EXPLAINS_MS).toISOString();
    if (has("SELECT 1 AS pending FROM canonical_entitlement_transfers WHERE project_id = ? AND claimed_at IS NULL AND revoked_at IS NULL AND created_at > ?", [row.project_id, young])) return "a switch is under way";
    if (has("SELECT 1 AS pending FROM cto_handovers WHERE project_id = ? AND moved_at IS NULL AND finished_at IS NULL AND created_at > ?", [row.project_id, young])) return "a switch is under way";
    // Only a record of a role that really moved away from this conversation explains its end.
    if (row.conversation !== null && has("SELECT 1 AS finishing FROM cto_handovers WHERE conversation = ? AND moved_at IS NOT NULL", [row.conversation])) return "the role moved away from that conversation";
    // Only a process the project is meant to have: a canonical entitlement or a resident not retired.
    if (!has("SELECT 1 AS cto FROM canonical_session_entitlements WHERE project_id = ?", [row.project_id])
      && !has("SELECT 1 AS cto FROM resident_project_provisioning WHERE project_id = ? AND status <> 'RETIRED'", [row.project_id])) return "the project has no CTO to start";
    const exit = exitOf(ports.stateDir, row.project_id);
    const since = row.session_started === null ? null : Date.parse(row.session_started);
    if (exit !== null && exit.exitCode === 0 && (exit.at === null || since === null || exit.at >= since)) return "it was ended on purpose (claude exited with code 0)";
    return null;
  }

  #one(row: Holder): void {
    const ports = this.#ports;
    const path = recordOf(ports.stateDir, row.project_id);
    if (this.#alive(row.pid, row.started)) {
      // Healthy again: the next death starts from nothing. A process that lives with its binding released is never started
      // over either: a relaunch would stop it with the subagents it runs.
      if (row.status === "ACTIVE" && existsSync(path)) writeRecord(path, { attempts: [] });
      return;
    }
    // A process the daemon never knew (no pid) is never taken as dead.
    if (row.pid === null) return;
    const record = readRecord(path);
    // A start this reviver began still runs: it is not asked again.
    if (record.spawned && this.#alive(record.spawned.pid, record.spawned.token)) return;
    if (this.#explained(row) !== null) return;
    const now = ports.now();
    const recent = record.attempts.filter((at) => now - Date.parse(at) < HOUR_MS);
    if (recent.length >= REVIVE_PAUSES_MS.length) {
      if (record.told === undefined || now - Date.parse(record.told) >= HOUR_MS) {
        const text = `${row.project_id}'s CTO (conversation ${row.conversation ?? "unknown"}) died and was started again ${recent.length} times within an hour; ` +
          `it is not started again by itself. Its last start's output: ${join(ports.stateDir, `cto-revive-${row.project_id}.log`)}. ` +
          `Start it with \`agentctl cto relaunch ${row.project_id} --apply\` once the cause is known.`;
        ports.tellCeo(row.project_id, `cto-revive-gave-up:${row.project_id}:${recent[0]}`, text);
        writeRecord(path, { ...record, attempts: recent, told: new Date(now).toISOString() });
      }
      return;
    }
    const last = recent.at(-1);
    if (last !== undefined && now - Date.parse(last) < REVIVE_PAUSES_MS[recent.length]!) return;
    // Recorded before it is started: a daemon killed right after it never starts a second one at once.
    const attempts = [...recent, new Date(now).toISOString()];
    writeRecord(path, { attempts });
    const pid = ports.relaunch(row.project_id);
    writeRecord(path, { attempts, ...(pid === null ? {} : { spawned: { pid, token: ports.startToken(pid) } }) });
    ports.report(`revive: ${row.project_id}'s CTO process ${row.pid} is gone; started it again (attempt ${attempts.length} this hour)`);
  }
}
