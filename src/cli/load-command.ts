import { createConnection } from "node:net";

/**
 * `agentctl load` (docs/prd/FLOW_ENGINE_PRD.md §9.3): what runs, what waits and why, the machine and today's waits, and the
 * settings the CEO changes at run time. One JSON line to `agentcpd.work.sock`; it never opens the database.
 */

export const LOAD_USAGE = `agentctl load                              running, waiting with the reason, the machine, today's waits
agentctl load set at_once=<n>
agentctl load project <id|name|none> [priority=<n>] [cap=<n>|cap=none]   a smaller priority goes first; none is
                                           the jobs of no project
agentctl load move <job> first
agentctl load hold [<id|name|none>]        new jobs of every project, or of one
agentctl load release [<id|name|none>]
agentctl load stop <job>                   only a job started with HEAVY_REDO=1
  every one takes --json; no token is read`;

const TIMEOUT_MS = 30_000;

export interface LoadCommandIo {
  socketPath: string;
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
}

interface Answer {
  allowed: boolean;
  reasonCode: string;
  message?: string;
  value?: unknown;
}

class Usage extends Error {}

const exchange = (socketPath: string, request: { method: string; params: Record<string, unknown> }): Promise<Answer | { unreachable: string }> =>
  new Promise((resolve) => {
    const socket = createConnection(socketPath);
    let received = "";
    let done = false;
    const finish = (answer: Answer | { unreachable: string }): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(answer);
    };
    const timer = setTimeout(() => finish({ unreachable: `no answer within ${TIMEOUT_MS / 1000}s` }), TIMEOUT_MS);
    timer.unref();
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk: string) => {
      received += chunk;
      const boundary = received.indexOf("\n");
      if (boundary === -1) return;
      try {
        finish(JSON.parse(received.slice(0, boundary)) as Answer);
      } catch {
        finish({ unreachable: "the daemon's answer is not JSON" });
      }
    });
    socket.once("error", (error: NodeJS.ErrnoException) => finish({ unreachable: error.code ?? error.message }));
    socket.once("close", () => finish({ unreachable: "the socket closed before an answer" }));
  });

const count = (raw: string, name: string): number => {
  if (!/^\d+$/u.test(raw)) throw new Usage(`${name} takes a whole number, not ${raw}`);
  return Number(raw);
};

const build = (args: readonly string[]): { method: string; params: Record<string, unknown> } => {
  const [sub, ...rest] = args;
  if (sub === undefined) return { method: "load.status", params: {} };
  if (sub === "set") {
    const [pair, ...more] = rest;
    const match = /^at_once=(.+)$/u.exec(pair ?? "");
    if (!match || more.length > 0) throw new Usage("load set takes at_once=<n>");
    return { method: "load.set", params: { at_once: count(match[1]!, "at_once") } };
  }
  if (sub === "project") {
    const [project, ...pairs] = rest;
    if (project === undefined || pairs.length === 0) throw new Usage("load project takes a project and priority=<n> or cap=<n|none>");
    const params: Record<string, unknown> = { project };
    for (const pair of pairs) {
      const [key, raw] = pair.split("=", 2) as [string, string | undefined];
      if (key === "priority" && raw !== undefined) params["priority"] = count(raw, "priority");
      else if (key === "cap" && raw !== undefined) params["cap"] = raw === "none" ? null : count(raw, "cap");
      else throw new Usage(`load project takes priority=<n> and cap=<n|none>, not ${pair}`);
    }
    return { method: "load.project", params };
  }
  if (sub === "move") {
    if (rest.length !== 2 || rest[1] !== "first") throw new Usage("load move takes a job and first, like j1234 first");
    return { method: "load.move", params: { job: rest[0] } };
  }
  if (sub === "hold" || sub === "release") {
    if (rest.length > 1) throw new Usage(`load ${sub} takes at most one project`);
    return { method: `load.${sub}`, params: rest[0] === undefined ? {} : { project: rest[0] } };
  }
  if (sub === "stop") {
    if (rest.length !== 1) throw new Usage("load stop takes one job");
    return { method: "load.stop", params: { job: rest[0] } };
  }
  throw new Usage(`unknown load subcommand: ${sub}`);
};

