import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { basename, isAbsolute, join } from "node:path";

import type { EngineEffect, WorkLedger } from "../ledger.ts";
import type { EffectHandler, EffectOutcome } from "./runner.ts";

/**
 * The `ask` step (docs/prd/FLOW_ENGINE_PRD.md §6.3, §9, §13.3): what the node's `send` names goes to the owner through
 * `hermes send --to telegram`, once. A file is copied to `<state dir>/asks/<step>/` first and the copy is what is sent and what
 * the approval later names, so a change to the original after that changes nothing the owner said good to.
 *
 * Never sent twice. A detached helper sends it and writes the outcome by rename, so a daemon killed meanwhile finds the answer
 * when it starts again; while the helper lives it is waited for. The only way the message goes out a second time is when the
 * whole Mac stopped in between: then nothing can say whether it went, and it is sent again marked "다시 보냄". A helper that
 * died on this boot without an outcome may or may not have sent it: it is not sent again, and the step says so.
 */

/** What the Telegram bot can send as a file. */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
/** A text longer than this goes as a file: one message holds 4,096 characters. */
const LONGEST_TEXT = 3_000;
/** A helper that has not written its pid by then never started. */
const START_GRACE_MS = 30_000;
/** Boot times read through `uptime` differ by a few seconds; a reboot moves it by far more. */
const BOOT_SLACK_MS = 120_000;

interface Prepared {
  /** What the approval names: the copy's path, or the text itself. */
  copy: unknown;
  /** The file to attach; null for none. */
  attach: string | null;
}

interface Sending {
  boot: number;
  at: number;
  again: boolean;
}

const bootTime = (): number => Date.now() - uptime() * 1000;

const readJson = <T>(path: string): T | null => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
};

