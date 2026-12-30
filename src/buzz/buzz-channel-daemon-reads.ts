import { createRequire } from "node:module";
import { join } from "node:path";

import { channelStanding, movedAwayId, movedAwayText, switchUnfinished } from "../cto/handover-notices.ts";
import { Role, roleKeyFor } from "../domain/types.ts";
import { buzzMessageEventId, ownerMessagePointerOf } from "../ingress/buzz-message.ts";
import { MessageKind } from "../outbox/envelope.ts";
import { HOLDER_CLAIMED_KIND_SQL, endedRunInstruction, inBandRow, noticeStillNeeded } from "../outbox/outbox.ts";
import type { ChannelPrincipal, SignedEvent, WindowRow } from "./buzz-channel.ts";

/**
 * What a CTO's channel reads from the daemon's own database, read the way the daemon reads it. The channel server holds
 * no credential to the control plane: it opens `state.sqlite` read-only and writes nothing there (what it learns of
 * delivery goes back through the receipt files).
 *
 * It also holds nothing between reads. A deploy stops the daemon and then needs zero processes holding the database, and a
 * channel server lives as long as its CTO's session, so a handle opened once and kept (the file, its -wal and its -shm)
 * blocked every deploy while any CTO had a channel. A read opens the database, runs, and closes it in a `finally`.
 */
export interface DaemonReads {
  get<T>(sql: string, params?: unknown[]): T | undefined;
  all<T>(sql: string, params?: unknown[]): T[];
}

/** A read-only handle on the daemon's database that exists for one read: whoever opens it closes it. */
export interface OpenedDaemonDb {
  readonly reads: DaemonReads;
  close(): void;
}

/** Opens the daemon's database read-only, or `null` when it cannot be opened. Injected so a test can count handles. */
export type DaemonDbOpener = (stateDir: string) => OpenedDaemonDb | null;

export const openDaemonDb: DaemonDbOpener = (stateDir) => {
  try {
    const Database = createRequire(import.meta.url)("better-sqlite3") as new (
      path: string,
      options: { readonly: boolean; fileMustExist: boolean },
    ) => { prepare(sql: string): { get(...params: unknown[]): unknown; all(...params: unknown[]): unknown[] }; close(): void };
    const db = new Database(join(stateDir, "state.sqlite"), { readonly: true, fileMustExist: true });
    return {
      reads: {
        get: <T>(sql: string, params: unknown[] = []) => db.prepare(sql).get(...params) as T | undefined,
        all: <T>(sql: string, params: unknown[] = []) => db.prepare(sql).all(...params) as T[],
      },
      close: () => db.close(),
    };
  } catch {
    return null;
  }
};

/**
 * Runs `read` over the daemon's database opened for it alone, and closes the database again whatever the read does: its
 * answer, an error it throws (which goes on to the caller) or a close that itself fails (which is not the read's business).
 * `null` when the database cannot be opened. This is the only place the channel opens the database.
 */
export const readDaemonDb = <T>(stateDir: string, read: (db: DaemonReads) => T, open: DaemonDbOpener = openDaemonDb): T | null => {
  const opened = open(stateDir);
  if (opened === null) return null;
  try {
    return read(opened.reads);
  } finally {
    try {
      opened.close();
    } catch {
      /* a handle that will not close has nothing left to read */
    }
  }
};

/**
 * The rows routed to this project's CTO window, read with the database opened for that one read; none when it cannot be
 * opened. `conversation` is the conversation this channel serves (Claude Code's session id), when known.
 */
export const windowReader = (stateDir: string, projectId: string, open?: DaemonDbOpener, conversation: string | null = null): (() => WindowRow[]) =>
  () => readDaemonDb(stateDir, (db) => windowBacklog(db, projectId, conversation), open) ?? [];

/** Who a row is from, by its kind alone: the owner's message, the CEO's, or the control plane's own work. */
export const windowPrincipalOf = (kind: string): ChannelPrincipal =>
  kind === MessageKind.OWNER_MESSAGE ? "owner" : kind === MessageKind.PEER_MESSAGE ? "ceo" : "acp";

/**
 * Every row the daemon routes to this project's CTO window and still holds PENDING at the role's current binding, oldest
 * first: an owner or CEO message (`OWNER_MESSAGE`, `PEER_MESSAGE`), or an in-band row (`inBandRow`) of a run that has not
 * ended. Each carries its principal by kind (`windowPrincipalOf`). A Buzz message carries the signed event it was admitted
 * from (`buzz_events`), and is left out when no signed event is retained for it or when its event was signed before the
 * role's known history in its room (the floor the daemon refuses an older mention by: `role_room_memberships.joined_at`,
 * rounded up to the next whole second because Buzz signs whole seconds, else the binding's own creation). An in-band row
 * carries its payload.
 *
 * A Buzz message also carries the incarnation of the session it is addressed to, which its `emitted` receipt names. And an
 * owner or CEO message the daemon holds SENT at the binding, unacknowledged, with the turn its admission claimed still open
 * (#1610), is listed too, as `redelivered` with when it was first shown: unless that incarnation's channel already showed it
 * (its receipt says so), the channel shows it again, as the same row, nonce and turn, nothing re-admitted or reset. That is
 * how a message an earlier incarnation was shown reaches the one a transfer or restart carried it to.
 */
