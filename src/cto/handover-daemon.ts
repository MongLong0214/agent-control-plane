import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { withoutCredentials } from "../core/daemon-credentials.ts";
import type { ControlPlane } from "../app/control-plane.ts";
import { type Decision, deny } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { AuthenticatedOperatorPeer } from "../daemon/daemon.ts";
import { Role, roleKeyFor } from "../domain/types.ts";
import { enqueueCeoNotice } from "../ceo/ceo-incident-notices.ts";
import { currentHolder } from "../flow/step-delivery.ts";
import { cancelCanonicalEntitlementTransferAudited, transferCanonicalEntitlementAudited } from "../registry/canonical-session-registry.ts";
import { HandoverFollower } from "./handover-follow.ts";
import { CtoReviver } from "./handover-revive.ts";
import { processStartToken } from "./one-cto-per-project.ts";

/**
 * The daemon's part in replacing a CTO (docs/prd/FLOW_ENGINE_PRD.md §9.2): the follower's timer, and the few requests
 * `agentctl cto` makes over the work socket. Like `agentctl work`, those need no token: a CTO asks for its own
 * replacement, and the owner runs the rest from any shell (one owner, one Mac).
 */

/** The operator methods `agentctl cto` composes; nothing else passes through here. */
const CTO_OPERATOR_METHODS = new Set(["project.register", "project.retire", "daemon.status"]);

export type CtoWorkMethods = (method: unknown, params: unknown) => Promise<Decision<unknown>> | null;

/**
 * `cto.transfer` records the pending transfer of the role to a new conversation (the one `canonicalCto.transfer` records);
 * `cto.operator` runs one of `CTO_OPERATOR_METHODS` as the configured CLI owner. Any other method is not this handler's:
 * null, and the work service answers it.
 */
export const ctoWorkMethods = (
  cp: Pick<ControlPlane, "db" | "audit" | "clock">,
  daemon: { handleOperatorRequest(input: unknown, peer?: AuthenticatedOperatorPeer): Promise<Decision<unknown>> },
  actor: string,
): CtoWorkMethods => {
  const peer: AuthenticatedOperatorPeer = { channel: "cli", peerId: `cli:${actor}`, actor, incarnation: `cto-command:${randomUUID()}` };
  return (method, params) => {
    if (method !== "cto.transfer" && method !== "cto.cancelTransfer" && method !== "cto.operator") return null;
    const given = typeof params === "object" && params !== null ? params as Record<string, unknown> : {};
    if (method === "cto.cancelTransfer") {
      // A switch that failed withdraws its pending transfer, so the old conversation is the plain holder again (and revived).
      const { projectId, fromSessionUuid, toSessionUuid } = given;
      if (typeof projectId !== "string" || typeof fromSessionUuid !== "string" || typeof toSessionUuid !== "string") {
        return Promise.resolve(deny(ReasonCode.INVALID_ARGUMENT, "cto.cancelTransfer takes projectId, fromSessionUuid and toSessionUuid", {}));
      }
      return Promise.resolve(cancelCanonicalEntitlementTransferAudited(cp, { projectId, fromSessionUuid, toSessionUuid }, `cli:${actor}`));
    }
    if (method === "cto.transfer") {
      const { projectId, fromSessionUuid, toSessionUuid } = given;
      if (typeof projectId !== "string" || typeof fromSessionUuid !== "string" || typeof toSessionUuid !== "string") {
        return Promise.resolve(deny(ReasonCode.INVALID_ARGUMENT, "cto.transfer takes projectId, fromSessionUuid and toSessionUuid", {}));
      }
      const expectedBindingGeneration = cp.db.get<{ n: number | null }>("SELECT MAX(binding_generation) AS n FROM assignments WHERE role_key = ?",
        [roleKeyFor(Role.PRIMARY_CTO, { projectId })])?.n ?? 0;
      return Promise.resolve(transferCanonicalEntitlementAudited(cp, { projectId, fromSessionUuid, toSessionUuid, expectedBindingGeneration }, `cli:${actor}`));
    }
    const name = given["method"];
    if (typeof name !== "string" || !CTO_OPERATOR_METHODS.has(name)) {
      return Promise.resolve(deny(ReasonCode.OPERATOR_METHOD_NOT_ALLOWED, `cto.operator runs only ${[...CTO_OPERATOR_METHODS].join(", ")}`, {}));
    }
    return daemon.handleOperatorRequest({
      requestId: randomUUID(), method: name, params: given["params"] ?? {},
      ...(typeof given["idempotencyKey"] === "string" ? { idempotencyKey: given["idempotencyKey"] } : {}),
    }, peer);
  };
};

/** `agentctl cto relaunch <project> --apply`, from this build, in a process of its own, its output appended to a log. */
const relaunchCto = (stateDir: string) => (projectId: string): number | null => {
  const log = join(stateDir, `cto-revive-${projectId}.log`);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const out = openSync(log, "a", 0o600);
  try {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../cli/agentctl.js", import.meta.url)), "cto", "relaunch", projectId, "--apply"],
      // It needs no token, and what it starts may outlive the daemon: a tmux server keeps the environment it was started with.
      { detached: true, stdio: ["ignore", out, out], env: withoutCredentials(process.env) });
    child.unref();
    return child.pid ?? null;
  } finally { closeSync(out); }
};

/**
 * The follower and the reviver (a CTO whose process died is started again) on one timer: a pass every `intervalMs`, one at
 * a time. Stopped before the database closes.
 */
export const startHandoverFollower = (
  cp: Pick<ControlPlane, "db" | "outbox">,
  stateDir: string,
  intervalMs = 15_000,
): { stop(): void; pass(): Promise<void> } => {
  const gone = (pid: number): boolean => { try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; } };
  const reviver = new CtoReviver({
    db: cp.db, stateDir, now: () => Date.now(), startToken: processStartToken, gone, relaunch: relaunchCto(stateDir),
    tellCeo: (_projectId, key, text) => {
      const ceo = currentHolder(cp.db, roleKeyFor(Role.CEO));
      if (ceo === null) return;
      enqueueCeoNotice(cp.outbox, { roleKey: roleKeyFor(Role.CEO), bindingGeneration: ceo.generation, sessionId: ceo.sessionId },
        { idempotencyKey: key, runId: null, payload: { kind: "CTO_NOT_RESTARTED", text } });
    },
    report: (line) => { process.stderr.write(`${line}\n`); },
  });
  const follower = new HandoverFollower({
    db: cp.db,
    outbox: cp.outbox,
    now: () => Date.now(),
    stateDir,
    startToken: processStartToken,
    gone: (pid) => { try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; } },
    ps: () => {
      const answer = spawnSync("ps", ["-A", "-o", "pid=,ppid=,etime=,command="], { encoding: "utf8", timeout: 15_000, maxBuffer: 64 * 1024 * 1024 });
      return answer.status === 0 ? answer.stdout : null;
    },
    signal: (pid, signal) => { process.kill(pid, signal); },
    tmux: (args) => ({ status: spawnSync("tmux", [...args], { timeout: 10_000, stdio: "ignore" }).status }),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    report: (line) => { process.stderr.write(`${line}\n`); },
  });
  let stopped = false;
  let running: Promise<void> = Promise.resolve();
  const pass = (): Promise<void> => {
    running = running.then(async () => {
      if (stopped) return;
      await follower.pass();
      reviver.pass();
    });
    return running;
  };
  const timer = setInterval(() => void pass(), intervalMs);
  timer.unref();
  void pass();
  return { stop: () => { stopped = true; clearInterval(timer); }, pass };
};
