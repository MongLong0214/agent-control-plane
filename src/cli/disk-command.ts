import { existsSync } from "node:fs";
import { createConnection } from "node:net";

import Database from "better-sqlite3";

import { DELETES_NOTHING, DiskLook, diskPorts, NAMED, size, type DiskView, type Folder, type Free } from "../disk/disk-look.ts";

/**
 * `agentctl disk` (docs/prd/FLOW_ENGINE_PRD.md §9.4): free space, each project's largest folders, and what it wrote under
 * `clean:`, apart. `--free` reads free space alone, by the
 * same rule but here and not through the daemon. The rest is one JSON line to `agentcpd.work.sock`, like `agentctl work`; no token is read.
 */

export const DISK_USAGE = `agentctl disk --free [--json]  free space alone, at once and without the daemon
agentctl disk [--json]  free space, each project's largest folders, and what it wrote under clean:; it measures every
                        folder and can take longer than half an hour
${DELETES_NOTHING}`;

// A look measures one folder at a time at low priority; it may take long.
const DISK_TIMEOUT_MS = 60 * 60 * 1000;

export interface DiskCommandIo {
  socketPath: string;
  databasePath: string;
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

const rows = (title: string, list: Folder[]): string[] =>
  list.length === 0 ? [`  ${title}: none`] : [`  ${title}:`, ...list.map((row) => `  ${(row.bytes === null ? "" : size(row.bytes)).padStart(9)}  ${row.path}  ${row.note ?? ""}`.trimEnd())];

const freeLine = (free: Free | null): string =>
  free === null ? "free space: cannot be read" : `free space: ${size(free.free)} of ${size(free.total)} (${(free.ratio * 100).toFixed(1)}%) at ${free.path}`;

// What a project named stays apart from the largest folders and is never added up: it is the project's word, not space to be won.
const render = (view: DiskView): string => [
  freeLine(view.free),
  DELETES_NOTHING,
  ...view.projects.flatMap((project) => [
    project.projectId,
    ...rows("largest folders", project.largest),
    ...rows(NAMED, project.named),
    ...(project.skipped.length > 0 ? rows("not looked at", project.skipped) : []),
  ]),
].join("\n");

/**
 * Free space as the look and its warning read it, the least of the registered checkouts' filesystems, from the database, which it never writes.
 * With no daemon the database stands without its -wal and -shm files. A read-only connection would make them and leave them
 * there, and `agentcpd-state` refuses such a database; one that may write takes them away again when it closes.
 */
const freeNow = async (databasePath: string): Promise<Free | null> => {
  let db: Database.Database;
  try {
    db = new Database(databasePath, { readonly: existsSync(`${databasePath}-wal`), fileMustExist: true });
  } catch {
    return null;
  }
  try {
    db.pragma("query_only = ON");
    return await new DiskLook({ db: { all: <T>(sql: string, params: readonly unknown[] = []): T[] => db.prepare(sql).all(...params) as T[] }, ports: diskPorts() }).free();
  } catch {
    return null;
  } finally {
    db.close();
  }
};

export const runDiskCommand = async (args: readonly string[], io: DiskCommandIo): Promise<number> => {
  const json = args.includes("--json");
  const freeOnly = args.includes("--free");
  const rest = args.filter((arg) => arg !== "--json" && arg !== "--free");
  if (rest[0] === "help" || rest[0] === "--help") {
    io.stdout.write(`${DISK_USAGE}\n`);
    return 0;
  }
  if (rest.length > 0) {
    io.stderr.write(`unknown disk arguments: ${rest.join(" ")}\n\n${DISK_USAGE}\n`);
    return 2;
  }
  if (freeOnly) {
    const free = await freeNow(io.databasePath);
    io.stdout.write(`${json ? JSON.stringify({ free }, null, 2) : freeLine(free)}\n`);
    return free === null ? 1 : 0;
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
