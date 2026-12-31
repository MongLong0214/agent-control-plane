import { createConnection } from "node:net";
import { dirname } from "node:path";

import { EngineSettings } from "../flow/engine-settings.ts";
import { configureRepositoryHook, ghWithInput, webhookSecret } from "../flow/webhook.ts";
import { startWorkRun } from "../flow/work-runs.ts";

import { briefText, changesText, type BriefChange, type BriefProject } from "../flow/board.ts";

/**
 * `agentctl work` (docs/prd/FLOW_ENGINE_PRD.md §12): one JSON line to `agentcpd.work.sock`, the answer printed. It never
 * opens the database; with no daemon it says so and exits 1. `list` and `show` print a short table, or JSON with `--json`.
 */

export const WORK_USAGE = `agentctl work add "<title>" --project <id|name> [--repo <owner/name>] [--flow code] [--due <time>] [--request -|<text>]
    [--goal "<name>"] [--goal-due <time>] [--issue 12] [--set pr=12]...
  with --flow project the title is the new project's name and --project may be left out
agentctl work plan "<title>" --project <id|name> [--goal "<name>"] [--goal-due <time>] [--before w12] [--after w3]... [--issue 12]
    [--flow f] [--repo <owner/name>] [--due <time>] [--request -|<text>]
agentctl work plan w12 [--before w9]          move a planned item; to the end without --before
agentctl work start w12
agentctl work brief [--since <n>] [--limit <n>]
agentctl work list [--project <id|name>] [--waiting owner|ceo|cto] [--all]
agentctl work show w12 [--full]
agentctl work edit w12 --request -|<text>
agentctl work drop w12 [--why "<one line>"]
agentctl work done w12.3 <outcome> [--set key=value]... [--note "<one line>"] [--written <time the owner wrote it>]
  --set pr= takes 12, owner/name#12 or the PR's URL, which ties the item to that repository; --set repo=owner/name names it
agentctl work answer good|change --written <time the owner wrote it> [--note "<the owner's words>"]
agentctl work wait w12.3 --until <time> [--note "<what it waits for>"]
agentctl work move w12.3 <node> [--why "<one line>"]
agentctl work problem w12.3 "<what does not work>"
agentctl work run w12.3 -- <command…>
agentctl work webhook <owner/name> [--remove]
  every one takes --json; no token is read`;

const WORK_TIMEOUT_MS = 30_000;

export interface WorkCommandIo {
  socketPath: string;
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  readStdin: () => Promise<string>;
}

export interface Answer {
  allowed: boolean;
  reasonCode: string;
  message?: string;
  value?: unknown;
}

class Usage extends Error {}

/** Splits `--flag value` options (and the bare `--json`, `--full`, `--all`) from the positional arguments. */
const parse = (args: readonly string[], valued: readonly string[], bare: readonly string[]) => {
  const positional: string[] = [];
  const options = new Map<string, string[]>();
  const flags = new Set<string>();
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (bare.includes(arg)) flags.add(arg);
    else if (valued.includes(arg)) {
      const value = args[at + 1];
      if (value === undefined) throw new Usage(`${arg} needs a value`);
      options.set(arg, [...(options.get(arg) ?? []), value]);
      at += 1;
    } else if (arg.startsWith("--")) throw new Usage(`unknown option ${arg}`);
    else positional.push(arg);
  }
  const one = (name: string): string | undefined => {
    const values = options.get(name) ?? [];
    if (values.length > 1) throw new Usage(`${name} is given twice`);
    return values[0];
  };
  return { positional, one, all: (name: string) => options.get(name) ?? [], flag: (name: string) => flags.has(name) };
};