export const windowBacklog = (db: DaemonReads, projectId: string, conversation: string | null = null): WindowRow[] => {
  const roleKey = roleKeyFor(Role.PRIMARY_CTO, { projectId });
  const binding = db.get<{ binding_generation: number; created_at: string }>(
    "SELECT binding_generation, created_at FROM assignments WHERE role_key = ? AND status = 'ACTIVE' ORDER BY binding_generation DESC LIMIT 1",
    [roleKey],
  );
  if (!binding) return [];
  // The channel checks the binding it serves, not only its start arguments: a conversation the role moved away from is
  // shown nothing from then on but one notice of the move (docs/prd/FLOW_ENGINE_PRD.md §9.2).
  // A new conversation is shown nothing before its claim takes the role.
  // A channel that does not know its own conversation cannot tell old from new during a switch: it waits, as for an unknown holder.
  const standing = conversation === null ? (switchUnfinished(db, projectId) ? "waiting" : "holder") : channelStanding(db, roleKey, projectId, conversation);
  if (standing === "waiting") return [];
  if (standing !== "holder") {
    const notice = movedAwayId(conversation!, standing.movedTo);
    return [{ messageId: notice, kind: MessageKind.CTO_NOTICE, principal: "acp", runId: null, payload: { notice, text: movedAwayText(projectId, standing.movedTo) } }];
  }
  type Row = { message_id: string; kind: string; run_id: string | null; payload_json: string; created_at: string; seq: number; target_session_id: string };
  // Read on every ring: role, generation and status by equality and no ORDER BY, through `outbox_role` and never through
  // `outbox_pending` and every project's pending rows. The few rows found are put in order here.
  const pending = db.all<Row>(
    `SELECT o.message_id, o.kind, o.run_id, o.payload_json, o.created_at, o.rowid AS seq, o.target_session_id FROM outbox o
      WHERE o.role_key = ? AND o.binding_generation = ? AND o.status = 'PENDING'
        AND (o.kind IN (${HOLDER_CLAIMED_KIND_SQL}) OR (${inBandRow("o")} AND NOT ${endedRunInstruction("o")}))`,
    [roleKey, binding.binding_generation],
  );
  const sent = db.all<Row & { sent_at: string }>(
    `SELECT o.message_id, o.kind, o.run_id, o.payload_json, o.created_at, o.rowid AS seq, o.target_session_id, COALESCE(o.sent_at, o.created_at) AS sent_at FROM outbox o
      WHERE o.role_key = ? AND o.binding_generation = ? AND o.status = 'SENT' AND o.kind IN (${HOLDER_CLAIMED_KIND_SQL})`,
    [roleKey, binding.binding_generation],
  );
  const rows: (Row & { sent_at?: string })[] = [...pending, ...sent]
    .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.seq - b.seq));
  const incarnations = new Map<string, string | null>();
  const incarnationOf = (sessionId: string): string | null => {
    if (!incarnations.has(sessionId)) {
      incarnations.set(sessionId, db.get<{ incarnation: string }>("SELECT incarnation FROM sessions WHERE session_id = ?", [sessionId])?.incarnation ?? null);
    }
    return incarnations.get(sessionId)!;
  };
  const floors = new Map<string, number>();
  const floorOf = (room: string): number => {
    const known = floors.get(room);
    if (known !== undefined) return known;
    const joined = db.get<{ joined_at: string }>(
      "SELECT joined_at FROM role_room_memberships WHERE role_key = ? AND conversation = ?",
      [roleKey, room],
    )?.joined_at ?? binding.created_at;
    const floor = Math.ceil(Date.parse(joined) / 1000);
    floors.set(room, Number.isFinite(floor) ? floor : Number.POSITIVE_INFINITY);
    return floors.get(room)!;
  };
  const out: WindowRow[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const principal = windowPrincipalOf(row.kind);
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload_json) as unknown;
    } catch {
      continue;
    }
    if (principal === "acp") {
      // A flow step that closed before its row was shown is not shown; the daemon withdraws the row.
      if (row.kind === MessageKind.WORK_STEP && !workStepOpen(db, payload)) continue;
      out.push({ messageId: row.message_id, kind: row.kind, principal, runId: row.run_id, payload });
      continue;
    }
    const pointer = ownerMessagePointerOf(payload);
    if (pointer === null) continue;
    const incarnation = incarnationOf(row.target_session_id);
    // A SENT row is shown again only while its turn is open, and only as its incarnation's: the receipt it is passed by names it.
    if (row.sent_at !== undefined && (incarnation === null || !turnOpen(db, pointer.sourceChannel, pointer.sourceNonce))) continue;
    const eventId = buzzMessageEventId(pointer.sourceNonce);
    if (seen.has(eventId)) continue;
    const retained = db.get<{ payload_json: string }>("SELECT payload_json FROM buzz_events WHERE event_id = ?", [eventId]);
    if (!retained) continue;
    let event: SignedEvent;
    try {
      event = JSON.parse(retained.payload_json) as SignedEvent;
    } catch {
      continue;
    }
    const rooms = Array.isArray(event.tags) ? event.tags.filter((tag) => tag[0] === "h").map((tag) => tag[1] ?? "") : [];
    const room = rooms.length === 1 ? rooms[0]! : "";
    if (room === "" || typeof event.created_at !== "number" || event.created_at < floorOf(room)) continue;
    seen.add(eventId);
    out.push({
      messageId: row.message_id, kind: row.kind, principal, runId: null, event,
      ...(incarnation === null ? {} : { incarnation }),
      ...(row.sent_at === undefined ? {} : { redelivered: { firstShownAt: row.sent_at } }),
    });
  }
  return out;
};

