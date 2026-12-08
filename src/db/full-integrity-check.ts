import { Worker } from "node:worker_threads";

export type IntegrityVerdict = { ok: true } | { ok: false; result: string };

export interface FullIntegrityCheckOptions {
  /**
   * Aborted, the worker is terminated: its thread ends and its connection with it, and the verdict, a failed one that
   * says so, comes only once the thread has exited. A daemon's stop aborts the check its start set off (`Daemon.stop`).
   */
  signal?: AbortSignal;
  /** The worker script; `integrity-check-worker` beside this module. Tests name one that never answers. */
  script?: URL;
}

/**
 * SQLite's full `integrity_check` of `file`, off the event loop (`integrity-check-worker`): the check a daemon start
 * that opened its database with `quick_check` runs once its doors are open. Never rejects: a check that could not run,
 * or was stopped, is a failed one, with why.
 */
export const fullIntegrityCheck = (file: string, options: FullIntegrityCheckOptions = {}): Promise<IntegrityVerdict> =>
  new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ ok: false, result: "the check was stopped before it started" });
      return;
    }
    const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
    let worker: Worker;
    try {
      worker = new Worker(options.script ?? new URL(`./integrity-check-worker${extension}`, import.meta.url), { workerData: { file } });
    } catch (error) {
      resolve({ ok: false, result: `the check could not start: ${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    const stop = (): void => {
      void worker.terminate().then(
        (code) => resolve({ ok: false, result: `the check was stopped; its worker exited ${code}` }),
        () => resolve({ ok: false, result: "the check was stopped" }),
      );
    };
    options.signal?.addEventListener("abort", stop, { once: true });
    const settle = (verdict: IntegrityVerdict): void => {
      options.signal?.removeEventListener("abort", stop);
      resolve(verdict);
    };
    worker.once("message", (verdict: IntegrityVerdict) => settle(verdict));
    worker.once("error", (error) => settle({ ok: false, result: `the check failed to run: ${error.message}`.slice(0, 160) }));
    worker.once("exit", (code) => {
      if (!options.signal?.aborted) settle({ ok: false, result: `the check exited ${code} without a verdict` });
    });
  });
