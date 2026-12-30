import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import type BetterSqlite3 from "better-sqlite3";

import { transcriptFolderOf } from "../buzz/session-transcript.ts";
import { WHO, echo, mask, parseRowId, readRow, recall, termsOf, transcriptOfRow, transcriptsOf, type RecallSources, type Who } from "../cto/recall.ts";

/**
 * `agentctl cto recall`: search a CTO's own record (src/cto/recall.ts). No daemon and no token: ACP's database is opened read
 * only, and only to find the project's conversations; without it the present conversation and folder are searched.
 */

export const RECALL_USAGE = `agentctl cto recall <words> [--who <who>[,<who>]] [--before <time>] [--project <id>]
agentctl cto recall --read <conversation>:<row> [--from <character>] [--project <id>]
  search the transcripts of the present CTO conversation, its predecessors and all their subagents. Every word
  must occur, in any case and width; quoted words stay together. Newest first, at most 12,000 characters.
  When no row has every word, the rows with the most of them come first, then the newest: such a row holds
  every quoted phrase and at least half of the other words, two at the least (so two words are both needed).
  --who: ${WHO.join(", ")}. The project is --project, else ACP_PROJECT_ID, else the present folder's.
`;

export interface RecallPorts {
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  databasePath: string;
  write: (text: string) => void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VALUE_FLAGS = new Set(["--who", "--before", "--project", "--read", "--from"]);

interface Facts {
  projectId: string | null;
  conversations: string[];
  transcripts: string[];
  workdirs: string[];
  /** Conversations ACP records for another project only: never searched, though they share the project's folder. */
  foreign: Set<string>;
}

/** The project's conversations as ACP recorded them: bound, entitled, moved from and to, handed over. Read only. */
const readFacts = async (databasePath: string, projectId: string | null, cwd: string): Promise<Facts> => {
  const facts: Facts = { projectId, conversations: [], transcripts: [], workdirs: [], foreign: new Set() };
  let db: BetterSqlite3.Database;
  try {
    const { default: Database } = await import("better-sqlite3");
    db = new Database(databasePath, { readonly: true, fileMustExist: true });
  } catch {
    return facts;
  }
  // A table this database does not have yet (cto_handovers before v63) answers nothing.
  const all = <T>(sql: string, ...params: unknown[]): T[] => { try { return db.prepare(sql).all(...params) as T[]; } catch { return []; } };
  try {
    db.pragma("busy_timeout = 2000");
    if (facts.projectId === null) {
      const places = all<{ project: string; path: string }>(
        `SELECT a.project_id AS project, s.workdir AS path FROM assignments a JOIN conversational_actors c ON c.actor_id = a.actor_id
           JOIN sessions s ON s.session_id = c.current_session_id WHERE a.role = 'PRIMARY_CTO' AND s.workdir IS NOT NULL
         UNION ALL SELECT project_id, checkout_path FROM repositories WHERE checkout_path IS NOT NULL`);
      const here = places.filter((place) => cwd === place.path || cwd.startsWith(`${place.path}/`)).sort((a, b) => b.path.length - a.path.length)[0];
      facts.projectId = here?.project ?? null;
    }
    const id = facts.projectId;
    if (id === null) return facts;
    // Every table that gives a conversation to a project, read whole: the others' conversations are left out by name.
    const own = (project: string, ...conversations: Array<string | null>): boolean => {
      for (const one of conversations) {
        if (!one) continue;
        if (project === id) facts.conversations.push(one);
        else facts.foreign.add(one);
      }
      return project === id;
    };
    for (const row of all<{ project: string; locator: string | null; workdir: string | null }>(
      `SELECT a.project_id AS project, tb.target_locator AS locator, s.workdir AS workdir FROM assignments a JOIN conversational_actors c ON c.actor_id = a.actor_id
         LEFT JOIN sessions s ON s.session_id = c.current_session_id LEFT JOIN actor_target_bindings tb ON tb.target_actor_id = a.actor_id
        WHERE a.role = 'PRIMARY_CTO' ORDER BY a.binding_generation DESC`)) {
      if (own(row.project, row.locator) && row.workdir) facts.workdirs.push(row.workdir);
    }
    for (const row of all<{ project: string; id: string }>("SELECT project_id AS project, session_uuid AS id FROM canonical_session_entitlements")) own(row.project, row.id);
    for (const row of all<{ project: string; from: string; to: string }>(
      `SELECT project_id AS project, from_session_uuid AS "from", to_session_uuid AS "to" FROM canonical_entitlement_transfers`)) own(row.project, row.from, row.to);
    for (const row of all<{ project: string; conversation: string; next: string; transcript: string }>(
      "SELECT project_id AS project, conversation, next_conversation AS next, transcript FROM cto_handovers")) {
      if (own(row.project, row.conversation, row.next)) facts.transcripts.push(row.transcript);
      else facts.foreign.add(basename(row.transcript, ".jsonl"));
    }
    for (const row of all<{ project: string; allocation: string }>("SELECT project_id AS project, allocation_json AS allocation FROM resident_project_provisioning")) {
      try {
        const allocation = JSON.parse(row.allocation) as { sessionUuid?: unknown };
        if (typeof allocation.sessionUuid === "string") own(row.project, allocation.sessionUuid);
      } catch { /* an allocation that does not parse names no conversation */ }
    }
  } finally {
    db.close();
  }
  facts.conversations = facts.conversations.filter((one) => UUID.test(one));
  // A conversation recorded for this project too is the project's.
  for (const one of facts.conversations) facts.foreign.delete(one);
  return facts;
};

const shellWord = (word: string): string => (/^[A-Za-z0-9._/:=@,+-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);

export const runRecallCommand = async (args: readonly string[], ports: RecallPorts): Promise<number> => {
  // Everything printed is masked on its way out, the words given echoed back in a refusal included.
  const write = (text: string): void => ports.write(mask(text));
  const words: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") { words.push(...args.slice(i + 1)); break; }
    if (arg === "--help" || (arg === "help" && args.length === 1)) { write(RECALL_USAGE); return 0; }
    if (!arg.startsWith("--")) { words.push(arg); continue; }
    const value = args[i + 1];
    if (!VALUE_FLAGS.has(arg) || value === undefined || !value.trim()) { write(`agentctl cto recall: ${VALUE_FLAGS.has(arg) ? `${arg} needs a value` : `unknown option ${arg}`}\n${RECALL_USAGE}`); return 2; }
    flags.set(arg, value);
    i++;
  }
  const fail = (message: string): number => { write(`agentctl cto recall: ${message}\n`); return 2; };
  const read = flags.get("--read") ?? null;
  const terms = termsOf(words);
  if (read === null && terms.length === 0) return fail(`give the words to search for\n${RECALL_USAGE}`);
  if (read !== null && words.length > 0) return fail("--read takes no words");
  let who: Set<Who> | null = null;
  if (flags.has("--who")) {
    const named = flags.get("--who")!.split(",").map((one) => one.trim()).filter(Boolean);
    const unknown = named.filter((one) => !(WHO as readonly string[]).includes(one));
    if (unknown.length > 0 || named.length === 0) return fail(`--who takes ${WHO.join(", ")}; not ${echo(unknown.join(", ") || "nothing", 200)}`);
    who = new Set(named as Who[]);
  }
  // --before <time>, or <time>@<row id> as a next page names it: the rows of that same time below that row come too.
  const beforeText = flags.get("--before");
  let before: { ms: number; id: string | null } | null = null;
  if (beforeText !== undefined) {
    const at = beforeText.indexOf("@");
    const ms = Date.parse(at < 0 ? beforeText : beforeText.slice(0, at));
    const id = at < 0 ? null : beforeText.slice(at + 1);
    if (!Number.isFinite(ms) || (id !== null && parseRowId(id) === null)) return fail(`--before needs a time, as 2026-12-30T05:00:00Z, or a time and a row as a next page gives it; not ${echo(beforeText, 200)}`);
    before = { ms, id };
  }
  const fromText = flags.get("--from");
  const from = fromText === undefined ? 0 : Number(fromText);
  if (!Number.isInteger(from) || from < 0) return fail("--from needs a character number");

  const env = ports.env;
  const claudeDir = env["CLAUDE_CONFIG_DIR"] || join(env["HOME"] || homedir(), ".claude");
  const explicit = flags.get("--project") ?? null;
  const facts = await readFacts(ports.databasePath, explicit ?? (env["ACP_PROJECT_ID"] || null), ports.cwd);
  // The conversation this runs in, when it is the project's: its own session names the project (a CTO's launcher sets
  // ACP_PROJECT_ID), or ACP records it as the project's, or no project is known. A project found from the folder alone
  // does not take in an unrelated session working there.
  const session = env["CLAUDE_CODE_SESSION_ID"] && UUID.test(env["CLAUDE_CODE_SESSION_ID"]) ? env["CLAUDE_CODE_SESSION_ID"] : null;
  const named = Boolean(env["ACP_PROJECT_ID"]) && (explicit ?? env["ACP_PROJECT_ID"]) === env["ACP_PROJECT_ID"];
  const present = session && (facts.projectId === null || named || facts.conversations.includes(session)) ? session : null;
  const sources: RecallSources = {
    claudeDir,
    conversations: [...(present ? [present] : []), ...facts.conversations],
    transcripts: facts.transcripts,
    folders: facts.workdirs.map((workdir) => transcriptFolderOf(claudeDir, workdir)),
    foreign: facts.foreign,
  };
  let transcripts = transcriptsOf(sources);
  // The project's transcript folder holds the conversations from before any record of them: the folder of the present or
  // bound conversation and of the handed-over ones, not of every conversation found (one may have run in the home folder).
  const anchors = new Set([present, facts.conversations[0]].filter((id): id is string => Boolean(id)));
  const folders = new Set([...facts.transcripts.map((path) => dirname(path)),
    ...transcripts.filter((t) => anchors.has(t.conversation)).map((t) => (t.sub ? dirname(dirname(dirname(t.path))) : dirname(t.path)))]);
  if (folders.size > 0) transcripts = transcriptsOf({ ...sources, folders: [...sources.folders, ...folders] });
  let label = facts.projectId ?? "";
  if (transcripts.length === 0 && explicit === null) {
    const folder = transcriptFolderOf(claudeDir, ports.cwd);
    transcripts = transcriptsOf({ ...sources, folders: [folder] });
    label = `the transcripts of ${ports.cwd}`;
  }
  const projectId = facts.projectId ?? "";

  if (read !== null) {
    const row = parseRowId(read);
    if (row === null) return fail(`--read takes <conversation>:<row> as an answer names it, as 3f2a1b9c:1832 or 3f2a1b9c/a0b3cafd:44; not ${echo(read, 200)}`);
    const file = transcriptOfRow(row, transcripts, claudeDir);
    if (typeof file === "string") { write(`agentctl cto recall: ${file}\n`); return 1; }
    write(readRow(file.path, file.id, row, { from, projectId, sub: row.agent !== null }));
    return 0;
  }
  if (transcripts.length === 0) {
    write(`agentctl cto recall: no transcript of ${echo(explicit ?? facts.projectId ?? ports.cwd, 200)} was found under ${join(claudeDir, "projects")}\n`);
    return 1;
  }
  const mains = transcripts.filter((t) => !t.sub).length;
  // The options first, then the words; after `--` when one of them could be taken for an option.
  const again = (next: string): string => ["agentctl cto recall",
    ...(flags.has("--who") ? ["--who", shellWord(flags.get("--who")!)] : []), ...(explicit ? ["--project", shellWord(explicit)] : []), "--before", shellWord(next),
    ...(words.some((word) => word.startsWith("-")) ? ["--"] : []), ...words.map(shellWord)].join(" ");
  const answer = recall(transcripts, { terms, who, before, projectId }, {
    label: `${label ? `${label}: ` : ""}${mains} conversation${mains === 1 ? "" : "s"}${present ? ` (present ${present.slice(0, 8)})` : ""} and ${transcripts.length - mains} subagents`,
    again,
  });
  write(answer.text);
  return 0;
};
