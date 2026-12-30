import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";

import { defaultFlowsDir } from "../flow/flow-file.ts";
import { addCase, readPull } from "../exam/add.ts";
import { defaultCasesDir } from "../exam/case.ts";
import { runCheck } from "../exam/check.ts";
import { findCheckout } from "../exam/copy.ts";
import { HarnessLog } from "../exam/log.ts";
import { modelChoice } from "../exam/model.ts";
import { ExamError, git, stopStartedJobs } from "../exam/proc.ts";
import { failedPractice, propose, readCandidate } from "../exam/propose.ts";
import { DEFAULT_MINUTES, ExamRun } from "../exam/run.ts";

/**
 * `agentctl exam` (docs/prd/FLOW_ENGINE_PRD.md §10, §12; ADR-0014). The exam calls models, so nothing starts it by itself:
 * only this command. Needs no daemon and no token; reads and writes `<state dir>/exam/` and, for a candidate, harness_log.
 */

export const EXAM_USAGE = `agentctl exam check [<case>]            a case counts when its grader fails at the start and passes on the answer
agentctl exam add <pr> [--repo <checkout>] [--id <id>]
                                         a build case from a merged pull request, for a person to read over
agentctl exam run [--candidate <diff>] [--cases <a,b>] [--times 3] [--parallel 2] [--model <m>] [--effort <e>] [--minutes ${DEFAULT_MINUTES}] [--json]
                                         the present harness and, with a candidate, the changed one on the practice
                                         cases first and the held_out ones only if it did better there; cases settled
                                         after three runs rest; prints the expected cost first; the same command after a
                                         stop goes on where it stopped
agentctl exam propose [--model <m>] [--effort <e>]
                                         one model run that writes one candidate change from the failed practice cases
agentctl exam log [--json]               every candidate measured, kept or not
`;

export interface ExamIo {
  stateDir: string;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

const flags = (args: string[]): { positional: string[]; values: Map<string, string>; switches: Set<string> } => {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (arg === "--json") switches.add(arg);
    else if (arg.startsWith("--")) {
      const value = args[at + 1];
      if (value === undefined) throw new ExamError(`${arg} needs a value`);
      values.set(arg, value);
      at += 1;
    } else positional.push(arg);
  }
  return { positional, values, switches };
};