/** `key=value`: a PR number is read as a number, a list or object written as JSON as such, anything else as text. */
const setValue = (raw: string): [string, unknown] => {
  const at = raw.indexOf("=");
  if (at <= 0) throw new Usage(`--set takes key=value, not ${raw}`);
  const key = raw.slice(0, at);
  const value = raw.slice(at + 1);
  if (key === "pr" && /^\d+$/u.test(value)) return [key, Number(value)];
  if (/^[[{]/u.test(value)) {
    try {
      return [key, JSON.parse(value) as unknown];
    } catch {
      throw new Usage(`--set ${key}: the value starts like JSON and does not parse`);
    }
  }
  return [key, value];
};

/** `sent` says whether the request left: with no answer after that, the daemon may still have done it. */
export type Unreachable = { unreachable: string; sent: boolean };

export const exchange = (socketPath: string, request: { method: string; params: Record<string, unknown> }): Promise<Answer | Unreachable> =>
  new Promise((resolve) => {
    const socket = createConnection(socketPath);
    let received = "";
    let done = false;
    let sent = false;
    const unreachable = (why: string): void => finish({ unreachable: why, sent });
    const finish = (answer: Answer | Unreachable): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(answer);
    };
    const timer = setTimeout(() => unreachable(`no answer within ${WORK_TIMEOUT_MS / 1000}s`), WORK_TIMEOUT_MS);
    timer.unref();
    socket.setEncoding("utf8");
    socket.once("connect", () => {
      sent = true;
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk: string) => {
      received += chunk;
      const boundary = received.indexOf("\n");
      if (boundary === -1) return;
      try {
        finish(JSON.parse(received.slice(0, boundary)) as Answer);
      } catch {
        unreachable("the daemon's answer is not JSON");
      }
    });
    socket.once("error", (error: NodeJS.ErrnoException) => unreachable(error.code ?? error.message));
    socket.once("close", () => unreachable("the socket closed before an answer"));
  });

const pad = (rows: string[][]): string => {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]!))).join("  ")).join("\n");
};

const short = (text: string, limit: number): string => (text.length <= limit ? text : `${text.slice(0, limit - 1)}…`);

type Row = Record<string, unknown>;
const str = (value: unknown): string => (value === null || value === undefined ? "-" : String(value));

const listTable = (items: Row[]): string =>
  items.length === 0 ? "no items" : pad([
    ["item", "project", "node", "step", "waiting", "pr", "title"],
    ...items.map((item) => [str(item["item"]), str(item["project"]), str(item["node"]), str(item["step"]), str(item["waiting"]), str(item["pr"]), `${item["repository"] ? `[${str(item["repository"])} · ${str(item["checkout"])}] ` : ""}${short(str(item["title"]), 60)}`]),
  ]);

const showTable = (item: Row): string => {
  const steps = (item["steps"] as Row[] | undefined) ?? [];
  const vars = Object.entries((item["vars"] as Row | undefined) ?? {});
  return [
    `${str(item["item"])} ${str(item["title"])}`,
    `project ${str(item["project"])} · flow ${str(item["flow"])} · ${str(item["state"])} at ${str(item["node"])} · waiting ${str(item["waiting"])} · pr ${str(item["pr"])} · due ${str(item["due"])}`,
    ...(item["repository"] ? [`repository ${str(item["repository"])} · checkout ${str(item["checkout"])}`] : []),
    ...(item["evidence"] ? [`evidence ${str(item["evidence"])}`] : []),
    ...((item["waitsFor"] as string[] | undefined)?.length ? [`waits for ${(item["waitsFor"] as string[]).join(", ")}`] : []),
    "",
    pad([
      ["step", "node", "outcome", "started", "ended", "note"],
      ...steps.map((step) => [str(step["step"]), str(step["node"]), str(step["outcome"]), str(step["startedAt"]), str(step["endedAt"]), short(str(step["note"]), 60)]),
    ]),
    "",
    ...vars.map(([name, value]) => `${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`),
  ].join("\n");
};

/** One line for a write that went through: where the item is now. */
const summary = (value: Row): string => {
  if (value["recorded"] === true) return `recorded on ${str(value["step"])}`;
  const open = value["open"] as Row | null | undefined;
  const already = value["already"] as Row | undefined;
  const choices = value["repositories"];
  return [
    ...(already ? [`${str(already["step"])} was already closed with ${str(already["outcome"])} at ${str(already["endedAt"])}`] : []),
    `w${str(value["id"])} ${str(value["state"])} at ${str(value["node"])}${open ? `, open step ${str(open["id"])}` : ""}`,
    // What `add` took: the repository, or the ones its first step asks to choose from.
    ...(typeof value["repository"] === "string" ? [`repository ${value["repository"]}`]
      : Array.isArray(choices) ? [`repository not named yet: ${choices.join(", ")}; its first step asks which`] : []),
  ].join("\n");
};

