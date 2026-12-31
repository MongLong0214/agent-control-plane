import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { redactCredentialShapes } from "../core/credential-shapes.ts";
import { writersOf } from "./handover-transcript.ts";

/**
 * `agentctl cto recall` (docs/prd/FLOW_ENGINE_PRD.md §9.2): searches the record itself — the transcripts of the present
 * conversation, its predecessors and all their subagents — so what no handover file mentions is still found. Read-only,
 * no index and no model: each transcript is streamed in chunks, the newest file first, and only a line that holds a search
 * word is cut out and parsed. The search stops once the answer is full and no older file can hold a newer hit. A row is
 * `<conversation>:<line>` (a subagent's `<conversation>/<agent>:<line>`): a line counted from the top names the same row
 * however much the file grows.
 */

export type Who = "owner" | "unsure" | "ceo" | "acp" | "peer" | "task" | "cto" | "tool" | "subagent" | "system";
export const WHO: readonly Who[] = ["owner", "unsure", "ceo", "acp", "peer", "task", "cto", "tool", "subagent", "system"];

export interface RecallTranscript {
  path: string;
  /**
   * What a row id starts with: `<conversation>` or `<conversation>/<agent>`, each cut to its first eight characters
   * unless another conversation (or another subagent of the same one) shares them.
   */
  id: string;
  conversation: string;
  agent: string | null;
  sub: boolean;
  mtimeMs: number;
  size: number;
}

/** The answer goes into a model's context. */
export const ANSWER_MAX = 12_000;
const SNIPPET = 300;
/** Masking runs on this much text either side of a hit before the snippet is cut, so a secret is never cut in half first. */
const MARGIN = 600;
/** A message delivered twice (queued, then shown) lands within this of its first copy (as in handover-transcript.ts). */
const SAME_MESSAGE_MS = 10 * 60_000;
const FOOTER_RESERVE = 900;
/** Hits kept with their text, newest first; older ones are only counted. Far more than an answer can show. */
const KEEP = 1000;
const CHUNK_BYTES = 4 << 20;

// ---- matching: any case, any width, words not split by grammar ------------------------------------------------------

const WIDTH_FORMS = /[\u3000\uff00-\uffef]/g;
const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** One character of a term, also in full width, and a Hangul syllable also decomposed; the pattern's i flag ignores case. */
const charPattern = (c: string): string => {
  const code = c.codePointAt(0)!;
  if (code > 0x20 && code < 0x7f) return `[${/[A-Za-z0-9]/.test(c) ? c : `\\${c}`}${String.fromCodePoint(code + 0xfee0)}]`;
  if (code >= 0xac00 && code <= 0xd7a3) return `(?:${c}|${c.normalize("NFD")})`;
  return escaped(c);
};
/** A term as a pattern: searching a long line with it is much faster than lower-casing or folding the line. */
const patternOf = (term: string, flags = "i"): RegExp => new RegExp(Array.from(term, charPattern).join(""), flags);

