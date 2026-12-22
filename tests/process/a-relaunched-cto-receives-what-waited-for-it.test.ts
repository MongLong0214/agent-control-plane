import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { generateSecretKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it, vi } from "vitest";

import { channelReceiptPath, readChannelReceipts } from "../../src/buzz/buzz-channel-files.ts";
import { applyChannelReceipts } from "../../src/buzz/buzz-channel-queue.ts";
import { channelQueueDepsFor } from "../../src/ingress/owner-message-ledger.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { CONVERSATION, CTO, PROJECT, canonicalCtoFixture } from "../helpers/canonical-cto-reattach.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * On 2026-12-22 a relaunched CTO's channel sent three waiting messages the moment its MCP handshake completed. Claude Code
 * was not listening yet and dropped them, and they were recorded as delivered. Here the real channel program runs against a
 * stand-in for Claude Code that drops notifications, or writes its transcript late, or dies, as a real session can.
 */
const ENTRY = fileURLToPath(new URL("../../src/cli/buzz-channel.ts", import.meta.url));

const setup = (messages: number) => {
  const { h } = canonicalCtoFixture();
  const stateDir = dirname(h.cp.config.databasePath);
  const binding = h.cp.bindings.active(CTO)!;
  const ids = Array.from({ length: messages }, (_, n) => {
    const queued = h.cp.outbox.enqueue({
      idempotencyKey: `waiting-${n}`, roleKey: CTO, bindingGeneration: binding.bindingGeneration, targetSessionId: binding.sessionId,
      runId: null, kind: MessageKind.RUN_DISPATCH, payload: { instruction: `work ${n}` },
    });
    if (!queued.allowed) throw new Error(queued.message);
    return queued.value.messageId;
  });
  const home = tempDir("acp-relaunched-cto-");
  const keyFile = join(home, "cto.priv");
  writeFileSync(keyFile, `${Buffer.from(generateSecretKey()).toString("hex")}\n`, { mode: 0o600 });
  chmodSync(keyFile, 0o600);
  const session = randomUUID();
  const project = join(home, "work");
  const folder = join(home, "claude", "projects", project.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(folder, { recursive: true });
  const transcript = join(folder, `${session}.jsonl`);
  writeFileSync(transcript, `${JSON.stringify({ type: "system", content: "resumed" })}\n`);

  /** Every message the channel sent, by id, whether or not the session took it; checks included. */
  const sent: { id: string; content: string; check: boolean }[] = [];
  const enters = (id: string, content: string): void => appendFileSync(transcript, `${JSON.stringify({
    type: "queue-operation", operation: "enqueue", timestamp: new Date().toISOString(), sessionId: session,
    content: `<channel source="acp-buzz-channel" principal="acp" message_id="${id}" project="${PROJECT}">\n${content}\n</channel>`,
  })}\n`);
  /**
   * Starts the channel as Claude Code starts it; `take` is what the session does with the nth notification and the nth
   * waiting row (`row` is -1 for a channel check). Unless told otherwise, the session takes what it is shown.
   */
  const launch = async (take: (shown: { nth: number; row: number; check: boolean }, enter: () => void, transport: StdioClientTransport) => void = (_s, enter) => enter()) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--experimental-transform-types", "--disable-warning=ExperimentalWarning", ENTRY, "--project-id", PROJECT, "--key-file", keyFile,
        "--room", CONVERSATION, "--state-dir", stateDir, "--relay-url", "wss://127.0.0.1:1"],
      env: {
        PATH: process.env["PATH"] ?? "", HOME: home, CLAUDE_CONFIG_DIR: join(home, "claude"),
        CLAUDE_CODE_SESSION_ID: session, CLAUDE_PROJECT_DIR: project,
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "claude-code-stand-in", version: "0" }, { capabilities: {} });
    let nth = 0;
    client.fallbackNotificationHandler = async (n) => {
      if (n.method !== "notifications/claude/channel") return;
      const { content, meta } = n.params as { content: string; meta: { message_id: string; kind?: string } };
      const check = meta.kind === "CHANNEL_CHECK";
      sent.push({ id: meta.message_id, content, check });
      take({ nth: nth++, row: ids.indexOf(meta.message_id), check }, () => enters(meta.message_id, content), transport);
    };
    await client.connect(transport);
    return client;
  };
  const rows = () => sent.filter((one) => !one.check).map((one) => one.id);
  const receipted = (): string[] => readChannelReceipts(channelReceiptPath(stateDir, PROJECT)).receipts
    .flatMap((r) => (r.type === "emitted" && "messageId" in r ? [r.messageId] : []));
  const settle = () => applyChannelReceipts(channelQueueDepsFor(h.cp), CTO, readChannelReceipts(channelReceiptPath(stateDir, PROJECT)).receipts);
  /** A state file from a channel that recorded showing `id` and died before anything else. */
  const attempted = (id: string) => {
    mkdirSync(join(stateDir, "buzz-channel"), { recursive: true });
    writeFileSync(join(stateDir, "buzz-channel", `${PROJECT}.state.json`), JSON.stringify({ events: [], attempts: [id] }));
  };
  return { h, ids, sent, rows, launch, receipted, settle, attempted, statusOf: (id: string) => h.cp.outbox.get(id)?.status };
};
const within = { timeout: 25_000, interval: 50 };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Kills a launch's channel server and waits until it is gone. */
const killed = () => {
  let died!: () => void;
  const dead = new Promise<void>((resolve) => { died = resolve; });
  return { dead, kill: (transport: StdioClientTransport) => { process.kill(transport.pid!, "SIGKILL"); died(); } };
};

