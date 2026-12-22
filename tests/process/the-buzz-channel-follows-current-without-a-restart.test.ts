import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

import { MAX_THREAD_REPLIES } from "../../src/buzz/buzz-channel.ts";
import { appendChannelInbox, channelReceiptPath, readChannelReceipts } from "../../src/buzz/buzz-channel-files.ts";
import { ManualClock } from "../../src/core/clock.ts";
import { AuditLog } from "../../src/db/audit.ts";
import { Db } from "../../src/db/database.ts";
import { buzzMessageNonce } from "../../src/ingress/buzz-message.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { Outbox } from "../../src/outbox/outbox.ts";
import { SELF_CLAIM_EXECUTOR_KIND } from "../../src/registry/canonical-self-claim.ts";
import { cleanupTempDirs, seedRun, tempDir } from "../helpers/fixtures.ts";
import { startLocalWebSocketRelay, type LocalWebSocketRelay } from "../helpers/local-websocket-relay.ts";

/**
 * A CTO session's channel is started once, through `<runtime>/current`, and lives as long as the session: Claude Code never
 * restarts a stdio server that exits. A deploy moves `current`; the session must then be served by the new generation's code
 * on the same stdio, with nothing it was shown shown twice and nothing sent to it lost, and a generation that cannot serve
 * must leave the one that does in place. Everything here is the test's own: keys, relay, daemon database and runtime links.
 */

afterAll(cleanupTempDirs);

const SRC = fileURLToPath(new URL("../../src/", import.meta.url));
const REPO = fileURLToPath(new URL("../../", import.meta.url));
const SOURCE_NODE = ["--experimental-transform-types", "--disable-warning=ExperimentalWarning"];
const ROOM = "11111111-1111-4111-8111-111111111111";
const MARK = "[generation B]";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 45_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
};

/** A generation as a deploy installs one beside the others: its own copy of the code, altered when the test says so. */
const generation = (root: string, name: string, alter?: (src: string) => void): string => {
  const dir = join(root, name);
  cpSync(SRC, join(dir, "src"), { recursive: true });
  symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"));
  cpSync(join(REPO, "package.json"), join(dir, "package.json"));
  alter?.(join(dir, "src"));
  return join(dir, "src");
};

const edit = (file: string, from: string, to: string): void => {
  const text = readFileSync(file, "utf8");
  if (!text.includes(from)) throw new Error(`${file} has no ${from}`);
  writeFileSync(file, text.replace(from, to));
};

/** `current` moved the way a deploy moves it: a new link renamed over the old one. */
const point = (current: string, target: string): void => {
  const staged = `${current}.next`;
  symlinkSync(target, staged);
  renameSync(staged, current);
};

const cto = generateSecretKey();
const ctoPub = getPublicKey(cto);
const ceo = generateSecretKey();

const relays: LocalWebSocketRelay[] = [];
const clients: Client[] = [];
const databases: Db[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  for (const relay of relays.splice(0)) await relay.close();
  for (const db of databases.splice(0)) db.close();
});

/**
 * The daemon's state directory: an adopted canonical CTO with one in-band instruction waiting for it; `enqueue` adds another
 * without ringing, and `say` admits a CEO message to the CTO and rings its window unless told not to (#1441).
 */
