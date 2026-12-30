import { execFile } from "node:child_process";

import type { Clock } from "../core/clock.ts";
import { parseGitHubIdentity } from "../core/ids.ts";
import type { Db } from "../db/database.ts";
import type { WorkEffect, WorkItem, WorkLedger } from "./ledger.ts";

/**
 * Notices to the owner (docs/prd/FLOW_ENGINE_PRD.md §9, §13.10): the effects `tell_done`, `tell_dropped`, `tell_merged`,
 * `tell_stuck`, `tell_problem` and `tell_late`, one Telegram message each through `hermes send`. No model is called.
 *
 * Each effect is started before it is sent and finished after the send succeeded; one found started after a restart is sent
 * again, since a second notice is better than none. A send that fails is tried again after a pause that grows to 15 minutes,
 * and each distinct reason is reported once. A stuck or late notice whose step or item ended before it went out is dropped.
 */

export const NOTICE_KINDS: ReadonlySet<string> = new Set(["tell_done", "tell_dropped", "tell_merged", "tell_stuck", "tell_problem", "tell_late"]);

/** What a send answered: null when it went out, else why not. */
export type NoticeSend = (program: string, text: string) => Promise<string | null>;

const SEND_TIMEOUT_MS = 60_000;
const MAX_CHARACTERS = 900;
const FIRST_PAUSE_MS = 30_000;
const LONGEST_PAUSE_MS = 15 * 60_000;

