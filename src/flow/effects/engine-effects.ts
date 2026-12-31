import type { Db } from "../../db/database.ts";
import { execGh } from "../github-state.ts";
import type { WorkLedger } from "../ledger.ts";
import type { WorkSettings } from "../project-settings.ts";
import { askHandler } from "./ask.ts";
import { GhEngineGitHub, type EngineGitHub } from "./github.ts";
import { mergeHandler } from "./merge.ts";
import { loadReviewer, reviewHandler, type Reviewer } from "./review-step.ts";
import { runHandler } from "./run.ts";
import { tellCtoHandler } from "./tell-cto.ts";
import type { Outbox } from "../../outbox/outbox.ts";
import { EffectRunner, type EffectHandler } from "./runner.ts";

/** The daemon's runner of the engine's own steps, with a handler for each kind. */
export const createEngineEffects = ({ db, ledger, settings, stateDir, ghProgram, hermesProgram, reviewer, github, outbox, afterSettle, more = {} }: {
  db: Db;
  ledger: WorkLedger;
  /** The work settings of a repository, by its id (`ProjectSettings.forRepository`). */
  settings: (repositoryId: string) => WorkSettings;
  stateDir: string;
  /** No `gh` (and no `github`) merges and reviews nothing: a control plane that is not the daemon's has none to run. */
  ghProgram?: string | undefined;
  /** The `hermes` an ask goes through, read when it is sent (`engineSettings.current().hermes`); none asks the owner nothing. */
  hermesProgram?: string | (() => string) | undefined;
  /** A module whose `review` is the reviewer; `src/flow/review/index` by default. */
  reviewer?: string | Reviewer | undefined;
  github?: EngineGitHub;
  /** Where the opinions of a passed review go to the CTO; without one they wait. */
  outbox?: Pick<Outbox, "enqueue">;
  afterSettle?: (openedSteps: string[]) => void;
  /** Handlers to use in place of the built ones, by kind. */
  more?: Partial<Record<string, EffectHandler>>;
}): EffectRunner => {
  const gh = github ?? (ghProgram === undefined ? null : new GhEngineGitHub(execGh(ghProgram)));
  return new EffectRunner({
    ledger,
    ...(afterSettle === undefined ? {} : { afterSettle }),
    handlers: {
      ...(gh === null ? {} : {
        merge: mergeHandler({ db, ledger, settings, github: gh }),
        review: reviewHandler({
          db,
          ledger,
          stateDir,
          github: gh,
          reviewer: typeof reviewer === "function" ? reviewer : loadReviewer(reviewer),
          tellCto: (step, projectId, text) => ledger.tellCto(step, projectId, text),
        }),
      }),
      ...(hermesProgram === undefined ? {} : { ask_owner: askHandler({ stateDir, hermes: hermesProgram, ledger }) }),
      run: runHandler({ db, stateDir }),
      ...(outbox === undefined ? {} : { tell_cto: tellCtoHandler({ db, outbox }), tell_pr: tellCtoHandler({ db, outbox }) }),
      ...more,
    },
  });
};
