import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { expect } from "vitest";

import type { ControlPlane } from "../../src/app/control-plane.ts";
import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { ownerMessageLedger } from "../../src/daemon/agentcpd.ts";
import { Role, roleKeyFor, SessionLifecycle } from "../../src/domain/types.ts";
import { TelegramExternalUpdateLane } from "../../src/ingress/telegram-external.ts";
import { DRIVEN_PRIMARY_CTO_SPAWN_RECORD } from "../../src/runtime/provisioned-session-runtime.ts";
import { HERMES_PROVENANCE_META_KEY } from "../../src/mcp/hermes-provenance.ts";
import { createHermesMcpPort, createHermesServer } from "../../src/mcp/hermes-server.ts";
import type { AuthenticatedMcpPeer } from "../../src/mcp/shared.ts";
import { CHAT_ID, envelope, externalLaneFixture, HEAD, LINEAGE } from "./telegram-external.ts";

/**
 * #1462 fixtures: a Hermes CEO with the owner's Telegram turn in doubt on its session, beside the
 * attested PRIMARY_CTO of `PROJECT`, and a Hermes MCP client that calls `owner_message_forward`.
 */

export const PROJECT = "prj-u4-cto-0";
export const CTO = roleKeyFor(Role.PRIMARY_CTO, { projectId: PROJECT });
/** A second project with a CTO of its own. */
export const OTHER_PROJECT = "prj-u4-cto-1";

export type ForwardFixture = ReturnType<typeof externalLaneFixture>;

export const forwardFixture = (): ForwardFixture => externalLaneFixture({ otherCtos: 2 });

/** The owner's update, claimed in doubt on the CEO's session the way Hermes's lane claims it. */
export const ownerTelegramTurn = async (fixture: ForwardFixture, updateId: number, text: string): Promise<string> => {
  let turnRequestId = "";
  await new TelegramExternalUpdateLane(fixture.cp, fixture.laneConfig).handle(envelope(updateId, text), (answer) => {
    if (answer.allowed) turnRequestId = answer.turn.turnRequestId;
  });
  if (turnRequestId === "") throw new Error(`update ${updateId} claimed no turn`);
  return turnRequestId;
};

/**
 * A request's `_meta`: an owner turn of the bound Hermes session, made in the owner's Telegram chat,
 * unless `overrides` say otherwise.
 */
export const provenance = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  [HERMES_PROVENANCE_META_KEY]: {
    session_id: HEAD, lineage_root_digest: LINEAGE, principal: "owner", cron: false, delegation_depth: 0,
    platform: "telegram", chat_id: String(CHAT_ID), ...overrides,
  },
});

export const ceoPeer = (cp: ControlPlane): AuthenticatedMcpPeer => {
  const ceo = cp.bindings.active(roleKeyFor(Role.CEO))!;
  return { actor: "hermes-ceo", sessionId: ceo.sessionId, sessionIncarnation: ceo.sessionIncarnation };
};

export interface HermesForwardClient {
  call(args: Record<string, unknown>, meta: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

/** A Hermes MCP client on the CEO's provenance-anchored channel, as the adopted CEO's relay serves it. */
export const hermesForwardClient = async (
  cp: ControlPlane,
  options: { onOwnerMessage?: (roleKey: string, messageIds: readonly string[]) => void; peer?: AuthenticatedMcpPeer } = {},
): Promise<HermesForwardClient> => {
  const peer = options.peer ?? ceoPeer(cp);
  const server = createHermesServer(
    createHermesMcpPort(cp, options.onOwnerMessage ? { onOwnerMessage: options.onOwnerMessage } : {}),
    () => allow(ReasonCode.OK, peer),
    { provenance: { liveHermesSessionId: HEAD, lineageRootDigest: LINEAGE } },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "owner-message-forward-fixture", version: "1" });
  await client.connect(clientTransport);
  return {
    call: async (args, meta) =>
      (await client.callTool({ name: "owner_message_forward", arguments: args, _meta: meta })).structuredContent as Record<string, unknown>,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
};

export const ownerMessageRows = (cp: ControlPlane) =>
  cp.db.all<{
    message_id: string; kind: string; role_key: string; binding_generation: number; target_session_id: string;
    run_id: string | null; status: string; payload_json: string;
  }>(
    `SELECT message_id, kind, role_key, binding_generation, target_session_id, run_id, status, payload_json
       FROM outbox WHERE kind IN ('OWNER_MESSAGE','PEER_MESSAGE') ORDER BY created_at, rowid`,
  );

/** What the role's current holder is handed when it takes its next message (`role_owner_message_claim`). */
export const holderClaim = (cp: ControlPlane, roleKey: string) => {
  const binding = cp.bindings.active(roleKey)!;
  const holder = {
    roleKey, bindingGeneration: binding.bindingGeneration, targetSessionId: binding.sessionId,
    sessionIncarnation: binding.sessionIncarnation,
  };
  const ledger = ownerMessageLedger(cp);
  const claimed = ledger.claim(holder);
  if (!claimed.allowed) throw new Error(claimed.message);
  return { claimed: claimed.value.claimed, complete: (messageId: string) => ledger.complete(messageId, holder) };
};

/** The Buzz room a channel CTO's session is addressed in. */
export const CHANNEL_ROOM = "owner-cto-room";

/**
 * A PRIMARY_CTO for `projectId` whose session holds a Buzz address and a bound Buzz identity, the way a CTO
 * that takes its mail over the Buzz channel is bound. Returns its role key.
 */
export const channelCto = (fixture: ForwardFixture, projectId: string, buzzActor: string): string => {
  const { cp } = fixture;
  cp.projects.register({ projectId, name: projectId });
  const session = cp.sessions.create({ provider: "scripted", model: "test", buzzAddress: CHANNEL_ROOM });
  expect(cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "test").allowed).toBe(true);
  expect(cp.sessions.bindBuzzActor({ sessionId: session.sessionId, sessionSecret: session.sessionSecret!, buzzActorId: buzzActor },
    { isAllowedActor: () => true }).allowed).toBe(true);
  const bound = cp.bindings.bind({ role: Role.PRIMARY_CTO, projectId, sessionId: session.sessionId });
  if (!bound.allowed) throw new Error(bound.message);
  return bound.value.roleKey;
};

/** Records the driven-spawn fact the runtime reads, so the daemon drives this CTO's session and wakes it for mail. */
export const driveCto = (cp: ControlPlane, roleKey: string): void => {
  const binding = cp.bindings.active(roleKey)!;
  const recorded = cp.audit.record({
    kind: DRIVEN_PRIMARY_CTO_SPAWN_RECORD, sessionId: binding.sessionId, roleKey, projectId: roleKey.slice("PRIMARY_CTO:".length),
    evidence: { creationGeneration: binding.bindingGeneration },
  });
  expect(recorded.allowed, JSON.stringify(recorded)).toBe(true);
  expect(cp.sessionRuntime.drivesSession(binding.sessionId, binding.role)).toBe(true);
};

/** Settles the CEO's in-doubt turn the way an operator who read the transcript would, so the next update can claim. */
export const settleTurn = (fixture: ForwardFixture, turnRequestId: string): void => {
  const settled = fixture.cp.conversation.resolveInDoubt({
    targetActorId: fixture.ceoActorId!, turnRequestId, reasonCode: ReasonCode.OK,
    evidenceDigest: "sha256:operator-read-the-transcript", fenceAsserted: true,
  });
  expect(settled, JSON.stringify(settled)).toMatchObject({ allowed: true });
};
