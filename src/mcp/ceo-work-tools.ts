import { spawn } from "node:child_process";
import { closeSync, createReadStream, existsSync, openSync, readdirSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { REDACTED, redactCredentialShapes } from "../core/credential-shapes.ts";
import { type Decision, allow, deny } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { Db } from "../db/database.ts";
import type { HermesAdmittedTurn } from "./hermes-provenance.ts";
import { respond, type ToolResult } from "./shared.ts";

/**
 * The CEO's own work in a turn a CTO's or the daemon's message started (a peer turn): Hermes gives such a turn only
 * the tools of this server, so these four stand in for the terminal it lacks. agentctl, Buzz and gh run as the
 * command line runs them; the only refusals are what the CEO's ruling keeps with the owner (his answers, writes to
 * GitHub, outside posting) and files outside the repositories and ACP's state, or holding a key or token.
 */

/** The most characters one answer carries: Hermes shows a longer result than 50,000 only as a short preview. */
export const CEO_WORK_MAX_CHARS = 48_000;

/** What the tools read from the composition root, once, when the port is built. */
export interface CeoWorkSource {
  readonly db: Db;
  readonly config: { readonly databasePath: string; readonly ghProgram?: string };
}

const AGENTCTL_TIMEOUT_MS = 15 * 60_000;
const GH_TIMEOUT_MS = 5 * 60_000;
const BUZZ_TIMEOUT_MS = 120_000;
/** Kept per stream; anything past it is counted, never held, since an answer shows at most CEO_WORK_MAX_CHARS. */
const STREAM_KEEP_CHARS = 1_000_000;

const plain = (text: string): ToolResult => ({ content: [{ type: "text", text }] });

/** A git commit or a sha256 digest: names, not secrets, kept from the long-run shape. */
const HEX_NAME = /\b(?:[0-9a-f]{64}|[0-9a-f]{40})\b/gu;
/** The password or token in a URL's user part, as a remote in `.git/config` holds it: `scheme://user:<secret>@host`. */
const URL_SECRET = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s/@]+)@/giu;

/** `text` with every credential shape ACP knows (`credential-shapes.ts`), and a URL's password, replaced; the rest kept. */
export const maskSecrets = (text: string): string => {
  const names: string[] = [];
  // A placeholder of characters no shape takes, so a name set aside cannot join its neighbours into a shape.
  const aside = text.replace(HEX_NAME, (name) => `\u0000${names.push(name) - 1}\u0000`);
  const masked = redactCredentialShapes(aside.replace(URL_SECRET, (_all, user: string) => `${user}${REDACTED}@`));
  return masked.replace(/\u0000(\d+)\u0000/gu, (_all, at: string) => names[Number(at)] ?? "");
};

/** What a tool returns with secrets masked, and a line saying so when anything was. */
const masked = (result: ToolResult): ToolResult => {
  let changed = false;
  const mask = (text: string): string => {
    const out = maskSecrets(text);
    if (out !== text) changed = true;
    return out;
  };
  const walk = (node: unknown): unknown => typeof node === "string" ? mask(node)
    : Array.isArray(node) ? node.map(walk)
      : node !== null && typeof node === "object" ? Object.fromEntries(Object.entries(node).map(([key, value]) => [key, walk(value)])) : node;
  const content = result.content.map((part) => ({ ...part, text: mask(part.text) }));
  const structured = result.structuredContent === undefined ? undefined : walk(result.structuredContent) as Record<string, unknown>;
  if (!changed) return result;
  content.push({ type: "text", text: `[masked: what looked like a secret was replaced with ${REDACTED}; the rest is as it was]` });
  return { ...result, content, ...(structured === undefined ? {} : { structuredContent: structured }) };
};

