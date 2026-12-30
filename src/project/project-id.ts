import { newProjectId } from "../core/ids.ts";

/** The two calls this needs of a database, so the daemon's `Db` and a plain connection both serve. */
export interface Rows {
  get<T>(sql: string, params?: unknown[]): T | undefined;
  run(sql: string, params?: unknown[]): unknown;
}

/**
 * Registers a project that has no repository yet, as the project flow does before its repository exists. Its id is its
 * name when that is a usable id nobody has, so the CTO's Buzz identity and room read `cto-<name>` and `<name>`; otherwise
 * a fresh `prj_` id.
 */
export const registerProjectWithoutRepository = (db: Rows, name: string, at: string): string => {
  const slug = name.toLowerCase().replace(/[^a-z0-9._-]+/gu, "-").replace(/^[._-]+|[._-]+$/gu, "").slice(0, 80);
  const projectId = /^[a-z0-9][a-z0-9._-]{0,79}$/u.test(slug) && !db.get("SELECT 1 FROM projects WHERE project_id = ?", [slug]) ? slug : newProjectId();
  db.run("INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)", [projectId, name, at]);
  return projectId;
};
