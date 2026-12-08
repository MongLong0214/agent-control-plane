import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { text } from "node:stream/consumers";
import { afterAll, expect, it, vi } from "vitest";

import { startCanonicalCtoToolListener } from "../../src/daemon/canonical-self-claim-listener.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { SelfClaimRefusal } from "../../src/registry/canonical-self-claim.ts";
import { BUZZ_CHANNEL_SERVER, CHANNEL_DEV_FLAG } from "../../src/runtime/cto-channel-launch.ts";
import {
  canonicalCtoFixture,
  CLAUDE,
  CLAUDE_TOKEN,
  CONVERSATION,
  RELAY,
  type CanonicalCtoFixture,
} from "../helpers/canonical-cto-reattach.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";

vi.mock("../../src/core/peercred.ts", () => ({ getPeerCredentials: () => ({ peerPid: RELAY, uid: 501 }) }));
afterAll(cleanupTempDirs);

const launchedWith = (fixture: CanonicalCtoFixture, argv: readonly string[]): void => {
  fixture.processes.set(CLAUDE, { ppid: 1, startedAt: CLAUDE_TOKEN, argv });
};

it("refuses canonical CTO reattach without its Buzz channel and admits it with the channel (#1427)", async () => {
  const fixture = canonicalCtoFixture();
  const stateDir = mkdtempSync("/tmp/acp-reattach-");
  try {
    const reattach = fixture.reattach({ requireBuzzChannel: true });
    const listener = await startCanonicalCtoToolListener(
      { lock: { held: () => true } },
      stateDir,
      async (peer) => reattach.admit(peer),
      (_admission, socket) => socket.end(),
    );
    const reply = async (): Promise<unknown> => JSON.parse(await text(createConnection(listener.socketPath)));
    const refused = { ok: false, reasonCode: SelfClaimRefusal.BUZZ_CHANNEL_NOT_LOADED };

    try {
      expect(await reply()).toEqual(refused);

      const claude = "/Users/fixture/.local/bin/claude";
      const channelFlags = [CHANNEL_DEV_FLAG, `server:${BUZZ_CHANNEL_SERVER}`];
      launchedWith(fixture, [claude, "--resume", CONVERSATION, "--", ...channelFlags]);
      expect(await reply()).toEqual(refused);

      launchedWith(fixture, [claude, ...channelFlags, "--resume", CONVERSATION]);
      expect(await reply()).toMatchObject({
        ok: true,
        reasonCode: ReasonCode.OK,
        admitted: { sessionId: fixture.sessionId },
      });
    } finally {
      await listener.close();
    }
  } finally {
    fixture.h.cp.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});