/** `text` cut at CEO_WORK_MAX_CHARS, never inside a character, with a line naming what is left out and how to get it. */
const cut = (text: string, total: number, rest: string): string => {
  if (total <= CEO_WORK_MAX_CHARS) return text;
  let end = Math.min(CEO_WORK_MAX_CHARS, text.length);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}\n[cut at ${end} of ${total} characters; ${rest}]`;
};

interface Ran { code: number | null; stdout: string; stderr: string; dropped: number; failure: string | null }

/** Runs one program to its end and keeps what it printed; a program that does not end in time is stopped and says so. */
const runProgram = (
  program: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; stdin?: string; cwd?: string; timeoutMs: number },
): Promise<Ran> =>
  new Promise((resolve) => {
    const out = { stdout: "", stderr: "", dropped: 0 };
    let failure: string | null = null;
    let settled = false;
    const child = spawn(program, [...args], { env: options.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, ...(options.cwd ? { cwd: options.cwd } : {}) });
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code, ...out, failure });
    };
    const timer = setTimeout(() => {
      failure = `no end within ${options.timeoutMs / 1000}s, so it was stopped; it may have done part of its work`;
      child.kill("SIGTERM");
    }, options.timeoutMs);
    const keep = (stream: "stdout" | "stderr") => (chunk: string): void => {
      const room = STREAM_KEEP_CHARS - out[stream].length;
      if (room > 0) out[stream] += chunk.slice(0, room);
      out.dropped += Math.max(0, chunk.length - Math.max(room, 0));
    };
    child.stdout.setEncoding("utf8").on("data", keep("stdout"));
    child.stderr.setEncoding("utf8").on("data", keep("stderr"));
    child.once("error", (error: NodeJS.ErrnoException) => {
      failure = error.code === "ENOENT" ? `${program} was not found` : `${program} could not run: ${error.message}`;
      finish(null);
    });
    child.once("close", (code) => finish(code));
    // A process it started (a relaunched CTO's) may keep its output open; the answer is the program's own exit.
    child.once("exit", (code) => setTimeout(() => finish(code), 2_000).unref());
    child.stdin.on("error", () => { /* A program that does not read its input is not an error. */ });
    child.stdin.end(options.stdin ?? "");
  });

/** The exit code, the output and the errors, as one text: a failing command is an answer to read, not a tool error. */
const outputOf = (ran: Ran, rest: string): ToolResult => {
  const text = [
    `exit ${ran.code ?? "none"}${ran.failure ? ` (${ran.failure})` : ""}`,
    ...(ran.stdout ? [ran.stdout.trimEnd()] : []),
    ...(ran.stderr ? [`stderr:\n${ran.stderr.trimEnd()}`] : []),
  ].join("\n");
  return plain(cut(text, text.length + ran.dropped, rest));
};

/** The agentctl shipped beside this server; from the source tree (tests) its TypeScript entry through tsx. */
const agentctlCommand = (): { args: string[]; cwd?: string } => {
  const built = fileURLToPath(new URL("../cli/agentctl.js", import.meta.url));
  if (existsSync(built)) return { args: [built] };
  return {
    args: ["--import", "tsx", fileURLToPath(new URL("../cli/agentctl.ts", import.meta.url))],
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
  };
};

const AGENTCTL_COMMANDS: ReadonlySet<string> = new Set(["work", "board", "load", "disk"]);
const CTO_SUBCOMMANDS: ReadonlySet<string> = new Set(["list", "relaunch"]);

const OWNER_ANSWER = "only the owner's own message can answer the owner's question; a CTO's or the daemon's message cannot give " +
  "his answer, so it was not given. Ask him, or wait for his reply";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `work show --json` says the owner holds `step`: its role names him, or it is open on an item that waits for him. */
const ownerHolds = (shown: unknown, step: string): boolean => {
  const steps = isRecord(shown) && Array.isArray(shown["steps"]) ? shown["steps"] : [];
  const entry = steps.find((one): one is Record<string, unknown> => isRecord(one) && one["step"] === step);
  if (!entry) return false;
  if (typeof entry["role"] === "string" && /owner/iu.test(entry["role"])) return true;
  return isRecord(shown) && shown["waiting"] === "owner" && entry["endedAt"] == null;
};

const GH_READS: Readonly<Record<string, ReadonlySet<string>>> = {
  pr: new Set(["view", "diff", "checks", "list"]),
  run: new Set(["view", "list"]),
  issue: new Set(["view", "list"]),
};
const GH_API_VALUED: ReadonlySet<string> = new Set(["--jq", "-q", "--header", "-H", "--hostname", "--template", "-t", "--cache", "--method", "-X"]);
const GH_API_BARE: ReadonlySet<string> = new Set(["--paginate", "--slurp", "--include", "-i", "--silent", "--verbose"]);

/** Null when `args` (the words after `gh`) only read; otherwise why it is not offered. */
const ghRefusal = (args: readonly string[]): string | null => {
  const [group, sub] = args;
  if (group === "api") {
    let path: string | null = null;
    for (let at = 1; at < args.length; at += 1) {
      const arg = args[at]!;
      const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
      const name = equals > 0 ? arg.slice(0, equals) : arg;
      if (GH_API_BARE.has(name) && equals < 0) continue;
      if (GH_API_VALUED.has(name)) {
        const value = equals > 0 ? arg.slice(equals + 1) : args[(at += 1)];
        if (value === undefined) return `gh api ${name} needs a value`;
        if ((name === "--method" || name === "-X") && value.toUpperCase() !== "GET") return "gh api is offered only as GET; anything that writes stays with the owner";
        continue;
      }
      // Fields and input (-f, -F, --field, --raw-field, --input) make gh send a POST.
      if (arg.startsWith("-")) return `gh api ${name} is not offered: github_read sends only GET requests`;
      if (path !== null) return "gh api takes one path";
      path = arg;
    }
    if (path === null) return "gh api needs a path";
    if (path === "graphql") return "gh api graphql is sent as POST and is not offered; read the REST path instead";
    return null;
  }
  const reads = group === undefined ? undefined : GH_READS[group];
  if (!reads?.has(sub ?? "")) {
    return `gh ${[group, sub].filter(Boolean).join(" ")} is not offered: github_read runs pr view|diff|checks|list, run view|list, ` +
      "issue view|list and api <path> as GET; anything that writes stays with the owner";
  }
  // --web only opens a browser on the owner's screen; it returns nothing to read.
  const web = args.find((arg) => arg === "-w" || arg === "--web" || arg.startsWith("--web="));
  return web === undefined ? null : `gh ${group} ${sub} ${web} opens a browser and returns nothing to read`;
};

/** Files that only hold a key, wherever they are. */
const KEY_FILE = /\.(pem|priv|key|p12|pfx)$|^id_(rsa|dsa|ecdsa|ed25519)|^\.env($|\.(?!example$|sample$))|^(\.netrc|\.npmrc|\.pypirc|auth\.json)$/iu;
/** In ACP's state directory, also what is named for a credential, a token, a secret or a key. */
const STATE_SECRET = /token|secret|credential|^keys$|^buzz-key-|^retired-buzz-identities$|^reviewer-codex-homes$/iu;

const real = (path: string): string | null => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

const inside = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/** A folder's entries, one a line: `d name/`, `f name <bytes>`, `l name -> target`. */
const listing = (path: string): string => {
  const names = readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  return [`${path}: folder, ${names.length} entries`, ...names.map((entry) => {
    const at = join(path, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        return `l ${entry.name} -> ${readlinkSync(at)}`;
      } catch {
        return `l ${entry.name}`;
      }
    }
    if (entry.isDirectory()) return `d ${entry.name}/`;
    try {
      return `f ${entry.name} ${statSync(at).size}`;
    } catch {
      return `f ${entry.name}`;
    }
  })].join("\n");
};

/** Whether the file's first bytes hold a NUL, which no text file has. */
const looksBinary = (path: string): boolean => {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(8192);
    return head.subarray(0, readSync(fd, head, 0, head.length, 0)).includes(0);
  } finally {
    closeSync(fd);
  }
};

/** Lines from `offset` (1-based) for at most `limit`, cut at CEO_WORK_MAX_CHARS, with the count of all the file's lines. */
const textLines = async (path: string, offset: number, limit: number | undefined): Promise<string> => {
  const lines: string[] = [];
  let total = 0;
  let last = offset - 1;
  let chars = 0;
  let cutAfter: number | null = null;
  let longLine = false;
  const reader = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of reader) {
    total += 1;
    if (total < offset || cutAfter !== null || (limit !== undefined && total >= offset + limit)) continue;
    if (chars + line.length + 1 > CEO_WORK_MAX_CHARS) {
      if (lines.length === 0) {
        lines.push(line.slice(0, CEO_WORK_MAX_CHARS));
        last = total;
        longLine = true;
      }
      cutAfter = last;
      continue;
    }
    lines.push(line);
    chars += line.length + 1;
    last = total;
  }
  const shown = last >= offset ? `lines ${offset}-${last} of ${total}` : `no lines from ${offset}; the file has ${total}`;
  return [
    `${path}: ${shown}`,
    ...lines,
    ...(longLine ? [`[line ${last} is longer than ${CEO_WORK_MAX_CHARS} characters and is shown cut]`] : []),
    ...(cutAfter !== null && cutAfter < total ? [`[cut at ${CEO_WORK_MAX_CHARS} characters after line ${cutAfter} of ${total}; call file_read with offset ${cutAfter + 1} for the rest]`] : []),
  ].join("\n");
};

interface RoomTarget { projectId: string; name: string; room: string; actor: string | null }

/**
 * Builds the four tools' operations. Like the Hermes port, the result is functions only: the database is read
 * through them, never handed to a tool handler.
 */
export const createCeoWorkPort = (source: CeoWorkSource) => {
  const db = source.db;
  const stateDir = dirname(source.config.databasePath);
  const ghProgram = source.config.ghProgram ?? "gh";

  const agentctl = (args: readonly string[], stdin?: string): Promise<Ran> => {
    const command = agentctlCommand();
    return runProgram(process.execPath, [...command.args, ...args], {
      // The daemon's own environment, pointed at its own state directory, as its operator's shell would be.
      env: { ...process.env, ACP_STATE_DIR: stateDir },
      timeoutMs: AGENTCTL_TIMEOUT_MS,
      ...(stdin === undefined ? {} : { stdin }),
      ...(command.cwd ? { cwd: command.cwd } : {}),
    });
  };

  /**
   * Each live project with the rooms it is known by: its CTO's (the runtime the CTO's actor lives in now, not the one
   * it was bound in), its canonical entitlement's, and its own.
   */
  const projectRooms = () => db.all<{
    project_id: string; name: string; project_room: string | null; cto_room: string | null; cto_actor: string | null;
    entitled_room: string | null; entitled_actor: string | null;
  }>(
    `SELECT p.project_id, p.name, p.buzz_address AS project_room,
       s.buzz_address AS cto_room, s.buzz_actor_id AS cto_actor,
       e.buzz_address AS entitled_room, e.buzz_actor_id AS entitled_actor
     FROM projects p
     LEFT JOIN assignments a ON a.assignment_id = (
       SELECT a2.assignment_id FROM assignments a2 WHERE a2.role_key = 'PRIMARY_CTO:' || p.project_id AND a2.status = 'ACTIVE'
       ORDER BY a2.binding_generation DESC LIMIT 1)
     LEFT JOIN conversational_actors c ON c.actor_id = a.actor_id
     LEFT JOIN sessions s ON s.session_id = COALESCE(c.current_session_id, a.session_id)
     LEFT JOIN canonical_session_entitlements e ON e.project_id = p.project_id AND e.revoked_at IS NULL
     WHERE p.retired_at IS NULL
     ORDER BY p.name, p.project_id`,
  );

  /** A room by project id, project name, or the id of a room a registered project is known by. */
  const roomOf = (wanted: string): Decision<RoomTarget> => {
    const projects = projectRooms();
    const target = (row: (typeof projects)[number], room: string | null): Decision<RoomTarget> => room
      ? allow(ReasonCode.OK, { projectId: row.project_id, name: row.name, room, actor: row.cto_actor ?? row.entitled_actor })
      : deny(ReasonCode.NOT_FOUND, `project ${row.name} (${row.project_id}) has no Buzz room recorded`);
    const byId = projects.find((row) => row.project_id === wanted);
    if (byId) return target(byId, byId.cto_room ?? byId.entitled_room ?? byId.project_room);
    const named = projects.filter((row) => row.name === wanted);
    if (named.length === 1) return target(named[0]!, named[0]!.cto_room ?? named[0]!.entitled_room ?? named[0]!.project_room);
    if (named.length > 1) {
      return deny(ReasonCode.INVALID_ARGUMENT, `${named.length} projects are named ${wanted}; give its id: ${named.map((row) => row.project_id).join(", ")}`);
    }
    const byRoom = projects.find((row) => [row.cto_room, row.entitled_room, row.project_room].includes(wanted));
    if (byRoom) return target(byRoom, wanted);
    return deny(ReasonCode.NOT_FOUND, `no registered project is named ${wanted}, has that id, or has that room; registered: ` +
      (projects.map((row) => `${row.name} (${row.project_id})`).join(", ") || "none"));
  };

  /** The roots file_read reads below: ACP's state directory, each registered checkout, and each checkout's git worktrees. */
  const roots = async (path: string): Promise<string[]> => {
    const checkouts = db.all<{ checkout_path: string }>("SELECT DISTINCT checkout_path FROM repositories WHERE retired_at IS NULL")
      .map((row) => real(row.checkout_path)).filter((root): root is string => root !== null);
    const found = [real(stateDir), ...checkouts].filter((root): root is string => root !== null);
    if (found.some((root) => inside(path, root))) return found;
    for (const checkout of checkouts) {
      const listed = await runProgram("git", ["-C", checkout, "worktree", "list", "--porcelain"], { env: process.env, timeoutMs: 30_000 });
      if (listed.code !== 0) continue;
      for (const line of listed.stdout.split("\n")) {
        const worktree = line.startsWith("worktree ") ? real(line.slice("worktree ".length)) : null;
        if (worktree !== null) found.push(worktree);
      }
    }
    return found;
  };

  const tools = {
    /** agentctl as its command line runs, for the commands the CEO may run; `owner` is whether the owner's own turn asks. */
    agentctl: async (input: { args: readonly string[]; stdin?: string }, owner: boolean): Promise<ToolResult> => {
      const args = input.args[0] === "agentctl" ? input.args.slice(1) : [...input.args];
      const [command, sub] = args;
      const offered = command !== undefined && (AGENTCTL_COMMANDS.has(command) || (command === "cto" && CTO_SUBCOMMANDS.has(sub ?? "")));
      if (!offered) {
        return respond(deny(ReasonCode.INVALID_ARGUMENT,
          `agentctl ${args.slice(0, 2).join(" ")} is not offered here: work, board, load, disk, cto list and cto relaunch are`));
      }
      if (!owner && command === "work" && sub === "answer") {
        return respond(deny(ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE, OWNER_ANSWER, { command: "work answer" }));
      }
      // Every word that is a step number, so that an option this file does not know cannot hide the step.
      const steps = !owner && command === "work" && sub === "done" ? args.slice(2).filter((arg) => /^w\d+\.\d+$/u.test(arg)) : [];
      for (const step of steps) {
        const shown = await agentctl(["work", "show", step.slice(0, step.indexOf(".")), "--json"]);
        let parsed: unknown = undefined;
        try {
          parsed = shown.code === 0 ? JSON.parse(shown.stdout) : undefined;
        } catch { /* Answered below: what cannot be read cannot clear the step. */ }
        if (parsed === undefined) {
          return respond(deny(ReasonCode.INVALID_ARGUMENT,
            `could not tell whether the owner holds ${step}, so it was not done: ${(shown.failure ?? (shown.stdout || shown.stderr)).trim().slice(0, 500)}`,
            { step }));
        }
        if (ownerHolds(parsed, step)) return respond(deny(ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE, OWNER_ANSWER, { step }));
      }
      return outputOf(await agentctl(args, input.stdin), "narrow it, for example with --project, --waiting or --json, or show one item");
    },

    /** A message in a registered project's room, signed with the CEO's key the way the CEO's own shell signs. */
    roomSend: async (input: { room: string; text: string; replyTo?: string; mention?: readonly string[] }): Promise<ToolResult> => {
      const target = roomOf(input.room);
      if (!target.allowed) return respond(target);
      const { projectId, name, room, actor } = target.value;
      const mentions = input.mention ?? (actor ? [actor] : []);
      // The Buzz wrapper signs with keys/<BUZZ_IDENTITY>.priv when no key is given; the daemon's own key must not be.
      const env: NodeJS.ProcessEnv = { ...process.env, BUZZ_IDENTITY: "ceo" };
      delete env["BUZZ_PRIVATE_KEY"];
      const ran = await runProgram(process.env["ACP_BUZZ_BINARY"] ?? "buzz", [
        "messages", "send", "--channel", room, "--content", "-",
        ...(input.replyTo ? ["--reply-to", input.replyTo] : []),
        ...mentions.flatMap((pubkey) => ["--mention", pubkey]),
      ], { env, stdin: input.text, timeoutMs: BUZZ_TIMEOUT_MS });
      if (ran.code !== 0) {
        const detail = (ran.stderr || ran.stdout).trim().slice(-1_500);
        return respond(deny(ReasonCode.PROBE_FAILED, ran.failure?.startsWith("no end")
          ? `buzz did not answer within ${BUZZ_TIMEOUT_MS / 1000}s; the message may have been posted, so read the room before sending it again`
          : `buzz did not post the message (${ran.failure ?? `exit ${ran.code}`})${detail ? `: ${detail}` : ""}`, { projectId, room }));
      }
      let eventId: unknown = null;
      try {
        eventId = (JSON.parse(ran.stdout) as Record<string, unknown>)["event_id"] ?? null;
      } catch { /* The post went through; buzz only printed something else. */ }
      return plain(`posted in ${name} (${projectId}), room ${room}${typeof eventId === "string" ? `, event ${eventId}` : ""}`);
    },

    /** gh for reading: pull requests, runs, issues and GET requests, of any repository. */
    githubRead: async (input: { args: readonly string[] }): Promise<ToolResult> => {
      const args = input.args[0] === "gh" ? input.args.slice(1) : [...input.args];
      const refusal = ghRefusal(args);
      if (refusal !== null) return respond(deny(ReasonCode.INVALID_ARGUMENT, refusal));
      const ran = await runProgram(ghProgram, args, {
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", CLICOLOR: "0" },
        timeoutMs: GH_TIMEOUT_MS,
      });
      return outputOf(ran, "narrow it: --jq, --limit, a page of the path (per_page, page), or run view --log-failed");
    },

    /** A text file's lines or a folder's entries, below a registered checkout, one of its worktrees, or ACP's state. */
    fileRead: async (input: { path: string; offset?: number; limit?: number }): Promise<ToolResult> => {
      const asked = input.path.startsWith("~/") ? join(homedir(), input.path.slice(2)) : input.path;
      if (!isAbsolute(asked)) return respond(deny(ReasonCode.INVALID_ARGUMENT, "file_read takes an absolute path"));
      const path = real(asked);
      if (path === null) return respond(deny(ReasonCode.NOT_FOUND, `there is no ${asked}`));
      const root = (await roots(path)).filter((one) => inside(path, one)).sort((a, b) => b.length - a.length)[0];
      if (root === undefined) {
        return respond(deny(ReasonCode.INVALID_ARGUMENT, `${asked} is outside what file_read reads: a registered repository's checkout, ` +
          "one of its git worktrees, or ACP's state directory", { stateDir }));
      }
      const inState = inside(root, real(stateDir) ?? stateDir);
      const secret = relative(root, path).split(sep).find((part) => KEY_FILE.test(part) || (inState && STATE_SECRET.test(part)));
      if (secret !== undefined) return respond(deny(ReasonCode.INVALID_ARGUMENT, `${asked} is a key or token file (${secret}) and is not read`));
      if (statSync(path).isDirectory()) {
        const entries = listing(path);
        return plain(cut(entries, entries.length, "list a folder inside it"));
      }
      if (looksBinary(path)) return respond(deny(ReasonCode.INVALID_ARGUMENT, `${asked} is not a text file`));
      return plain(await textLines(path, input.offset ?? 1, input.limit));
    },
  };
  // Whatever a tool answers passes the credential shapes first: a remote's URL in .git/config, a log line, a command's output.
  return Object.freeze({
    agentctl: async (input: Parameters<typeof tools.agentctl>[0], owner: boolean) => masked(await tools.agentctl(input, owner)),
    roomSend: async (input: Parameters<typeof tools.roomSend>[0]) => masked(await tools.roomSend(input)),
    githubRead: async (input: Parameters<typeof tools.githubRead>[0]) => masked(await tools.githubRead(input)),
    fileRead: async (input: Parameters<typeof tools.fileRead>[0]) => masked(await tools.fileRead(input)),
  });
};