const positiveInt = (values: Map<string, string>, name: string, fallback: number): number => {
  const raw = values.get(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new ExamError(`${name} takes a whole number of 1 or more`);
  return value;
};

/** A checkout ACP registered for `owner/name`, read from its database; null without one. */
const registeredCheckout = (databasePath: string) => (repository: string): string | null => {
  if (!existsSync(databasePath)) return null;
  try {
    const db = new Database(databasePath, { readonly: true, fileMustExist: true });
    try {
      const row = db.prepare(`SELECT checkout_path FROM repositories WHERE lower(identity) LIKE '%' || lower(?) AND retired_at IS NULL
        ORDER BY created_at DESC LIMIT 1`).get(repository) as { checkout_path: string } | undefined;
      return row?.checkout_path ?? null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
};

const readAudit = (databasePath: string): { problems: string[]; moves: string[] } => {
  if (!existsSync(databasePath)) return { problems: [], moves: [] };
  try {
    const db = new Database(databasePath, { readonly: true, fileMustExist: true });
    try {
      const rows = db.prepare(`SELECT kind, evidence_json FROM audit_events WHERE kind IN ('WORK_PROBLEM', 'WORK_MOVED')
        ORDER BY event_id DESC LIMIT 200`).all() as { kind: string; evidence_json: string }[];
      const problems: string[] = [];
      const moves: string[] = [];
      for (const row of rows.reverse()) {
        const evidence = JSON.parse(row.evidence_json) as Record<string, unknown>;
        if (row.kind === "WORK_PROBLEM") problems.push(`${String(evidence["node"])}: ${String(evidence["problem"])}`);
        else if (evidence["reason"]) moves.push(`${String(evidence["from"])} -> ${String(evidence["to"])}: ${String(evidence["reason"])}`);
      }
      return { problems, moves };
    } finally {
      db.close();
    }
  } catch {
    return { problems: [], moves: [] };
  }
};

export const runExamCommand = async (args: string[], io: ExamIo): Promise<number> => {
  const say = (line: string): void => void io.stdout.write(`${line}\n`);
  const [sub, ...rest] = args;
  const databasePath = join(io.stateDir, "state.sqlite");
  const casesDir = defaultCasesDir();
  // An exam kept apart from the live state (ACP_STATE_DIR) still finds the checkouts this Mac's ACP registered; it only reads them.
  const live = join(homedir(), ".agent-control-plane", "state.sqlite");
  const registered = (repository: string): string | null =>
    registeredCheckout(databasePath)(repository) ?? (live === databasePath ? null : registeredCheckout(live)(repository));
  const checkout = (repository: string): string | null => findCheckout(repository, casesDir, registered);
  try {
    const { positional, values, switches } = flags(rest);
    const choice = modelChoice(values.get("--model"), values.get("--effort"));
    if (sub === "check") {
      const results = await runCheck({ stateDir: io.stateDir, casesDir, caseId: positional[0] ?? null, checkout, out: say });
      return results.every((one) => one.ok) ? 0 : 1;
    }
    if (sub === "add") {
      const pr = Number(positional[0]);
      if (!Number.isInteger(pr) || pr < 1) throw new ExamError("usage: agentctl exam add <pr> [--repo <checkout>] [--id <id>]");
      const repo = values.get("--repo") ?? git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
      const pull = readPull(repo, pr);
      addCase({ checkout: repo, casesDir, pull, itemRequest: itemRequest(databasePath, pull.repository, pr), ...(values.has("--id") ? { id: values.get("--id")! } : {}), out: say });
      return 0;
    }
    if (sub === "run") {
      const candidatePath = values.get("--candidate");
      const candidate = candidatePath === undefined ? null : readCandidate(candidatePath);
      const log = candidate === null ? null : new HarnessLog(databasePath);
      const out = switches.has("--json") ? (line: string) => void io.stderr.write(`${line}\n`) : say;
      const stop = (): void => {
        stopStartedJobs();
        process.exit(130);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      try {
        const report = await new ExamRun({
          stateDir: io.stateDir, casesDir, flowsDir: defaultFlowsDir(), candidate,
          caseIds: values.has("--cases") ? values.get("--cases")!.split(",").map((id) => id.trim()).filter(Boolean) : null,
          times: positiveInt(values, "--times", 3), parallel: positiveInt(values, "--parallel", 2), choice,
          minutes: positiveInt(values, "--minutes", DEFAULT_MINUTES), attempts: 3, checkout, out, log, checkSandbox: true,
        }).run();
        if (switches.has("--json")) say(JSON.stringify(report, null, 2));
        return report.verdict === null ? 1 : 0;
      } finally {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        log?.close();
      }
    }
    if (sub === "propose") {
      const audit = readAudit(databasePath);
      const earlier = existsSync(databasePath) ? (() => {
        try {
          const log = new HarnessLog(databasePath, { readonly: true });
          try {
            // The outcome as kept or not and why, never the cases behind it: held_out stays unseen.
            return log.list().map((entry) => ({
              problem: entry.problem, change: entry.change, predicted: entry.predicted, kept: entry.kept,
              why: (entry.observed as { why?: string } | null)?.why ?? null,
            }));
          } finally {
            log.close();
          }
        } catch {
          return [];
        }
      })() : [];
      await propose({
        stateDir: io.stateDir, flowsDir: defaultFlowsDir(), choice, minutes: positiveInt(values, "--minutes", 60), out: say,
        inputs: { failedPractice: failedPractice(io.stateDir, casesDir), problems: audit.problems, moves: audit.moves, earlier },
      });
      return 0;
    }
    if (sub === "log") {
      const log = new HarnessLog(databasePath, { readonly: true });
      try {
        const entries = log.list();
        if (switches.has("--json")) say(JSON.stringify(entries, null, 2));
        else if (entries.length === 0) say("no candidate measured yet");
        else for (const entry of entries) {
          say(`#${entry.id} ${entry.at} ${entry.kept === null ? "not decided" : entry.kept ? "kept" : "not kept"}: ${entry.problem}`);
          say(`  predicted: ${entry.predicted}`);
          const observed = entry.observed as { why?: string; present?: unknown; candidate?: unknown } | null;
          if (observed !== null) say(`  observed: ${observed.why ?? ""} present ${JSON.stringify(observed.present)} candidate ${JSON.stringify(observed.candidate)}`);
        }
      } finally {
        log.close();
      }
      return 0;
    }
    io.stdout.write(EXAM_USAGE);
    return sub === undefined || sub === "help" || sub === "--help" ? 0 : 1;
  } catch (error) {
    if (!(error instanceof ExamError)) throw error;
    io.stderr.write(`exam: ${error.message}\n`);
    return 1;
  }
};

/** The request of the ledger item linked to the pull request, when ACP has one. */
const itemRequest = (databasePath: string, repository: string, pr: number): string | null => {
  if (!existsSync(databasePath)) return null;
  try {
    const db = new Database(databasePath, { readonly: true, fileMustExist: true });
    try {
      const row = db.prepare(`SELECT w.request FROM work_items w JOIN repositories r ON r.repository_id = w.repository_id
        WHERE w.pr_number = ? AND lower(r.identity) LIKE '%' || lower(?) LIMIT 1`).get(pr, repository) as { request: string } | undefined;
      return row?.request ?? null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
};

