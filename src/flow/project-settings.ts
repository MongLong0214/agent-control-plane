import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";
import { z } from "zod";

import { parseGitHubIdentity } from "../core/ids.ts";
import type { Db } from "../db/database.ts";
import { copyPath, defaultConfigDir } from "./repo-config.ts";

/**
 * A repository's work settings: `.agent-control-plane/work.yaml`, optional (docs/prd/FLOW_ENGINE_PRD.md §8). For a GitHub
 * repository it is read from the copy of its default branch the pull request reader keeps (`repo-config.ts`), none until
 * it has one; for any other, from its checkout. Each repository's settings are its own.
 *
 *   ci: none          the repository has no CI; a pull request with no checks passes
 *   cto: <project id> another project's CTO does this repository's work
 *   setup: <command>  a shell line a review runs first in each fresh worktree, for example an install
 *   review_minutes: N how long one review reproduction may run; 10 when absent
 *   clean: [<path>]   folders, relative to the repository, the project calls made again: `agentctl disk` repeats them
 *                     with their sizes, unchecked; ACP deletes nothing and does not say what may go
 *   high: [globs]     a pull request that changes a path matching one is reviewed before it merges (`DEFAULT_HIGH` without it)
 *
 * Read like a flow file: again when its mtime, size or inode changes; one that does not read or parse keeps the last good
 * one in use and is reported once per change. No file is no setting.
 */

export interface WorkSettings {
  ci: "none" | null;
  cto: string | null;
  setup?: string | null;
  reviewMinutes?: number | null;
  clean: readonly string[];
  /** The paths whose change makes a pull request `high` risk; null for `DEFAULT_HIGH`. */
  high: readonly string[] | null;
}

/** Database structure, data deletion and deployment code (the owner, 2026-12-30). */
export const DEFAULT_HIGH: readonly string[] = Object.freeze(["**/migrations/**", "**/migrations.*", "**/schema.sql", "deploy/**"]);

export const NO_SETTINGS: WorkSettings = Object.freeze({ ci: null, cto: null, clean: Object.freeze([]), high: null });

const schema = z.object({
  ci: z.literal("none").optional(),
  cto: z.string().trim().min(1).optional(),
  setup: z.string().trim().min(1).optional(),
  review_minutes: z.number().positive().optional(),
  clean: z.array(z.string().trim().min(1)).optional(),
  high: z.array(z.string().trim().min(1)).optional(),
}).strict();

type Parsed = { ok: true; settings: WorkSettings } | { ok: false; problem: string };

/** The settings a `work.yaml` text holds, or why it does not read. */
export const parseSettings = (text: string): Parsed => {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    return { ok: false, problem: error instanceof Error ? error.message.split("\n")[0]! : String(error) };
  }
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return { ok: false, problem: `${issue.path.join(".") || "settings"}: ${issue.message}` };
  }
  return {
    ok: true,
    settings: Object.freeze({
      ci: parsed.data.ci ?? null,
      cto: parsed.data.cto ?? null,
      setup: parsed.data.setup ?? null,
      reviewMinutes: parsed.data.review_minutes ?? null,
      clean: Object.freeze(parsed.data.clean ?? []),
      high: parsed.data.high === undefined ? null : Object.freeze([...parsed.data.high]),
    }),
  };
};

/**
 * The projects a repository is of: the one it is registered with, and the one its settings name (`cto:`), whose CTO does its
 * work. Settings that cannot be read now: as registered. The one judgement of a project's repositories, for adding an item,
 * placing it and linking a pull request to it.
 */
export const projectsOfRepository = (registered: string | null, settings: () => WorkSettings | null): string[] => {
  let named: string | null;
  try {
    named = settings()?.cto ?? null;
  } catch {
    named = null;
  }
  return [registered, named].filter((project, at, all): project is string => project !== null && all.indexOf(project) === at);
};

/** Why a `work.yaml` text does not read, or null: also checked before a copy from GitHub keeps it. */
export const settingsProblem = (text: string): string | null => {
  const parsed = parseSettings(text);
  return parsed.ok ? null : parsed.problem;
};

interface Stat {
  mtimeMs: number;
  size: number;
  ino: number;
}

interface Cached extends Stat {
  good: WorkSettings | null;
}

const same = (a: Stat, b: Stat): boolean => a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;

