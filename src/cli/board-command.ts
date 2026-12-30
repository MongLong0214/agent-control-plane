import { boardSummary, boardText, type Board } from "../flow/board.ts";
import { exchange, type WorkCommandIo } from "./work-command.ts";

/**
 * `agentctl board [<project>] [--json]` (docs/prd/FLOW_ENGINE_PRD.md §9.1): the board drawn from the ledger, through the
 * daemon's work socket like `agentctl work`. Korean text for a terminal, or the structure itself with `--json`; with no
 * project, one line per project.
 */

export const BOARD_USAGE = "agentctl board [<project id|name>] [--json]";

export const runBoardCommand = async (args: readonly string[], io: Omit<WorkCommandIo, "readStdin">): Promise<number> => {
  const json = args.includes("--json");
  const rest = args.filter((arg) => arg !== "--json");
  if (rest.length > 1 || rest.some((arg) => arg.startsWith("--"))) {
    io.stderr.write(`${BOARD_USAGE}\n`);
    return 2;
  }
  const answer = await exchange(io.socketPath, { method: "work.board", params: rest.length === 1 ? { project: rest[0] } : {} });
  if ("unreachable" in answer) {
    io.stderr.write(`agentcpd is not running or not answering at ${io.socketPath} (${answer.unreachable}); the board is drawn by the daemon\n`);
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
  const value = answer.value as Board | Board[];
  io.stdout.write(`${Array.isArray(value) ? (value.length === 0 ? "no projects" : value.map(boardSummary).join("\n")) : boardText(value)}\n`);
  return 0;
};
