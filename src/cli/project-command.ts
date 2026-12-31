import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

import { createCto } from "../project/cto-create.ts";
import { createProject } from "../project/github-project.ts";
import { readProjectFile } from "../project/project-file.ts";
import { exec, StepFailed } from "../project/tools.ts";
import { runWorkCommand } from "./work-command.ts";

/**
 * `agentctl project create <file>` and `agentctl cto create <file>` (docs/prd/FLOW_ENGINE_PRD.md §6.4, §12): the two `run`
 * steps of the project flow, and commands anyone may run by hand. No token. One line per part on stdout; a refusal or a
 * failed part on stderr and exit 1, and running the same command again goes on from there. A file that cannot be used
 * exits 2 and names every mistake. Run by the engine for an item of the project flow, ACP_WORK_PROJECT is that item's project
 * by its id, which both commands make whatever the file names: `work add --flow project "<name>"` registered it under the
 * item's title. One not there, or retired, makes nothing.
 */

/** The project of the engine's item a run is for. */
const itemProject = (): { project?: string } => (process.env["ACP_WORK_PROJECT"] ? { project: process.env["ACP_WORK_PROJECT"] } : {});

export interface ProjectCommandIo {
  databasePath: string;
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
}

const USAGE = "usage: agentctl project create <file> | agentctl cto create <file>";

const fileOf = (args: readonly string[], io: ProjectCommandIo): ReturnType<typeof readProjectFile> | null => {
  if (args.length !== 1) {
    io.stderr.write(`${USAGE}\n`);
    return null;
  }
  const read = readProjectFile(args[0]!);
  if (!read.ok) io.stderr.write(`the project file cannot be used:\n${read.problems.map((problem) => `- ${problem}`).join("\n")}\n`);
  return read;
};

const failed = (error: unknown, io: ProjectCommandIo): number => {
  // One line, the last: what is not done, and that a second run goes on.
  io.stderr.write(`${error instanceof StepFailed ? error.message : `stopped: ${error instanceof Error ? error.message : String(error)}`}; running the same command again goes on from here\n`);
  return 1;
};

export const runProjectCreate = async (args: readonly string[], io: ProjectCommandIo): Promise<number> => {
  const read = fileOf(args, io);
  if (read === null) return 2;
  if (!read.ok) return 2;
  const stateDir = dirname(io.databasePath);
  try {
    await createProject(read.file, {
      run: exec,
      say: (line) => io.stdout.write(`${line}\n`),
      stateDir,
      databasePath: io.databasePath,
      ...itemProject(),
      webhookAddress: () => {
        try {
          const settings = JSON.parse(readFileSync(join(stateDir, "settings.json"), "utf8")) as { webhook?: { url?: unknown } };
          return typeof settings.webhook?.url === "string" && settings.webhook.url !== "";
        } catch {
          return false;
        }
      },
      webhook: async (repository) => {
        let said = "";
        const buffer = { write: (text: string) => (said += text) };
        const code = await runWorkCommand(["webhook", repository], {
          socketPath: join(stateDir, "agentcpd.work.sock"), stdout: buffer, stderr: buffer, readStdin: async () => "",
        });
        return { ok: code === 0, detail: said.trim().split("\n")[0] ?? "" };
      },
    });
    return 0;
  } catch (error) {
    return failed(error, io);
  }
};

export const runCtoCreate = async (args: readonly string[], io: ProjectCommandIo): Promise<number> => {
  const read = fileOf(args, io);
  if (read === null) return 2;
  if (!read.ok) return 2;
  try {
    await createCto(read.file, read.notes, {
      run: exec,
      say: (line) => io.stdout.write(`${line}\n`),
      home: process.env["HOME"] ?? homedir(),
      stateDir: dirname(io.databasePath),
      databasePath: io.databasePath,
      env: process.env,
      ...itemProject(),
    });
    return 0;
  } catch (error) {
    return failed(error, io);
  }
};
