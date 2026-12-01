import { mkdtempSync, rmSync } from "node:fs";
import { type Socket } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { ATTACH_EXIT, RELAY_REATTACHING_ERROR, runAdoptedCeoAttachRelay, type ReattachPolicy } from "../../src/cli/attach-relay.ts";
import { allow, deny, type Decision } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import {
  ADOPTED_CEO_TOOL_SOCKET_FILENAME,
  startAdoptedCeoToolListener,
  type CanonicalCtoAdmittedTuple,
  type CanonicalSelfClaimListener,
} from "../../src/daemon/canonical-self-claim-listener.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { clearSessionMessagingEnv } from "../helpers/session-messaging-env.ts";

/**
 * What a deploy is to the adopted CEO's relay (`agentctl attach adopted-ceo`, a child of the Hermes Gateway): the
 * daemon goes away, and a new one comes up on the same socket path and takes a while to answer. On 2026-12-01 the
 * relay gave up on a restarted door that let it in and said nothing for one attempt (`attach: reattach
 * unacknowledged`, three deploys that day), Hermes found the dead stdio server on the CEO's next call, and that call
 * failed. Here the door is the real one (`startAdoptedCeoToolListener`) with a stand-in MCP server behind it.
 */

beforeEach(() => clearSessionMessagingEnv());

const LIST_CHANGED = "notifications/tools/list_changed";
const POLICY: Partial<ReattachPolicy> = { initialDelayMs: 20, maxDelayMs: 100, attemptTimeoutMs: 500 };
/** Lets the relay see the daemon's side close before the next client line. */
const LOSS_SEEN_MS = 200;
const TUPLE: CanonicalCtoAdmittedTuple = {
  roleKey: "CEO",
  assignmentId: "ceo-assignment",
  bindingGeneration: 7,
  sessionId: "ceo-session",
  sessionIncarnation: "ceo-incarnation",
};
const READ_ONLY = { readOnlyHint: true };
const TOOLS = [
  { name: "run_get", inputSchema: { type: "object" }, annotations: READ_ONLY },
  // As the daemon marks a write whose key it answers once (`idempotentMcpMutation`).
  { name: "run_create", inputSchema: { type: "object" }, annotations: { idempotentHint: true } },
  { name: "note_append", inputSchema: { type: "object" } },
];
const OTHER_TOOLS = [...TOOLS, { name: "run_archive", inputSchema: { type: "object" } }];

const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
afterAll(cleanupTempDirs);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const until = async (condition: () => boolean, budgetMs = 10_000): Promise<boolean> => {
  for (const started = Date.now(); Date.now() - started < budgetMs;) {
    if (condition()) return true;
    await sleep(20);
  }
  return condition();
};