/** The search terms: each argument a word, or a phrase when it holds spaces; double quotes inside one keep a phrase whole. */
export const termsOf = (args: readonly string[]): string[] => {
  const raw: string[] = [];
  for (const arg of args) {
    if (!arg.includes('"')) { raw.push(arg); continue; }
    for (const quoted of arg.matchAll(/"([^"]*)"?/g)) raw.push(quoted[1]!);
    raw.push(...arg.replace(/"[^"]*"?/g, " ").split(/\s+/));
  }
  const terms = raw.map((term) => collapse(term.replace(WIDTH_FORMS, (c) => c.normalize("NFKC")).normalize("NFC"))).filter(Boolean);
  return terms.filter((term, i) => terms.findIndex((other) => other.toLowerCase() === term.toLowerCase()) === i);
};

/** The words of the terms that stand in a transcript line as written (JSON escapes only quotes, backslashes and controls), longest first. */
const lineTokens = (terms: readonly string[]): string[] =>
  [...new Set(terms.flatMap((term) => term.split(" ")).filter((token) => token && !/["\\\u0000-\u001f]/.test(token)))].sort((a, b) => b.length - a.length);
/** A word as a raw line can hold it: as written, or with its non-ASCII letters escaped (`\uBC30`), as some writers do. */
const linePatternOf = (token: string, flags = "i"): RegExp => {
  const plain = patternOf(token).source;
  if (!/[^\u0000-\u007f]/.test(token)) return new RegExp(plain, flags);
  const escapedForm = Array.from(token, (c) => (c.charCodeAt(0) < 0x80 ? escaped(c)
    : c.split("").map((unit) => `\\\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""))).join("");
  return new RegExp(`${plain}|${escapedForm}`, flags);
};
/** Whether a word can stand for a tool's name, which a result row is labelled with but its raw line does not hold. */
const nameLike = (token: string): boolean => /^[A-Za-z][\w-]*$/.test(token);

// ---- masking --------------------------------------------------------------------------------------------------------

/**
 * A value right after a password word, as the owner types one: "비밀번호는 4821", "암호 테스트값", "password: hunter2",
 * `"password": "two words"`. A quoted value is masked to its closing quote, another one to the next space or bracket.
 */
const PASSWORD = /(암호|비밀번호|비번|패스워드|password|passcode|passwd)((?:는|은|가|이|란|를|을|도)?(?:\s+is\s+|\s*[:=]\s*|\s+|\s*["'“”‘’]\s*[:=]\s*))(?:(["'“”‘’])[^"'“”‘’\n]{1,80}(?=["'“”‘’])|[^\s"'“”‘’`,;()[\]{}<>]{1,40})/giu;
/** Every credential shape ACP knows and every password value, replaced: run on all text recall prints. */
export const mask = (text: string): string =>
  redactCredentialShapes(text).replace(PASSWORD, (_all, word: string, gap: string, quote: string | undefined) => `${word}${gap}${quote ?? ""}[masked]`);

// ---- reading a transcript -------------------------------------------------------------------------------------------

interface Chunk { text: string; firstLine: number }

const newlinesIn = (bytes: Buffer): number => {
  let count = 0;
  for (let at = bytes.indexOf(10); at >= 0; at = bytes.indexOf(10, at + 1)) count += 1;
  return count;
};
const lineEnd = (text: string, from: number): number => { const at = text.indexOf("\n", from); return at < 0 ? text.length : at; };

/** A file in chunks of whole lines with the number of each chunk's first line: a transcript reaches hundreds of megabytes. */
function* chunksOf(path: string): Generator<Chunk> {
  const fd = openSync(path, "r");
  let buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let filled = 0;
  let firstLine = 1;
  try {
    for (;;) {
      if (filled === buffer.length) {
        const bigger = Buffer.allocUnsafe(buffer.length * 2);
        buffer.copy(bigger, 0, 0, filled);
        buffer = bigger;
      }
      const read = readSync(fd, buffer, filled, buffer.length - filled, null);
      filled += read;
      if (read === 0) {
        // A last line still being written is yielded as it stands: it keeps its number when it is finished.
        if (filled > 0) yield { text: buffer.toString("utf8", 0, filled), firstLine };
        return;
      }
      const last = buffer.lastIndexOf(10, filled - 1);
      if (last < 0) continue;
      yield { text: buffer.toString("utf8", 0, last), firstLine };
      firstLine += newlinesIn(buffer.subarray(0, last)) + 1;
      buffer.copy(buffer, 0, last + 1, filled);
      filled -= last + 1;
    }
  } finally {
    closeSync(fd);
  }
}

/** Entry types that can hold a row; a line that names another type first is skipped unread. */
const ROW_TYPES = new Set(["user", "assistant", "attachment", "queue-operation"]);
const leadingType = (line: string): string | null => (line.startsWith('{"type":"') ? line.slice(9, line.indexOf('"', 9)) : null);

interface Entry {
  type?: unknown; timestamp?: unknown; isMeta?: unknown; isCompactSummary?: unknown; isSidechain?: unknown; operation?: unknown; content?: unknown;
  origin?: { kind?: unknown }; message?: { content?: unknown }; attachment?: { type?: unknown; prompt?: unknown; origin?: { kind?: unknown } };
}
interface Block { who: Who; text: string; at: string; message: string | null }
interface ToolUse { name: string; recall: boolean }
interface Context {
  sub: boolean;
  projectId: string;
  /** The call a result answers, looked up only for a result that is shown: a call comes shortly before its result. */
  toolOf: (id: string) => ToolUse | null;
}

const textOf = (content: unknown): string => (typeof content === "string" ? content
  : Array.isArray(content) ? content.map((block: { type?: unknown; text?: unknown }) => (block?.type === "text" && typeof block.text === "string" ? block.text : "")).join("\n") : "");
const inputText = (input: unknown): string => (input !== null && typeof input === "object"
  ? Object.entries(input).map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`).join(" · ")
  : String(input ?? ""));
const attr = (attrs: string, name: string): string => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? "";

const parse = (line: string): Entry | null => {
  try {
    const entry = JSON.parse(line) as unknown;
    return entry !== null && typeof entry === "object" ? entry as Entry : null;
  } catch { return null; }
};

/**
 * A call of `agentctl cto recall` itself: it and its result are left out, or an answer quoted back would be found by every
 * later search. A command that only names it (a search of the docs for "cto recall") is kept.
 */
const RECALL_CALL = /(?:^|[\s;&|(/])agentctl(?:\.[cm]?[jt]s)?\s+cto\s+recall(?:\s|$)/;
const isRecall = (input: unknown): boolean => {
  const command = (input as { command?: unknown } | null)?.command;
  return typeof command === "string" && RECALL_CALL.test(command);
};

/** Finds a call by its id in the chunk read now and the one before it, the newest first. */
const toolFinder = (): { chunk: (text: string) => void; toolOf: (id: string) => ToolUse | null } => {
  let texts: string[] = [];
  const found = new Map<string, ToolUse | null>();
  return {
    chunk: (text) => { texts = [text, texts[0] ?? ""]; },
    toolOf: (id) => {
      if (found.has(id)) return found.get(id)!;
      let use: ToolUse | null = null;
      // Other entries (API request records) quote the call too: the assistant entry is the one read.
      search: for (const text of texts) {
        for (let at = text.lastIndexOf(`"id":"${id}"`); at >= 0;) {
          const start = text.lastIndexOf("\n", at) + 1;
          const line = text.slice(start, lineEnd(text, at));
          const content = leadingType(line) === null || leadingType(line) === "assistant" ? parse(line)?.message?.content : undefined;
          const block = Array.isArray(content) ? (content as Array<{ id?: unknown; name?: unknown; input?: unknown }>).find((one) => one?.id === id) : undefined;
          if (block && typeof block.name === "string") { use = { name: block.name, recall: isRecall(block.input) }; break search; }
          at = start > 0 ? text.lastIndexOf(`"id":"${id}"`, start - 1) : -1;
        }
      }
      found.set(id, use);
      return use;
    },
  };
};

/**
 * Who said a message that arrived as user text, judged as every reader judges it (`writersOf`): what the record is, then its
 * origin, its exact forms only without one; what cannot be told is never the owner's. A row for each part.
 */
const typed = (text: string, at: string, kind: unknown, meta: boolean, context: Context): Block[] => {
  if (!text.trim()) return [];
  return writersOf(text, kind, { meta }).flatMap(({ writer, text: part }): Block[] => {
    const said = part.trim();
    if (!said) return [];
    // Several Buzz messages delivered together are a row each, with its own sender; text between them is kept as system text.
    if (writer === "machine" && /^<channel\s/.test(said)) {
      const rows: Block[] = [];
      let rest = "";
      let from = 0;
      for (const tag of said.matchAll(/<channel\s([^>]*)>\n?([\s\S]*?)\n?<\/channel>/g)) {
        rest += said.slice(from, tag.index);
        from = tag.index + tag[0].length;
        const principal = attr(tag[1]!, "principal");
        const message = attr(tag[1]!, "event_id") || attr(tag[1]!, "message_id");
        rows.push({
          who: principal === "owner" ? "owner" : principal === "ceo" ? "ceo" : "acp", text: `[${attr(tag[1]!, "message_id") || "channel"}] ${tag[2]!}`, at,
          message: message ? `channel ${message}` : null,
        });
      }
      rest += said.slice(from);
      if (rest.trim()) rows.push({ who: "system", text: rest.trim(), at, message: null });
      return rows;
    }
    if (writer === "peer") {
      const body = said.replace(/Another Claude session sent a message:\s*/g, "")
        .replace(/<cross-session-message\s([^>]*)>\n?/g, (_tag, attrs: string) => `[from ${attr(attrs, "from-name") || attr(attrs, "from")}] `).replace(/\n?<\/cross-session-message>/g, "");
      return [{ who: "peer", text: body, at, message: null }];
    }
    if (writer === "machine" && said.startsWith("<task-notification>")) return [{ who: "task", text: said.replace(/<\/?[a-z][a-z-]*>/g, " "), at, message: null }];
    // In a subagent's transcript a typed message is its parent's prompt or a message the parent sent it.
    if (context.sub) return [{ who: meta ? "system" : "cto", text: said, at, message: null }];
    // `unsure`: typed by the owner, or handed in by something else; nothing on disk tells which.
    return [{ who: writer === "owner" ? "owner" : writer === "unknown" ? "unsure" : "system", text: said, at, message: null }];
  });
};

/** The rows of one entry: its texts, tool calls and tool results, each with who said it. Thinking is not a row. */
const blocksOf = (entry: Entry, context: Context): Block[] => {
  const at = typeof entry.timestamp === "string" ? entry.timestamp : "";
  const content = entry.message?.content;
  if (entry.type === "assistant") {
    const who: Who = context.sub || entry.isSidechain === true ? "subagent" : "cto";
    if (typeof content === "string") return content.trim() ? [{ who, text: content, at, message: null }] : [];
    if (!Array.isArray(content)) return [];
    return (content as Array<{ type?: unknown; text?: unknown; id?: unknown; name?: unknown; input?: unknown }>).flatMap((block): Block[] => {
      if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) return [{ who, text: block.text, at, message: null }];
      if (block?.type === "tool_use" && typeof block.name === "string" && !isRecall(block.input)) {
        return [{ who: "tool", text: `${block.name}: ${inputText(block.input)}`, at, message: null }];
      }
      return [];
    });
  }
  if (entry.type === "user") {
    if (Array.isArray(content) && (content as Array<{ type?: unknown }>).some((block) => block?.type === "tool_result")) {
      const results = (content as Array<{ type?: unknown; tool_use_id?: unknown; content?: unknown }>).flatMap((block): Block[] => {
        if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") return [];
        const result = textOf(block.content);
        const use = result.trim() ? context.toolOf(block.tool_use_id) : null;
        return result.trim() && !use?.recall ? [{ who: "tool", text: `${use?.name ?? "tool"} result: ${result}`, at, message: null }] : [];
      });
      // Text beside the results is kept, said by whoever its tags name (handover-transcript.ts never counts it the owner's).
      return [...results, ...typed(textOf(content), at, entry.origin?.kind, entry.isMeta === true, context)];
    }
    const text = textOf(content);
    if (entry.isCompactSummary === true) return text.trim() ? [{ who: "system", text, at, message: null }] : [];
    return typed(text, at, entry.origin?.kind, entry.isMeta === true, context);
  }
  if (entry.type === "attachment" && entry.attachment?.type === "queued_command") return typed(textOf(entry.attachment.prompt), at, entry.attachment.origin?.kind, false, context);
  // A channel message is recorded when it is queued; a queued owner or peer message comes again as a queued command.
  if (entry.type === "queue-operation" && entry.operation === "enqueue" && typeof entry.content === "string" && entry.content.includes("<channel ")) {
    return typed(entry.content, at, undefined, false, context);
  }
  return [];
};

const rowsOfLine = (line: string, context: Context): Block[] => {
  const type = leadingType(line);
  if (line.length === 0 || (type !== null && !ROW_TYPES.has(type))) return [];
  const entry = parse(line);
  return entry ? blocksOf(entry, context) : [];
};

// ---- the transcripts of a project -----------------------------------------------------------------------------------

export interface RecallSources {
  claudeDir: string;
  /** Conversation ids from ACP's records: the present one, the bound one, its predecessors. */
  conversations: readonly string[];
  /** Transcript paths recorded as such (`cto_handovers.transcript`). */
  transcripts: readonly string[];
  /** Transcript folders whose every conversation counts: the project's, for conversations before any record. */
  folders: readonly string[];
  /** Conversations ACP gives to another project: left out, with their subagents, wherever they are found. */
  foreign?: ReadonlySet<string>;
}

const namesIn = (folder: string): string[] => { try { return readdirSync(folder); } catch { return []; } };
const statOf = (path: string): { mtimeMs: number; size: number } | null => {
  try { const stat = statSync(path); return stat.isFile() ? { mtimeMs: stat.mtimeMs, size: stat.size } : null; } catch { return null; }
};

const isDir = (path: string): boolean => { try { return statSync(path).isDirectory(); } catch { return false; } };
const UUID_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A conversation's transcript, or the folder of its subagents' transcripts, is in this folder. */
const holds = (folder: string, conversation: string): boolean =>
  statOf(join(folder, `${conversation}.jsonl`)) !== null || isDir(join(folder, conversation, "subagents"));
/** Its first eight characters, unless another of `all` shares them: then all of it. */
const shortOf = (one: string, all: readonly string[]): string =>
  (all.some((other) => other !== one && other.slice(0, 8) === one.slice(0, 8)) ? one : one.slice(0, 8));

/**
 * Every conversation's transcript and every one of its subagents'. A conversation whose own transcript is gone is still
 * found by its subagents' folder, and they are searched.
 */
export const transcriptsOf = (sources: RecallSources): RecallTranscript[] => {
  const roots = new Map<string, string>();
  const add = (folder: string, conversation: string): void => { if (!roots.has(conversation)) roots.set(conversation, folder); };
  for (const path of sources.transcripts) if (holds(dirname(path), basename(path, ".jsonl"))) add(dirname(path), basename(path, ".jsonl"));
  const folders = [...new Set(sources.folders)];
  for (const folder of folders) {
    for (const name of namesIn(folder)) {
      if (name.endsWith(".jsonl")) add(folder, name.slice(0, -6));
      else if (UUID_NAME.test(name) && isDir(join(folder, name, "subagents"))) add(folder, name);
    }
  }
  const missing = [...new Set(sources.conversations)].filter((id) => id && !roots.has(id));
  if (missing.length > 0) {
    // A conversation's folder follows its working directory, which may have changed: look in every folder there is.
    const all = namesIn(join(sources.claudeDir, "projects")).map((name) => join(sources.claudeDir, "projects", name));
    for (const id of missing) {
      const folder = [...folders, ...all].find((one) => holds(one, id));
      if (folder) add(folder, id);
    }
  }
  const conversations = [...roots.keys()];
  const out: RecallTranscript[] = [];
  for (const [conversation, folder] of roots) {
    if (sources.foreign?.has(conversation)) continue;
    const short = shortOf(conversation, conversations);
    const path = join(folder, `${conversation}.jsonl`);
    const main = statOf(path);
    if (main) out.push({ path, id: short, conversation, agent: null, sub: false, ...main });
    const subagents = join(folder, conversation, "subagents");
    const agents = namesIn(subagents).filter((name) => name.startsWith("agent-") && name.endsWith(".jsonl")).map((name) => name.slice(6, -6));
    for (const agent of agents) {
      const stat = statOf(join(subagents, `agent-${agent}.jsonl`));
      if (stat) out.push({ path: join(subagents, `agent-${agent}.jsonl`), id: `${short}/${shortOf(agent, agents)}`, conversation, agent, sub: true, ...stat });
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
};

/**
 * The newest row's time, read back from the file's end: a file's own time can be older than its rows (a copy, a restore,
 * another clock), so which files can hold newer rows is decided by the rows. The file's time when no row's is found.
 */
const TIMESTAMP = /"timestamp":"(\d{4}-\d\d-\d\dT[^"]{1,40})"/g;
const newestRowMs = (file: RecallTranscript): number => {
  let fd: number;
  try { fd = openSync(file.path, "r"); } catch { return file.mtimeMs; }
  try {
    for (let length = Math.min(file.size, 64 << 10); length > 0; length = Math.min(file.size, length * 4)) {
      const buffer = Buffer.allocUnsafe(length);
      const read = readSync(fd, buffer, 0, length, file.size - length);
      let newest = -Infinity;
      for (const found of buffer.toString("utf8", 0, read).matchAll(TIMESTAMP)) {
        const ms = Date.parse(found[1]!);
        if (Number.isFinite(ms)) newest = Math.max(newest, ms);
      }
      if (newest > -Infinity) return newest;
      if (length >= file.size || length >= 16 << 20) break;
    }
    return file.mtimeMs;
  } catch { return file.mtimeMs; } finally { closeSync(fd); }
};

// ---- search ---------------------------------------------------------------------------------------------------------

export interface RecallQuery {
  terms: readonly string[];
  who: ReadonlySet<Who> | null;
  /** Only rows that come after this one, newest first (an older time, or the same time and a lower row id): the next page. */
  before: { ms: number; id: string | null } | null;
  projectId: string;
}

interface Hit {
  id: string; at: string; ms: number; who: Who;
  /** The row's place: transcript id, line and block, the order of rows of the same time. */
  file: string; line: number; block: number;
  /** How many of the terms the row holds: all of them, unless no row did. */
  count: number;
  /** The hit and MARGIN characters either side, on one line; masked only when shown. */
  wide: string; offset: number; cutBefore: boolean; cutAfter: boolean;
  shown?: string;
  /** Counted and let go: too old to be shown. */
  dropped?: boolean;
}

/** The best KEEP hits, most terms first, then newest; the rest marked dropped. Returns how many were dropped. */
const keepBest = (hits: Hit[]): number => {
  hits.sort(mostThenNewest);
  const gone = hits.splice(KEEP);
  for (const hit of gone) hit.dropped = true;
  return gone.length;
};

/** Where the terms that occur stand in a text, from the first one's start to the last one's end, and which occur. */
const termsIn = (text: string, patterns: readonly RegExp[]): { lo: number; hi: number; count: number; held: boolean[] } => {
  let lo = Infinity;
  let hi = 0;
  const held = patterns.map((pattern) => {
    const found = pattern.exec(text);
    if (!found) return false;
    lo = Math.min(lo, found.index);
    hi = Math.max(hi, found.index + found[0].length);
    return true;
  });
  return { lo: Number.isFinite(lo) ? lo : 0, hi, count: held.filter(Boolean).length, held };
};

/**
 * When no row holds every term, a row still counts that holds every quoted phrase and at least half of the other words,
 * two terms at the least: one common word out of several is no answer. Null when that asks for every term anyway.
 */
export const leastTerms = (terms: readonly string[]): number | null => {
  const phrases = terms.filter((term) => term.includes(" ")).length;
  const least = Math.max(2, phrases + Math.ceil((terms.length - phrases) / 2));
  return least < terms.length ? least : null;
};

const hitWindow = (shown: string, { lo, hi }: { lo: number; hi: number }): Pick<Hit, "wide" | "offset" | "cutBefore" | "cutAfter"> => {
  const from = Math.max(0, lo - MARGIN);
  const to = Math.min(shown.length, hi + MARGIN);
  return { wide: shown.slice(from, to), offset: lo - from, cutBefore: from > 0, cutAfter: to < shown.length };
};

/**
 * One transcript's hits, oldest first: rows with every term, or with `least` of them (`leastTerms`). A message delivered
 * twice is one hit; tool and CTO rows are never merged.
 */
const scan = (transcript: RecallTranscript, query: RecallQuery, patterns: readonly RegExp[], tokens: readonly string[], least: number | null): { hits: Hit[]; dropped: number } => {
  const tools = toolFinder();
  const context: Context = { sub: transcript.sub, projectId: query.projectId, toolOf: tools.toolOf };
  const hits: Hit[] = [];
  let dropped = 0;
  const seen = new Map<string, Hit>();
  const phrase = query.terms.map((term) => term.includes(" "));
  const termTokens = query.terms.map((term) => lineTokens([term]).map((token) => linePatternOf(token)));
  const others = tokens.slice(1).map((token) => linePatternOf(token));
  // A result row is labelled with its call's tool name, which its raw line does not hold: a word may stand for that name.
  const holdsWord = (token: RegExp, line: string, names: () => string): boolean => token.test(line) || token.test(names());
  const lineHolds = (line: string): boolean => {
    let named: string | null = null;
    const names = (): string => (named ??= line.includes('"tool_result"')
      ? [...line.matchAll(/"tool_use_id":"([^"]+)"/g)].map((id) => tools.toolOf(id[1]!)?.name ?? "").join(" ") : "");
    if (least === null) return others.every((token) => holdsWord(token, line, names));
    let count = 0;
    for (const [i, needed] of termTokens.entries()) {
      if (needed.every((token) => holdsWord(token, line, names))) count += 1;
      else if (phrase[i]) return false;
    }
    return count >= least;
  };
  const after = query.before;
  const take = (line: string, number: number): void => {
    if (!lineHolds(line)) return;
    const blocks = rowsOfLine(line, context);
    blocks.forEach((block, k) => {
      if (query.who && !query.who.has(block.who)) return;
      const parsed = Date.parse(block.at);
      const ms = Number.isFinite(parsed) ? parsed : 0;
      const place = { file: transcript.id, line: number, block: blocks.length > 1 ? k : -1 };
      if (after !== null && !(ms < after.ms || (ms === after.ms && after.id !== null && comparePlaces(place, placeOf(after.id)) < 0))) return;
      const shown = collapse(block.text);
      const span = termsIn(shown, patterns);
      if (least === null ? span.count < patterns.length : span.count < least || span.held.some((held, i) => !held && phrase[i])) return;
      const hit: Hit = {
        id: `${transcript.id}:${number}${blocks.length > 1 ? `.${k}` : ""}`, at: block.at, ms, who: block.who, ...place, count: span.count, ...hitWindow(shown, span),
      };
      if (block.who !== "tool" && block.who !== "cto" && block.who !== "subagent") {
        // The same message is the same id or the same whole text: an order changed only in its middle is a new one.
        const same = block.message ?? `${block.who} ${shown}`;
        const prior = seen.get(same);
        if (prior !== undefined && !prior.dropped) {
          if (block.message !== null || Math.abs(hit.ms - prior.ms) <= SAME_MESSAGE_MS) return;
          // A prompt that comes again and again (a timer's) is one hit, at its newest time.
          if (block.who === "system") { Object.assign(prior, hit); return; }
        }
        seen.set(same, hit);
      }
      hits.push(hit);
      if (hits.length >= 4 * KEEP) dropped += keepBest(hits);
    });
  };
  // The longest word drives the search; with some terms enough, any word does, unless a term has no word to look for.
  const driver = least === null
    ? (tokens.length > 0 ? linePatternOf(tokens[0]!, "gi") : null)
    : (termTokens.every((needed) => needed.length > 0) ? new RegExp(tokens.map((token) => linePatternOf(token).source).join("|"), "gi") : null);
  // A driving word that can be a tool's name is not in its results' lines: those are found by the next longest word too.
  const resultDriver = least === null && tokens.length > 1 && nameLike(tokens[0]!) ? linePatternOf(tokens[1]!, "gi") : null;
  for (const { text, firstLine } of chunksOf(transcript.path)) {
    tools.chunk(text);
    let cursor = 0;
    let number = firstLine;
    const lineAt = (start: number, end: number): void => {
      for (let at = text.indexOf("\n", cursor); at >= 0 && at < start; at = text.indexOf("\n", cursor)) { cursor = at + 1; number += 1; }
      take(text.slice(start, end), number);
    };
    if (driver === null) {
      for (let start = 0; start <= text.length;) { const end = lineEnd(text, start); lineAt(start, end); start = end + 1; }
      continue;
    }
    // Only a line that holds the driving word is cut out of the chunk.
    const starts = (pattern: RegExp, keep: (start: number, end: number) => boolean): number[] => {
      const found: number[] = [];
      pattern.lastIndex = 0;
      for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
        const start = text.lastIndexOf("\n", match.index) + 1;
        const end = lineEnd(text, match.index);
        if (keep(start, end)) found.push(start);
        pattern.lastIndex = end + 1;
      }
      return found;
    };
    if (resultDriver === null) {
      driver.lastIndex = 0;
      for (let found = driver.exec(text); found; found = driver.exec(text)) {
        const end = lineEnd(text, found.index);
        lineAt(text.lastIndexOf("\n", found.index) + 1, end);
        driver.lastIndex = end + 1;
      }
      continue;
    }
    const first = starts(driver, () => true);
    const taken = new Set(first);
    const results = starts(resultDriver, (start, end) => !taken.has(start) && text.slice(start, end).includes('"tool_result"'));
    for (const start of [...first, ...results].sort((a, b) => a - b)) lineAt(start, lineEnd(text, start));
  }
  return { hits, dropped };
};

const atCodePoint = (text: string, index: number): number => (index > 0 && index < text.length && /[\udc00-\udfff]/.test(text[index]!) ? index - 1 : index);

/** About 300 characters around the hit, masked first. */
const snippetOf = (hit: Hit, patterns: readonly RegExp[]): string => {
  const masked = mask(hit.wide);
  // A term that was itself masked away is not found again: the snippet then starts where the hit did.
  const span = termsIn(masked, patterns);
  const { lo, hi } = span.count > 0 ? span : { lo: Math.min(hit.offset, masked.length), hi: Math.min(hit.offset, masked.length) };
  let start = hi - lo <= SNIPPET ? lo - Math.floor((SNIPPET - (hi - lo)) / 2) : lo - 60;
  start = atCodePoint(masked, Math.max(0, Math.min(start, masked.length - SNIPPET)));
  const end = atCodePoint(masked, Math.min(masked.length, start + SNIPPET));
  return `${start > 0 || hit.cutBefore ? "…" : ""}${masked.slice(start, end)}${end < masked.length || hit.cutAfter ? "…" : ""}`;
};

export interface RecallOptions {
  /** What was searched, for the first line: the project and the present conversation. */
  label: string;
  /** The same search for the rows after a place, given as `<ISO time>@<row id>`. */
  again: (before: string) => string;
  timeZone?: string;
}
export interface RecallAnswer { text: string; hits: number; shown: number; searched: number; notSearched: number }

const clock = (timeZone: string): ((at: string) => string) => {
  const format = new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  return (at) => { const ms = Date.parse(at); return Number.isFinite(ms) ? format.format(new Date(ms)) : "?"; };
};
const megabytes = (bytes: number): string => (bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0);
/** Text given to recall, echoed back no longer than this. */
export const echo = (text: string, max = 300): string => (text.length > max ? `${text.slice(0, atCodePoint(text, max))}… (${text.length} characters)` : text);
/** Rows of the same time in a fixed order, the same on every page: by transcript id, line and block. */
interface Place { file: string; line: number; block: number }
const comparePlaces = (a: Place, b: Place): number => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.block - b.block);
const placeOf = (id: string): Place => {
  const at = id.lastIndexOf(":");
  const [line, block] = id.slice(at + 1).split(".");
  return { file: id.slice(0, at), line: Number(line), block: block === undefined ? -1 : Number(block) };
};
const newestFirst = (a: Hit, b: Hit): number => b.ms - a.ms || comparePlaces(b, a);
/** Every hit of a search holding all terms has the same count, so this is newest first there. */
const mostThenNewest = (a: Hit, b: Hit): number => b.count - a.count || newestFirst(a, b);

/** Search the transcripts, newest first, and answer in plain lines of at most ANSWER_MAX characters. */
export const recall = (transcripts: readonly RecallTranscript[], query: RecallQuery, options: RecallOptions): RecallAnswer => {
  const timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const timeOf = clock(timeZone);
  const tokens = lineTokens(query.terms);
  const patterns = query.terms.map((term) => patternOf(term));
  // Newest rows first, by the rows' own times.
  const newest = new Map(transcripts.map((file) => [file, newestRowMs(file)]));
  const files = [...transcripts].sort((a, b) => newest.get(b)! - newest.get(a)! || a.path.localeCompare(b.path));
  // The words are echoed back cut short: a long search text never pushes the answer over its limit.
  const terms = echo(query.terms.map((term) => (term.includes(" ") ? `"${term}"` : term)).join(" "));
  const n = query.terms.length;
  const least = leastTerms(query.terms);
  const who = query.who ? ` (--who ${[...query.who].join(",")})` : "";
  const header = (order: string): string => `recall ${terms}${who} in ${options.label}, ${order}, times ${timeZone}`;
  const room = ANSWER_MAX - FOOTER_RESERVE - header("most words first, then newest").length - 200;
  const lineOf = (hit: Hit, some: number | null): string =>
    (hit.shown ??= `${hit.id} ${timeOf(hit.at)} ${hit.who}: ${some === null ? "" : `[${hit.count}/${n}] `}${snippetOf(hit, patterns)}`);
  const fit = (hits: readonly Hit[], some: number | null): number => {
    let used = 0;
    let count = 0;
    for (const hit of hits) {
      const length = lineOf(hit, some).length + 1;
      if (used + length > room) break;
      used += length;
      count += 1;
    }
    return count;
  };
  /** One pass over the files, newest first: rows with every term, or (`some`) with that many of them. */
  const search = (some: number | null): { hits: Hit[]; total: number; searched: number; withHits: number; fits: number } => {
    let hits: Hit[] = [];
    let total = 0;
    let searched = 0;
    let withHits = 0;
    let fits = 0;
    // A row of an older file can still come first only by holding more terms than the last row shown.
    const best = some === null ? n : n - 1;
    for (const file of files) {
      // Full, and every row of this file and the older ones is older than the last row shown and holds no more terms.
      if (fits > 0 && fits < total && newest.get(file)! < hits[fits - 1]!.ms && hits[fits - 1]!.count >= best) break;
      const found = scan(file, query, patterns, tokens, some);
      searched += 1;
      if (found.hits.length === 0) continue;
      withHits += 1;
      total += found.hits.length + found.dropped;
      hits = [...hits, ...found.hits];
      keepBest(hits);
      fits = fit(hits, some);
    }
    return { hits, total, searched, withHits, fits };
  };
  let some: number | null = null;
  let found = search(null);
  // No row holds every term: the rows that hold the most of them, at the cost of a second pass only then.
  if (found.total === 0 && least !== null) {
    some = least;
    found = search(least);
  }
  const { hits, total, searched, withHits, fits } = found;
  const rest = files.slice(searched);
  // Everything printed is masked once on its way out; a row dropped from the end makes room if that lengthened it.
  const render = (count: number): string => {
    const shown = hits.slice(0, count);
    const counted = `${total} ${some === null ? "hit" : "row"}${total === 1 ? "" : "s"} in ${withHits} of ${searched} transcripts searched`;
    const first = shown[0];
    const last = shown.at(-1);
    const lines = some === null || !first || !last
      ? [`${header("newest first")}: ${counted}`]
      : [`${header("most words first, then newest")}: no row has all ${n} words; these have ${first.count}${last.count < first.count ? ` down to ${last.count}` : ""} (${counted})`];
    for (const hit of shown) lines.push(lineOf(hit, some));
    const left = total - count;
    if (left > 0 && last && some === null) {
      const before = `${new Date(last.ms).toISOString()}@${last.id}`;
      const next = options.again(before);
      lines.push(`${left} more hit${left === 1 ? "" : "s"} not shown${rest.length > 0 ? " (and any in the transcripts not searched)" : ""}, from ${timeOf(last.at)} back: ${next.length > 600 ? `the same command with --before ${before}` : next}`);
    }
    if (left > 0 && last && some !== null) {
      lines.push(`${left} more row${left === 1 ? "" : "s"} with ${some} or more of the ${n} words not shown: add a word they lack, quote a phrase, or narrow with --who or --before.`);
    }
    if (rest.length > 0) {
      lines.push(`${rest.length} older transcript${rest.length === 1 ? "" : "s"} (${megabytes(rest.reduce((sum, file) => sum + file.size, 0))} MB) not searched: every row there is older than the last one shown${some === null ? "" : " and holds no more words"}.`);
    }
    if (total === 0) {
      const bytes = files.reduce((sum, file) => sum + file.size, 0);
      lines.push(`No row of the ${searched} transcripts (${megabytes(bytes)} MB) holds all of ${terms}${least === null ? "" : `, nor ${least} of them`}${query.who ? ` from ${[...query.who].join(", ")}` : ""}: try fewer or other words${query.who ? ", or no --who" : ""}.`);
    } else {
      lines.push("A row with the rows around it: agentctl cto recall --read <conversation>:<row>");
    }
    return mask(`${lines.join("\n")}\n`);
  };
  let count = fits;
  let text = render(count);
  while (text.length > ANSWER_MAX && count > 0) text = render(--count);
  return { text, hits: total, shown: count, searched, notSearched: rest.length };
};

// ---- reading one row and its neighbours -----------------------------------------------------------------------------

export interface RowId { conversation: string; agent: string | null; line: number; block: number | null }
export const parseRowId = (id: string): RowId | null => {
  const match = /^([0-9a-f][0-9a-f-]{3,35})(?:\/(?:agent-)?([A-Za-z0-9_-]{4,64}))?:(\d+)(?:\.(\d+))?$/.exec(id.trim());
  if (!match || Number(match[3]) < 1) return null;
  return { conversation: match[1]!, agent: match[2] ?? null, line: Number(match[3]), block: match[4] === undefined ? null : Number(match[4]) };
};

/** The transcript a row id names: among the project's first, else in any folder there is, its subagents' too. */
export const transcriptOfRow = (row: RowId, known: readonly RecallTranscript[], claudeDir: string): { path: string; id: string } | string => {
  const named = (t: RecallTranscript): boolean => t.conversation.startsWith(row.conversation)
    && (row.agent === null ? !t.sub : t.agent !== null && t.agent.startsWith(row.agent));
  let found = known.filter(named);
  if (found.length === 0) {
    const root = join(claudeDir, "projects");
    const folders = namesIn(root).map((name) => join(root, name)).filter((folder) => namesIn(folder).some((name) => name.startsWith(row.conversation)));
    found = transcriptsOf({ claudeDir, conversations: [], transcripts: [], folders }).filter(named);
  }
  const wanted = `${row.conversation}${row.agent === null ? "" : `/${row.agent}`}`;
  if (found.length === 0) return `no transcript of ${wanted} was found`;
  if (found.length > 1) return `${wanted} names ${found.length} transcripts: ${found.map((t) => `${t.conversation}${t.agent === null ? "" : `/${t.agent}`}`).join(", ")}; give more of it`;
  return { path: found[0]!.path, id: found[0]!.id };
};

const NEIGHBOURS = 3;
const NEIGHBOUR_CHARS = 400;
/** Lines read back from a row for the rows before it. */
const LOOKBACK = 60;

/** The lines of a file from line `from` on, with their numbers; each chunk is shown to `chunk` before its lines. */
function* linesFrom(path: string, from: number, chunk: (text: string) => void): Generator<[number, string]> {
  for (const { text, firstLine } of chunksOf(path)) {
    chunk(text);
    let count = 1;
    for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) count += 1;
    if (firstLine + count - 1 < from) continue;
    const lines = text.split("\n");
    for (let i = Math.max(0, from - firstLine); i < lines.length; i += 1) yield [firstLine + i, lines[i]!];
  }
}

interface ShownRow { id: string; who: Who; at: string; text: string }

/** A row in full (from `from` on, masked, cut to fit) with the rows before and after it. */
export const readRow = (path: string, fileId: string, row: RowId, options: { from?: number; projectId: string; sub: boolean; timeZone?: string }): string => {
  const timeOf = clock(options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const tools = toolFinder();
  const context: Context = { sub: options.sub, projectId: options.projectId, toolOf: tools.toolOf };
  const rowsAt = (line: string, number: number): ShownRow[] => {
    const blocks = rowsOfLine(line, context);
    return blocks.map((block, k) => ({ id: `${fileId}:${number}${blocks.length > 1 ? `.${k}` : ""}`, who: block.who, at: block.at, text: block.text }));
  };
  const back: Array<[number, string]> = [];
  let target: ShownRow[] | null = null;
  // The other rows of the row's own line are its nearest neighbours.
  const before: ShownRow[] = [];
  const after: ShownRow[] = [];
  for (const [number, line] of linesFrom(path, Math.max(1, row.line - LOOKBACK), tools.chunk)) {
    if (number < row.line) { back.push([number, line]); continue; }
    if (number === row.line) {
      const all = rowsAt(line, number);
      const k = row.block !== null && row.block < all.length ? row.block : null;
      target = k === null ? (row.block === null ? all : []) : [all[k]!];
      if (k !== null) { before.push(...all.slice(0, k)); after.push(...all.slice(k + 1)); }
      continue;
    }
    if (after.length >= NEIGHBOURS) break;
    after.push(...rowsAt(line, number));
  }
  if (target === null) return `${fileId}:${row.line} is past the end of the transcript\n`;
  for (let i = back.length - 1; i >= 0 && before.length < NEIGHBOURS; i -= 1) before.unshift(...rowsAt(back[i]![1], back[i]![0]));
  const neighbour = (one: ShownRow): string => {
    const text = mask(collapse(one.text.slice(0, NEIGHBOUR_CHARS + MARGIN)));
    return `${one.id} ${timeOf(one.at)} ${one.who}: ${text.length > NEIGHBOUR_CHARS ? `${text.slice(0, atCodePoint(text, NEIGHBOUR_CHARS))}…` : text}`;
  };
  const earlier = before.slice(-NEIGHBOURS);
  const later = after.slice(0, NEIGHBOURS);
  const ends: string[] = [];
  if (earlier.length > 0) ends.push(`earlier rows: agentctl cto recall --read ${earlier[0]!.id}`);
  if (later.length > 0) ends.push(`later rows: agentctl cto recall --read ${later.at(-1)!.id}`);
  const shownBefore = earlier.map(neighbour);
  const shownAfter = later.map(neighbour);
  let room = ANSWER_MAX - 400 - [...shownBefore, ...shownAfter, ends.join(" · ")].reduce((sum, line) => sum + line.length + 1, 0);
  const middle: string[] = [];
  if (target.length === 0) middle.push(`» ${fileId}:${row.line} holds no text, tool call or tool result`);
  for (const one of target) {
    const text = mask(one.text).trim();
    const from = Math.min(Math.max(0, options.from ?? 0), text.length);
    const end = atCodePoint(text, from + Math.max(0, Math.min(text.length - from, room - 200)));
    middle.push(`» ${one.id} ${timeOf(one.at)} ${one.who}:${from > 0 ? ` (from character ${from})` : ""}`);
    middle.push(text.slice(from, end));
    if (end < text.length) middle.push(`… ${text.length - end} more characters: agentctl cto recall --read ${one.id} --from ${end}`);
    room -= end - from + 200;
  }
  // Masked once more on the way out, the ids and the read-on line with the rest; what masking lengthened is cut, never unmasked.
  const text = mask(`${[...shownBefore, ...middle, ...shownAfter, ...(ends.length > 0 ? [ends.join(" · ")] : [])].join("\n")}\n`);
  return text.length > ANSWER_MAX ? `${text.slice(0, atCodePoint(text, ANSWER_MAX - 1))}\n` : text;
};
