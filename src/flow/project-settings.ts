import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";
import { z } from "zod";

import type { Db } from "../db/database.ts";

/**
 * A project's work settings: `<primary checkout>/.agent-control-plane/work.yaml`, optional (docs/prd/FLOW_ENGINE_PRD.md §8).
 *
 *   ci: none          the project has no CI; a pull request with no checks passes
 *   cto: <project id> another project's CTO does this repository's work
 *   setup: <command>  a shell line a review runs first in each fresh worktree, for example an install
 *   review_minutes: N how long one review reproduction may run; 10 when absent
 *   clean: [<path>]   ignored paths, relative to the repository, the disk clean-up removes whatever their age
 *   high: [globs]     a pull request that changes a path matching one is reviewed before it merges (`DEFAULT_HIGH` without it)
 *
 * Read like a flow file: again when its mtime or size changes; one that does not read or parse keeps the last good one in
 * use and is reported once per change. No file is no setting.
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

interface Cached {
  mtimeMs: number;
  size: number;
  good: WorkSettings | null;
}

export class ProjectSettings {
  readonly #db: Pick<Db, "get">;
  readonly #onProblem: (problem: string) => void;
  readonly #cache = new Map<string, Cached>();

  constructor({ db, onProblem = (problem) => process.stderr.write(`work: ${problem}\n`) }: {
    db: Pick<Db, "get">;
    onProblem?: (problem: string) => void;
  }) {
    this.#db = db;
    this.#onProblem = onProblem;
  }

  /** The settings in the project's registered primary checkout; none for a project without one. */
  forProject(projectId: string): WorkSettings {
    const row = this.#db.get<{ checkout_path: string }>(
      `SELECT checkout_path FROM repositories
        WHERE project_id = ? AND repository_role = 'primary' AND retired_at IS NULL AND registration = 'REGISTERED'
        ORDER BY created_at, repository_id LIMIT 1`,
      [projectId],
    );
    return row ? this.forCheckout(row.checkout_path) : NO_SETTINGS;
  }

  forCheckout(checkout: string): WorkSettings {
    const path = join(checkout, ".agent-control-plane", "work.yaml");
    let stat: { mtimeMs: number; size: number };
    try {
      const { mtimeMs, size } = statSync(path);
      stat = { mtimeMs, size };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.#cache.delete(path);
        return NO_SETTINGS;
      }
      return this.#problem(path, { mtimeMs: -1, size: -1 }, `${path} cannot be read: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
    }
    const before = this.#cache.get(path);
    if (before && before.mtimeMs === stat.mtimeMs && before.size === stat.size) return before.good ?? NO_SETTINGS;
    let raw: unknown;
    try {
      raw = parse(readFileSync(path, "utf8"));
    } catch (error) {
      return this.#problem(path, stat, `${path}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    }
    const parsed = schema.safeParse(raw ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      return this.#problem(path, stat, `${path}: ${issue.path.join(".") || "settings"}: ${issue.message}`);
    }
    const good: WorkSettings = Object.freeze({
      ci: parsed.data.ci ?? null,
      cto: parsed.data.cto ?? null,
      setup: parsed.data.setup ?? null,
      reviewMinutes: parsed.data.review_minutes ?? null,
      clean: Object.freeze(parsed.data.clean ?? []),
      high: parsed.data.high === undefined ? null : Object.freeze([...parsed.data.high]),
    });
    this.#cache.set(path, { ...stat, good });
    return good;
  }

  #problem(path: string, stat: { mtimeMs: number; size: number }, problem: string): WorkSettings {
    const before = this.#cache.get(path);
    if (before && before.mtimeMs === stat.mtimeMs && before.size === stat.size) return before.good ?? NO_SETTINGS;
    const good = before?.good ?? null;
    this.#cache.set(path, { ...stat, good });
    this.#onProblem(good ? `${problem} (the last good settings stay in use)` : `${problem} (no settings apply until it parses)`);
    return good ?? NO_SETTINGS;
  }
}