const settles = async (exit: Promise<number>, budgetMs = 10_000): Promise<number | "did-not-settle"> => {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<"did-not-settle">((resolve) => {
    timer = setTimeout(() => resolve("did-not-settle"), budgetMs);
  });
  try {
    return await Promise.race([exit, guard]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

interface Wire {
  id?: unknown;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown> };
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface DoorOptions {
  /** Which daemon answers, so a test can tell the restarted one from the first. */
  label: string;
  tools?: unknown[];
  /** Requests this daemon reads and never answers: one in flight when it goes away. */
  holds?: (message: Wire) => boolean;
  /** Every admission waits until this long after the door opens: a daemon still starting. */
  busyForMs?: number;
  /** Reason codes the door refuses with, one per connection, before it admits. */
  refusals?: string[];
}

/**
 * The real adopted CEO door on a scratch state directory, with a stand-in MCP server behind it that answers like the
 * daemon's: `notifications/tools/list_changed` once the client says `notifications/initialized`, its tool list for
 * `tools/list`, and `{ answeredBy }` for anything else it does not hold.
 */
const standInDaemon = async (first: DoorOptions) => {
  const dir = mkdtempSync("/tmp/acpkd-");
  roots.push(dir);
  const socketPath = join(dir, ADOPTED_CEO_TOOL_SOCKET_FILENAME);
  const lines: string[][] = [];
  let listener: CanonicalSelfClaimListener | null = null;
  const start = async (options: DoorOptions): Promise<void> => {
    const readyAt = Date.now() + (options.busyForMs ?? 0);
    const refusals = [...(options.refusals ?? [])];
    const admit = async (): Promise<Decision<CanonicalCtoAdmittedTuple>> => {
      const refusal = refusals.shift();
      if (refusal !== undefined) return deny(refusal as ReasonCode, "the daemon is still starting", {});
      await sleep(Math.max(0, readyAt - Date.now()));
      return allow(ReasonCode.OK, TUPLE);
    };
    const serve = (_admitted: CanonicalCtoAdmittedTuple, socket: Socket): void => {
      const carried: string[] = [];
      lines.push(carried);
      let pending = "";
      socket.on("error", () => undefined);
      socket.on("data", (chunk: Buffer) => {
        pending += chunk.toString("utf8");
        for (let newline = pending.indexOf("\n"); newline >= 0; newline = pending.indexOf("\n")) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          carried.push(line);
          const message = JSON.parse(line) as Wire;
          if (message.method === "notifications/initialized") {
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", method: LIST_CHANGED })}\n`);
          }
          if (message.id === undefined || options.holds?.(message) === true) continue;
          const result = message.method === "tools/list" ? { tools: options.tools ?? TOOLS } : { answeredBy: options.label };
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
        }
      });
    };
    listener = await startAdoptedCeoToolListener({ lock: { held: () => true } }, dir, admit, serve);
  };
  const stop = async (): Promise<void> => {
    await listener?.close();
    listener = null;
  };
  closers.push(stop);
  await start(first);
  return { socketPath, lines, start, stop };
};

/** The relay in this process, with a JSON-RPC client on its stdio the way Hermes's MCP client uses it. */
const relay = (socketPath: string, reattach: Partial<ReattachPolicy> = POLICY) => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let exited: number | null = null;
  const exit = runAdoptedCeoAttachRelay({ toolSocketPath: socketPath, reattach }, { stdin, stdout, stderr });
  void exit.then((code) => {
    exited = code;
  });
  let text = "";
  let errText = "";
  let nextId = 1;
  const received: Wire[] = [];
  const waiting = new Map<unknown, (message: Wire) => void>();
  stdout.on("data", (chunk: Buffer) => {
    text += chunk.toString("utf8");
    for (let newline = text.indexOf("\n"); newline >= 0; newline = text.indexOf("\n")) {
      const message = JSON.parse(text.slice(0, newline)) as Wire;
      text = text.slice(newline + 1);
      received.push(message);
      if (message.method === undefined) waiting.get(message.id)?.(message);
    }
  });
  stderr.on("data", (chunk: Buffer) => {
    errText += chunk.toString("utf8");
  });
  const request = (method: string, params: unknown, budgetMs = 15_000): Promise<Wire> =>
    new Promise<Wire>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`timeout awaiting ${method}; stderr=${errText}`)), budgetMs);
      waiting.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const initialize = async (): Promise<void> => {
    const init = await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "hermes", version: "1" } });
    expect(init.error).toBeUndefined();
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  };
  const told = (): number => received.filter((message) => message.method === LIST_CHANGED).length;
  return { exit, stdin, request, initialize, received, told, err: () => errText, exited: () => exited };
};

const call = (name: string, args: Record<string, unknown> = {}) => ({ name, arguments: args });
const carrying = (connection: string[] | undefined, text: string): number =>
  (connection ?? []).filter((line) => line.includes(text)).length;
const methodsOf = (connection: string[] | undefined): string[] =>
  (connection ?? []).map((line) => (JSON.parse(line) as Wire).method ?? "(answer)");

