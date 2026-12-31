import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Db } from "../../db/database.ts";
import { probeSessionLiveness, type SessionLiveness } from "../../session/session-liveness.ts";
import type { EngineEffect } from "../ledger.ts";
import { startWorkRun, workRunId, workRunsDir, type RunRecord } from "../work-runs.ts";
import { projectEnv } from "../project-path.ts";
import type { EffectHandler, EffectOutcome } from "./runner.ts";

/**
 * The `run` step (docs/prd/FLOW_ENGINE_PRD.md §6.4, §6.6): `with` and then the values of `in`, in the order declared, run with no
 * shell in the item's repository checkout, under the supervisor `agentctl work run` uses (`work-runs.ts`), so it outlives the
 * daemon. It ends `ok` or `fail` by the exit code, with `run_log`: the end of the output and the path of the whole log.
 *
 * The run is found again by its step in the supervisor's folder. One whose supervisor is gone without a result, or never wrote
 * its record, is run again: a flow's `run` names only commands that may run twice (§6.6). From the second time on the effect
 * keeps saying so (`failing`), for the quiet rule.
 */

export const RUN_LOG_CHARACTERS = 4_000;
/** A text longer than this goes to the command as the path of a file holding it. */
const LONG_TEXT = 1_000;
/** A supervisor that has written no record by then never started. */
const START_GRACE_MS = 30_000;

const records = (dir: string, step: string): RunRecord[] => {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.startsWith(`${step}-`) && name.endsWith(".json"));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    try {
      const record = JSON.parse(readFileSync(join(dir, name), "utf8")) as RunRecord;
      return record.step === step ? [record] : [];
    } catch {
      return [];
    }
  }).sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
};

const tailOf = (path: string): string => {
  try {
    return readFileSync(path, "utf8").slice(-RUN_LOG_CHARACTERS);
  } catch {
    return "";
  }
};

