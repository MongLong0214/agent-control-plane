import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Readable } from "node:stream";

/**
 * The part of a CTO session's Buzz channel that Claude Code starts and that lives as long as the session: it holds the stdio,
 * and the channel itself runs in a worker started from the generation the runtime's `current` link names.
 *
 * Claude Code never starts a stdio MCP server again once it exits, and a process resolves `current` once, so a channel that was
 * one process ran the code it started with until its session ended. This front stays and the worker changes. Every
 * GENERATION_POLL_MS it resolves the path it was started through; when that names another generation it hands the session over:
 *
 *   1. a worker is started there and given the client's own initialize. One that exits, errs or does not answer is stopped,
 *      and the serving worker carries on untouched; that generation is not tried again until `current` names another;
 *   2. the client's messages are held, and the serving worker answers the requests it already has;
 *   3. it is told to release: it unsubscribes, finishes what it was handling (its state is saved as it goes) and answers with
 *      what it never saves (`ChannelCarry`);
 *   4. the new worker is told to activate with that, and with the id of every message and notice the front has handed the
 *      client (`shown`), which no worker's death can take away: it loads the saved state and subscribes. If it does not, it is
 *      stopped and the released worker is activated again from the same state, carry and `shown`;
 *   5. the held messages go to whichever worker serves now, and the other is stopped.
 *
 * So at most one worker is subscribed to the relay, and every request is answered by exactly one. Everything else passes
 * through line for line, as written: the front reads only a message's `id` and `method`, so the worker's protocol can grow
 * without the front changing. What Claude Code was told at initialize is what the first worker answered.
 */

/** Set in a worker's environment by the front that starts it: the entry then runs the channel instead of a front. */
export const CHANNEL_WORKER_ENV = "ACP_BUZZ_CHANNEL_WORKER";

/** How often the front resolves the path it was started through, to see whether `current` names another generation. */
export const GENERATION_POLL_MS = 2_000;

/** How long each step of a handover may take: the new worker's initialize, the serving one's release, the new one's activate. */
export const HANDOVER_STEP_MS = 30_000;

/** How long a stopped worker has to exit on its own before it is killed. */
const STOP_GRACE_MS = 10_000;

/** The id of the initialize the front sends a new worker itself; that worker's answer to it is the front's and never reaches the client. */
const FRONT_INITIALIZE_ID = "acp-buzz-channel-front:initialize";

/** What the front tells a worker over its IPC channel; MCP itself travels over the worker's stdin and stdout. */
export type FrontToWorker = { readonly type: "activate"; readonly carry: unknown } | { readonly type: "release" };
/** What a worker answers: `activated`, or `released` with its carry. A type the front does not know is ignored. */
export type WorkerToFront = { readonly type: "activated" } | { readonly type: "released"; readonly carry: unknown };

interface Worker {
  /** The entry it was started from, resolved: which generation it runs. */
  readonly entry: string;
  readonly child: ChildProcess;
  /** The client's requests it has and has not answered: the id as JSON -> the id as the client sent it. */
  readonly inflight: Map<string, unknown>;
  readonly events: EventEmitter;
  /** Whether the front's own initialize is still unanswered: only then is an answer with its id the front's. */
  initializing: boolean;
  gone: boolean;
}

type Peeked = { readonly id?: unknown; readonly method?: unknown; readonly params?: unknown; readonly error?: unknown } | null;

const peek = (line: string): Peeked => {
  try {
    const value = JSON.parse(line) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
};

/** Calls `each` with every whole newline-ended line read from `stream`, the way MCP's stdio framing reads it. */
const eachLine = (stream: Readable, each: (line: string) => void): void => {
  let buffered = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffered += chunk;
    for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
      const line = buffered.slice(0, at);
      buffered = buffered.slice(at + 1);
      if (line.trim() !== "") each(line);
    }
  });
  stream.on("error", () => undefined);
};

/**
 * Runs the front until the client closes its stdin, or the serving worker exits outside a handover; resolves with the code
 * to exit with, the serving worker's own, so an argument a worker refuses still exits 2 and a key it refuses still exits 3.
 */
