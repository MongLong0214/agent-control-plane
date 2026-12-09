import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import { generateSecretKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it, vi } from "vitest";

import { BuzzChannelRelay, type ChannelNotification } from "../../src/buzz/buzz-channel.ts";
import { windowReader } from "../../src/buzz/buzz-channel-daemon-reads.ts";
import { appendChannelReceipt, channelInboxPath, channelReceiptPath, readChannelReceipts } from "../../src/buzz/buzz-channel-files.ts";
import { applyChannelReceipts } from "../../src/buzz/buzz-channel-queue.ts";
import { wakeRoleHolder } from "../../src/buzz/buzz-daemon.ts";
import { channelQueueDepsFor } from "../../src/ingress/owner-message-ledger.ts";
import { MessageKind } from "../../src/outbox/envelope.ts";
import { CONVERSATION, CTO, PROJECT, canonicalCtoFixture } from "../helpers/canonical-cto-reattach.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * #1441 — an idle interactive CTO window never received in-band work: the daemon wrote nothing to a session it does not
 * drive, and the work waited for the CTO to call a tool it had no reason to call. Now the daemon rings the window's channel
 * for every row it routes there, the channel shows the row from the daemon's own records as the control plane's
 * (`principal="acp"`), and its `emitted` receipt settles the row. Nobody types and no tool is called.
 */
describe("an idle CTO window", () => {
  it("receives a RUN_DISPATCH on its channel as acp work, and the emission receipt settles it", async () => {
    const { h } = canonicalCtoFixture();
    const stateDir = dirname(h.cp.config.databasePath);
    h.cp.outbox.attachInBandWake((roleKey, messageIds) => wakeRoleHolder(h.cp, roleKey, { kind: "in-band dispatch", ids: messageIds ?? [] }));
    const binding = h.cp.bindings.active(CTO)!;
    const payload = { instruction: "start the run" };
    const enqueued = h.cp.outbox.enqueue({
      idempotencyKey: "dispatch-1", roleKey: CTO, bindingGeneration: binding.bindingGeneration, targetSessionId: binding.sessionId,
      runId: null, kind: MessageKind.RUN_DISPATCH, payload,
    });
    if (!enqueued.allowed) throw new Error(enqueued.message);
    const messageId = enqueued.value.messageId;

    // The daemon rings the window: one line naming the row, never its text.
    const inbox = channelInboxPath(stateDir, PROJECT);
    await vi.waitFor(() => expect(existsSync(inbox) && readFileSync(inbox, "utf8")).toBe(`${JSON.stringify({ messageId })}\n`));

    // The channel reads the row from the daemon's database, as its process does, and shows it.
    const shown: ChannelNotification[] = [];
    const channel = new BuzzChannelRelay({
      relayUrl: "wss://relay.example.test",
      projectId: PROJECT,
      secretKey: generateSecretKey(),
      rooms: [CONVERSATION],
      backlog: windowReader(stateDir, PROJECT),
      onNotification: async (n) => void shown.push(n),
      onReceipt: (r) => appendChannelReceipt(stateDir, PROJECT, r),
      openSocket: () => ({ send: () => undefined, close: () => undefined }),
    });
    await channel.drain();
    expect(shown.map((n) => n.meta)).toEqual([{ principal: "acp", message_id: messageId, project: PROJECT, kind: MessageKind.RUN_DISPATCH }]);
    expect(JSON.parse(shown[0]!.content)).toEqual(payload);

    // The daemon applies the channel's receipt: the row is settled as role_dispatch_pending would have settled it.
    const receipts = readChannelReceipts(channelReceiptPath(stateDir, PROJECT)).receipts;
    expect(applyChannelReceipts(channelQueueDepsFor(h.cp), CTO, receipts).delivered).toEqual([messageId]);
    expect(h.cp.outbox.get(messageId)?.status).toBe("ACKED");
    // Settled, it is not shown again.
    await channel.drain();
    expect(shown).toHaveLength(1);
    channel.close();
    h.cp.close();
  });
});