/** `--goal`, `--goal-due` and `--issue`, shared by add and plan. */
const roadmapParams = (p: ReturnType<typeof parse>): Record<string, unknown> => {
  const goal = p.one("--goal");
  const goalDue = p.one("--goal-due");
  const issue = p.one("--issue");
  if (issue !== undefined && !/^\d+$/u.test(issue)) throw new Usage("--issue takes an issue number");
  return { ...(goal ? { goal } : {}), ...(goalDue ? { goalDue } : {}), ...(issue ? { issue: Number(issue) } : {}) };
};

const count = (value: string | undefined, name: string): number | undefined => {
  if (value === undefined) return undefined;
  if (!/^\d+$/u.test(value)) throw new Usage(`${name} takes a number`);
  return Number(value);
};

/** The brief as text: the projects within the budget, or the changes and the number to ask from next. */
const briefView = (value: Row): string => {
  if (Array.isArray(value["changes"])) return changesText(value["changes"] as BriefChange[], Number(value["omitted"]), Number(value["last"]));
  return `${briefText(value["projects"] as BriefProject[]).text}\n다음: agentctl work brief --since ${str(value["last"])}`;
};

const build = async (args: readonly string[], io: WorkCommandIo): Promise<{ method: string; params: Record<string, unknown>; json: boolean; view: "list" | "show" | "write" | "brief" }> => {
  const [sub, ...rest] = args;
  const request = async (value: string | undefined): Promise<string | undefined> => (value === "-" ? (await io.readStdin()).trim() : value);
  if (sub === "add") {
    const p = parse(rest, ["--project", "--repo", "--flow", "--due", "--request", "--goal", "--goal-due", "--issue", "--set"], ["--json"]);
    if (p.positional.length !== 1) throw new Usage("work add takes one title");
    const project = p.one("--project");
    const flow = p.one("--flow");
    if (project === undefined && flow !== "project") throw new Usage("work add needs --project");
    const repo = p.one("--repo");
    const due = p.one("--due");
    const text = await request(p.one("--request"));
    const set = Object.fromEntries(p.all("--set").map(setValue));
    return {
      method: "work.add",
      params: {
        title: p.positional[0], ...(project ? { project } : {}), ...(repo ? { repo } : {}), ...(flow ? { flow } : {}), ...(due ? { due } : {}), ...(text ? { request: text } : {}),
        ...roadmapParams(p), ...(Object.keys(set).length > 0 ? { set } : {}),
      },
      json: p.flag("--json"),
      view: "write",
    };
  }
  if (sub === "plan") {
    const p = parse(rest, ["--project", "--repo", "--flow", "--due", "--request", "--goal", "--goal-due", "--issue", "--before", "--after"], ["--json"]);
    if (p.positional.length !== 1) throw new Usage("work plan takes one title, or one item to move like w12");
    const before = p.one("--before");
    const moving = /^w\d+$/u.test(p.positional[0]!);
    if (moving) return { method: "work.plan", params: { item: p.positional[0], ...(before ? { before } : {}) }, json: p.flag("--json"), view: "write" };
    const project = p.one("--project");
    if (project === undefined) throw new Usage("work plan needs --project");
    const repo = p.one("--repo");
    const flow = p.one("--flow");
    const due = p.one("--due");
    const text = await request(p.one("--request"));
    const after = p.all("--after");
    return {
      method: "work.plan",
      params: {
        title: p.positional[0], project, ...(repo ? { repo } : {}), ...(flow ? { flow } : {}), ...(due ? { due } : {}), ...(text ? { request: text } : {}),
        ...(before ? { before } : {}), ...(after.length > 0 ? { after } : {}), ...roadmapParams(p),
      },
      json: p.flag("--json"),
      view: "write",
    };
  }
  if (sub === "start") {
    const p = parse(rest, [], ["--json"]);
    if (p.positional.length !== 1) throw new Usage("work start takes one item, like w12");
    return { method: "work.start", params: { item: p.positional[0] }, json: p.flag("--json"), view: "write" };
  }
  if (sub === "brief") {
    const p = parse(rest, ["--since", "--limit"], ["--json"]);
    if (p.positional.length !== 0) throw new Usage("work brief takes no item");
    const since = count(p.one("--since"), "--since");
    const limit = count(p.one("--limit"), "--limit");
    if (limit !== undefined && since === undefined) throw new Usage("--limit goes with --since");
    return { method: "work.brief", params: { ...(since === undefined ? {} : { since }), ...(limit === undefined ? {} : { limit }) }, json: p.flag("--json"), view: "brief" };
  }
  if (sub === "list") {
    const p = parse(rest, ["--project", "--waiting"], ["--json", "--all"]);
    if (p.positional.length !== 0) throw new Usage("work list takes no item");
    const project = p.one("--project");
    const waiting = p.one("--waiting");
    return { method: "work.list", params: { ...(project ? { project } : {}), ...(waiting ? { waiting } : {}), ...(p.flag("--all") ? { all: true } : {}) }, json: p.flag("--json"), view: "list" };
  }
  if (sub === "show") {
    const p = parse(rest, [], ["--json", "--full"]);
    if (p.positional.length !== 1) throw new Usage("work show takes one item, like w12");
    return { method: "work.show", params: { item: p.positional[0], ...(p.flag("--full") ? { full: true } : {}) }, json: p.flag("--json"), view: "show" };
  }
  if (sub === "edit") {
    const p = parse(rest, ["--request"], ["--json"]);
    if (p.positional.length !== 1) throw new Usage("work edit takes one item, like w12");
    const text = await request(p.one("--request"));
    if (!text) throw new Usage("work edit needs --request - or --request <text>");
    return { method: "work.edit", params: { item: p.positional[0], request: text }, json: p.flag("--json"), view: "write" };
  }
  if (sub === "drop") {
    const p = parse(rest, ["--why"], ["--json"]);
    if (p.positional.length !== 1) throw new Usage("work drop takes one item, like w12");
    const why = p.one("--why");
    return { method: "work.drop", params: { item: p.positional[0], ...(why ? { why } : {}) }, json: p.flag("--json"), view: "write" };
  }
  if (sub === "done") {
    const p = parse(rest, ["--set", "--note", "--written"], ["--json"]);
    if (p.positional.length !== 2) throw new Usage("work done takes a step and an outcome, like w12.3 ok");
    const set = Object.fromEntries(p.all("--set").map(setValue));
    const note = p.one("--note");
    const written = p.one("--written");
    return { method: "work.done", params: { step: p.positional[0], outcome: p.positional[1], ...(Object.keys(set).length > 0 ? { set } : {}), ...(note ? { note } : {}), ...(written ? { written } : {}) }, json: p.flag("--json"), view: "write" };
  }
  if (sub === "answer") {
    const p = parse(rest, ["--note", "--written"], ["--json"]);
    if (p.positional.length !== 1) throw new Usage("work answer takes good or change");
    const written = p.one("--written");
    if (!written) throw new Usage("work answer needs --written <time the owner wrote it>");
    const note = p.one("--note");
    return { method: "work.answer", params: { outcome: p.positional[0], written, ...(note ? { note } : {}) }, json: p.flag("--json"), view: "write" };
  }
  if (sub === "wait") {
    const p = parse(rest, ["--until", "--note"], ["--json"]);
    if (p.positional.length !== 1) throw new Usage("work wait takes one step, like w12.3");
    const until = p.one("--until");
    if (!until) throw new Usage("work wait needs --until <time>");
    const note = p.one("--note");
    return { method: "work.wait", params: { step: p.positional[0], until, ...(note ? { note } : {}) }, json: p.flag("--json"), view: "write" };
  }
  if (sub === "move") {
    const p = parse(rest, ["--why"], ["--json"]);
    if (p.positional.length !== 2) throw new Usage("work move takes a step and a node, like w12.3 build");
    const why = p.one("--why");
    return { method: "work.move", params: { step: p.positional[0], node: p.positional[1], ...(why ? { why } : {}) }, json: p.flag("--json"), view: "write" };
  }
  if (sub === "problem") {
    const p = parse(rest, [], ["--json"]);
    if (p.positional.length !== 2) throw new Usage("work problem takes a step and what does not work");
    return { method: "work.problem", params: { step: p.positional[0], text: p.positional[1] }, json: p.flag("--json"), view: "write" };
  }
  throw new Usage(sub === undefined ? "work needs a subcommand" : `unknown work subcommand: ${sub}`);
};