export const runBuzzChannelFront = (argv: readonly string[]): Promise<number> =>
  new Promise<number>((finish) => {
    const linked = process.argv[1] ?? "";
    // The node the client started this with, by the path it named, so a worker runs the generation's own node when `current` moved.
    const node = isAbsolute(process.argv0) ? process.argv0 : process.execPath;
    const log = (line: string): void => void process.stderr.write(`buzz-channel: ${line}\n`);
    const toClient = (line: string): void => void process.stdout.write(`${line}\n`);
    const resolved = (): string | null => {
      try {
        return realpathSync(linked);
      } catch {
        return null;
      }
    };

    const workers = new Set<Worker>();
    /**
     * Every message and notice handed to the client, by its `event_id` or `message_id`: whichever worker serves next is told, so
     * none is shown twice however the worker that showed it ended (a release that never came, a crash while taking over).
     */
    const shown = new Set<string>();
    let serving!: Worker;
    let initParams: unknown;
    let initialized = false;
    let handingOver = false;
    let held: string[] | null = null;
    let refused: string | null = null;
    let closing = false;
    let ended = false;

    const end = (code: number): void => {
      if (ended) return;
      ended = true;
      clearInterval(poll);
      for (const w of workers) w.child.stdin?.end();
      finish(code);
    };

    const fromWorker = (w: Worker, line: string): void => {
      const m = peek(line);
      if (m !== null && m.method === undefined && m.id !== undefined) {
        if (w.initializing && m.id === FRONT_INITIALIZE_ID) {
          w.initializing = false;
          w.events.emit("initialize", m.error === undefined);
          return;
        }
        w.inflight.delete(JSON.stringify(m.id));
        if (w.inflight.size === 0) w.events.emit("idle");
      } else if (typeof m?.method === "string" && m.id === undefined) {
        const meta = (m.params as { meta?: Record<string, unknown> } | undefined)?.meta;
        for (const key of ["event_id", "message_id"]) {
          const id = meta?.[key];
          if (typeof id === "string" && id !== "") shown.add(id);
        }
      }
      toClient(line);
    };

    const start = (entry: string): Worker => {
      const child = spawn(node, [...process.execArgv, entry, ...argv], {
        stdio: ["pipe", "pipe", "inherit", "ipc"],
        env: { ...process.env, [CHANNEL_WORKER_ENV]: "1" },
      });
      const w: Worker = { entry, child, inflight: new Map(), events: new EventEmitter(), initializing: false, gone: false };
      workers.add(w);
      child.stdin?.on("error", () => undefined);
      eachLine(child.stdout!, (line) => fromWorker(w, line));
      child.on("message", (message: unknown) => {
        const type = typeof message === "object" && message !== null ? (message as { type?: unknown }).type : undefined;
        if (type === "activated" || type === "released") w.events.emit(type, message);
      });
      const gone = (code: number): void => {
        if (w.gone) return;
        w.gone = true;
        workers.delete(w);
        // A request it took and never answered is answered, so the session is not left waiting on it.
        for (const id of w.inflight.values()) {
          toClient(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: "the channel worker stopped before it answered" } }));
        }
        w.inflight.clear();
        w.events.emit("gone");
        if (w !== serving) return;
        if (!handingOver || closing) end(code);
        // The serving worker is gone in the middle of a handover: what the client sends waits for the one that takes over.
        else held ??= [];
      };
      // `close` comes after the worker's stdout has been read to its end, so nothing it wrote is lost to a race with its exit.
      child.on("close", (code) => gone(code ?? 1));
      child.on("error", () => {
        if (child.pid === undefined) gone(1);
      });
      return w;
    };

    /** The worker's next `event`; `undefined` when it is gone first or `ms` pass. */
    const next = (w: Worker, event: string, ms = HANDOVER_STEP_MS): Promise<unknown> =>
      new Promise((resolve) => {
        if (w.gone) {
          resolve(undefined);
          return;
        }
        const settle = (value: unknown): void => {
          clearTimeout(timer);
          w.events.off(event, onEvent);
          w.events.off("gone", onGone);
          resolve(value);
        };
        const onEvent = (value: unknown): void => settle(value ?? true);
        const onGone = (): void => settle(undefined);
        const timer = setTimeout(onGone, ms);
        w.events.on(event, onEvent);
        w.events.on("gone", onGone);
      });

    /** What a worker taking the session over is given: what the last one handed over, if it did, and everything already shown. */
    const carryFrom = (handed: unknown): unknown => ({ ...(typeof handed === "object" && handed !== null ? handed : {}), shown: [...shown] });

    const tell = (w: Worker, message: FrontToWorker): void => {
      try {
        w.child.send(message);
      } catch {
        /* a worker that cannot be told has stopped, and its `close` says so */
      }
    };

    const kill = async (w: Worker): Promise<void> => {
      w.child.kill("SIGKILL");
      await next(w, "gone");
    };

    const stop = (w: Worker): void => {
      w.child.stdin?.end();
      setTimeout(() => {
        if (!w.gone) w.child.kill("SIGKILL");
      }, STOP_GRACE_MS).unref();
    };

    const deliver = (line: string): void => {
      if (held !== null) {
        held.push(line);
        return;
      }
      const m = peek(line);
      if (typeof m?.method === "string" && m.id !== undefined && m.id !== null) serving.inflight.set(JSON.stringify(m.id), m.id);
      serving.child.stdin?.write(`${line}\n`);
    };

    const fromClient = (line: string): void => {
      const m = peek(line);
      if (m?.method === "initialize" && initParams === undefined) initParams = m.params ?? {};
      if (m?.method === "notifications/initialized") initialized = true;
      deliver(line);
    };

    const handOver = async (entry: string): Promise<void> => {
      handingOver = true;
      const old = serving;
      const fresh = start(entry);
      fresh.initializing = true;
      fresh.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id: FRONT_INITIALIZE_ID, method: "initialize", params: initParams })}\n`);
      if ((await next(fresh, "initialize")) !== true) {
        await kill(fresh);
        refused = entry;
        log(`stays on ${old.entry}: the worker at ${entry} did not start`);
      } else {
        fresh.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
        held ??= [];
        // One wait for both, so a worker that is stuck holds the client's messages for one step's time, not two.
        const releasedBy = Date.now() + HANDOVER_STEP_MS;
        if (old.inflight.size > 0) await next(old, "idle");
        tell(old, { type: "release" });
        const released = (await next(old, "released", Math.max(0, releasedBy - Date.now()))) as { carry?: unknown } | undefined;
        // One that will not release is ended before another subscribes; its state is as it last saved it.
        if (released === undefined) await kill(old);
        const carry = carryFrom(released?.carry);
        tell(fresh, { type: "activate", carry });
        if ((await next(fresh, "activated")) !== undefined) {
          serving = fresh;
          stop(old);
          log(`runs ${entry}`);
        } else {
          await kill(fresh);
          refused = entry;
          tell(old, { type: "activate", carry: carryFrom(carry) });
          if ((await next(old, "activated")) === undefined) {
            log(`neither ${old.entry} nor ${entry} would serve`);
            end(1);
            return;
          }
          log(`stays on ${old.entry}: the worker at ${entry} did not take over`);
        }
      }
      if (serving.gone) {
        end(1);
        return;
      }
      const waiting = held ?? [];
      held = null;
      handingOver = false;
      for (const line of waiting) deliver(line);
    };

    const poll = setInterval(() => {
      if (handingOver || closing || !initialized || initParams === undefined) return;
      const entry = resolved();
      if (entry === null || entry === serving.entry || entry === refused) return;
      void handOver(entry);
    }, GENERATION_POLL_MS);
    poll.unref();

    serving = start(resolved() ?? linked);
    tell(serving, { type: "activate", carry: null });
    eachLine(process.stdin, fromClient);
    process.stdin.on("end", () => {
      // The client is done: every worker is told so, and the serving one's exit is the front's.
      closing = true;
      for (const w of workers) w.child.stdin?.end();
      setTimeout(() => {
        for (const w of workers) w.child.kill("SIGKILL");
        end(0);
      }, STOP_GRACE_MS).unref();
    });
    process.stdout.on("error", () => end(0));
  });