type Row = Record<string, unknown>;
const str = (value: unknown): string => (value === null || value === undefined ? "-" : String(value));
const gb = (bytes: unknown): string => (typeof bytes === "number" ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : "?");

const table = (rows: string[][]): string => {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => `  ${row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]!))).join("  ")}`).join("\n");
};

/** What `agentctl load` and `heavy --status` print. */
export const statusText = (status: Row): string => {
  const running = (status["running"] as Row[] | undefined) ?? [];
  const waiting = (status["waiting"] as Row[] | undefined) ?? [];
  const settings = (status["settings"] as Row | undefined) ?? {};
  const machine = status["machine"] as Row | null | undefined;
  const today = (status["today"] as Row | undefined) ?? {};
  const projects = Object.entries((settings["projects"] as Record<string, Row> | undefined) ?? {});
  return [
    `running ${running.length} of ${str(settings["atOnce"])} at once`,
    ...(running.length === 0 ? [] : [table([
      ["job", "project", "kind", "seconds", "footprint", "expects", "redo"],
      ...running.map((job) => [str(job["job"]), str(job["project"] ?? "none"), str(job["kind"]), str(job["seconds"]), gb(job["footprint"]), gb(job["expectedPeak"]), job["redo"] ? "yes" : "no"]),
    ])]),
    `waiting ${waiting.length}`,
    ...(waiting.length === 0 ? [] : [table([
      ["job", "project", "kind", "seconds", "expects", "reason"],
      ...waiting.map((job) => [str(job["job"]), str(job["project"] ?? "none"), str(job["kind"]), str(job["seconds"]), gb(job["expectedPeak"]), str(job["reason"])]),
    ])]),
    machine
      ? `machine: free ${gb(machine["free"])}, pressure ${str(machine["pressure"])}, swap grew ${gb(machine["swapGrowth"])} in 10 minutes, CPU idle ${typeof machine["idle"] === "number" ? `${Math.round(machine["idle"] * 100)}%` : "not known yet"}`
      : "machine: no reading yet",
    `today: ${str(today["jobs"])} jobs, ${str(today["waits"])} waited over a minute (${str(today["waited"])} s in all, longest ${str(today["longest"])} s), ${str(today["failures"])} failed`,
    ...((today["why"] as Row[] | undefined) ?? []).map((row) => `  ${str(row["n"])} × ${str(row["why"])}`),
    `settings: at_once=${str(settings["atOnce"])}${settings["holdAll"] ? ", every project held" : ""}${(settings["order"] as string[] | undefined)?.length ? `, first: ${(settings["order"] as string[]).join(" ")}` : ""}`,
    ...projects.map(([project, load]) => `  ${project}: priority=${str(load["priority"])} cap=${load["cap"] === null ? "none" : str(load["cap"])}${load["held"] ? " held" : ""}`),
  ].join("\n");
};

export const runLoadCommand = async (args: readonly string[], io: LoadCommandIo): Promise<number> => {
  if (args[0] === "help" || args[0] === "--help") {
    io.stdout.write(`${LOAD_USAGE}\n`);
    return 0;
  }
  const json = args.includes("--json");
  let request: ReturnType<typeof build>;
  try {
    request = build(args.filter((arg) => arg !== "--json"));
  } catch (error) {
    if (!(error instanceof Usage)) throw error;
    io.stderr.write(`${error.message}\n\n${LOAD_USAGE}\n`);
    return 2;
  }
  const answer = await exchange(io.socketPath, request);
  if ("unreachable" in answer) {
    io.stderr.write(`agentcpd is not running or not answering at ${io.socketPath} (${answer.unreachable}); load commands go through the daemon\n`);
    return 1;
  }
  if (json) {
    io.stdout.write(`${JSON.stringify(answer.allowed ? answer.value : answer, null, 2)}\n`);
    return answer.allowed ? 0 : 1;
  }
  if (!answer.allowed) {
    io.stdout.write(`refused (${answer.reasonCode}): ${answer.message ?? ""}\n`);
    return 1;
  }
  const value = answer.value as Row;
  io.stdout.write(`${request.method === "load.status" ? statusText(value) : `changed: ${str(value["changed"])}`}\n`);
  return 0;
};