const daemonState = (state: string) => {
  const db = new Db(join(state, "state.sqlite"));
  databases.push(db);
  const clock = new ManualClock();
  const audit = new AuditLog(db, clock);
  const outbox = new Outbox(db, clock, audit, () => false);
  const run = seedRun({ db, clock, repoPath: state });
  db.run(`INSERT INTO actor_target_bindings (target_binding_id, target_actor_id, executor_kind, target_locator, target_locator_digest, bound_at)
    SELECT 'target-cto', actor_id, ?, 'conversation', 'sha256:conversation', 't' FROM assignments WHERE role_key = ?`, [SELF_CLAIM_EXECUTOR_KIND, run.roleKey]);
  const to = { roleKey: run.roleKey, bindingGeneration: run.generation, targetSessionId: run.sessionId };
  const enqueue = (key: string): string => {
    const queued = outbox.enqueue({ ...to, idempotencyKey: key, runId: run.runId, kind: MessageKind.RESUME_REVIEW, payload: { runId: run.runId } });
    if (!queued.allowed) throw new Error(queued.message);
    return queued.value.messageId;
  };
  const say = (event: { id: string }, ring: boolean): void => {
    db.run("INSERT INTO buzz_events (event_id, payload_json) VALUES (?, ?)", [event.id, JSON.stringify(event)]);
    const queued = outbox.enqueue({
      ...to, idempotencyKey: `peer:${event.id}`, runId: null, kind: MessageKind.PEER_MESSAGE,
      payload: { sourceChannel: "buzz", sourceNonce: buzzMessageNonce(event.id, run.roleKey), sourcePayloadDigest: "sha256:digest" },
    });
    if (!queued.allowed) throw new Error(queued.message);
    if (ring) appendChannelInbox(state, run.projectId, [queued.value.messageId]);
  };
  return { projectId: run.projectId, inBandMessageId: enqueue("resume-review-1"), enqueue, say };
};

/** The processes `pid` started: the front's workers. */
const childrenOf = (pid: number): number[] =>
  execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 10_000 })
    .split("\n")
    .map((line) => line.trim().split(/\s+/u).map(Number))
    .filter((row) => row.length === 2 && row[1] === pid)
    .map((row) => row[0]!);

/** The id the front gives the initialize it sends a new worker itself; a client may use any id, this one included. */
const FRONT_INITIALIZE_ID = "acp-buzz-channel-front:initialize";

/**
 * `transcript`: the session has a transcript the channel confirms by, and the stand-in writes a line for everything it is shown
 * except the events in `held`, which wait until `release`.
 */
