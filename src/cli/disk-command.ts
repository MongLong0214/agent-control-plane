import { createConnection } from "node:net";

import { DELETES_NOTHING, size, type DiskView, type Folder } from "../disk/disk-look.ts";

/**
 * `agentctl disk` (docs/prd/FLOW_ENGINE_PRD.md §9.4): free space, each project's largest folders, and the paths it names under
 * `clean:`, candidates and left out. One JSON line to `agentcpd.work.sock`, like `agentctl work`; no token is read.
 */

export const DISK_USAGE = `agentctl disk [--json]  free space, each project's largest folders, and the paths it names under clean:
${DELETES_NOTHING}`;

// A look measures one folder at a time at low priority; it may take long.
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

const exchange = (socketPath: string): Promise<Answer | { unreachable: string }> =>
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
    socket.once("connect", () => socket.write(`${JSON.stringify({ method: "disk.show", params: {} })}\n`));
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

const rows = (title: string, list: Folder[], candidate = ""): string[] =>
  list.length === 0 ? [`  ${title}: none`] : [`  ${title}:`, ...list.map((row) => `  ${(row.bytes === null ? "" : size(row.bytes)).padStart(9)}  ${row.path}  ${row.why ?? candidate}`.trimEnd())];

const render = (view: DiskView): string => [
  view.free === null ? "free space: cannot be read" : `free space: ${size(view.free.free)} of ${size(view.free.total)} (${(view.free.ratio * 100).toFixed(1)}%) at ${view.free.path}`,
  DELETES_NOTHING,
  ...view.projects.flatMap((project) => [
    project.projectId ?? "(no project)",
    ...rows("largest folders", project.largest, "a candidate"),
    ...rows("candidates", project.candidates),
    ...rows("left out", project.left),
  ]),
].join("\n");

export const runDiskCommand = async (args: readonly string[], io: DiskCommandIo): Promise<number> => {
  const json = args.includes("--json");
  const rest = args.filter((arg) => arg !== "--json");
  if (rest[0] === "help" || rest[0] === "--help") {
    io.stdout.write(`${DISK_USAGE}\n`);
    return 0;
  }
  if (rest.length > 0) {
    io.stderr.write(`unknown disk arguments: ${rest.join(" ")}\n\n${DISK_USAGE}\n`);
    return 2;
  }
  const answer = await exchange(io.socketPath);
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
  io.stdout.write(`${render(answer.value as DiskView)}\n`);
  return 0;
};