/** Each value as one argument: a number or short text as it is, an object or a long text as the path of a file holding it. */
const argumentsOf = (dir: string, names: readonly string[], values: readonly unknown[]): string[] =>
  values.map((value, at) => {
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    if (typeof value === "string" && value.length <= LONG_TEXT) return value;
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${names[at] ?? `value-${at}`}${typeof value === "string" ? ".txt" : ".json"}`);
    writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2));
    return path;
  });

export const runHandler = ({ db, stateDir, liveness = probeSessionLiveness, start = startWorkRun }: {
  db: Pick<Db, "get">;
  stateDir: string;
  liveness?: (pid: number, startedAt: string | null) => SessionLiveness;
  start?: typeof startWorkRun;
}): EffectHandler => {
  /**
   * When a run of the step was last asked for, how many times it was, and why the last time: written before it starts, so a
   * restart never starts a second one beside it.
   */
  const markerOf = (step: string): string => join(stateDir, "runs", step, "started");
  const asked = (step: string): { at: number; starts: number; why: string | null; id: string | null } | null => {
    try {
      const marker = JSON.parse(readFileSync(markerOf(step), "utf8")) as { at?: unknown; starts?: unknown; why?: unknown; id?: unknown };
      return typeof marker.at === "number"
        ? { at: marker.at, starts: Number(marker.starts) || 1, why: typeof marker.why === "string" ? marker.why : null, id: typeof marker.id === "string" ? marker.id : null }
        : null;
    } catch {
      return null;
    }
  };
  /** From the second start on, a run that keeps being started again keeps saying why. */
  const going = (marker: { starts: number; why: string | null } | null): EffectOutcome =>
    ({ wait: marker !== null && marker.starts >= 2 ? { failing: `started ${marker.starts} times: ${marker.why ?? "its supervisor was gone"}` } : {} });
  return {
    async run(effect: EngineEffect): Promise<EffectOutcome> {
      const dir = workRunsDir(stateDir);
      const marker = asked(effect.stepId);
      // Only the run the engine started counts, by the id it gave it: not one somebody ran by hand on the same step.
      if (marker === null) return startRun(effect, null);
      const last = marker.id !== null ? records(dir, effect.stepId).find((record) => record.id === marker.id)
        : records(dir, effect.stepId).filter((record) => Date.parse(record.startedAt) >= marker.at).at(-1);
      const unrecorded = last === undefined;
      if (unrecorded && Date.now() - marker.at < START_GRACE_MS) return going(marker);
      // Its supervisor never wrote its record (a full disk, a crash at start): it is started again, and from the second time on said.
      if (unrecorded) return startRun(effect, `its supervisor wrote no record within ${START_GRACE_MS / 1000}s`);
      if (last !== undefined) {
        if (last.endedAt === undefined) {
          if (liveness(last.pid, last.pidStartedAt) !== "DEAD") return going(null);
          // Read again: the supervisor may have written its end since.
          const again = records(dir, effect.stepId).find((record) => record.id === last.id);
          if (again?.endedAt === undefined) return startRun(effect, `its supervisor ${last.pid} is gone without a result`);
          return ended(again);
        }
        if (last.unknown === true) return startRun(effect, "its supervisor was gone without a result");
        return ended(last);
      }
      return startRun(effect, null);
    },
  };

  function ended(record: RunRecord): EffectOutcome {
    const code = record.error !== undefined ? `it could not start: ${record.error}` : `exit code ${record.exitCode ?? `none (signal ${record.signal ?? "unknown"})`}`;
    const tail = tailOf(record.log);
    return {
      settle: {
        result: {
          outcome: record.exitCode === 0 ? "ok" : "fail",
          note: code,
          set: { run_log: `${code}\n${tail === "" ? "(no output)" : tail}\nthe whole log: ${record.log}` },
        },
        kept: { run: record.id, exitCode: record.exitCode ?? null, log: record.log },
      },
    };
  }

  async function startRun(effect: EngineEffect, again: string | null): Promise<EffectOutcome> {
    if (!effect.stepOpen) return { settle: { kept: { skipped: "the step closed before the run started" } } };
    const command = Array.isArray(effect.input["with"]) ? (effect.input["with"] as unknown[]).map(String) : [];
    if (command.length === 0) return { fail: `${effect.stepId} has no command to run` };
    const values = Array.isArray(effect.input["args"]) ? (effect.input["args"] as unknown[]) : [];
    const names = Array.isArray(effect.input["names"]) ? (effect.input["names"] as unknown[]).map(String) : [];
    const argv = [...command, ...argumentsOf(join(stateDir, "runs", effect.stepId), names, values)];
    // In the item's repository checkout, on GitHub or not; only an item with no repository yet (a project being made) runs in
    // the state folder.
    const checkout = effect.repositoryId === null ? null
      : db.get<{ checkout_path: string }>("SELECT checkout_path FROM repositories WHERE repository_id = ?", [effect.repositoryId])?.checkout_path ?? "";
    if (checkout !== null && (checkout === "" || !existsSync(checkout))) return { fail: `w${effect.itemId}'s repository has no checkout to run ${command[0]} in` };
    const cwd = checkout ?? stateDir;
    mkdirSync(join(stateDir, "runs", effect.stepId), { recursive: true });
    const id = workRunId(effect.stepId);
    const marker = { at: Date.now(), starts: again === null ? 1 : (asked(effect.stepId)?.starts ?? 1) + 1, why: again, id };
    writeFileSync(markerOf(effect.stepId), JSON.stringify(marker));
    // A run of the project flow makes the item's own project, whatever the file names (`project create`, `cto create`): its id.
    const item = db.get<{ flow: string }>("SELECT flow FROM work_items WHERE id = ?", [effect.itemId])?.flow === "project" ? { ACP_WORK_PROJECT: effect.projectId } : {};
    try {
      // Its own PATH, where agentctl, pnpm and the owner's other tools are: not the daemon's short one.
      await start({ stateDir, socketPath: join(stateDir, "agentcpd.work.sock"), step: effect.stepId, argv, cwd, env: { ...projectEnv(), ...item }, id });
    } catch (error) {
      rmSync(markerOf(effect.stepId), { force: true });
      return { fail: `${argv[0]} could not be started: ${error instanceof Error ? error.message : String(error)}` };
    }
    return going(marker);
  }
};
