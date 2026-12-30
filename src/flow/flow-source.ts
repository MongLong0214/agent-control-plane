import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type { Db } from "../db/database.ts";
import { defaultFlowsDir, loadFlow, nodeOf, type Flow, type FlowNode } from "./flow-file.ts";

export interface Brief {
  path: string;
  text: string;
  digest: string;
}

export type FlowLookup =
  | {
    ok: true;
    flow: Flow;
    /** sha256 of the flow file's text. */
    digest: string;
    /** The node's brief: the project's own, else the default one; null for a node without one. */
    brief(node: string): Brief | null;
  }
  | { ok: false; problem: string };

/** The engine keeps its own state in an item's vars under this name, so no flow may declare a value called it. */
export const ENGINE_VARS_KEY = "$";

const sha256 = (text: string): string => `sha256:${createHash("sha256").update(text).digest("hex")}`;

interface Read {
  mtimeMs: number;
  size: number;
}

interface CachedFlow extends Read {
  good: { flow: Flow; digest: string } | null;
  problem: string | null;
}

const declaredNames = (node: FlowNode): string[] => [
  ...("in" in node ? node.in : []),
  ...("maybe" in node ? node.maybe ?? [] : []),
  ...("sets" in node ? node.sets ?? [] : []),
  ...(node.kind === "ask" ? [node.send] : []),
  ...(node.kind === "split" ? [node.each] : []),
  ...(node.kind === "switch" ? [node.by] : []),
];

const flowProblems = (flow: Flow, name: string): string[] => [
  ...(flow.flow === name ? [] : [`the file says flow ${flow.flow}, not ${name}`]),
  ...Object.entries(flow.nodes).flatMap(([node, def]) =>
    declaredNames(def).includes(ENGINE_VARS_KEY) ? [`${node}: ${ENGINE_VARS_KEY} is the engine's own name and cannot be a value`] : []),
];

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

const statOf = (path: string): Read | null => {
  try {
    const { mtimeMs, size } = statSync(path);
    return { mtimeMs, size };
  } catch {
    return null;
  }
};

/**
 * Flow files and their briefs. `<checkout>/.agent-control-plane/flows/<name>.yaml` in the item's own repository, else in the
 * project's primary one, replaces the
 * default `<name>.yaml`; its `briefs/` replace the default briefs one file at a time. A file is read again when its
 * mtime or size changes. One that no longer reads or parses keeps the last good one in use and is reported once,
 * through `onProblem`; with no last good one it is reported once too, the flow is unavailable and `flowFor` answers why.
 */
export class FlowSource {
  readonly #db: Db;
  readonly #defaultDir = defaultFlowsDir();
  readonly #onProblem: (problem: string) => void;
  readonly #flows = new Map<string, CachedFlow>();
  readonly #briefs = new Map<string, Read & { brief: Brief }>();

  constructor({ db, onProblem = (problem) => process.stderr.write(`flow: ${problem}\n`) }: {
    db: Db;
    onProblem?: (problem: string) => void;
  }) {
    this.#db = db;
    this.#onProblem = onProblem;
  }

  flowFor(projectId: string, name: string, repositoryId: string | null = null): FlowLookup {
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(name)) return { ok: false, problem: `${name} is not a flow name` };
    const projectDir = this.projectDir(projectId, repositoryId);
    const own = projectDir === null ? null : join(projectDir, `${name}.yaml`);
    const path = own !== null && existsSync(own) ? own : join(this.#defaultDir, `${name}.yaml`);
    const cached = this.readFlow(path, name);
    if (!cached.good) return { ok: false, problem: `flow ${name} is unavailable: ${cached.problem ?? "it was never read"}` };
    const { flow, digest } = cached.good;
    return {
      ok: true,
      flow,
      digest,
      brief: (node) => {
        const def = nodeOf(flow, node);
        if (def?.kind !== "task") return null;
        for (const dir of [...(projectDir === null ? [] : [projectDir]), this.#defaultDir]) {
          const brief = this.readBrief(join(dir, def.brief));
          if (brief) return brief;
        }
        return null;
      },
    };
  }

  /**
   * `.agent-control-plane/flows` in the checkout of the item's repository, which may be another project's whose work this
   * project does, else in the project's registered primary one; null for a project without one.
   */
  private projectDir(projectId: string, repositoryId: string | null): string | null {
    const own = repositoryId === null ? undefined : this.#db.get<{ checkout_path: string }>(
      "SELECT checkout_path FROM repositories WHERE repository_id = ? AND retired_at IS NULL AND registration = 'REGISTERED'",
      [repositoryId],
    );
    const row = own ?? this.#db.get<{ checkout_path: string }>(
      `SELECT checkout_path FROM repositories
        WHERE project_id = ? AND repository_role = 'primary' AND retired_at IS NULL AND registration = 'REGISTERED'
        ORDER BY created_at, repository_id LIMIT 1`,
      [projectId],
    );
    return row ? join(row.checkout_path, ".agent-control-plane", "flows") : null;
  }

  private readFlow(path: string, name: string): CachedFlow {
    const before = this.#flows.get(path);
    const stat = statOf(path) ?? { mtimeMs: -1, size: -1 };
    if (before && before.mtimeMs === stat.mtimeMs && before.size === stat.size) return before;
    let problem: string | null;
    let good: CachedFlow["good"] = null;
    // The stat is older than both reads, so a change between them is read again on the next lookup.
    const text = stat.size < 0 ? null : readText(path);
    if (text === null) {
      problem = `${path} cannot be read`;
    } else {
      const parsed = loadFlow(path);
      const problems = parsed.ok ? flowProblems(parsed.flow, name) : parsed.problems;
      if (parsed.ok && problems.length === 0) good = { flow: parsed.flow, digest: sha256(text) };
      problem = good ? null : `${path}: ${problems.join("; ")}`;
    }
    const next: CachedFlow = { ...stat, good: good ?? before?.good ?? null, problem };
    this.#flows.set(path, next);
    // Once per change of the file, and also with no last good one to keep, as after a restart.
    if (problem !== null) {
      this.#onProblem(next.good ? `${problem} (the last good ${name} stays in use)` : `${problem} (flow ${name} is unavailable until it parses)`);
    }
    return next;
  }

  private readBrief(path: string): Brief | null {
    const stat = statOf(path);
    if (!stat) return null;
    const before = this.#briefs.get(path);
    if (before && before.mtimeMs === stat.mtimeMs && before.size === stat.size) return before.brief;
    const text = readText(path);
    if (text === null) return null;
    const brief = { path, text, digest: sha256(text) };
    this.#briefs.set(path, { ...stat, brief });
    return brief;
  }
}
