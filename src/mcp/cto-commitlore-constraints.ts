import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  BEFORE_CHANGE_CONCURRENCY,
  BEFORE_CHANGE_LOOKUP_MS,
  beforeChangeCoverage,
  beforeChangeProposal,
  beforeChangeSection,
} from "../bootstrap/commitlore-commit.ts";
import {
  type CommitLoreBeforeChange,
  type CommitLoreGuardLookup,
  type CommitLoreLookupEvent,
  type CommitLorePathLookup,
  type CommitLorePort,
  commitloreGoverned,
} from "../bootstrap/commitlore-observation.ts";
import { type Decision, allow, deny } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { acpScratchDir } from "../core/scratch-root.ts";
import type { ArtifactStore } from "../db/artifacts.ts";
import type { Db } from "../db/database.ts";
import { ArtifactKind } from "../domain/types.ts";
import { git } from "../git/git.ts";
import type { RunEngine } from "../run/run-engine.ts";
import { type TaskWriteTargets, isNormalRelativePath } from "../run/task-write-target.ts";

/**
 * #1456 — what CommitLore holds for the paths a run's CTO names, at the run's base, answered by `contract_get` before
 * the CTO cuts the work: the lookup a worker turn makes before it edits (`CommitLorePort.beforeChange`) and the section
 * it renders (`beforeChangeSection`). Advisory: nothing here refuses a path. A failed, partial or late lookup is told per
 * path by its outcome, and the worker-time lookup stays the enforcement.
 */

const NOTES_REF = "refs/notes/commitlore";
/**
 * The checkout's configuration CommitLore's answer depends on, copied into the clone rather than dropping the clone's
 * origin alone: with no remote, CommitLore answers notes "absent" and grades records [claim] where the checkout answers
 * "unfetched" or [directive]. Values only, never a key that names a program: CommitLore's git verifies each record's
 * signature (`%G?`) with whatever `gpg.program` or `gpg.<format>.program` the clone names, so those (and the hook
 * targets `commitlore.bin`, `node` and `root`) stay behind, and git's own default verifier answers in the clone.
 */
const COMMITLORE_READS =
  "^(remote\\..+\\.(url|fetch)|commitlore\\.(trustedauthor|trustedsigner|requiresigneddirective|injectextensionkeys)" +
  "|commitlore\\.notesabsence\\..+|gpg\\.(format|mintrustlevel)|gpg\\.ssh\\.(allowedsignersfile|revocationfile))$";
/** No git run here reads a work tree, so none runs a filter: these keep hooks, fsmonitor and replace refs out of each. */
const WITHOUT_PROGRAMS = ["--no-replace-objects", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"] as const;
const LATE = Symbol("late");

/** `work`, or LATE once `deadline` (a `Date.now()`) passes first; `work` is left to settle on its own bound. */
const byDeadline = async <T>(work: Promise<T>, deadline: number): Promise<T | typeof LATE> => {
  work.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<typeof LATE>((resolve) => {
      timer = setTimeout(() => resolve(LATE), Math.max(0, deadline - Date.now()));
    })]);
  } finally {
    clearTimeout(timer);
  }
};

export interface CommitLoreConstraintsSource {
  readonly db: Db;
  readonly runs: Pick<RunEngine, "require" | "repositoriesOf">;
  readonly artifacts: Pick<ArtifactStore, "latest">;
  readonly commitlore: CommitLorePort | null;
  /** The one deadline the base read, the clone and the lookup share; `BEFORE_CHANGE_LOOKUP_MS` unless a test shortens it. */
  readonly commitloreLookupMs?: number;
}

export type CommitLoreConstraints =
  | { readonly status: "NOT_CONSULTED"; readonly reason: string }
  | {
      readonly status: "CONSULTED";
      readonly baseHead: string;
      readonly section: string;
      readonly paths: ReadonlyArray<Pick<CommitLorePathLookup, "path" | "outcome" | "items" | "withheld" | "detail">>;
      readonly guard: CommitLoreGuardLookup;
      /** How many of the paths the section does not cover. */
      readonly omitted: number;
    };

const notConsulted = (reason: string): Decision<CommitLoreConstraints> => allow(ReasonCode.OK, { status: "NOT_CONSULTED", reason });