/**
 * Whether the step a `WORK_STEP` row names is still open. Asked only of such a row, so a database from before the flow
 * engine's tables, which holds none, is never asked about them.
 */
const workStepOpen = (db: DaemonReads, payload: unknown): boolean => {
  const step = typeof payload === "object" && payload !== null ? (payload as { workStep?: unknown }).workStep : undefined;
  return typeof step === "string" && db.get("SELECT 1 FROM work_steps WHERE id = ? AND ended_at IS NULL", [step]) !== undefined;
};

/**
 * Whether a row `windowBacklog` listed as `redelivered` still is one: SENT, and its turn still open. Read again right before
 * the channel shows it, since a turn settled while the channel was showing the rows before it is not shown. A `WORK_STEP`
 * row is asked the same right before it is shown: whether it is still PENDING and its step still open.
 */
export const stillRedelivered = (db: DaemonReads, messageId: string): boolean => {
  const work = db.get<{ status: string; payload_json: string }>(
    `SELECT status, payload_json FROM outbox WHERE message_id = ? AND kind = '${MessageKind.WORK_STEP}'`,
    [messageId],
  );
  if (work) {
    let payload: unknown;
    try {
      payload = JSON.parse(work.payload_json) as unknown;
    } catch {
      return false;
    }
    return work.status === "PENDING" && workStepOpen(db, payload);
  }
  // A notice is shown only while it is still queued and still has a pull request to tell of; one the outbox withdrew is not.
  const notice = db.get<{ status: string; payload_json: string }>(
    `SELECT status, payload_json FROM outbox WHERE message_id = ? AND kind = '${MessageKind.CTO_NOTICE}'`,
    [messageId],
  );
  if (notice) return notice.status === "PENDING" && noticeStillNeeded(db, notice.payload_json);
  // A notice the read made itself (the role moved away, `movedAwayId`) is no row of the outbox: it holds while the read makes it.
  if (messageId.startsWith("handover-moved:")) return true;
  const row = db.get<{ payload_json: string }>("SELECT payload_json FROM outbox WHERE message_id = ? AND status = 'SENT'", [messageId]);
  if (!row) return false;
  let pointer: ReturnType<typeof ownerMessagePointerOf>;
  try {
    pointer = ownerMessagePointerOf(JSON.parse(row.payload_json) as unknown);
  } catch {
    return false;
  }
  return pointer !== null && turnOpen(db, pointer.sourceChannel, pointer.sourceNonce);
};

/** `stillRedelivered`, read with the database opened for that one read; `false` when it cannot be opened. */
export const redeliveryReader = (stateDir: string, open?: DaemonDbOpener): ((messageId: string) => boolean) =>
  (messageId) => readDaemonDb(stateDir, (db) => stillRedelivered(db, messageId), open) ?? false;

/**
 * Whether the turn a Buzz message's admission claimed is still open: claimed, and holding none of `repliedAt`, `noReplyAt` or
 * `settledAt`. A claim that does not parse is read as open, as the ingress guard reads it.
 */
const turnOpen = (db: DaemonReads, channel: string, nonce: string): boolean => {
  const claimed = db.get<{ turn_claim_json: string | null }>(
    "SELECT turn_claim_json FROM inbound_messages WHERE channel = ? AND nonce = ?",
    [channel, nonce],
  )?.turn_claim_json;
  if (!claimed) return false;
  try {
    const claim = JSON.parse(claimed) as { repliedAt?: unknown; noReplyAt?: unknown; settledAt?: unknown };
    return claim.repliedAt === undefined && claim.noReplyAt === undefined && claim.settledAt === undefined;
  } catch {
    return true;
  }
};
