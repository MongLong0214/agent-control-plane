import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Db } from "../../db/database.ts";
import { probeSessionLiveness, type SessionLiveness } from "../../session/session-liveness.ts";
import type { EngineEffect } from "../ledger.ts";
import { startWorkRun, workRunsDir, type RunRecord } from "../work-runs.ts";
import { repositoryOf } from "./github.ts";
import type { EffectHandler, EffectOutcome } from "./runner.ts";

/**
 * The `run` step (docs/prd/FLOW_ENGINE_PRD.md §6.4, §6.6): `with` and then the values of `in`, in the order declared, run with no
 * shell in the item's repository checkout, under the supervisor `agentctl work run` uses (`work-runs.ts`), so it outlives the
 * daemon. It ends `ok` or `fail` by the exit code, with `run_log`: the end of the output and the path of the whole log.
 *
 * The run is found again by its step in the supervisor's folder. One whose supervisor is gone without a result is run again:
 * a flow's `run` names only commands that may run twice (§6.6).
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
  /** When a run of the step was last asked for: written before it starts, so a restart never starts a second one beside it. */
  const markerOf = (step: string): string => join(stateDir, "runs", step, "started");
  const askedAt = (step: string): number | null => {
    try {
      return Number(readFileSync(markerOf(step), "utf8"));
    } catch {
      return null;
    }
  };
  return {
    async run(effect: EngineEffect): Promise<EffectOutcome> {
      const dir = workRunsDir(stateDir);
      const last = records(dir, effect.stepId).at(-1);
      const since = askedAt(effect.stepId);
      // A run asked for after the last record was written has not written its own yet.
      if (since !== null && Date.now() - since < START_GRACE_MS && (last === undefined || Date.parse(last.startedAt) < since)) return { wait: {} };
      if (last !== undefined) {
        if (last.endedAt === undefined) {
          if (liveness(last.pid, last.pidStartedAt) !== "DEAD") return { wait: {} };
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
    const cwd = repositoryOf(db, effect.repositoryId)?.checkout ?? stateDir;
    mkdirSync(join(stateDir, "runs", effect.stepId), { recursive: true });
    writeFileSync(markerOf(effect.stepId), String(Date.now()));
    try {
      await start({ stateDir, socketPath: join(stateDir, "agentcpd.work.sock"), step: effect.stepId, argv, cwd });
    } catch (error) {
      rmSync(markerOf(effect.stepId), { force: true });
      return { fail: `${argv[0]} could not be started: ${error instanceof Error ? error.message : String(error)}` };
    }
    return { wait: again === null ? {} : { problem: `${effect.stepId} runs again: ${again}` } };
  }
};