export class ProjectSettings {
  readonly #db: Pick<Db, "get">;
  readonly #configDir: string | null;
  readonly #onProblem: (problem: string) => void;
  readonly #cache = new Map<string, Cached>();

  constructor({ db, configDir = defaultConfigDir(db), onProblem = (problem) => process.stderr.write(`work: ${problem}\n`) }: {
    db: Pick<Db, "get"> & { readonly file?: string };
    /** Where the copies of GitHub repositories are kept; null reads every repository from its checkout. */
    configDir?: string | null;
    onProblem?: (problem: string) => void;
  }) {
    this.#db = db;
    this.#configDir = configDir;
    this.#onProblem = onProblem;
  }

  /** The settings of the project's first registered primary repository; none for a project without one. */
  forProject(projectId: string): WorkSettings {
    const row = this.#db.get<{ repository_id: string }>(
      `SELECT repository_id FROM repositories
        WHERE project_id = ? AND repository_role = 'primary' AND retired_at IS NULL AND registration = 'REGISTERED'
        ORDER BY created_at, repository_id LIMIT 1`,
      [projectId],
    );
    return row ? this.forRepository(row.repository_id) : NO_SETTINGS;
  }

  /** One repository's own settings; none for a repository that is unknown or retired. */
  forRepository(repositoryId: string): WorkSettings {
    const row = this.#db.get<{ identity: string; checkout_path: string }>(
      "SELECT identity, checkout_path FROM repositories WHERE repository_id = ? AND retired_at IS NULL",
      [repositoryId],
    );
    if (!row) return NO_SETTINGS;
    if (this.#configDir !== null && parseGitHubIdentity(row.identity) !== null) return this.#read(join(copyPath(this.#configDir, repositoryId), "work.yaml"));
    return this.forCheckout(row.checkout_path);
  }

  forCheckout(checkout: string): WorkSettings {
    return this.#read(join(checkout, ".agent-control-plane", "work.yaml"));
  }

  /**
   * A repository's `clean:` paths, read now and never from a last good file: only what the project says now is repeated.
   * None while its GitHub copy is missing or names `work.yaml` broken, or the file does not parse.
   */
  cleanPaths(repositoryId: string): readonly string[] {
    const row = this.#db.get<{ identity: string; checkout_path: string }>(
      "SELECT identity, checkout_path FROM repositories WHERE repository_id = ? AND retired_at IS NULL",
      [repositoryId],
    );
    if (!row) return [];
    const github = this.#configDir !== null && parseGitHubIdentity(row.identity) !== null;
    const dir = github ? copyPath(this.#configDir!, repositoryId) : join(row.checkout_path, ".agent-control-plane");
    try {
      if (github && (JSON.parse(readFileSync(join(dir, "ids.json"), "utf8")) as { broken?: Record<string, unknown> }).broken?.["work.yaml"] !== undefined) return [];
      const parsed = parseSettings(readFileSync(join(dir, "work.yaml"), "utf8"));
      return parsed.ok ? parsed.settings.clean : [];
    } catch {
      return [];
    }
  }

  #read(path: string): WorkSettings {
    let stat: Stat;
    try {
      const { mtimeMs, size, ino } = statSync(path);
      stat = { mtimeMs, size, ino };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.#cache.delete(path);
        return NO_SETTINGS;
      }
      return this.#problem(path, { mtimeMs: -1, size: -1, ino: -1 }, `${path} cannot be read: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
    }
    const before = this.#cache.get(path);
    if (before && same(before, stat)) return before.good ?? NO_SETTINGS;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      return this.#problem(path, stat, `${path}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    }
    const parsed = parseSettings(text);
    if (!parsed.ok) return this.#problem(path, stat, `${path}: ${parsed.problem}`);
    this.#cache.set(path, { ...stat, good: parsed.settings });
    return parsed.settings;
  }

  #problem(path: string, stat: Stat, problem: string): WorkSettings {
    const before = this.#cache.get(path);
    if (before && same(before, stat)) return before.good ?? NO_SETTINGS;
    const good = before?.good ?? null;
    this.#cache.set(path, { ...stat, good });
    this.#onProblem(good ? `${problem} (the last good settings stay in use)` : `${problem} (no settings apply until it parses)`);
    return good ?? NO_SETTINGS;
  }
}