describe("the relay keeps its client through a daemon that is slow to come back", () => {
  it("does not give up on a restarted door that lets it in and says nothing for a while", async () => {
    const daemon = await standInDaemon({ label: "first" });
    const r = relay(daemon.socketPath);
    await r.initialize();
    expect((await r.request("tools/list", {})).error).toBeUndefined();

    await daemon.stop();
    await sleep(LOSS_SEEN_MS);
    // A deploy's new daemon: listening, and answering nobody for longer than one attempt.
    await daemon.start({ label: "second", busyForMs: 2_500 });

    const read = await r.request("tools/call", call("run_get", { runId: "r1" }));
    expect(read.error).toBeUndefined();
    expect(read.result).toEqual({ answeredBy: "second" });
    expect(r.exited()).toBeNull();
    expect(r.err()).toBe("");
    r.stdin.end();
    expect(await settles(r.exit)).toBe(ATTACH_EXIT.OK);
  });

  it("drops the answer to its own probe when the door that was silent admits it after all", async () => {
    const daemon = await standInDaemon({ label: "first" });
    const r = relay(daemon.socketPath);
    await r.initialize();

    await daemon.stop();
    // Open at once and admit 800 ms later: the first attempt connects, hears nothing for its 500 ms, asks its probe,
    // and is admitted before that probe's own 500 ms are up.
    await daemon.start({ label: "second", busyForMs: 800 });
    await sleep(LOSS_SEEN_MS);

    const read = await r.request("tools/call", call("run_get", { runId: "r1" }));
    expect(read.result).toEqual({ answeredBy: "second" });
    expect(methodsOf(daemon.lines[1])[0]).toBe("ping");
    expect(r.received.filter((message) => String(message.id).startsWith("acp-relay"))).toEqual([]);
    expect(r.err()).toBe("");
    r.stdin.end();
    expect(await settles(r.exit)).toBe(ATTACH_EXIT.OK);
  });

  it("asks again when the restarted door refuses for a reason that clears by itself", async () => {
    const daemon = await standInDaemon({ label: "first" });
    const r = relay(daemon.socketPath);
    await r.initialize();

    await daemon.stop();
    await sleep(LOSS_SEEN_MS);
    await daemon.start({ label: "second", refusals: [ReasonCode.OPERATOR_REQUEST_TIMEOUT, ReasonCode.DAEMON_LOCK_LOST] });

    const read = await r.request("tools/call", call("run_get", { runId: "r1" }));
    expect(read.result).toEqual({ answeredBy: "second" });
    expect(r.err()).toBe("");
    r.stdin.end();
    expect(await settles(r.exit)).toBe(ATTACH_EXIT.OK);
  });

  // A door older than the acknowledgement answers the probe as MCP traffic and still ends the relay:
  // adopted-ceo-relay-survives-restart.test.ts, "ends, answering what it held, ...".
});

