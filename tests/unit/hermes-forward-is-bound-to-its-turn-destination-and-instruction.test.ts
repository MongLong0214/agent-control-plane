import { afterAll, describe, expect, it } from "vitest";

import { ReasonCode } from "../../src/core/reason-codes.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import {
  channelCto, CTO, driveCto, type ForwardFixture, forwardFixture, hermesForwardClient, holderClaim, OTHER_PROJECT, ownerMessageRows,
  ownerTelegramTurn, PROJECT, provenance, settleTurn,
} from "../helpers/owner-message-forward.ts";

/**
 * #1462, review of 9cde4c89 — what `owner_message_forward` takes from the call and what it takes from ACP.
 * Neither the turn id, the project nor the chat the call names is authority: the turn is the CEO session's
 * current one ACP claimed from the owner's update, the destination is the project the owner's own words
 * name, and the target must read the route the message travels. A call that cannot be verified forwards
 * nothing and writes nothing.
 */
afterAll(cleanupTempDirs);

const written = (fixture: ForwardFixture) => ({
  outbox: fixture.cp.db.all("SELECT * FROM outbox ORDER BY rowid"),
  inbound: fixture.cp.db.all("SELECT * FROM inbound_messages ORDER BY rowid"),
});

type Hermes = Awaited<ReturnType<typeof hermesForwardClient>>;

const refusedWithoutWriting = async (
  fixture: ForwardFixture, hermes: Hermes, key: string, projectId: string, meta: Record<string, unknown>, reasonCode: ReasonCode,
) => {
  const before = written(fixture);
  const answer = await hermes.call({ idempotencyKey: key, projectId }, meta);
  expect(answer, JSON.stringify(answer)).toMatchObject({ ok: false, reasonCode });
  expect(written(fixture)).toEqual(before);
};

describe("a forward is bound to the owner's current turn", () => {
  it("refuses a turn id Hermes made up, one it took from an earlier settled turn, and a call from another chat or platform", async () => {
    const fixture = forwardFixture();
    const hermes = await hermesForwardClient(fixture.cp);
    try {
      const earlier = await ownerTelegramTurn(fixture, 41, `${PROJECT}: the first thing`);
      settleTurn(fixture, earlier);
      const current = await ownerTelegramTurn(fixture, 42, `${PROJECT}: the second thing`);
      const refuse = (key: string, meta: Record<string, unknown>) =>
        refusedWithoutWriting(fixture, hermes, key, PROJECT, meta, ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE);

      await refuse("forged-id", provenance({ turn_request_id: "tr_00000000000000000000000000000000" }));
      await refuse("earlier-turn", provenance({ turn_request_id: earlier }));
      await refuse("another-chat", provenance({ turn_request_id: current, chat_id: "7000999" }));
      await refuse("numeric-other-chat", provenance({ turn_request_id: current, chat_id: 7_000_999 }));
      await refuse("no-chat", provenance({ turn_request_id: current, chat_id: undefined }));
      await refuse("another-platform", provenance({ turn_request_id: current, platform: "cli" }));
      await refuse("no-platform", provenance({ turn_request_id: current, platform: undefined }));

      // The same turn named by the call that is made in that turn's own chat is forwarded.
      expect(await hermes.call({ idempotencyKey: "from-the-turn", projectId: PROJECT }, provenance({ turn_request_id: current })))
        .toMatchObject({ ok: true });
      expect(holderClaim(fixture.cp, CTO).claimed).toMatchObject({ text: `${PROJECT}: the second thing`, principal: "owner" });
    } finally {
      await hermes.close();
      fixture.cp.close();
    }
  });
});