const world = async (generations: Record<string, (src: string) => void>, options: { transcript?: boolean } = {}) => {
  const root = tempDir("acp-channel-swap-");
  const state = join(root, "state");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  chmodSync(state, 0o700);
  const { projectId, inBandMessageId, enqueue, say: admit } = daemonState(state);
  const keyFile = join(root, "cto.priv");
  writeFileSync(keyFile, `${Buffer.from(cto).toString("hex")}\n`, { mode: 0o600 });
  chmodSync(keyFile, 0o600);
  const certKey = join(root, "relay.key");
  const certPem = join(root, "relay.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", certKey, "-out", certPem, "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore", timeout: 30_000 });
  const relay = await startLocalWebSocketRelay({ tls: { key: readFileSync(certKey), cert: readFileSync(certPem) } });
  relays.push(relay);
  const published: { readonly content: string }[] = [];
  // A reply waits a while for the relay's verdict, as one does over a real network, so a deploy finds replies in flight.
  relay.onEvent = async (event) => {
    published.push(event);
    await sleep(600);
    return { ok: true, message: "" };
  };
  // Generation A is this checkout's own code unless the test alters it too.
  const gens: Record<string, string> = { A: SRC };
  for (const [name, alter] of Object.entries(generations)) gens[name] = generation(root, `generation-${name}`, alter);
  const current = join(root, "current");
  point(current, gens["A"]!);

  const session = "5e55105e-0000-4000-8000-000000000001";
  const folder = join(root, "claude", "projects", join(root, "work").replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(folder, { recursive: true });
  const enter = (meta: Record<string, string>) => appendFileSync(join(folder, `${session}.jsonl`), `${JSON.stringify({
    type: "queue-operation", operation: "enqueue", timestamp: new Date().toISOString(),
    content: `<channel source="acp-buzz-channel" principal="${meta["principal"]}" message_id="${meta["message_id"]}">x</channel>`,
  })}\n`);
  const held = new Set<string>();
  const waiting: Record<string, string>[] = [];
  const release = () => waiting.splice(0).forEach(enter);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      ...SOURCE_NODE, join(current, "cli", "buzz-channel.ts"),
      "--project-id", projectId, "--key-file", keyFile, "--room", ROOM, "--state-dir", state, "--relay-url", relay.url,
    ],
    env: {
      PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", NODE_EXTRA_CA_CERTS: certPem,
      ...(options.transcript ? { CLAUDE_CODE_SESSION_ID: session, CLAUDE_CONFIG_DIR: join(root, "claude"), CLAUDE_PROJECT_DIR: join(root, "work") } : {}),
    },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const client = new Client({ name: "claude-code-stand-in", version: "0" }, { capabilities: {} });
  clients.push(client);
  const shown: Record<string, string>[] = [];
  client.fallbackNotificationHandler = async (notification) => {
    if (notification.method !== "notifications/claude/channel") return;
    const meta = (notification.params as { meta: Record<string, string> }).meta;
    shown.push(meta);
    if (options.transcript) {
      if (held.has(meta["event_id"] ?? "")) waiting.push(meta);
      else enter(meta);
    }
  };
  const clientErrors: string[] = [];
  client.onerror = (error) => void clientErrors.push(error.message);
  let closed = false;
  client.onclose = () => {
    closed = true;
  };
  await client.connect(transport);
  const pid = transport.pid;
  // The SDK client numbers its own requests; a string id is one this test sent itself, and its answer is kept here.
  const raw: { id?: unknown; result?: unknown; error?: unknown }[] = [];
  const toClient = transport.onmessage;
  transport.onmessage = (message) => {
    if ("id" in message && typeof message.id === "string") raw.push(message);
    else toClient?.(message);
  };
  const sendRaw = (id: string, method: string) => transport.send({ jsonrpc: "2.0", id, method });

  /** A CEO message to this CTO, on the relay and admitted by the daemon; `tags` replaces the mention, and `ring: false` leaves the window unrung. */
  const say = (text: string, options: { tags?: string[][]; ring?: boolean } = {}) => {
    const tags = options.tags ?? [["h", ROOM], ["p", ctoPub]];
    const event = finalizeEvent({ kind: 9, created_at: Math.floor(Date.now() / 1000), tags, content: text }, ceo);
    relay.publish(event, { push: false });
    admit(event, options.ring ?? true);
    return event.id;
  };
  const timesShown = (eventId: string) => shown.filter((meta) => meta["event_id"] === eventId).length;
  const notices = (messageId = inBandMessageId) => shown.filter((meta) => meta["message_id"] === messageId).length;
  const reply = async (eventId: string, text: string) => {
    const result = await client.callTool({ name: "reply", arguments: { room: ROOM, event_id: eventId, kind: "report", text } });
    return { isError: result.isError === true, text: (result.content as { text: string }[])[0]?.text ?? "" };
  };
  const timesPublished = (text: string) => published.filter((event) => event.content === text).length;
  const replyTool = async () => (await client.listTools()).tools.find((tool) => tool.name === "reply")?.description ?? "";
  return {
    gens, current, client, transport, pid, shown, clientErrors, say, timesShown, notices, reply, timesPublished, replyTool, enqueue, raw, sendRaw,
    workers: () => childrenOf(pid!),
    held, release,
    receipted: () => readChannelReceipts(channelReceiptPath(state, projectId)).receipts.flatMap((r) => (r.type === "emitted" && "messageId" in r ? [r.messageId] : [])),
    messageOf: (eventId: string) => shown.find((meta) => meta["event_id"] === eventId)?.["message_id"] ?? "",
    stderr: () => stderr,
    closed: () => closed,
  };
};