describe("a relaunched CTO with messages waiting", () => {
  it("(a) shows nothing until the session takes a check, then each waiting message once, none receipted before it arrived", async () => {
    const t = setup(3);
    const receiptedWhileDropping: string[][] = [];
    const client = await t.launch(({ nth }, enter) => {
      if (nth < 2) return void receiptedWhileDropping.push(t.receipted());
      enter();
    });
    try {
      await vi.waitFor(() => expect(t.receipted()).toEqual(t.ids), within);
      expect(receiptedWhileDropping).toEqual([[], []]);
      expect(t.sent.slice(0, 3).every((one) => one.check)).toBe(true);
      expect(t.rows()).toEqual(t.ids);
      t.settle();
      expect(t.ids.map(t.statusOf)).toEqual(["ACKED", "ACKED", "ACKED"]);
    } finally {
      await client.close();
      t.h.cp.close();
    }
  }, 60_000);

  it("(b) shows a message once however late its transcript line comes: 6 s, 15 s, 35 s", async () => {
    const t = setup(3);
    const late = [6_000, 15_000, 35_000];
    const client = await t.launch(({ row }, enter) => void (row < 0 ? enter() : setTimeout(enter, late[row])));
    try {
      await vi.waitFor(() => expect(t.receipted()).toEqual(t.ids), { timeout: 60_000, interval: 100 });
      expect(t.rows()).toEqual(t.ids);
    } finally {
      await client.close();
      t.h.cp.close();
    }
  }, 90_000);

  it("(c) does not show a message again when the channel died after it arrived and before it was recorded", async () => {
    const t = setup(1);
    const k = killed();
    await t.launch(({ check }, enter, transport) => {
      if (check) return enter();
      k.kill(transport);
      enter();
    });
    await k.dead;
    const client = await t.launch();
    try {
      await vi.waitFor(() => expect(t.receipted()).toContain(t.ids[0]), within);
      await pause(1_000);
      expect(t.rows()).toEqual(t.ids);
      t.settle();
      expect(t.statusOf(t.ids[0]!)).toBe("ACKED");
    } finally {
      await client.close();
      t.h.cp.close();
    }
  }, 60_000);

  it("(d) receipts, without showing it again, a message whose line came only after the channel died and restarted", async () => {
    const t = setup(1);
    const k = killed();
    let enterLate!: () => void;
    await t.launch(({ check }, enter, transport) => {
      if (check) return enter();
      enterLate = enter;
      k.kill(transport);
    });
    await k.dead;
    const client = await t.launch();
    try {
      await pause(3_000);
      expect(t.receipted()).toEqual([]);
      enterLate();
      await vi.waitFor(() => expect(t.receipted()).toContain(t.ids[0]), within);
      expect(t.rows()).toEqual(t.ids);
    } finally {
      await client.close();
      t.h.cp.close();
    }
  }, 60_000);

  it("(e) leaves a message pending, never shown again, when the channel died after showing it and the line never came", async () => {
    const t = setup(1);
    const k = killed();
    await t.launch(({ check }, enter, transport) => (check ? enter() : k.kill(transport)));
    await k.dead;
    const client = await t.launch();
    try {
      await pause(8_000);
      expect(t.rows()).toEqual(t.ids);
      expect(t.receipted()).toEqual([]);
      t.settle();
      expect(t.statusOf(t.ids[0]!)).toBe("PENDING");
    } finally {
      await client.close();
      t.h.cp.close();
    }
  }, 60_000);

  it("never shows a message a channel recorded as shown before it died, and still shows the next one once", async () => {
    const t = setup(2);
    t.attempted(t.ids[0]!);
    const client = await t.launch();
    try {
      await vi.waitFor(() => expect(t.receipted()).toEqual([t.ids[1]]), within);
      await pause(1_000);
      expect(t.rows()).toEqual([t.ids[1]]);
      t.settle();
      expect(t.statusOf(t.ids[0]!)).toBe("PENDING");
    } finally {
      await client.close();
      t.h.cp.close();
    }
  }, 60_000);
});