/** `hermes send --to telegram --quiet` by `execFile`, the text on stdin. */
export const hermesSend: NoticeSend = (program, text) =>
  new Promise((resolve) => {
    const child = execFile(program, ["send", "--to", "telegram", "--quiet"], { timeout: SEND_TIMEOUT_MS, encoding: "utf8", windowsHide: true }, (error, _stdout, stderr) => {
      if (error === null) return resolve(null);
      const e = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
      const said = String(stderr ?? "").trim().split("\n").find((line) => line.trim() !== "")?.slice(0, 200) ?? "";
      resolve(e.code === "ENOENT" ? `${program} was not found`
        : e.killed === true || e.signal ? `no answer within ${SEND_TIMEOUT_MS / 1000}s`
          : `hermes send exited ${String(e.code ?? "by a signal")}${said ? `: ${said}` : ""}`);
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(text);
  });

const pad = (n: number): string => String(n).padStart(2, "0");

/** `12-30 18:00` in this machine's time. */
const shortTime = (iso: string): string => {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
};

const duration = (minutes: number): string => {
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours}시간 ${minutes % 60}분` : `${minutes}분`;
};

/** Keeps the first and last lines and as much of the middle as fits in `limit`. */
const fit = (lines: string[], limit: number): string => {
  const whole = lines.join("\n");
  if (whole.length <= limit) return whole;
  const first = lines[0]!.slice(0, limit - 40);
  const last = lines[lines.length - 1]!;
  const room = limit - first.length - last.length - 4;
  const middle = lines.slice(1, -1).join("\n");
  return [first, ...(room > 1 ? [`${middle.slice(0, room - 1)}…`] : []), last].join("\n");
};

export class OwnerNotices {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #ledger: WorkLedger;
  readonly #program: () => string;
  readonly #send: NoticeSend;
  readonly #onProblem: (problem: string) => void;
  /** Failed sends by effect: how many in a row and when the next try is due. */
  readonly #retry = new Map<number, { failures: number; at: number }>();
  readonly #reported = new Set<string>();
  #running: Promise<number> | null = null;
  #stopped = false;

  constructor({ db, clock, ledger, program, send = hermesSend, onProblem = (problem) => process.stderr.write(`work: ${problem}\n`) }: {
    db: Db;
    clock: Clock;
    ledger: WorkLedger;
    /** The `hermes` program, read for every send: the settings may change it. */
    program: () => string;
    send?: NoticeSend;
    onProblem?: (problem: string) => void;
  }) {
    this.#db = db;
    this.#clock = clock;
    this.#ledger = ledger;
    this.#program = program;
    this.#send = send;
    this.#onProblem = onProblem;
  }

  /** Sends every notice that is due; a call during a run waits for that run. Answers how many went out. */
  run(): Promise<number> {
    if (this.#stopped) return Promise.resolve(0);
    this.#running ??= this.#runOnce().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  /**
   * No more sends, and nothing more written: a send in flight is left to finish on its own, and its effect, still
   * `started`, goes out again after the next start.
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    const running = this.#running;
    if (running !== null) await Promise.race([running.catch(() => 0), new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
  }

  async #runOnce(): Promise<number> {
    let sent = 0;
    for (const effect of this.#ledger.pendingEffects()) {
      if (this.#stopped) break;
      // A late notice of an item that waits for others with no step of its own is kept on a step of an item it waits for.
      const late = effect.kind.startsWith("tell_late:");
      if (!NOTICE_KINDS.has(effect.kind) && !late) continue;
      const retry = this.#retry.get(effect.id);
      if (retry !== undefined && retry.at > this.#clock.now().getTime()) continue;
      const item = this.#ledger.get(late ? String(effect.input["item"] ?? "") : effect.itemId);
      // Asked again before every send, a retry and a resend after a restart too: what is no longer true is not sent.
      if (!this.#stillTrue(effect, item)) {
        this.#ledger.cancelEffect(effect.id);
        continue;
      }
      if (effect.state === "pending" && !this.#ledger.startEffect(effect.id).allowed) continue;
      const text = this.text(effect, item);
      let failure: string | null;
      try {
        failure = await this.#send(this.#program(), text);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      if (this.#stopped) break;
      if (failure === null) {
        this.#ledger.finishEffect(effect.id);
        this.#retry.delete(effect.id);
        sent += 1;
        continue;
      }
      const failures = (retry?.failures ?? 0) + 1;
      this.#retry.set(effect.id, { failures, at: this.#clock.now().getTime() + Math.min(LONGEST_PAUSE_MS, FIRST_PAUSE_MS * 2 ** (failures - 1)) });
      if (!this.#reported.has(failure)) {
        this.#reported.add(failure);
        try {
          this.#onProblem(`a notice to the owner could not be sent and is tried again with a growing pause: ${failure}`);
        } catch {
          /* a report that cannot be written changes nothing */
        }
      }
    }
    return sent;
  }

  /** A late notice for an item that ended, or a stuck one for a step that closed, says nothing true any more. */
  #stillTrue(effect: WorkEffect, item: WorkItem | null): boolean {
    if (effect.kind === "tell_late" || effect.kind.startsWith("tell_late:")) return item?.state === "open";
    if (effect.kind === "tell_stuck" || effect.kind === "tell_problem") return item?.open?.id === effect.stepId;
    return true;
  }

  /** The notice: the item, its title and what happened; what helps; the step last. Korean, plain, at most 900 characters. */
  text(effect: WorkEffect, item: WorkItem | null): string {
    const input = effect.input;
    const name = `${item ? `w${item.id} ${item.title}` : `w${effect.itemId}`}`;
    const prLink = (pr: unknown): string | null => {
      if (typeof pr !== "number") return null;
      const identity = item?.repositoryId
        ? this.#db.get<{ identity: string }>("SELECT identity FROM repositories WHERE repository_id = ?", [item.repositoryId])?.identity
        : undefined;
      const remote = identity === undefined ? null : parseGitHubIdentity(identity);
      return remote ? `https://github.com/${remote.owner}/${remote.repo}/pull/${pr}` : `PR #${pr}`;
    };
    const merged = Array.isArray(input["merged"]) ? (input["merged"] as unknown[]).map(prLink).filter((link): link is string => link !== null) : [];
    const lines: string[] = [];
    switch (effect.kind.startsWith("tell_late:") ? "tell_late" : effect.kind) {
      case "tell_done": {
        lines.push(`${name} — 끝났습니다.`);
        const evidence = String(input["evidence"] ?? item?.evidence ?? "");
        const pr = /^pr:(\d+)$/.exec(evidence)?.[1];
        if (pr !== undefined) lines.push(`PR: ${prLink(Number(pr))}`);
        else if (evidence.startsWith("answer:")) lines.push(`답: ${evidence.slice("answer:".length)}`);
        else if (evidence.startsWith("children")) lines.push(`하위 작업이 모두 끝났습니다${evidence.includes(":") ? `: ${evidence.slice(evidence.indexOf(":") + 1)}` : ""}.`);
        if (merged.length > 0) lines.push(`병합된 하위 PR: ${merged.join(" ")}`);
        break;
      }
      case "tell_dropped": {
        const why = typeof input["why"] === "string" && input["why"].trim() !== "" ? input["why"] : "적지 않음";
        lines.push(`${name} — 버렸습니다. 이유: ${why}`);
        if (merged.length > 0) lines.push(`그사이 병합된 하위 PR: ${merged.join(" ")}`);
        break;
      }
      case "tell_merged":
        lines.push(`${name} — 버린 뒤에 PR이 병합됐습니다.`);
        lines.push(`PR: ${prLink(input["pr"])}`);
        break;
      case "tell_stuck": {
        const minutes = typeof input["minutes"] === "number" ? input["minutes"] : 0;
        lines.push(`${name} — ${duration(minutes)}째 소식이 없습니다.`);
        const holder = String(input["holder"] ?? "담당자");
        const why = {
          quiet: `${holder}에게 물었지만 답이 없습니다.`,
          unseen: `${holder}에게 보낸 질문이 보이지 않았습니다. 세션이나 채널이 죽었을 수 있습니다.`,
          dead: `${holder}의 세션 프로세스가 죽어 질문이 보이지 않습니다.`,
          unheld: `이 단계를 맡은 세션이 없습니다(${holder}).`,
          ceo: `CEO에게 ${shortTime(String(input["toldAt"] ?? ""))}에 알렸지만 그 뒤로도 소식이 없습니다. 맡은 쪽: ${holder}`,
        }[String(input["why"])] ?? `${holder}에게 물었지만 답이 없습니다.`;
        lines.push(input["noCeo"] === true ? `${why} 알릴 CEO가 없어 소유자에게 보냅니다.` : why);
        break;
      }
      case "tell_problem": {
        const problems = Array.isArray(input["problems"]) ? (input["problems"] as { text?: unknown }[]).map((one) => String(one.text ?? "")) : [];
        lines.push(`${name} — 막혔다고 적었습니다.`);
        for (const problem of problems) lines.push(`문제: ${problem}`);
        lines.push(`맡은 쪽: ${String(input["holder"] ?? "담당자")}${input["noCeo"] === true ? ". 알릴 CEO가 없어 소유자에게 보냅니다." : ""}`);
        break;
      }
      case "tell_late": {
        const due = typeof input["due"] === "string" ? input["due"] : item?.dueAt ?? "";
        lines.push(`${name} — 약속한 시각(${shortTime(due)})을 넘겼습니다. ${this.#waitingFor(item)}`);
        break;
      }
      default:
        lines.push(`${name} — ${effect.kind}`);
    }
    // The step last; an item that waits for others has none of its own yet, so its number.
    lines.push(effect.kind.startsWith("tell_late:") && item ? item.open?.id ?? `w${item.id}` : effect.stepId);
    return fit(lines, MAX_CHARACTERS);
  }

  #waitingFor(item: WorkItem | null): string {
    if (item === null || item.state !== "open") return "";
    if (item.open === null) return item.waitsFor.length > 0 ? `지금 앞선 일(${item.waitsFor.map((id) => `w${id}`).join(", ")})이 끝나기를 기다립니다.` : "";
    if (item.open.roleKey === "CEO") return "지금 CEO의 결정을 기다립니다.";
    if (item.open.roleKey?.startsWith("PRIMARY_CTO:")) return "지금 CTO의 결과를 기다립니다.";
    return "지금 GitHub의 결과를 기다립니다.";
  }
}