describe("a forward goes only where the owner's words in that turn send it", () => {
  it("refuses another project's CTO, a message that names none, one that names two, and a name inside a longer one", async () => {
    const fixture = forwardFixture();
    const hermes = await hermesForwardClient(fixture.cp);
    try {
      const refuse = (key: string, projectId: string, turn: string) =>
        refusedWithoutWriting(fixture, hermes, key, projectId, provenance({ turn_request_id: turn }), ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE);

      // Redirect: the owner addressed the first project; Hermes names the second.
      const first = await ownerTelegramTurn(fixture, 51, `Forward to ${PROJECT} only: please publish the release notes.`);
      await refuse("redirect", OTHER_PROJECT, first);
      expect(await hermes.call({ idempotencyKey: "right-project", projectId: PROJECT }, provenance({ turn_request_id: first })))
        .toMatchObject({ ok: true });
      expect(ownerMessageRows(fixture.cp).map((row) => row.role_key)).toEqual([CTO]);
      settleTurn(fixture, first);

      // No destination approved: nothing in the words says where it goes.
      const none = await ownerTelegramTurn(fixture, 52, "please publish the release notes");
      await refuse("names-none", PROJECT, none);
      await refuse("names-none-other", OTHER_PROJECT, none);
      settleTurn(fixture, none);

      // Two destinations: ambiguous, so neither is approved.
      const both = await ownerTelegramTurn(fixture, 53, `${PROJECT} and ${OTHER_PROJECT}: both ship today`);
      await refuse("names-both", PROJECT, both);
      await refuse("names-both-other", OTHER_PROJECT, both);
      settleTurn(fixture, both);

      // An id that merely begins with a project's id is not that project.
      const longer = await ownerTelegramTurn(fixture, 54, `${PROJECT}0: ship it`);
      await refuse("names-a-longer-id", PROJECT, longer);

      expect(ownerMessageRows(fixture.cp)).toHaveLength(1);
    } finally {
      await hermes.close();
      fixture.cp.close();
    }
  });

  it("accepts the project's registered name as the owner's destination", async () => {
    const fixture = forwardFixture();
    const hermes = await hermesForwardClient(fixture.cp);
    try {
      fixture.cp.projects.register({ projectId: OTHER_PROJECT, name: "Release Train" });
      const turn = await ownerTelegramTurn(fixture, 55, "Tell release train to cut the tag");
      await refusedWithoutWriting(fixture, hermes, "wrong-one", PROJECT, provenance({ turn_request_id: turn }),
        ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE);
      expect(await hermes.call({ idempotencyKey: "by-name", projectId: OTHER_PROJECT }, provenance({ turn_request_id: turn })))
        .toMatchObject({ ok: true });
      expect(ownerMessageRows(fixture.cp).map((row) => row.role_key)).toEqual([`PRIMARY_CTO:${OTHER_PROJECT}`]);
    } finally {
      await hermes.close();
      fixture.cp.close();
    }
  });
});

describe("an MCP key names one instruction", () => {
  it("answers a second turn's instruction under a used key with a conflict, never with the first one's success", async () => {
    const fixture = forwardFixture();
    const hermes = await hermesForwardClient(fixture.cp);
    try {
      const first = await ownerTelegramTurn(fixture, 61, `${PROJECT}: publish the first set of notes`);
      const answer = await hermes.call({ idempotencyKey: "reused", projectId: PROJECT }, provenance({ turn_request_id: first }));
      expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
      // The same call again is the same instruction: it replays.
      expect(await hermes.call({ idempotencyKey: "reused", projectId: PROJECT }, provenance({ turn_request_id: first }))).toEqual(answer);
      settleTurn(fixture, first);

      const second = await ownerTelegramTurn(fixture, 62, `${PROJECT}: publish the second set of notes`);
      const conflict = await hermes.call({ idempotencyKey: "reused", projectId: PROJECT }, provenance({ turn_request_id: second }));
      expect(conflict, JSON.stringify(conflict)).toMatchObject({ ok: false, reasonCode: ReasonCode.CONFLICT });
      expect(conflict).not.toEqual(answer);
      expect(ownerMessageRows(fixture.cp)).toHaveLength(1);

      // Under a key of its own the second instruction is forwarded as its own row.
      expect(await hermes.call({ idempotencyKey: "its-own", projectId: PROJECT }, provenance({ turn_request_id: second })))
        .toMatchObject({ ok: true });
      expect(ownerMessageRows(fixture.cp)).toHaveLength(2);
      expect(holderClaim(fixture.cp, CTO).claimed).toMatchObject({ text: `${PROJECT}: publish the first set of notes` });
    } finally {
      await hermes.close();
      fixture.cp.close();
    }
  });
});

describe("a forward is a success only for a CTO that will read it", () => {
  it("refuses a CTO that takes its mail over the Buzz channel alone, and forwards to one the daemon drives", async () => {
    const fixture = forwardFixture();
    const hermes = await hermesForwardClient(fixture.cp);
    try {
      const projectId = "prj-buzz-only";
      const roleKey = channelCto(fixture, projectId, "cto-buzz-only-key");
      const turn = await ownerTelegramTurn(fixture, 71, `${projectId}: please publish the release notes`);
      const meta = provenance({ turn_request_id: turn });

      await refusedWithoutWriting(fixture, hermes, "to-the-channel-cto", projectId, meta, ReasonCode.CONVERSATION_TARGET_UNVERIFIED);
      expect(ownerMessageRows(fixture.cp)).toEqual([]);

      // The same CTO, driven by the daemon, is woken for its mail and claims it: that is a target.
      driveCto(fixture.cp, roleKey);
      expect(await hermes.call({ idempotencyKey: "to-the-driven-cto", projectId }, meta)).toMatchObject({ ok: true });
      expect(ownerMessageRows(fixture.cp).map((row) => row.role_key)).toEqual([roleKey]);
    } finally {
      await hermes.close();
      fixture.cp.close();
    }
  });
});
