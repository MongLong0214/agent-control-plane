import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

/**
 * This machine's ACP settings: `<state dir>/settings.json`, optional. Read again whenever the file changes; a file that does
 * not read keeps the last good settings and is reported once per distinct problem. Keys this module does not know are left
 * for whoever reads them.
 *
 *   { "quietMinutes": 60, "capMinutes": 180, "hermes": "/path/to/hermes", "webhook": { "port": 4751, "url": "https://…/github" } }
 */

export interface EngineSettingsValue {
  /** How long a step goes without news before its holder is asked. */
  quietMinutes: number;
  /** How long a holder in the middle of a turn is left alone; only the starting value (`stall.ts` learns it per node). */
  capMinutes: number;
  /** The `hermes` program owner notices go through. */
  hermes: string;
  /** The GitHub webhook receiver; null runs none. */
  webhook: { port: number; url: string | null } | null;
}

const minutes = z.number().positive().finite();
const schema = z.object({
  quietMinutes: minutes.optional(),
  capMinutes: minutes.optional(),
  hermes: z.string().min(1).optional(),
  webhook: z.object({ port: z.number().int().min(1).max(65_535), url: z.string().url().optional() }).optional(),
}).passthrough();

export const defaultEngineSettings = (home = homedir()): EngineSettingsValue => ({
  quietMinutes: 60,
  capMinutes: 180,
  hermes: join(home, ".local", "bin", "hermes"),
  webhook: null,
});

export class EngineSettings {
  readonly path: string;
  readonly #defaults: EngineSettingsValue;
  readonly #onProblem: (problem: string) => void;
  #value: EngineSettingsValue;
  /** What the file was when it was last read: a change in either is a new file. */
  #stamp: string | null = null;
  #reported: string | null = null;

  constructor({ stateDir, home, onProblem = (problem) => process.stderr.write(`work: ${problem}\n`) }: {
    stateDir: string;
    home?: string;
    onProblem?: (problem: string) => void;
  }) {
    this.path = join(stateDir, "settings.json");
    this.#defaults = defaultEngineSettings(home);
    this.#value = this.#defaults;
    this.#onProblem = onProblem;
  }

  /** The settings now; the file is read again only when its size or time changed. */
  current(): EngineSettingsValue {
    let stamp: string;
    try {
      const stat = statSync(this.path);
      stamp = `${stat.size}:${stat.mtimeMs}`;
    } catch {
      // No file: the defaults.
      if (this.#stamp !== "absent") {
        this.#stamp = "absent";
        this.#value = this.#defaults;
        this.#reported = null;
      }
      return this.#value;
    }
    if (stamp === this.#stamp) return this.#value;
    this.#stamp = stamp;
    let problem: string;
    try {
      const parsed = schema.safeParse(JSON.parse(readFileSync(this.path, "utf8")));
      if (parsed.success) {
        const read = parsed.data;
        this.#value = {
          quietMinutes: read.quietMinutes ?? this.#defaults.quietMinutes,
          capMinutes: read.capMinutes ?? this.#defaults.capMinutes,
          hermes: read.hermes ?? this.#defaults.hermes,
          webhook: read.webhook === undefined ? null : { port: read.webhook.port, url: read.webhook.url ?? null },
        };
        this.#reported = null;
        return this.#value;
      }
      const issue = parsed.error.issues[0]!;
      problem = `${issue.path.join(".") || "settings"}: ${issue.message}`;
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    if (this.#reported !== problem) {
      this.#reported = problem;
      try {
        this.#onProblem(`${this.path} does not read (${problem}); the last good settings stay in use`);
      } catch {
        /* a report that cannot be written changes nothing */
      }
    }
    return this.#value;
  }
}