/** All of this process's standard input, for `--request -`. */
export const readAllStdin = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString("utf8");
};

/**
 * `work run`: the daemon says whether the step is open, then the command starts detached under its supervisor and this
 * returns at once with the log. With no daemon nothing starts: whether the step is open is the daemon's to say.
 */
const runCommand = async (args: readonly string[], io: WorkCommandIo): Promise<number> => {
  const separator = args.indexOf("--");
  const before = separator === -1 ? args : args.slice(0, separator);
  const argv = separator === -1 ? [] : args.slice(separator + 1);
  const json = before.includes("--json");
  const positional = before.filter((arg) => arg !== "--json");
  if (positional.length !== 1 || argv.length === 0) {
    io.stderr.write(`work run takes one step and a command after --, like w12.3 -- pnpm test\n\n${WORK_USAGE}\n`);
    return 2;
  }
  const answer = await exchange(io.socketPath, { method: "work.run", params: { step: positional[0] } });
  if ("unreachable" in answer) {
    io.stderr.write(`agentcpd is not running or not answering at ${io.socketPath} (${answer.unreachable}); nothing was started\n`);
    return 1;
  }
  if (!answer.allowed) {
    io.stdout.write(json ? `${JSON.stringify(answer, null, 2)}\n` : `refused (${answer.reasonCode}): ${answer.message ?? ""}\n`);
    return 1;
  }
  const started = await startWorkRun({ stateDir: dirname(io.socketPath), socketPath: io.socketPath, step: positional[0]!, argv, cwd: process.cwd() });
  io.stdout.write(json ? `${JSON.stringify({ step: positional[0], ...started }, null, 2)}\n` : `started ${started.id} on ${positional[0]}; log: ${started.log}\n`);
  return 0;
};

