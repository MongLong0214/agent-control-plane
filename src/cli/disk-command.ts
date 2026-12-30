import { createConnection } from "node:net";

/**
 * `agentctl disk` (docs/prd/FLOW_ENGINE_PRD.md §9.4): free space, what the next clean-up would remove and what it skips;
 * `agentctl disk clean` runs it now. One JSON line to `agentcpd.work.sock`, like `agentctl work`; no token is read.
 */

export const DISK_USAGE = `agentctl disk [--json]        free space, what the next clean-up would remove, what it skips and why
agentctl disk clean [--json]  run the clean-up now`;

// A run measures and removes one folder at a time at low priority; it may take long.
const DISK_TIMEOUT_MS = 60 * 60 * 1000;

export interface DiskCommandIo {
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

interface Row {
  path: string;
  kind?: string;
  bytes?: number | null;
  reason?: string;
}

interface Shown {
  free: { path: string; free: number; total: number; ratio: number } | null;
  removals: Row[];
  skips: Row[];
  removed?: Row[];
  asked?: string[];
}

const exchange = (socketPath: string, method: string): Promise<Answer | { unreachable: string }> =>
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
    const timer = setTimeout(() => finish({ unreachable: `no answer within ${DISK_TIMEOUT_MS / 60_000} minutes` }), DISK_TIMEOUT_MS);
    timer.unref();
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(`${JSON.stringify({ method, params: {} })}\n`));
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

const size = (bytes: number | null | undefined): string => {
  if (bytes === null || bytes === undefined) return "?";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
};

const rows = (title: string, list: Row[], cell: (row: Row) => string): string[] =>
  list.length === 0 ? [`${title}: nothing`] : [`${title}:`, ...list.map((row) => `  ${cell(row)}  ${row.path}`)];

const render = (shown: Shown, ran: boolean): string => {
  const free = shown.free === null ? "free space: cannot be read" : `free space: ${size(shown.free.free)} of ${size(shown.free.total)} (${(shown.free.ratio * 100).toFixed(1)}%) at ${shown.free.path}`;
  const sized = (row: Row): string => `${size(row.bytes).padStart(9)} ${(row.kind ?? "").padEnd(8)}`;
  return [
    free,
    ...(ran ? rows("removed", shown.removed ?? [], sized) : rows("would remove", shown.removals, sized)),
    ...shown.skips.flatMap((row) => [`skip  ${row.path}`, `      ${row.reason ?? ""}`]),
    ...(shown.asked && shown.asked.length > 0 ? [`asked the CTOs: ${shown.asked.join(", ")}`] : []),
  ].join("\n");
};

export const runDiskCommand = async (args: readonly string[], io: DiskCommandIo): Promise<number> => {
  const json = args.includes("--json");
  const rest = args.filter((arg) => arg !== "--json");
  if (rest[0] === "help" || rest[0] === "--help") {
    io.stdout.write(`${DISK_USAGE}\n`);
    return 0;
  }
  if (rest.length > 1 || (rest.length === 1 && rest[0] !== "clean")) {
    io.stderr.write(`unknown disk arguments: ${rest.join(" ")}\n\n${DISK_USAGE}\n`);
    return 2;
  }
  const ran = rest[0] === "clean";
  const answer = await exchange(io.socketPath, ran ? "disk.clean" : "disk.show");
  if ("unreachable" in answer) {
    io.stderr.write(`agentcpd is not running or not answering at ${io.socketPath} (${answer.unreachable}); disk commands go through the daemon\n`);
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
  io.stdout.write(`${render(answer.value as Shown, ran)}\n`);
  return 0;
};