export type CeoWorkPort = ReturnType<typeof createCeoWorkPort>;

/**
 * Registers the four tools on the CEO's server. `read` is the server's own admission of its caller; `turnOf` answers
 * which turn the call was admitted for (undefined when the server cannot tell, which counts as not the owner's).
 */
export const registerCeoWorkTools = (
  server: McpServer,
  port: CeoWorkPort,
  context: {
    read: (execute: () => Promise<ToolResult> | ToolResult) => Promise<ToolResult>;
    turnOf: (extra: unknown) => HermesAdmittedTurn | undefined;
  },
): void => {
  const { read, turnOf } = context;
  server.registerTool(
    "agentctl",
    {
      description:
        "Run agentctl as the command line does and get its exit code and output: work …, board …, load …, disk …, cto list, " +
        "cto relaunch <project> [--fresh] [--apply]. args are the words after agentctl; stdin feeds --request -. In a turn a " +
        "CTO's or the daemon's message started, the owner's answer to a question (work answer, work done on a step the owner " +
        `holds) is refused: only the owner's own message can give it. Output past ${CEO_WORK_MAX_CHARS} characters is cut, with a line saying so.`,
      inputSchema: { args: z.array(z.string()).min(1), stdin: z.string().optional() },
    },
    async (args, extra) => read(() => port.agentctl(args, turnOf(extra)?.principal === "owner")),
  );
  server.registerTool(
    "room_send",
    {
      description:
        "Post a message signed as the CEO in a registered project's CTO room. room is the project id, the project name or " +
        "the room id; reply_to threads it under that event; mention lists the pubkeys (hex or npub) to notify, the project's " +
        "CTO when omitted. Answers the event id.",
      inputSchema: {
        room: z.string().min(1),
        text: z.string().min(1),
        reply_to: z.string().min(1).optional(),
        mention: z.union([z.string().min(1), z.array(z.string().min(1))]).optional(),
      },
    },
    async (args) => read(() => port.roomSend({
      room: args.room,
      text: args.text,
      ...(args.reply_to === undefined ? {} : { replyTo: args.reply_to }),
      ...(args.mention === undefined ? {} : { mention: typeof args.mention === "string" ? [args.mention] : args.mention }),
    })),
  );
  server.registerTool(
    "github_read",
    {
      description:
        "Read GitHub through the owner's gh, for any repository; args are the words after gh. Offered: pr view|diff|checks|list, " +
        "run view|list, issue view|list, and api <path> as GET (with --jq, --paginate, -H, --hostname). Anything that writes is " +
        `refused. Answers the exit code and output; past ${CEO_WORK_MAX_CHARS} characters it is cut, with a line saying so.`,
      inputSchema: { args: z.array(z.string()).min(1) },
      annotations: { readOnlyHint: true },
    },
    async (args) => read(() => port.githubRead(args)),
  );
  server.registerTool(
    "file_read",
    {
      description:
        "Read a text file, or list a folder, in a registered repository's checkout, one of its git worktrees, or ACP's state " +
        "directory (its logs and work files). Key and token files are refused. A file comes as its lines from offset (1-based) " +
        `for limit lines, with the file's line count; past ${CEO_WORK_MAX_CHARS} characters it is cut, with the offset to continue from.`,
      inputSchema: { path: z.string().min(1), offset: z.number().int().min(1).optional(), limit: z.number().int().min(1).optional() },
      annotations: { readOnlyHint: true },
    },
    async (args) => read(() => port.fileRead(args)),
  );
};