describe("a request in flight when the daemon goes away", () => {
  it("is sent once more when the tool is read-only, and the restarted daemon answers it", async () => {
    const daemon = await standInDaemon({ label: "first", holds: (message) => message.method === "tools/call" });
    const r = relay(daemon.socketPath);
    await r.initialize();
    expect((await r.request("tools/list", {})).error).toBeUndefined();
    const read = r.request("tools/call", call("run_get", { runId: "in-flight-read" }));
    expect(await until(() => carrying(daemon.lines[0], "in-flight-read") === 1)).toBe(true);

    await daemon.stop();
    await daemon.start({ label: "second" });

    const answered = await read;
    expect(answered.error).toBeUndefined();
    expect(answered.result).toEqual({ answeredBy: "second" });
    expect(carrying(daemon.lines[1], "in-flight-read")).toBe(1);
    expect(r.err()).toBe("");
    r.stdin.end();
    expect(await settles(r.exit)).toBe(ATTACH_EXIT.OK);
  });

  it("is sent once more when the daemon lists its tool as idempotent, as it does a write it answers once per key", async () => {
    const daemon = await standInDaemon({ label: "first", holds: (message) => message.method === "tools/call" });
    const r = relay(daemon.socketPath);
    await r.initialize();
    expect((await r.request("tools/list", {})).error).toBeUndefined();
    const write = r.request("tools/call", call("run_create", { idempotencyKey: "keyed-write", projectId: "p" }));
    expect(await until(() => carrying(daemon.lines[0], "keyed-write") === 1)).toBe(true);

    await daemon.stop();
    await daemon.start({ label: "second" });

    expect((await write).result).toEqual({ answeredBy: "second" });
    expect(carrying(daemon.lines[1], "keyed-write")).toBe(1);
    r.stdin.end();
    expect(await settles(r.exit)).toBe(ATTACH_EXIT.OK);
  });

  it("is sent once more at most: lost a second time, it is answered and never sent a third time", async () => {
    const daemon = await standInDaemon({ label: "first", holds: (message) => message.method === "tools/call" });
    const r = relay(daemon.socketPath);
    await r.initialize();
    expect((await r.request("tools/list", {})).error).toBeUndefined();
    const read = r.request("tools/call", call("run_get", { runId: "lost-twice" }));
    expect(await until(() => carrying(daemon.lines[0], "lost-twice") === 1)).toBe(true);

    await daemon.stop();
    await daemon.start({ label: "second", holds: (message) => message.method === "tools/call" });
    expect(await until(() => carrying(daemon.lines[1], "lost-twice") === 1)).toBe(true);
    await daemon.stop();

    const answered = await read;
    expect(answered.error).toMatchObject({ code: RELAY_REATTACHING_ERROR, message: expect.stringContaining("outcome is unknown") });
    await daemon.start({ label: "third" });
    expect((await r.request("tools/call", call("run_get", { runId: "after" }))).result).toEqual({ answeredBy: "third" });
    expect(carrying(daemon.lines[2], "lost-twice")).toBe(0);
    r.stdin.end();
    expect(await settles(r.exit)).toBe(ATTACH_EXIT.OK);
  });

  it("is answered with a retryable error when it is a write with no idempotencyKey, and the relay goes on serving", async () => {
    const daemon = await standInDaemon({ label: "first", holds: (message) => message.method === "tools/call" });
    const r = relay(daemon.socketPath);
    await r.initialize();
    expect((await r.request("tools/list", {})).error).toBeUndefined();
    const write = r.request("tools/call", call("note_append", { text: "unkeyed-write" }));
    expect(await until(() => carrying(daemon.lines[0], "unkeyed-write") === 1)).toBe(true);

    await daemon.stop();
    const answered = await write;
    expect(answered.error).toMatchObject({ code: RELAY_REATTACHING_ERROR, message: expect.stringContaining("outcome is unknown") });
    // The deploy's new daemon is slow to answer, as on 2026-12-01; the relay is still there when it does.
    await daemon.start({ label: "second", busyForMs: 2_500 });

    expect((await r.request("tools/call", call("run_get", { runId: "next" }))).result).toEqual({ answeredBy: "second" });
    expect(carrying(daemon.lines[1], "unkeyed-write")).toBe(0);
    expect(r.exited()).toBeNull();
    r.stdin.end();
    expect(await settles(r.exit)).toBe(ATTACH_EXIT.OK);
  });
});

describe("notifications/tools/list_changed after a reconnect", () => {
  it("reaches the client only when the restarted daemon lists other tools than the client was given", async () => {
    const daemon = await standInDaemon({ label: "first" });
    const r = relay(daemon.socketPath);
    await r.initialize();
    // The first connection's own notification passes, as it always did.
    expect(await until(() => r.told() === 1)).toBe(true);
    expect((await r.request("tools/list", {})).error).toBeUndefined();

    await daemon.stop();
    await sleep(LOSS_SEEN_MS);
    await daemon.start({ label: "same build" });
    expect((await r.request("tools/call", call("run_get"))).result).toEqual({ answeredBy: "same build" });
    await sleep(200);
    expect(r.told()).toBe(1);

    await daemon.stop();
    await sleep(LOSS_SEEN_MS);
    await daemon.start({ label: "other build", tools: OTHER_TOOLS });
    expect(await until(() => r.told() === 2)).toBe(true);
    const relisted = await r.request("tools/list", {});
    expect(relisted.result).toEqual({ tools: OTHER_TOOLS });

    // The list the client now holds is the one compared next.
    await daemon.stop();
    await sleep(LOSS_SEEN_MS);
    await daemon.start({ label: "other build again", tools: OTHER_TOOLS });
    expect((await r.request("tools/call", call("run_get"))).result).toEqual({ answeredBy: "other build again" });
    await sleep(200);
    expect(r.told()).toBe(2);
    r.stdin.end();
    expect(await settles(r.exit)).toBe(ATTACH_EXIT.OK);
  });
});