/**
 * A clone of `checkout` at `into`, its HEAD detached at `baseSha`, for CommitLore to answer in as it answers in the checkout,
 * which cannot be moved to the base for it: a local clone, so its objects are hardlinked and its history is whole; the
 * checkout's CommitLore notes and the configuration CommitLore reads (`COMMITLORE_READS`) in place of the clone's own origin;
 * the base fetched from `residentClone` when the checkout does not hold it yet. Nothing is checked out: CommitLore's context,
 * inject and guard answer from history alone (measured the same with and without a work tree), rather than waiting on a
 * work tree whose cost grows with the repository. Every git run gets what is left of `deadline`, and none starts after it.
 * The checkout and the resident clone are only read. Answers the clone's object format.
 */
const cloneAtBase = async (checkout: string, residentClone: string | null, baseSha: string, into: string, deadline: number): Promise<"sha1" | "sha256"> => {
  const run = (cwd: string, args: readonly string[], allowFailure = false) => {
    const left = deadline - Date.now();
    if (left < 1) throw new Error(`git ${args.find((arg) => !arg.startsWith("-") && !arg.includes("=")) ?? ""} was not started: the deadline had passed`);
    return git(cwd, [...WITHOUT_PROGRAMS, ...args], { allowFailure, timeoutMs: left });
  };
  const fetch = (source: string, refspec: string) =>
    run(into, ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "fetch", "--quiet", "--no-write-fetch-head", "--no-tags", "--no-recurse-submodules", source, refspec], true);
  await run(dirname(into), ["clone", "--quiet", "--no-checkout", "--template=", "--", checkout, into]);
  await run(into, ["remote", "remove", "origin"]);
  const read = await run(checkout, ["config", "--local", "-z", "--get-regexp", COMMITLORE_READS], true);
  for (const entry of read.stdout.split("\0").filter((line) => line.length > 0)) {
    const at = entry.indexOf("\n");
    await run(into, ["config", "--local", "--add", at < 0 ? entry : entry.slice(0, at), at < 0 ? "true" : entry.slice(at + 1)]);
  }
  if ((await run(checkout, ["rev-parse", "--verify", "-q", NOTES_REF], true)).exitCode === 0) {
    const notes = await fetch(checkout, `+${NOTES_REF}:${NOTES_REF}`);
    if (notes.exitCode !== 0) throw new Error(`the checkout's CommitLore notes could not be read: git fetch exited ${notes.exitCode}`);
  }
  const present = async (): Promise<boolean> => (await run(into, ["cat-file", "-e", `${baseSha}^{commit}`], true)).exitCode === 0;
  if (!(await present()) && residentClone !== null) await fetch(residentClone, baseSha);
  if (!(await present())) throw new Error(`the run's base ${baseSha} is in neither the registered checkout nor the resident's clone`);
  await run(into, ["update-ref", "--no-deref", "-m", "agent-control-plane: CommitLore reads the run's base", "HEAD", baseSha]);
  const format = (await run(into, ["rev-parse", "--show-object-format"])).stdout.trim();
  if (format !== "sha1" && format !== "sha256") throw new Error(`the clone's object format is ${JSON.stringify(format.slice(0, 40))}`);
  return format;
};

/**
 * #1456 — `paths` (repository-relative, normal form) of the run's repository `repositoryIdentity`, which may be left out
 * only when the run has one. A run CommitLore does not govern, a deployment with no CommitLore, and a base or a clone that
 * cannot be had by the deadline are answered NOT_CONSULTED; only input that names no path or repository of the run is
 * refused. One deadline bounds the whole answer: the base read, the clone and the lookup share it.
 */