/** Written whole or not at all. */
const writeAtomic = (path: string, text: string): void => {
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const regularFile = (value: unknown): string | null => {
  if (typeof value !== "string" || !isAbsolute(value)) return null;
  try {
    return statSync(value).isFile() ? value : null;
  } catch {
    return null;
  }
};

/**
 * The helper: its pid and start time first, then `hermes send`, then the exit code and the time hermes said it was sent, each
 * by rename. That time is the question's: an answer written before it, while the send ran included, is not its answer.
 */
const HELPER = [
  `printf '%s %s\\n' "$$" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > pid.tmp && mv pid.tmp pid`,
  `"$1" send --to telegram --quiet < message.txt > out.log 2>&1`,
  `code=$?; printf '%s %s\\n' "$code" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > sent.tmp && mv sent.tmp sent`,
].join("\n");

export const askHandler = ({ stateDir, hermes, ledger }: {
  stateDir: string;
  /** The `hermes` program, read each time a question goes; tests give a fake one. */
  hermes: string | (() => string);
  ledger: Pick<WorkLedger, "get">;
}): EffectHandler => ({
  async run(effect: EngineEffect): Promise<EffectOutcome> {
    const dir = join(stateDir, "asks", effect.stepId);
    mkdirSync(dir, { recursive: true });
    const prepared = readJson<Prepared>(join(dir, "prepared.json")) ?? prepare(dir, effect, ledger.get(effect.itemId)?.title ?? `w${effect.itemId}`);

    const sent = existsSync(join(dir, "sent")) ? readFileSync(join(dir, "sent"), "utf8").trim().split(" ") : null;
    const sending = readJson<Sending>(join(dir, "sending.json"));
    if (sent !== null) {
      if (sent[0] === "0") return { settle: { kept: { copy: prepared.copy, sentAt: sent[1] ?? new Date().toISOString(), again: sending?.again === true } } };
      const said = (() => {
        try {
          return readFileSync(join(dir, "out.log"), "utf8").trim().split("\n")[0]?.slice(0, 300) ?? "";
        } catch {
          return "";
        }
      })();
      // hermes exits 1 for a delivery or backend error and 2 for a usage error: nothing went out, so it is sent again.
      for (const name of ["sent", "pid", "sending.json"]) rmSync(join(dir, name), { force: true });
      return { fail: `hermes send exited ${sent[0]}${said ? `: ${said}` : ""}` };
    }
    if (sending !== null) {
      if (Math.abs(bootTime() - sending.boot) > BOOT_SLACK_MS) {
        // The Mac stopped after the helper started: whether it went cannot be known, and one too many is better than none.
        for (const name of ["pid", "out.log"]) rmSync(join(dir, name), { force: true });
        return send(dir, typeof hermes === "string" ? hermes : hermes(), true, effect);
      }
      const pid = existsSync(join(dir, "pid")) ? Number(readFileSync(join(dir, "pid"), "utf8").split(" ")[0]) : null;
      if (pid !== null && Number.isSafeInteger(pid) && pid > 0) {
        if (alive(pid)) return { wait: {} };
        return {
          wait: {
            problem: `the question of ${effect.stepId} may not have reached the owner: its sender stopped without saying whether it went. ` +
              `To ask again, move the item back to ${effect.node}: agentctl work move ${effect.stepId} ${effect.node}`,
          },
        };
      }
      if (Date.now() - sending.at < START_GRACE_MS) return { wait: {} };
      // It never wrote its pid, so it never ran hermes.
      return send(dir, typeof hermes === "string" ? hermes : hermes(), sending.again, effect);
    }
    // Nothing went yet and the step closed meanwhile: it is not asked.
    if (!effect.stepOpen) return { settle: { kept: { skipped: "the step closed before the question was sent" } } };
    return send(dir, typeof hermes === "string" ? hermes : hermes(), false, effect);
  },
});

/** The copy and the message, made once per step: a second look after a restart uses the same copy. */
const prepare = (dir: string, effect: EngineEffect, title: string): Prepared => {
  const value = effect.input["value"];
  const name = String(effect.input["send"] ?? "it");
  const file = regularFile(value);
  let copy: unknown;
  let attach: string | null = null;
  let what: string;
  if (file !== null) {
    // A folder of its own: a file named like one of the ask's own (message.txt, sent) is not overwritten by them.
    mkdirSync(join(dir, "files"), { recursive: true });
    const copied = join(dir, "files", basename(file));
    copyFileSync(file, copied);
    copy = copied;
    if (statSync(copied).size > MAX_ATTACHMENT_BYTES) what = `${basename(file)}: 50MB를 넘어 첨부하지 못했습니다. 파일: ${copied}`;
    else {
      attach = copied;
      what = `${basename(file)} (첨부)`;
    }
  } else {
    const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    copy = text;
    if (text.length > LONGEST_TEXT) {
      mkdirSync(join(dir, "files"), { recursive: true });
      attach = join(dir, "files", `${name}.txt`);
      writeFileSync(attach, text);
      what = `${name}.txt (첨부, ${text.length}자)`;
    } else {
      what = text;
    }
  }
  const lines = [
    `${effect.stepId} 확인 요청: ${title} (${name})`,
    what,
    `좋으면 "좋아", 고칠 점이 있으면 그 내용을 답해 주세요. (${effect.stepId})`,
    ...(attach === null ? [] : [`MEDIA:${attach}`]),
  ];
  writeFileSync(join(dir, "message.body"), `${lines.join("\n")}\n`);
  const prepared: Prepared = { copy, attach };
  writeAtomic(join(dir, "prepared.json"), JSON.stringify(prepared));
  return prepared;
};

const send = (dir: string, hermes: string, again: boolean, effect: EngineEffect): EffectOutcome => {
  const body = readFileSync(join(dir, "message.body"), "utf8");
  writeFileSync(join(dir, "message.txt"), again ? `다시 보냄 — ${body}` : body);
  const sending: Sending = { boot: bootTime(), at: Date.now(), again };
  // Written before the helper starts: a daemon killed right after finds an attempt to wait for, never a second one to start.
  writeAtomic(join(dir, "sending.json"), JSON.stringify(sending));
  try {
    const child = spawn("/bin/sh", ["-c", HELPER, "ask-sender", hermes], { cwd: dir, detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch (error) {
    rmSync(join(dir, "sending.json"), { force: true });
    return { fail: `the sender for ${effect.stepId} could not start: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { wait: {} };
};
