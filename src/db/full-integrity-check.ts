import { Worker } from "node:worker_threads";

export type IntegrityVerdict = { ok: true } | { ok: false; result: string };

/**
 * SQLite's full `integrity_check` of `file`, off the event loop (`integrity-check-worker`): the check a daemon start
 * that opened its database with `quick_check` runs once its doors are open. Never rejects: a check that could not run
 * is a failed one, with why.
 */
export const fullIntegrityCheck = (file: string): Promise<IntegrityVerdict> =>
  new Promise((resolve) => {
    const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
    let worker: Worker;
    try {
      worker = new Worker(new URL(`./integrity-check-worker${extension}`, import.meta.url), { workerData: { file } });
    } catch (error) {
      resolve({ ok: false, result: `the check could not start: ${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    worker.once("message", (verdict: IntegrityVerdict) => resolve(verdict));
    worker.once("error", (error) => resolve({ ok: false, result: `the check failed to run: ${error.message}`.slice(0, 160) }));
    worker.once("exit", (code) => resolve({ ok: false, result: `the check exited ${code} without a verdict` }));
  });