/** `work webhook`: the repository's hook, through the owner's `gh`, at the url in this machine's settings. */
const webhookCommand = async (args: readonly string[], io: WorkCommandIo): Promise<number> => {
  const remove = args.includes("--remove");
  const json = args.includes("--json");
  const positional = args.filter((arg) => arg !== "--remove" && arg !== "--json");
  if (positional.length !== 1 || !/^[^/\s]+\/[^/\s]+$/u.test(positional[0]!)) {
    io.stderr.write(`work webhook takes one repository, like owner/name\n\n${WORK_USAGE}\n`);
    return 2;
  }
  const stateDir = dirname(io.socketPath);
  const settings = new EngineSettings({ stateDir, onProblem: (problem) => io.stderr.write(`${problem}\n`) }).current();
  const url = settings.webhook?.url ?? null;
  if (url === null) {
    io.stderr.write(`${stateDir}/settings.json names no webhook url; set "webhook": { "port": <port>, "url": "https://…/github" }\n`);
    return 1;
  }
  const done = await configureRepositoryHook(ghWithInput("gh"), { repository: positional[0]!, url, secret: webhookSecret(stateDir), remove });
  if (!done.ok) {
    io.stderr.write(`${done.reason}\n`);
    return 1;
  }
  io.stdout.write(json ? `${JSON.stringify({ repository: positional[0], did: done.did }, null, 2)}\n` : `${done.did}\n`);
  return 0;
};

export const runWorkCommand = async (args: readonly string[], io: WorkCommandIo): Promise<number> => {
  if (args[0] === "help" || args[0] === "--help") {
    io.stdout.write(`${WORK_USAGE}\n`);
    return 0;
  }
  if (args[0] === "run") return runCommand(args.slice(1), io);
  if (args[0] === "webhook") return webhookCommand(args.slice(1), io);
  let built: Awaited<ReturnType<typeof build>>;
  try {
    built = await build(args, io);
  } catch (error) {
    if (!(error instanceof Usage)) throw error;
    io.stderr.write(`${error.message}\n\n${WORK_USAGE}\n`);
    return 2;
  }
  const answer = await exchange(io.socketPath, { method: built.method, params: built.params });
  if ("unreachable" in answer) {
    io.stderr.write(`agentcpd is not running or not answering at ${io.socketPath} (${answer.unreachable}); work commands go through the daemon\n`);
    if (built.method === "work.add" && answer.sent) io.stderr.write("the item may have been added; look at agentctl work list before adding it again\n");
    return 1;
  }
  if (built.json) {
    io.stdout.write(`${JSON.stringify(answer.allowed ? answer.value : answer, null, 2)}\n`);
    return answer.allowed ? 0 : 1;
  }
  if (!answer.allowed) {
    io.stdout.write(`refused (${answer.reasonCode}): ${answer.message ?? ""}\n`);
    return 1;
  }
  const value = answer.value;
  io.stdout.write(`${built.view === "list" ? listTable(value as Row[]) : built.view === "show" ? showTable(value as Row) : built.view === "brief" ? briefView(value as Row) : summary(value as Row)}\n`);
  return 0;
};