describe("a channel whose runtime's current link moves", () => {
  it("is served by the new generation on the same stdio session, and shows every message once and answers every reply once", async () => {
    const w = await world({ B: (src) => edit(join(src, "buzz", "buzz-channel-mcp.ts"), "\"Post a reply in the project's Buzz room", `"${MARK} Post a reply in the project's Buzz room`) });
    expect(await w.replyTool()).not.toContain(MARK);
    await until("the in-band notice", () => w.notices() === 1);

    const before = w.say("before the deploy");
    await until("the mention sent before the deploy", () => w.timesShown(before) === 1);
    expect(await w.reply(before, "answered before the deploy")).toEqual({ isError: false, text: expect.stringMatching(/^posted [0-9a-f]{64}$/u) });
    // A thread holds at most MAX_THREAD_REPLIES replies, so the answers around the deploy go round threads opened before it,
    // and stop before any of them is full.
    const threads = [before, ...Array.from({ length: 11 }, (_, i) => w.say(`a thread before the deploy ${i}`))];
    await until("the threads opened before the deploy", () => threads.every((id) => w.timesShown(id) === 1));
    const replyBudget = threads.length * (MAX_THREAD_REPLIES - 1);

    // The deploy. While the channel changes over, the CEO keeps writing and the CTO keeps answering, on a clock of their own,
    // so some of it lands while the front holds the session between the two workers.
    point(w.current, w.gens["B"]!);
    const around: string[] = [];
    const answers: Promise<{ isError: boolean; text: string }>[] = [];
    const traffic = setInterval(() => {
      const i = around.length;
      around.push(w.say(`around the deploy ${i}`));
      if (i < replyBudget) answers.push(w.reply(threads[i % threads.length]!, `answered around the deploy ${i}`));
    }, 150);
    try {
      await until("the worker of generation B", async () => (await w.replyTool()).includes(MARK));
      await sleep(1_000);
    } finally {
      clearInterval(traffic);
    }
    await until("every mention sent around the deploy", () => around.every((id) => w.timesShown(id) >= 1));
    const results = await Promise.all(answers);
    const last = w.say("after the deploy");
    await until("the mention sent after the deploy", () => w.timesShown(last) === 1);
    expect(await w.reply(last, "answered after the deploy")).toEqual({ isError: false, text: expect.stringMatching(/^posted [0-9a-f]{64}$/u) });
    // Anything shown twice would have arrived by now: every worker drains the queue when it starts serving.
    await sleep(1_500);

    expect([before, ...around, last].map(w.timesShown)).toEqual([before, ...around, last].map(() => 1));
    expect(w.notices()).toBe(1);
    expect(results.every((result) => !result.isError && /^posted /u.test(result.text))).toBe(true);
    expect(results.map((_, i) => w.timesPublished(`answered around the deploy ${i}`))).toEqual(results.map(() => 1));
    expect(w.timesPublished("answered before the deploy")).toBe(1);
    expect(w.timesPublished("answered after the deploy")).toBe(1);
    // One session: the process Claude Code started is the one still answering, it was never closed or re-initialized, and
    // nothing arrived that the client did not ask for.
    expect(w.transport.pid).toBe(w.pid);
    expect(w.closed()).toBe(false);
    expect(w.clientErrors).toEqual([]);
    expect(await w.replyTool()).toContain(MARK);
  }, 120_000);

  it("stays on the generation it runs when the new one cannot start or cannot take over, and moves once a good one is current", async () => {
    const w = await world({
      // Fails as it loads: the entry throws before anything runs.
      C: (src) => edit(join(src, "cli", "buzz-channel.ts"), "#!/usr/bin/env node\n", "#!/usr/bin/env node\nthrow new Error(\"generation C does not load\");\n"),
      // Starts and answers initialize, then fails when it is asked to take the session over.
      D: (src) => edit(join(src, "buzz", "buzz-channel.ts"), "  constructor(options: BuzzChannelOptions) {\n", "  constructor(options: BuzzChannelOptions) {\n    throw new Error(\"generation D cannot take over\");\n"),
      B: (src) => edit(join(src, "buzz", "buzz-channel-mcp.ts"), "\"Post a reply in the project's Buzz room", `"${MARK} Post a reply in the project's Buzz room`),
    });
    await until("the in-band notice", () => w.notices() === 1);
    const first = w.say("before any deploy");
    await until("the first mention", () => w.timesShown(first) === 1);

    const stillServing = async (label: string): Promise<string> => {
      expect(await w.replyTool()).not.toContain(MARK);
      const id = w.say(`while ${label} is current`);
      await until(`the mention sent while ${label} is current`, () => w.timesShown(id) === 1);
      expect(await w.reply(id, `answered while ${label} is current`)).toEqual({ isError: false, text: expect.stringMatching(/^posted /u) });
      return id;
    };

    point(w.current, w.gens["C"]!);
    await until("the front to give up on generation C", () => /stays on .*generation-C/u.test(w.stderr()));
    const duringC = await stillServing("C");

    point(w.current, w.gens["D"]!);
    await until("the front to give up on generation D", () => /stays on .*generation-D/u.test(w.stderr()));
    const duringD = await stillServing("D");

    point(w.current, w.gens["B"]!);
    await until("the worker of generation B", async () => (await w.replyTool()).includes(MARK));
    const onB = w.say("once B is current");
    await until("the mention sent once B is current", () => w.timesShown(onB) === 1);
    expect(await w.reply(onB, "answered once B is current")).toEqual({ isError: false, text: expect.stringMatching(/^posted /u) });
    await sleep(1_500);

    expect([first, duringC, duringD, onB].map(w.timesShown)).toEqual([1, 1, 1, 1]);
    expect(w.notices()).toBe(1);
    expect(["C", "D"].map((label) => w.timesPublished(`answered while ${label} is current`))).toEqual([1, 1]);
    expect(w.transport.pid).toBe(w.pid);
    expect(w.closed()).toBe(false);
    expect(w.clientErrors).toEqual([]);
  }, 180_000);

  const markB = (src: string): void =>
    edit(join(src, "buzz", "buzz-channel-mcp.ts"), "\"Post a reply in the project's Buzz room", `"${MARK} Post a reply in the project's Buzz room`);

  it("shows an announced notice once when the serving worker stalls in its release and the new one takes over with no handover from it", async () => {
    const w = await world({ B: markB });
    await until("the in-band notice", () => w.notices() === 1);
    expect(w.workers()).toHaveLength(1);
    const [serving] = w.workers();
    // Stopped, it never answers the release: the front gives up on it after its wait and the new worker takes over without its carry.
    // Nothing is asked of the session meanwhile: a request would wait on the stopped worker, not on what is measured here.
    process.kill(serving!, "SIGSTOP");
    try {
      point(w.current, w.gens["B"]!);
      await until("the front to run generation B", () => /runs .*generation-B/u.test(w.stderr()), 120_000);
      expect(await w.replyTool()).toContain(MARK);
    } finally {
      try {
        process.kill(serving!, "SIGKILL");
      } catch {
        /* the front already ended it */
      }
    }
    const after = w.say("after the stalled release");
    await until("the mention sent after the stalled release", () => w.timesShown(after) === 1);
    await sleep(1_500);
    expect(w.notices()).toBe(1);
    expect(w.timesShown(after)).toBe(1);
  }, 180_000);

  it("shows a notice once when the new worker announces it and dies before it takes over, and the old one serves again", async () => {
    const w = await world({
      // Starts, serves, shows what is waiting, and exits before it ever says it took the session over. The serving generation
      // drains when it starts and when the daemon rings, and the row added below is never rung, so only the new worker sees it.
      E: (src) => {
        edit(join(src, "cli", "buzz-channel.ts"), "      accepted();\n", "      void accepted;\n");
        edit(join(src, "buzz", "buzz-channel.ts"), "      if (written !== false) this.#receipted.add(row.messageId);\n",
          "      if (written !== false) this.#receipted.add(row.messageId);\n      setTimeout(() => process.exit(5), 200);\n");
      },
    });
    await until("the in-band notice", () => w.notices() === 1);
    const first = w.say("before the deploy");
    await until("the mention sent before the deploy", () => w.timesShown(first) === 1);

    const late = w.enqueue("resume-review-late");
    point(w.current, w.gens["E"]!);
    await until("the front to give up on generation E", () => /stays on .*generation-E/u.test(w.stderr()), 60_000);
    await until("the notice for the row added during the handover", () => w.notices(late) >= 1);
    const after = w.say("after the failed handover");
    await until("the mention sent after the failed handover", () => w.timesShown(after) === 1);
    expect(await w.reply(after, "answered after the failed handover")).toEqual({ isError: false, text: expect.stringMatching(/^posted /u) });
    await sleep(1_500);
    expect(w.notices(late)).toBe(1);
    expect([first, after].map(w.timesShown)).toEqual([1, 1]);
  }, 180_000);

  it("answers a client request whose id is the one the front gives its own initialize", async () => {
    const w = await world({});
    await w.sendRaw(FRONT_INITIALIZE_ID, "tools/list");
    await until("the answer to that request", () => w.raw.some((m) => m.id === FRONT_INITIALIZE_ID), 15_000);
    expect(w.raw.find((m) => m.id === FRONT_INITIALIZE_ID)).toMatchObject({ result: { tools: [expect.objectContaining({ name: "reply" }), expect.objectContaining({ name: "acknowledge" })] } });
  }, 120_000);

  it("writes every answer it owes before it exits, when the serving worker dies with thousands of requests outstanding", async () => {
    const w = await world({});
    const [serving] = w.workers();
    // Stopped, it answers nothing, so every request is still outstanding when it dies.
    process.kill(serving!, "SIGSTOP");
    const ids = Array.from({ length: 5_000 }, (_, i) => `outstanding-${i}`);
    await Promise.all(ids.map((id) => w.sendRaw(id, "tools/list")));
    await sleep(3_000);
    process.kill(serving!, "SIGKILL");
    await until("the front to exit with its serving worker", () => w.closed(), 60_000);
    const answered = new Set(w.raw.filter((m) => m.error !== undefined).map((m) => m.id));
    expect(answered.size).toBe(ids.length);
  }, 180_000);

  it("keeps a message the new worker showed before it died answerable and its thread heard, once the old worker serves again", async () => {
    const w = await world({
      // Shows the first message it is handed, and exits the moment the client has it: before it records the message, saves
      // anything about it, or says it took the session over.
      F: (src) => {
        edit(join(src, "cli", "buzz-channel.ts"), "      accepted();\n", "      void accepted;\n");
        edit(join(src, "buzz", "buzz-channel.ts"), "await this.#o.onNotification(this.#notificationOf(row));\n",
          "await this.#o.onNotification(this.#notificationOf(row));\n          await new Promise<void>((written) => process.stdout.write(\"\", () => written()));\n          process.exit(6);\n");
      },
    });
    const first = w.say("before the deploy");
    await until("the mention sent before the deploy", () => w.timesShown(first) === 1);

    // Admitted, not rung: the serving worker never drains it, so the new worker is the first to show it.
    const shownByTheDead = w.say("shown by a worker that died", { ring: false });
    point(w.current, w.gens["F"]!);
    await until("the front to give up on generation F", () => /stays on .*generation-F/u.test(w.stderr()), 60_000);
    await until("the message the new worker showed", () => w.timesShown(shownByTheDead) >= 1);

    const replied = await w.reply(shownByTheDead, "answered after the recovery");
    // The CEO answers in that thread without naming the CTO, and the daemon routes it here.
    const inThread = w.say("a follow-up in the thread", { tags: [["h", ROOM], ["e", shownByTheDead, "", "reply"]] });
    await until("the follow-up in the thread", () => w.timesShown(inThread) >= 1, 20_000).catch(() => undefined);
    await sleep(1_500);
    expect({ replied, shown: [first, shownByTheDead, inThread].map(w.timesShown), published: w.timesPublished("answered after the recovery") }).toEqual({
      replied: { isError: false, text: expect.stringMatching(/^posted /u) },
      shown: [1, 1, 1],
      published: 1,
    });
  }, 180_000);

  it("with a transcript, never shows again a message the old worker showed that is not in the transcript yet, and receipts it once it is", async () => {
    const w = await world({ B: (src) => edit(join(src, "buzz", "buzz-channel-mcp.ts"), "\"Post a reply in the project's Buzz room", `"${MARK} Post a reply in the project's Buzz room`) },
      { transcript: true });
    const first = w.say("confirmed before the deploy");
    await until("the mention sent before the deploy", () => w.timesShown(first) === 1);
    await until("its receipt", () => w.receipted().includes(w.messageOf(first)));

    const pending = w.say("shown, its line late", { ring: false });
    w.held.add(pending);
    w.say("rings the window");
    await until("the late one shown by the old worker", () => w.timesShown(pending) === 1);
    point(w.current, w.gens["B"]!);
    await until("the worker of generation B", async () => (await w.replyTool()).includes(MARK));
    await sleep(2_000);
    expect(w.timesShown(pending)).toBe(1);
    expect(w.receipted()).not.toContain(w.messageOf(pending));
    w.release();
    await until("the late one's receipt", () => w.receipted().includes(w.messageOf(pending)), 30_000);
    await sleep(1_000);
    expect(w.timesShown(pending)).toBe(1);
    expect(w.receipted().filter((id) => id === w.messageOf(pending))).toHaveLength(1);
  }, 180_000);
});
