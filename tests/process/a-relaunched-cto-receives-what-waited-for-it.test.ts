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

  /** Every message the channel sent, by id, whether or not the session took it. */
  const sent: { id: string; content: string }[] = [];
  const enters = (id: string, content: string): void => appendFileSync(transcript, `${JSON.stringify({
    type: "queue-operation", operation: "enqueue", timestamp: new Date().toISOString(), sessionId: session,
    content: `<channel source="acp-buzz-channel" principal="acp" message_id="${id}" project="${PROJECT}">\n${content}\n</channel>`,
  })}\n`);
  /** Starts the channel as Claude Code starts it; `take` is what the session does with the nth notification. */
  const launch = async (take: (nth: number, enter: () => void, transport: StdioClientTransport) => void) => {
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
      const { content, meta } = n.params as { content: string; meta: { message_id: string } };
      sent.push({ id: meta.message_id, content });
      take(nth++, () => enters(meta.message_id, content), transport);
    };
    await client.connect(transport);
    return client;
  };
  const receipted = (): string[] => readChannelReceipts(channelReceiptPath(stateDir, PROJECT)).receipts
    .flatMap((r) => (r.type === "emitted" && "messageId" in r ? [r.messageId] : []));
  const settle = () => applyChannelReceipts(channelQueueDepsFor(h.cp), CTO, readChannelReceipts(channelReceiptPath(stateDir, PROJECT)).receipts);
  return { h, ids, sent, launch, receipted, settle, statusOf: (id: string) => h.cp.outbox.get(id)?.status };
};
const within = { timeout: 25_000, interval: 50 };

describe("a relaunched CTO with messages waiting", () => {
  it("gets a message again when the session dropped it, and nothing is recorded as delivered before it arrived", async () => {
    const t = setup(3);
    let recordedWhenDropped: string[] | null = null;
    const client = await t.launch((nth, enter) => {
      if (nth > 0) return enter();
      setTimeout(() => { recordedWhenDropped = t.receipted(); t.settle(); }, 1_500);
    });
    try {
      await vi.waitFor(() => expect(t.receipted()).toEqual(t.ids), within);
      expect(recordedWhenDropped).toEqual([]);
      // The dropped one twice, the ones behind it once: they were not sent while the session was not listening.
      expect(t.sent.map((one) => one.id)).toEqual([t.ids[0], ...t.ids]);
      t.settle();
      expect(t.ids.map(t.statusOf)).toEqual(["ACKED", "ACKED", "ACKED"]);
    } finally {
      await client.close();
      t.h.cp.close();
    }
  }, 60_000);

  it("does not send a message again because its transcript line came late", async () => {
    const t = setup(1);
    const client = await t.launch((_nth, enter) => void setTimeout(enter, 3_000));
    try {
      await vi.waitFor(() => expect(t.receipted()).toEqual(t.ids), within);
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      expect(t.sent).toHaveLength(1);
    } finally {
      await client.close();
      t.h.cp.close();
    }
  }, 60_000);

  it("does not send a message again when the channel died after it arrived and before it was recorded", async () => {
    const t = setup(1);
    let died!: () => void;
    const dead = new Promise<void>((resolve) => { died = resolve; });
    await t.launch((_nth, enter, transport) => {
      process.kill(transport.pid!, "SIGKILL");
      enter();
      died();
    });
    await dead;
    const client = await t.launch((_nth, enter) => enter());
    try {
      await vi.waitFor(() => expect(t.receipted()).toContain(t.ids[0]), within);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(t.sent).toHaveLength(1);
      t.settle();
      expect(t.statusOf(t.ids[0]!)).toBe("ACKED");
    } finally {
      await client.close();
      t.h.cp.close();
    }
  }, 60_000);
});