export const commitloreConstraintsForRun = async (
  source: CommitLoreConstraintsSource,
  writeTargets: Pick<TaskWriteTargets, "baseOf">,
  runId: string,
  input: { readonly paths: readonly string[]; readonly repositoryIdentity?: string | undefined },
): Promise<Decision<CommitLoreConstraints>> => {
  const paths = [...new Set(input.paths)];
  const malformed = paths.filter((path) => !isNormalRelativePath(path));
  if (malformed.length > 0) {
    return deny(ReasonCode.INVALID_ARGUMENT, "contract_get paths must be repository-relative paths in normal form", { paths: malformed.slice(0, 5) });
  }
  const repositories = source.runs.repositoriesOf(runId);
  const named = input.repositoryIdentity;
  const repository = named === undefined ? (repositories.length === 1 ? repositories[0]! : null) : (repositories.find((candidate) => candidate.identity === named) ?? null);
  if (repository === null && (named !== undefined || repositories.length > 1)) {
    return deny(
      ReasonCode.INVALID_ARGUMENT,
      named === undefined
        ? "contract_get paths name no repositoryIdentity and the run has more than one repository; the control plane does not pick one"
        : "contract_get names a repositoryIdentity this run does not include",
      { runId, repositories: repositories.map((candidate) => candidate.identity) },
    );
  }
  if (!commitloreGoverned(source.db, runId)) return notConsulted("the run pins no manifest, so CommitLore does not govern it");
  const port = source.commitlore;
  if (port === null || port.beforeChange === undefined) return notConsulted("this deployment has no CommitLore to read records with");
  if (repository === null) return notConsulted("the run has no repository");
  const budget = source.commitloreLookupMs ?? BEFORE_CHANGE_LOOKUP_MS;
  const deadline = Date.now() + budget;
  const base = await byDeadline(writeTargets.baseOf(runId, repository), deadline);
  if (base === LATE) return notConsulted(`the run's base was not read by the lookup's ${budget} ms deadline`);
  if (!base.allowed) return notConsulted(`the run's base could not be read: ${base.message}`);
  const baseHead = base.value.baseSha;
  const run = source.runs.require(runId);
  const contract = source.artifacts.latest(runId, ArtifactKind.TASK_CONTRACT)?.content ?? null;

  const root = acpScratchDir("acp-cto-constraints-");
  try {
    const checkout = join(root, "checkout");
    const scratch = join(root, "lookup");
    mkdirSync(scratch, { mode: 0o700 });
    let gitTarget: { gitDir: string; workTree: string; objectFormat: "sha1" | "sha256" };
    try {
      gitTarget = { gitDir: join(checkout, ".git"), workTree: checkout, objectFormat: await cloneAtBase(repository.checkoutPath, base.value.residentClone, baseHead, checkout, deadline) };
    } catch (error) {
      const late = Date.now() >= deadline ? ` by the lookup's ${budget} ms deadline` : "";
      return notConsulted(`no clone at the run's base could be made for CommitLore${late}: ${(error as Error).message.slice(0, 300)}`);
    }

    // As a worker turn takes it: each part told by the deadline is kept, and only what was not told by then failed.
    const told: { paths: Map<string, CommitLorePathLookup>; guard: CommitLoreGuardLookup | null } = { paths: new Map(), guard: null };
    const report = (event: CommitLoreLookupEvent): void => {
      if (Date.now() > deadline) return;
      if (event.kind === "path") told.paths.set(event.lookup.path, event.lookup);
      else if (event.kind === "guard") told.guard = event.lookup;
    };
    let whole: CommitLoreBeforeChange | null = null;
    let why = "CommitLore gave no answer for it";
    try {
      const settled = await byDeadline(port.beforeChange(checkout, gitTarget, {
        paths,
        baseHead,
        proposal: beforeChangeProposal(run.goal, contract),
        scratch,
        deadline,
        concurrency: BEFORE_CHANGE_CONCURRENCY,
        report,
      }), deadline);
      if (settled === LATE || Date.now() > deadline) why = `the CommitLore lookup did not answer by the lookup's ${budget} ms deadline`;
      else if (settled === null) return notConsulted("this deployment has no CommitLore to read records with");
      else whole = settled;
    } catch (error) {
      why = `the CommitLore lookup failed: ${(error as Error).message.slice(0, 300)}`;
    }
    const lookups = paths.map(
      (path): CommitLorePathLookup =>
        told.paths.get(path) ?? whole?.paths.find((entry) => entry.path === path) ?? { path, outcome: "failed", text: "", cacheKey: null, withheld: 0, items: null, detail: why },
    );
    const guard: CommitLoreGuardLookup = told.guard ?? whole?.guard ?? { status: "not_consulted", matches: [], detail: `guard not consulted: ${why}` };
    const coverage = beforeChangeCoverage(paths, lookups);
    return allow(ReasonCode.OK, {
      status: "CONSULTED",
      baseHead,
      section: beforeChangeSection({ baseHead, coverage, guard }),
      paths: lookups.map(({ path, outcome, items, withheld, detail }) => ({ path, outcome, items, withheld, detail })),
      guard,
      omitted: new Set(coverage.uncovered.map((gap) => gap.path)).size,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};
