import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Work a serving daemon sets off and does not wait for (`Daemon`): the checks a start defers, the held-work passes, the
 * full integrity check. It runs under a token its daemon's stop cancels once it has stopped waiting for that work, and
 * once cancelled, every write it would still make is refused where it is made (`Db.run`, `Db.tx`): a step that comes
 * back after the stop gave up on it changes nothing, and so writes no notice either. Work outside such a token is never
 * affected.
 */
export interface BackgroundWorkToken {
  cancelled: boolean;
}

const current = new AsyncLocalStorage<BackgroundWorkToken>();

/** Runs `work` (and everything it awaits or schedules) under `token`. */
export const runAsBackgroundWork = <T>(token: BackgroundWorkToken, work: () => Promise<T>): Promise<T> =>
  current.run(token, work);

/** Whether the work running now belongs to a stopped daemon, so it may write nothing more. */
export const backgroundWorkCancelled = (): boolean => current.getStore()?.cancelled === true;
