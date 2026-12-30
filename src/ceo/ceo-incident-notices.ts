import { digestOf } from "../core/digest.ts";
import { type Decision, allow, deny } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import { EVERY_REPOSITORY_REACHED, FAILURE_CLEARED_REPORT, PROBING_DOCTOR_REPORT } from "../doctor/probing-reports.ts";
import { OWNERLESS_STALL_ROUTED, runProgressAt, statedWaitUntil } from "../doctor/watchdog.ts";
import { OUTBOX_LIFECYCLE, type OutboxStatus, transition } from "../domain/lifecycles.ts";
import { isTerminal } from "../domain/run-state.ts";
import { Role, type RoleBinding, RunState, roleKeyFor } from "../domain/types.ts";
import { ceoNoticeBacklogSql } from "../outbox/ceo-notification-route.ts";
import { MessageKind, outboxDeliveryReadback } from "../outbox/envelope.ts";
import type { Outbox, OutboxMessage } from "../outbox/outbox.ts";
import type { BindingRegistry } from "../session/binding-registry.ts";

/**
 * #1189 — the one owner of how an incident reaches the CEO: the notification kinds, the incident classes,
 * one correlation per (subject, class), dedup, the recovery of a notice the outbox refused or whose enqueue
 * had an unknown outcome, and re-delivery to a CEO that replaced the one it was sent to. Every detector —
 * the post-merge, bootstrap and contract-change stalls, the held retirement, the watchdog, the continuation
 * wake, an agent-owned wait's CEO escalation, a CTO escalation — states its incident here, and none of them
 * enqueues the notice itself.
 *
 * An incident is open while its detector still finds it and `resolutionOf` finds no evidence that closed it: its
 * run gone, its run ended, or a CEO decision recorded on its run, each after it opened, or its run's progress past
 * its episode once every incident its episode's notice stands for is closed under its own class's rule, whichever
 * detector delivered that notice: a stall its detector settles on progress (`Incident.settlesOnProgress`) by that
 * progress, an agent-owned wait's escalation by its wait's end. A stall that cleared is no longer stated, so
 * nothing more is delivered for it; an ACK is receipt, never resolution. A notice of a resolved incident is
 * withdrawn rather than carried to a CEO it was not addressed to (`withdrawResolvedNotices`).
 *
 * Every CEO notice that goes into the outbox is enqueued here, by `enqueueCeoNotice`. Two keep their own keys and
 * dedup: a candidate's
 * READY_FOR_CEO_REVIEW (`ProductionGate.buildPacket`, and its re-delivery after a CEO recovery, deduplicated by the
 * decision and the candidate, in `AgentOwnedWaits.redeliverPendingReviews`), and an agent-owned wait's RENOTIFY
 * and REASSIGN steps, which re-send that wait's own notice on its deadline ladder by design.
 */

/** PRD §19.3 — the only three automatic Hermes notifications. */
export const NotificationKind = {
  READY_FOR_CEO_REVIEW: "READY_FOR_CEO_REVIEW",
  TRUE_ESCALATION: "TRUE_ESCALATION",
  CRITICAL_SYSTEM_FAILURE: "CRITICAL_SYSTEM_FAILURE",
} as const;
export type NotificationKind = (typeof NotificationKind)[keyof typeof NotificationKind];

/** #1442 — the one enqueue of a CEO notice, addressed to `ceo`. No lookup, dedup or audit: those stay with the caller. */
export const enqueueCeoNotice = (
  outbox: Pick<Outbox, "enqueue">,
  ceo: Pick<RoleBinding, "roleKey" | "bindingGeneration" | "sessionId">,
  notice: { idempotencyKey: string; runId: string | null; payload: unknown },
): Decision<OutboxMessage> =>
  outbox.enqueue({
    idempotencyKey: notice.idempotencyKey,
    roleKey: ceo.roleKey,
    bindingGeneration: ceo.bindingGeneration,
    targetSessionId: ceo.sessionId,
    runId: notice.runId,
    kind: MessageKind.CEO_NOTIFICATION,
    payload: notice.payload,
  });

/**
 * The incident classes, one correlation per (subject, class): `ceo-incident:<class>:<subject>`.
 *
 * - RUN_STALLED (CRITICAL_SYSTEM_FAILURE; subject: the run). A run nothing will move on its own: blocked
 *   after its merge (BLOCKED_POST_MERGE), a STRANDED bootstrap application, a CONTRACT_CHANGE the
 *   activation path cannot finish, a watchdog stall of the run or of its task execution, claim or
 *   candidate pipeline attempt, a READY task its CTO left after its one continuation wake, and an
 *   agent-owned wait's CEO_ESCALATION step. Its episode is the run's latest progress (`runProgressAt`): two
 *   detectors that see the same unchanged run send one notice, and real progress starts the next episode. A
 *   watchdog run stall counted from the end of a wait the CEO stated (`statedWaitUntil`) is that end's episode, so
 *   the CEO decision that stated the wait does not resolve it.
 *   Whether that progress also closes the episode already open is the detector's, stated per incident
 *   (`Incident.settlesOnProgress`): a watchdog stall, which the watchdog states in its run's current episode
 *   only, or, for a reclaimed attempt it sees once, in the one it was first routed in until its run moves on,
 *   is closed by it; an agent-owned wait's escalation, pinned to the episode it opened in, is not, because a
 *   worker heartbeat does not end a wait. One notice stands for every incident stated in its episode, so
 *   progress closes the episode only when each of them settles on it (H5-1) or has ended: a wait's escalation
 *   ends with its wait (H6-1), whether its notice delivered the episode or covered it (H7-1).
 * - RETIREMENT_HELD (CRITICAL_SYSTEM_FAILURE; subject: the run that holds it). An owner retirement that
 *   waits on a run terminal in BLOCKED_POST_MERGE. Episode: that run's latest progress.
 * - DELIVERY_STALLED (CRITICAL_SYSTEM_FAILURE; subject: the role its messages are addressed to). Messages
 *   PENDING past the delivery deadline. Episode: when the oldest of them was queued.
 * - RESOURCE_STALLED (CRITICAL_SYSTEM_FAILURE; subject: the resource). A stall that belongs to no run, such
 *   as a session left STARTING. Episode: when it started.
 * - CTO_ESCALATION (TRUE_ESCALATION; subject: the run). A CTO escalation. Episode: its CTO_ESCALATION event.
 *
 * Each class names the record its delivery writes. A stall's is OWNERLESS_STALL_ROUTED, which is not
 * progress of the run it names; a CTO escalation's is CEO_NOTIFICATION, as before.
 */
export const IncidentClass = {
  RUN_STALLED: "RUN_STALLED",
  RETIREMENT_HELD: "RETIREMENT_HELD",
  DELIVERY_STALLED: "DELIVERY_STALLED",
  RESOURCE_STALLED: "RESOURCE_STALLED",
  CTO_ESCALATION: "CTO_ESCALATION",
} as const;
export type IncidentClass = (typeof IncidentClass)[keyof typeof IncidentClass];

interface ClassRule {
  notification: NotificationKind;
  record: string;
  /**
   * CEO ruling (#1189 round 2, item 1): an ACK is not a resolution. A notice of this class that is ACKed
   * or refused while its incident stays open is delivered once more to each CEO generation that has not
   * been sent it. A CTO escalation's re-notification belongs to its agent-owned wait's deadline ladder.
   */
  redeliverToNewCeo: boolean;
}

const CLASS_RULES: Readonly<Record<IncidentClass, ClassRule>> = {
  RUN_STALLED: { notification: NotificationKind.CRITICAL_SYSTEM_FAILURE, record: OWNERLESS_STALL_ROUTED, redeliverToNewCeo: true },
  RETIREMENT_HELD: { notification: NotificationKind.CRITICAL_SYSTEM_FAILURE, record: OWNERLESS_STALL_ROUTED, redeliverToNewCeo: true },
  DELIVERY_STALLED: { notification: NotificationKind.CRITICAL_SYSTEM_FAILURE, record: OWNERLESS_STALL_ROUTED, redeliverToNewCeo: true },
  RESOURCE_STALLED: { notification: NotificationKind.CRITICAL_SYSTEM_FAILURE, record: OWNERLESS_STALL_ROUTED, redeliverToNewCeo: true },
  CTO_ESCALATION: { notification: NotificationKind.TRUE_ESCALATION, record: "CEO_NOTIFICATION", redeliverToNewCeo: false },
};

/** A notice the outbox refused while the fact it reports was kept: the record a later pass delivers it from. */
export const CEO_NOTIFICATION_DEFERRED = "CEO_NOTIFICATION_DEFERRED";

export type NoticePorts = { db: Db; audit: AuditLog; outbox: Outbox; bindings: BindingRegistry };

export interface Incident {
  cls: IncidentClass;
  /** The run, or for a stall that belongs to no run the role or resource it is about. */
  subject: string;
  /** The run the notice names and its outbox row is filed under, when there is one. */
  runId: string | null;
  /** One occurrence of the class on the subject. A notice is delivered per episode, never per pass. */
  episode: string;
  /** The audit event the incident opened with; a CEO_DECISION on the run after it resolves the incident. */
  openedEventId?: number | null;
  /**
   * The detector settles this incident of a run when the run progresses past its episode (a watchdog stall:
   * `AgentOwnedWaits.routeWatchdogStalls`), so that progress resolves it (`resolutionOf`, RUN_PROGRESSED) once
   * every incident stated in its episode is closed too. Absent, progress alone does not: an agent-owned wait's
   * escalation stays open through its run's worker heartbeats until its wait ends (`waitEpisode`). Its notice and
   * delivery record carry it, so the outbox reads the same answer back; a covered statement without it is recorded
   * (CEO_NOTIFICATION_COVERED).
   */
  settlesOnProgress?: boolean;
  /**
   * H6-1 — for an agent-owned wait's escalation, the wait it is stated for: the RUN_TRANSITION that entered it
   * (`AgentWait.episode`). Its notice, delivery record and CEO_NOTIFICATION_COVERED record carry it, so the
   * statement holds its episode open against progress only while that wait lasts (`runStateEntry`), and the outbox
   * reads the same answer back (H7-1).
   */
  waitEpisode?: number;
  payload: Record<string, unknown>;
  /**
   * Facts that cost something to read (a process-table scan), read only when a notice is enqueued and never
   * on a pass that delivers nothing; merged over `payload` for that notice and its delivery record.
   */
  describe?: () => Record<string, unknown>;
  /** The delivery record's own evidence; by default the payload without `whyItMatters`. */
  record?: Record<string, unknown>;
  /**
   * A delivery queued while the CEO had no route (backlog, `ceoNoticeBacklogSql`) does not stand for this incident: a new
   * notice is minted beside it under its own id, and the backlog stays as it is. A refused start's stall notice (#1189 D1)
   * sets it, since its restricted transport sends only what it names and never backlog.
   */
  replacesBacklog?: boolean;
}

export const correlationOf = (cls: IncidentClass, subject: string): string => `ceo-incident:${cls}:${subject}`;

/** The key suffix of the one notice sent again for an episode whose notice expired undelivered. */
const SENT_AGAIN = "|again";

/** Every delivery of one episode shares this prefix; the CEO generation it was sent to ends the key. */
const episodePrefix = (incident: Incident): string => `${correlationOf(incident.cls, incident.subject)}|${incident.episode}|`;
const deliveryKey = (incident: Incident, generation: number): string => `${episodePrefix(incident)}g${generation}`;

/** The episode of a run-scoped incident: the run's latest progress, read where every detector reads it. */
export const runEpisode = (db: Pick<Db, "get">, runId: string): string => runProgressAt(db, runId) ?? "no-progress";

/**
 * What the CEO has of an incident:
 * - NOT_ENQUEUED: no notice exists; refused, unknown or never tried, and the next pass tries again;
 * - ENQUEUED: a notice is queued or sent and not yet ACKed (it follows the CEO role's holder);
 * - ACKED: a CEO acknowledged receipt. That is not a resolution;
 * - REJECTED: every notice was refused by its transport or expired;
 * - RESOLVED: evidence closed it (`resolutionOf`). The detectors decide the rest: a stall that cleared is no
 *   longer stated.
 */
export type NoticeState = "NOT_ENQUEUED" | "ENQUEUED" | "ACKED" | "REJECTED" | "RESOLVED";

export interface NoticeStatus {
  state: NoticeState;
  correlation: string;
  deliveries: Array<{ messageId: string; status: string; generation: number; again?: true }>;
  resolvedBy: Resolution | null;
}

/**
 * The evidence that closed an incident, and the audit event that is it: none for a run that is gone, nor for
 * progress, which is a row of the run as often as an event.
 */
export interface Resolution {
  kind: "RUN_GONE" | "RUN_ENDED" | "CEO_DECISION" | "RUN_PROGRESSED" | "DAEMON_STARTED" | "FAILURE_CLEARED";
  eventId: number | null;
}

/** #1189 D1 — the subject of the one incident about the daemon's start (a refused or parked start), not any run. */
export const DAEMON_START_SUBJECT = "daemon-start";

/**
 * #1189 I3-2 — the daemon-start incident is resolved by a successful start (DAEMON_STARTED) recorded after it
 * opened (`openedEventId`, else its first delivery record): ACP's action path is running again, so its notice
 * ("the start is refused and ACP's action path is not running") is stale for every holder, the current one
 * included (`withdrawResolvedNotices`). A later stall is a new episode (its id is bounded by that start).
 */
/** When an incident not about a run opened: `openedEventId`, else its first delivery record. */
const daemonIncidentOpened = (db: Pick<Db, "get">, incident: Incident): number | null =>
  incident.openedEventId ?? db.get<{ event_id: number | null }>(
    `SELECT MIN(event_id) AS event_id FROM audit_events WHERE run_id IS NULL AND kind = ?
       AND json_extract(evidence_json, '$.correlation') = ? AND json_extract(evidence_json, '$.episode') = ?`,
    [CLASS_RULES[incident.cls].record, correlationOf(incident.cls, incident.subject), incident.episode],
  )?.event_id ?? null;

const daemonStartResolution = (db: Pick<Db, "get">, incident: Incident): Resolution | null => {
  const opened = daemonIncidentOpened(db, incident);
  if (opened === null) return null;
  const started = db.get<{ event_id: number }>(
    `SELECT event_id FROM audit_events WHERE kind = 'DAEMON_STARTED' AND event_id > ? ORDER BY event_id LIMIT 1`,
    [opened],
  );
  return started ? { kind: "DAEMON_STARTED", eventId: started.event_id } : null;
};

const isDaemonStartIncident = (incident: Incident): boolean =>
  incident.cls === IncidentClass.RESOURCE_STALLED && incident.subject === DAEMON_START_SUBJECT && incident.runId === null;

/**
 * The subject of a serving daemon's failures, one incident per failure (`describeServingStall`), its episode the failure
 * and when it began: `<code>|<scope>|<since>`, or `TRANSIENT|<since>` for a crash loop of transient failures.
 */
export const SERVING_STALL_SUBJECT = "daemon-serving";

const isServingIncident = (incident: Incident): boolean =>
  incident.cls === IncidentClass.RESOURCE_STALLED && incident.subject === SERVING_STALL_SUBJECT && incident.runId === null;

/**
 * A serving failure is resolved by evidence that it is gone, recorded after it opened: a probing doctor's record that
 * reached its scope and did not find it (`FAILURE_CLEARED_REPORT`; a repository the sweep did not reach is no such
 * evidence); for a crash loop, one that reached every repository and found nothing blocking; for a failed full
 * integrity check, a later one that passed (DATABASE_INTEGRITY_VERIFIED). A start alone resolves none of them.
 */
const servingResolution = (db: Pick<Db, "get">, incident: Incident): Resolution | null => {
  const opened = daemonIncidentOpened(db, incident);
  if (opened === null) return null;
  const parts = incident.episode.split("|");
  const code = parts[0] ?? "";
  const scope = parts.slice(1, -1).join("|");
  const cleared = code === "DATABASE_INTEGRITY_FAILED"
    ? db.get<{ event_id: number }>(
      `SELECT event_id FROM audit_events WHERE kind = 'DATABASE_INTEGRITY_VERIFIED' AND event_id > ? ORDER BY event_id LIMIT 1`,
      [opened],
    )
    : code === "TRANSIENT"
      ? db.get<{ event_id: number }>(
        `SELECT event_id FROM audit_events WHERE event_id > ? AND ${PROBING_DOCTOR_REPORT} AND ${EVERY_REPOSITORY_REACHED}
            AND NOT EXISTS (SELECT 1 FROM json_each(evidence_json, '$.findings') AS b WHERE json_extract(b.value, '$.blocking') = 1)
          ORDER BY event_id LIMIT 1`,
        [opened],
      )
      : db.get<{ event_id: number }>(
        `SELECT event_id FROM audit_events WHERE event_id > ? AND ${FAILURE_CLEARED_REPORT} ORDER BY event_id LIMIT 1`,
        [opened, code, scope, scope],
      );
  return cleared ? { kind: "FAILURE_CLEARED", eventId: cleared.event_id } : null;
};

/**
 * Whether the run progressed past `episode` (F3-1: its latest progress is no longer the one the episode names; for a
 * run stall counted from the end of a stated wait, whose episode is that end, the wait is no longer its stated one).
 * The one test of it, asked by `resolutionOf` and by the detector that settles a stall on it.
 */
export const runProgressedPast = (db: Pick<Db, "get">, runId: string, episode: string): boolean =>
  runEpisode(db, runId) !== episode && statedWaitUntil(db, runId) !== episode;

/**
 * What is owed for something is accounted for by another record. Two statements carry it:
 * - H5-1 — an incident its detector does not settle on progress, stated in an episode whose notice an incident
 *   that does settle on it delivered (`deliverIncident` covering it): while that incident is open, progress alone
 *   resolves neither of them. It names the incident (`correlation`, `episode`) and the notice (`messageId`).
 * - A notice whose exact request an official record concluded (`settleConcludedNotices`): it names the notice
 *   (`messageId`), its request under `request` and the concluding record under `concludedBy`, never a top-level
 *   `correlation`, so it is not read as the first.
 */
export const CEO_NOTIFICATION_COVERED = "CEO_NOTIFICATION_COVERED";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The RUN_TRANSITION that entered the run's current state, or null when its latest one did not. An agent-owned
 * wait is such an entry (`AgentWait.episode`, read here by `AgentOwnedWaits`): a run that leaves and comes back is
 * a new wait, so a wait has ended once its entry is no longer its run's current one (H6-1).
 */
export const runStateEntry = (
  db: Pick<Db, "get">,
  run: { runId: string; state: string },
): { eventId: number; at: string; evidence: Record<string, unknown> } | null => {
  const entered = db.get<{ event_id: number; at: string; evidence_json: string }>(
    `SELECT event_id, at, evidence_json FROM audit_events WHERE run_id = ? AND kind = 'RUN_TRANSITION'
      ORDER BY event_id DESC LIMIT 1`,
    [run.runId],
  );
  if (!entered) return null;
  let evidence: unknown = null;
  try {
    evidence = JSON.parse(entered.evidence_json);
  } catch {
    evidence = null;
  }
  if (!isRecord(evidence) || evidence["to"] !== run.state) return null;
  return { eventId: entered.event_id, at: entered.at, evidence };
};

/** One incident's statement of its episode: as it is asked, or as its delivery or CEO_NOTIFICATION_COVERED record carries it. */
type Statement = Pick<Incident, "settlesOnProgress" | "waitEpisode">;

/**
 * H7-1 — the one rule of whether a statement is still open once its run progressed past the episode, by the class of
 * the incident it states and not by which detector delivered the episode's notice: a watchdog stall
 * (`settlesOnProgress`) is closed by that progress; an agent-owned wait's escalation is open while its wait
 * (`waitEpisode`) is the run's current state entry, `openWait` (null: none is open, H6-1); a statement that names
 * neither stays open, since nothing here reads its end.
 */
const openOnProgress = (statement: Statement, openWait: number | null): boolean =>
  statement.settlesOnProgress !== true && (statement.waitEpisode === undefined || statement.waitEpisode === openWait);

/**
 * Whether a recorded statement of the incident's episode is still open (`openOnProgress`): a delivery record of the
 * episode (one per notice of it) or a CEO_NOTIFICATION_COVERED record. A notice stands for every incident stated in
 * its episode, the one that delivered it and each one it covered since, so progress resolves it only when none of
 * them is open.
 */
const episodeHeldOpenOnProgress = (db: Pick<Db, "all">, incident: Incident, runId: string, openWait: number | null): boolean =>
  db.all<{ settles: number; waitEpisode: unknown }>(
    `SELECT json_extract(evidence_json, '$.settlesOnProgress') IS 1 AS settles,
            json_extract(evidence_json, '$.waitEpisode') AS waitEpisode
       FROM audit_events WHERE run_id = ? AND kind IN (?, ?)
       AND json_extract(evidence_json, '$.correlation') = ? AND json_extract(evidence_json, '$.episode') = ?`,
    [runId, CLASS_RULES[incident.cls].record, CEO_NOTIFICATION_COVERED, correlationOf(incident.cls, incident.subject), incident.episode],
  ).some((row) => openOnProgress({
    ...(row.settles === 1 ? { settlesOnProgress: true } : {}),
    ...(typeof row.waitEpisode === "number" ? { waitEpisode: row.waitEpisode } : {}),
  }, openWait));

export interface NoticeDelivery {
  state: NoticeState;
  /** The notice delivered now, or the one that already covers the incident. */
  messageId: string | null;
  created: boolean;
  redelivery: boolean;
}

const UNSETTLED = new Set(["PENDING", "IN_FLIGHT", "SENT"]);

/** Which of these deliveries are backlog (`ceoNoticeBacklogSql`). */
const backlogOf = (db: Pick<Db, "all">, deliveries: NoticeStatus["deliveries"]): Set<string> => deliveries.length === 0
  ? new Set()
  : new Set(db.all<{ message_id: string }>(
    `SELECT o.message_id FROM outbox o WHERE o.message_id IN (${deliveries.map(() => "?").join(", ")})
       AND ${ceoNoticeBacklogSql("o")}`,
    deliveries.map((delivery) => delivery.messageId),
  ).map((row) => row.message_id));

const deliveriesOf = (db: Pick<Db, "all">, incident: Incident): NoticeStatus["deliveries"] => {
  const prefix = episodePrefix(incident);
  return db.all<{ message_id: string; status: string; binding_generation: number; idempotency_key: string }>(
    `SELECT message_id, status, binding_generation, idempotency_key FROM outbox
      WHERE idempotency_key >= ? AND idempotency_key < ? AND kind = 'CEO_NOTIFICATION'
      ORDER BY created_at, message_id`,
    [prefix, `${prefix}\u007f`],
  ).map((row) => ({ messageId: row.message_id, status: row.status, generation: row.binding_generation,
    ...(row.idempotency_key.endsWith(SENT_AGAIN) ? { again: true as const } : {}) }));
};

/**
 * The ended rule (`resolutionOf`, RUN_ENDED): the run is terminal and a RUN_TRANSITION followed `openedEventId`, so it
 * ended since (cancelled, failed, completed). A run already terminal at that event, as BLOCKED_POST_MERGE is, did
 * not. The latest such transition's event, or null. `ProductionGate.openEscalationOf` asks the same rule.
 */
export const runEndedSince = (db: Pick<Db, "get">, run: { runId: string; state: RunState }, openedEventId: number): number | null =>
  isTerminal(run.state)
    ? db.get<{ event_id: number }>(
      `SELECT event_id FROM audit_events WHERE run_id = ? AND kind = 'RUN_TRANSITION' AND event_id > ?
        ORDER BY event_id DESC LIMIT 1`,
      [run.runId, openedEventId],
    )?.event_id ?? null
    : null;

/** The audit event a run's incident opened with: its own (`openedEventId`), else its episode's first delivery record. */
const incidentOpenedEventId = (db: Pick<Db, "get">, incident: Incident & { runId: string }): number | null =>
  incident.openedEventId ?? db.get<{ event_id: number | null }>(
    `SELECT MIN(event_id) AS event_id FROM audit_events WHERE run_id = ? AND kind = ?
       AND json_extract(evidence_json, '$.correlation') = ? AND json_extract(evidence_json, '$.episode') = ?`,
    [incident.runId, CLASS_RULES[incident.cls].record, correlationOf(incident.cls, incident.subject), incident.episode],
  )?.event_id ?? null;

/**
 * The one definition of an incident's resolution, asked by every path that would hand its notice to a CEO:
 * `deliverIncident` before it delivers, `retryDeferredNotices` before it retries, and the outbox
 * (`withdrawResolvedNotices`) before it carries a notice to a CEO it was not addressed to. An incident about
 * a run is resolved by evidence on that run:
 * - RUN_GONE: the run no longer exists;
 * - CEO_DECISION: a CEO decision was recorded on the run after the incident opened (`openedEventId`, else
 *   its first delivery record);
 * - RUN_ENDED: the run is terminal and a RUN_TRANSITION followed the opening, so it ended since (cancelled,
 *   failed, completed). A run already terminal when its incident opened, as BLOCKED_POST_MERGE is, is not.
 * - RUN_PROGRESSED: the run progressed past its episode (`runProgressedPast`), and neither the incident asked
 *   nor any incident stated in that episode (`episodeHeldOpenOnProgress`) is still open under its class's rule
 *   (`openOnProgress`: a stall that settles on progress is closed by it, an agent-owned wait's escalation is open
 *   while its wait is the run's current state entry, `runStateEntry`, and any other incident stays open): the
 *   episode's notice stands for all of them, whichever delivered it (H7-1).
 * An incident never delivered has not opened, so only RUN_GONE resolves it. An incident not about a run (a
 * role's stalled messages, a session) has no such evidence; its detector stops stating it when it clears.
 * The daemon-start incident is the exception: DAEMON_STARTED, a successful start after it opened. So is a serving
 * daemon's failure: FAILURE_CLEARED, a later check that reached it and did not find it (`servingResolution`).
 */
export const resolutionOf = (db: Pick<Db, "get" | "all">, incident: Incident): Resolution | null => {
  if (isDaemonStartIncident(incident)) return daemonStartResolution(db, incident);
  if (isServingIncident(incident)) return servingResolution(db, incident);
  if (incident.runId === null || incident.subject !== incident.runId) return null;
  const run = db.get<{ state: RunState }>(`SELECT state FROM runs WHERE run_id = ?`, [incident.runId]);
  if (!run) return { kind: "RUN_GONE", eventId: null };
  const opened = incidentOpenedEventId(db, { ...incident, runId: incident.runId });
  if (opened === null) return null;
  const decided = db.get<{ event_id: number }>(
    `SELECT event_id FROM audit_events WHERE run_id = ? AND kind = 'CEO_DECISION' AND event_id > ?
      ORDER BY event_id LIMIT 1`,
    [incident.runId, opened],
  );
  if (decided) return { kind: "CEO_DECISION", eventId: decided.event_id };
  const ended = runEndedSince(db, { runId: incident.runId, state: run.state }, opened);
  if (ended !== null) return { kind: "RUN_ENDED", eventId: ended };
  if (runProgressedPast(db, incident.runId, incident.episode)) {
    const openWait = runStateEntry(db, { runId: incident.runId, state: run.state })?.eventId ?? null;
    if (!openOnProgress(incident, openWait) && !episodeHeldOpenOnProgress(db, incident, incident.runId, openWait)) {
      return { kind: "RUN_PROGRESSED", eventId: null };
    }
  }
  return null;
};

export const noticeStatus = (ports: Pick<NoticePorts, "db">, incident: Incident): NoticeStatus => {
  const deliveries = deliveriesOf(ports.db, incident);
  const resolution = resolutionOf(ports.db, incident);
  const state: NoticeState = resolution !== null ? "RESOLVED"
    : deliveries.length === 0 ? "NOT_ENQUEUED"
      : deliveries.some((delivery) => UNSETTLED.has(delivery.status)) ? "ENQUEUED"
        : deliveries.some((delivery) => delivery.status === "ACKED") ? "ACKED"
          : "REJECTED";
  return {
    state,
    correlation: correlationOf(incident.cls, incident.subject),
    deliveries,
    resolvedBy: resolution,
  };
};

/** The record of a queued notice withdrawn because its incident was resolved (`withdrawResolvedNotices`). */
export const CEO_NOTIFICATION_WITHDRAWN = "CEO_NOTIFICATION_WITHDRAWN";

/** The incident a queued notice was delivered for, read back from the fields `deliverIncident` wrote on it. */
export const incidentOfNotice = (runId: string | null, payloadJson: string): Incident | null => {
  let payload: unknown;
  try {
    payload = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  if (!isRecord(payload)) return null;
  const [cls, correlation, episode] = [payload["incidentClass"], payload["correlation"], payload["episode"]];
  if (typeof cls !== "string" || !(cls in CLASS_RULES) || typeof correlation !== "string" || typeof episode !== "string") return null;
  const prefix = correlationOf(cls as IncidentClass, "");
  if (!correlation.startsWith(prefix)) return null;
  return {
    cls: cls as IncidentClass,
    subject: correlation.slice(prefix.length),
    runId,
    episode,
    payload: {},
    ...(payload["settlesOnProgress"] === true ? { settlesOnProgress: true } : {}),
    ...(typeof payload["waitEpisode"] === "number" ? { waitEpisode: payload["waitEpisode"] } : {}),
  };
};

/**
 * #1189 — a resolved incident's notice is not carried to a CEO it was not addressed to. Before the outbox moves
 * its unACKed CEO notices to the role's current holder, every incident notice still owed (PENDING or SENT) and
 * addressed to an earlier holder whose incident `resolutionOf` finds resolved is REJECTED, with a
 * CEO_NOTIFICATION_WITHDRAWN record of the evidence. A notice addressed to the current holder stays as it is: a
 * late notice of a decision that holder already made executes nothing (the decision door refuses it again),
 * and one being sent (IN_FLIGHT) is that send's. A resolved daemon-start notice still PENDING is withdrawn from
 * the current holder too: it was resolved by no decision of theirs, and delivered late it would state as
 * current a stall that a successful start ended (#1189 I3-2). So is a resolved serving failure's: delivered late it
 * would state as current a failure a later check found gone.
 */
export const withdrawResolvedNotices = (
  db: Db,
  audit: AuditLog,
  holder: { generation: number; sessionId: string },
): string[] => {
  const withdrawn: string[] = [];
  const rows = db.all<{
    message_id: string; run_id: string | null; role_key: string; target_session_id: string;
    binding_generation: number; status: string; payload_json: string;
  }>(
    `SELECT message_id, run_id, role_key, target_session_id, binding_generation, status, payload_json FROM outbox
      WHERE kind = 'CEO_NOTIFICATION' AND status IN ('PENDING', 'SENT')
        AND (binding_generation <> ? OR target_session_id <> ?
          OR (status = 'PENDING' AND json_valid(payload_json) = 1 AND json_extract(payload_json, '$.correlation') IN (?, ?)))
        AND json_valid(payload_json) = 1 AND json_extract(payload_json, '$.correlation') LIKE 'ceo-incident:%'
        AND NOT ${ceoNoticeBacklogSql("outbox")}
      ORDER BY created_at, rowid`,
    [
      holder.generation, holder.sessionId,
      correlationOf(IncidentClass.RESOURCE_STALLED, DAEMON_START_SUBJECT),
      correlationOf(IncidentClass.RESOURCE_STALLED, SERVING_STALL_SUBJECT),
    ],
  );
  for (const row of rows) {
    const incident = incidentOfNotice(row.run_id, row.payload_json);
    const resolution = incident === null ? null : resolutionOf(db, incident);
    if (incident === null || resolution === null) continue;
    db.tx(() => {
      const changed = transition(db, OUTBOX_LIFECYCLE, {
        from: ["PENDING", "SENT"], to: "REJECTED",
        set: "reason_code = ?, claim_token = NULL, claimed_at = NULL, retry_eligible = 0, next_attempt_at = NULL",
        setParams: [ReasonCode.CEO_INCIDENT_RESOLVED], where: "message_id = ?", params: [row.message_id],
      });
      if (changed !== 1) return;
      audit.record({
        kind: CEO_NOTIFICATION_WITHDRAWN,
        reasonCode: ReasonCode.CEO_INCIDENT_RESOLVED,
        runId: row.run_id,
        roleKey: row.role_key,
        sessionId: row.target_session_id,
        evidence: {
          messageId: row.message_id,
          status: row.status,
          fromGeneration: row.binding_generation,
          toGeneration: holder.generation,
          incidentClass: incident.cls,
          correlation: correlationOf(incident.cls, incident.subject),
          episode: incident.episode,
          resolvedBy: resolution.kind,
          resolvingEventId: resolution.eventId,
        },
      });
      withdrawn.push(row.message_id);
    });
  }
  return withdrawn;
};

/** A CEO notice's exact request, read back from what its writer put on it. */
interface NoticeRequest {
  notification: string | null;
  runId: string | null;
  /**
   * The CTO escalation it asks about: its `escalationId`, a CTO_ESCALATION incident's episode, or for a notice that
   * names neither, the escalation it was written for (`escalationWrittenWith`).
   */
  escalationId?: number;
  /** For that last: the CEO_NOTIFICATION record written with the notice, which links it to its escalation. */
  writtenWith?: number;
  /** The candidate a review notice asks the CEO to decide. */
  candidateSnapshotDigest?: string;
  /** A stall notice's stalled resource: its kind, its id and since when. */
  stall?: string;
  resource?: string;
  since?: string;
  incidentClass?: string;
  correlation?: string;
  episode?: string;
}

/**
 * The official record that concluded a notice's exact request (`conclusionOf`), and the row it is when it is not
 * an audit event (a claim's, a message's).
 */
export interface NoticeConclusion {
  kind: "CEO_DECISION" | "RUN_ENDED" | "CLAIM_EXPIRED" | "MESSAGE_ACKED";
  eventId: number | null;
  runState?: string;
  claimId?: string;
  ackedMessageId?: string;
  ackedAt?: string;
}

/** The run states that end a run. BLOCKED_POST_MERGE is terminal but waits on recovery, so it ends nothing. */
export const ENDED_RUN_STATES: ReadonlySet<string> = new Set<string>([RunState.COMPLETED, RunState.FAILED, RunState.CANCELLED]);

interface NoticeRow {
  message_id: string; idempotency_key: string; run_id: string | null; role_key: string; target_session_id: string;
  binding_generation: number;
  status: OutboxMessage["status"]; reason_code: string | null; attempts: number; failure_class: OutboxMessage["failureClass"];
  payload_json: string;
}

/**
 * The escalation a TRUE_ESCALATION notice that names none was written for: the shape `ProductionGate.openEscalation`
 * wrote before its notice named its escalation, the CTO_ESCALATION record, then the notice (`enqueueAdHocNotice`, keyed
 * by its payload's digest) and its CEO_NOTIFICATION record, which names neither. A retarget (`Outbox.retargetOrReject`,
 * `adoptHolderMessages`, the CEO readdress) moves that row in place, its id, key and body kept, so it is still the notice
 * written then. The link is restored only through that write: the one such CEO_NOTIFICATION record of its run whose own
 * fields, with the notice's `whyItMatters` (the one field it leaves out), give the key's digest; and the run's audit event
 * immediately before it, past those the enqueue wrote about the notice itself (naming its id), a CTO_ESCALATION, the only
 * one of the run whose fields give that digest too. A link missing, cut by the audit or shared by two of them: null, and
 * nothing here settles the notice.
 */
const escalationWrittenWith = (
  db: Pick<Db, "get" | "all">,
  row: NoticeRow,
  payload: Record<string, unknown>,
): { escalationId: number; writtenWith: number } | null => {
  const keyPrefix = `notify:${NotificationKind.TRUE_ESCALATION}:${row.run_id}:`;
  if (row.run_id === null || payload["notification"] !== NotificationKind.TRUE_ESCALATION
      || !row.idempotency_key.startsWith(keyPrefix)) return null;
  const keyDigest = row.idempotency_key.slice(keyPrefix.length);
  const keyed = (evidenceJson: string): boolean => {
    let evidence: unknown;
    try {
      evidence = JSON.parse(evidenceJson);
    } catch {
      return false;
    }
    if (!isRecord(evidence)) return false;
    const { notification: _notification, ...fields } = evidence;
    return digestOf({ ...fields, whyItMatters: payload["whyItMatters"] }) === keyDigest;
  };
  const only = (rows: Array<{ event_id: number; evidence_json: string }>): number | null => {
    const matched = rows.filter((candidate) => keyed(candidate.evidence_json));
    return matched.length === 1 ? matched[0]!.event_id : null;
  };
  const record = only(db.all(
    `SELECT event_id, evidence_json FROM audit_events WHERE run_id = ? AND kind = 'CEO_NOTIFICATION'
       AND json_extract(evidence_json, '$.messageId') IS NULL AND json_extract(evidence_json, '$.notification') = ?`,
    [row.run_id, NotificationKind.TRUE_ESCALATION],
  ));
  if (record === null) return null;
  const escalationId = only(db.all(
    `SELECT event_id, evidence_json FROM audit_events WHERE run_id = ? AND kind = 'CTO_ESCALATION'`,
    [row.run_id],
  ));
  const before = db.get<{ event_id: number }>(
    `SELECT event_id FROM audit_events WHERE run_id = ? AND event_id < ?
       AND json_extract(evidence_json, '$.messageId') IS NOT ?
     ORDER BY event_id DESC LIMIT 1`,
    [row.run_id, record, row.message_id],
  );
  return escalationId !== null && before?.event_id === escalationId ? { escalationId, writtenWith: record } : null;
};

const requestOf = (db: Pick<Db, "get" | "all">, row: NoticeRow): { request: NoticeRequest; incident: Incident | null } | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload_json);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const payload = parsed;
  const text = (key: string): string | undefined => {
    const value = payload[key];
    return typeof value === "string" ? value : undefined;
  };
  const incident = incidentOfNotice(row.run_id, row.payload_json);
  const escalationId = typeof payload["escalationId"] === "number" ? payload["escalationId"]
    : incident?.cls === IncidentClass.CTO_ESCALATION && /^\d+$/.test(incident.episode) ? Number(incident.episode) : undefined;
  const written = escalationId === undefined && incident === null ? escalationWrittenWith(db, row, payload) : null;
  const [candidateSnapshotDigest, stall, resource, since] = [text("candidateSnapshotDigest"), text("stall"), text("resource"), text("since")];
  const request: NoticeRequest = {
    notification: text("notification") ?? null,
    runId: row.run_id,
    ...(escalationId !== undefined ? { escalationId } : {}),
    ...(written !== null ? { escalationId: written.escalationId, writtenWith: written.writtenWith } : {}),
    ...(candidateSnapshotDigest !== undefined ? { candidateSnapshotDigest } : {}),
    ...(stall !== undefined ? { stall } : {}),
    ...(resource !== undefined ? { resource } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(incident !== null
      ? { incidentClass: incident.cls, correlation: correlationOf(incident.cls, incident.subject), episode: incident.episode }
      : {}),
  };
  return { request, incident };
};

/**
 * The record a notice that is no incident's was written with, in the same transaction, so the request it was written
 * for is the one open then and never one opened after it. Bound by identity, never by descriptive text (the audit cuts
 * long strings): a wait's deadline-step notice's AGENT_WAIT_DEADLINE, which names the wait it is for (`episode`, the
 * RUN_TRANSITION that entered it); a review re-delivery's CEO_REVIEW_REDELIVERED; or a review packet's CEO_NOTIFICATION
 * (`ProductionGate.buildPacket`), the latest naming the notice, since an identical later packet is written as that same
 * notice. A packet record written before it named its notice is matched by the digest the notice's idempotency key is
 * built from, computed over the record's own fields: a field the audit cut never matches. Null when there is none.
 * (The kind names are `AgentOwnedWaits`', whose module reads this one.)
 */
const noticeWrittenWith = (db: Pick<Db, "get" | "all">, row: NoticeRow, request: NoticeRequest): { eventId: number; waitEpisode: number | null } | null => {
  const named = db.get<{ event_id: number; kind: string; episode: unknown }>(
    `SELECT event_id, kind, json_extract(evidence_json, '$.episode') AS episode FROM audit_events
      WHERE run_id = ? AND kind IN ('AGENT_WAIT_DEADLINE', 'CEO_REVIEW_REDELIVERED', 'CEO_NOTIFICATION')
        AND json_extract(evidence_json, '$.messageId') = ?
      ORDER BY event_id DESC LIMIT 1`,
    [row.run_id, row.message_id],
  );
  if (named) {
    return { eventId: named.event_id, waitEpisode: named.kind === "AGENT_WAIT_DEADLINE" && typeof named.episode === "number" ? named.episode : null };
  }
  const packetKey = `notify:${NotificationKind.READY_FOR_CEO_REVIEW}:${row.run_id}:`;
  if (request.notification !== NotificationKind.READY_FOR_CEO_REVIEW || request.candidateSnapshotDigest === undefined
      || !row.idempotency_key.startsWith(packetKey)) return null;
  const keyDigest = row.idempotency_key.slice(packetKey.length);
  for (const packet of db.all<{ event_id: number; evidence_json: string }>(
    `SELECT event_id, evidence_json FROM audit_events WHERE run_id = ? AND kind = 'CEO_NOTIFICATION'
       AND json_extract(evidence_json, '$.messageId') IS NULL AND json_extract(evidence_json, '$.notification') = ?
       AND json_extract(evidence_json, '$.candidateSnapshotDigest') = ?
     ORDER BY event_id DESC`,
    [row.run_id, NotificationKind.READY_FOR_CEO_REVIEW, request.candidateSnapshotDigest],
  )) {
    let evidence: unknown;
    try {
      evidence = JSON.parse(packet.evidence_json);
    } catch {
      continue;
    }
    if (!isRecord(evidence)) continue;
    const { goal, candidateSnapshotDigest, humanGate } = evidence;
    if (digestOf({ goal, candidateSnapshotDigest, humanGate }) === keyDigest) return { eventId: packet.event_id, waitEpisode: null };
  }
  return null;
};

/**
 * The audit event the notice's exact request opened with, as it stood when the notice was written, so what concluded it
 * is ordered after it by durable event order, never by wall-clock time and never against a request opened after the
 * notice: its escalation (the CTO_ESCALATION event), its incident's opening (`incidentOpenedEventId`), the wait a
 * deadline-step notice names, or the RUN_TRANSITION that put its candidate up for review last before the notice was
 * written (`noticeWrittenWith`; the same candidate up for review again later is a new request). Null for a notice whose
 * request none of them tells: nothing here settles it.
 */
const requestOpenedEventId = (db: Pick<Db, "get" | "all">, row: NoticeRow, request: NoticeRequest, incident: Incident | null): number | null => {
  const runId = row.run_id;
  if (runId === null) return null;
  if (request.escalationId !== undefined) return request.escalationId;
  if (incident !== null) return incident.subject === runId ? incidentOpenedEventId(db, { ...incident, runId }) : null;
  const written = noticeWrittenWith(db, row, request);
  if (written === null) return null;
  if (written.waitEpisode !== null) return written.waitEpisode;
  if (request.notification !== NotificationKind.READY_FOR_CEO_REVIEW || request.candidateSnapshotDigest === undefined) return null;
  return db.get<{ event_id: number }>(
    `SELECT event_id FROM audit_events WHERE run_id = ? AND kind = 'RUN_TRANSITION' AND event_id <= ?
       AND json_extract(evidence_json, '$.to') = ? AND json_extract(evidence_json, '$.candidateSnapshotDigest') = ?
     ORDER BY event_id DESC LIMIT 1`,
    [runId, written.eventId, RunState.READY_FOR_CEO_REVIEW, request.candidateSnapshotDigest],
  )?.event_id ?? null;
};

/**
 * The official record that concluded the notice's exact request, or null while there is none and the notice stays
 * owed. Each is bound to that request, never to its run alone: a decision on another escalation or candidate of the
 * same run concludes nothing here, and a notice whose request has no opening event (`requestOpenedEventId`) is never
 * settled by its run's end.
 * - CEO_DECISION: the CEO decision on that escalation (its `escalationId`), or on the candidate a review notice names,
 *   recorded after that review opened;
 * - CLAIM_EXPIRED: the claim a stall notice reports, its lease since expired (its row EXPIRED);
 * - MESSAGE_ACKED: the oldest stalled message a delivery stall notice names, since ACKed, with none of that role's
 *   messages queued no later still PENDING (they would be stated in the same episode);
 * - RUN_ENDED: the RUN_TRANSITION that ended the notice's run after its request opened (`runEndedSince`, the ended rule
 *   `resolutionOf` and `ProductionGate.openEscalationOf` ask), in the same instant as it included.
 * An incident notice stands for every incident stated in its episode, so it is settled only once that episode is
 * closed under `resolutionOf` too: no later statement can be folded into a notice nobody is told.
 */
const conclusionOf = (db: Pick<Db, "get" | "all">, row: NoticeRow, request: NoticeRequest, incident: Incident | null): NoticeConclusion | null => {
  const concluded = ((): NoticeConclusion | null => {
    const runId = row.run_id;
    const opened = requestOpenedEventId(db, row, request, incident);
    if (runId !== null && request.escalationId !== undefined) {
      const decided = db.get<{ event_id: number }>(
        `SELECT event_id FROM audit_events WHERE run_id = ? AND kind = 'CEO_DECISION'
           AND json_extract(evidence_json, '$.escalation') = 1 AND json_extract(evidence_json, '$.escalationId') = ?
         ORDER BY event_id LIMIT 1`,
        [runId, request.escalationId],
      );
      if (decided) return { kind: "CEO_DECISION", eventId: decided.event_id };
    }
    if (runId !== null && opened !== null && request.notification === NotificationKind.READY_FOR_CEO_REVIEW
        && request.candidateSnapshotDigest !== undefined) {
      const decided = db.get<{ event_id: number }>(
        `SELECT event_id FROM audit_events WHERE run_id = ? AND kind = 'CEO_DECISION' AND event_id > ?
           AND json_extract(evidence_json, '$.decision') IS NOT NULL
           AND json_extract(evidence_json, '$.candidateSnapshotDigest') = ?
         ORDER BY event_id LIMIT 1`,
        [runId, opened, request.candidateSnapshotDigest],
      );
      if (decided) return { kind: "CEO_DECISION", eventId: decided.event_id };
    }
    if (incident?.cls === IncidentClass.RUN_STALLED && request.stall === "claim" && request.resource !== undefined) {
      const claim = db.get<{ status: string }>(`SELECT status FROM resource_claims WHERE claim_id = ? AND run_id IS ?`, [request.resource, runId]);
      if (claim?.status === "EXPIRED") return { kind: "CLAIM_EXPIRED", eventId: null, claimId: request.resource };
    }
    if (incident?.cls === IncidentClass.DELIVERY_STALLED && request.stall === "outbox" && request.resource !== undefined && request.since !== undefined) {
      const acked = db.get<{ role_key: string; acked_at: string }>(
        `SELECT role_key, acked_at FROM outbox WHERE message_id = ? AND status = 'ACKED' AND acked_at IS NOT NULL`,
        [request.resource],
      );
      const waiting = acked && db.get(
        `SELECT 1 FROM outbox WHERE role_key = ? AND status = 'PENDING' AND kind <> 'CEO_NOTIFICATION' AND created_at <= ? LIMIT 1`,
        [acked.role_key, request.since],
      );
      if (acked && !waiting) return { kind: "MESSAGE_ACKED", eventId: null, ackedMessageId: request.resource, ackedAt: acked.acked_at };
    }
    if (runId !== null && opened !== null) {
      const run = db.get<{ state: RunState }>(`SELECT state FROM runs WHERE run_id = ?`, [runId]);
      const ended = run && ENDED_RUN_STATES.has(run.state) ? runEndedSince(db, { runId, state: run.state }, opened) : null;
      if (run && ended !== null) return { kind: "RUN_ENDED", eventId: ended, runState: run.state };
    }
    return null;
  })();
  if (concluded === null) return null;
  if (incident !== null && incident.runId !== null && incident.subject === incident.runId && resolutionOf(db, incident) === null) return null;
  return concluded;
};

/**
 * Every CEO notice still owed (PENDING or SENT) whose exact request an official record concluded (`conclusionOf`) is
 * settled COVERED: REJECTED with CEO_NOTIFICATION_COVERED, and a CEO_NOTIFICATION_COVERED record that binds the
 * notice, its request, what it was (status, attempts, failure class, reason) and the concluding record. COVERED is
 * not receipt, ACK or delivery success: its attempts, its outcome-unknown history (failure class, error, sent
 * destinations, the canonical attempt journal) and its body stay as they were; it only leaves the redelivery and
 * watchdog-overdue sets. A notice being sent (IN_FLIGHT) is that send's, and is settled on a later pass. Run by the
 * watchdog on every tick (`Outbox.settleConcludedCeoNotices`); idempotent, since a settled notice is no longer owed.
 */
export const settleConcludedNotices = (db: Db, audit: AuditLog): string[] => {
  const settled: string[] = [];
  const rows = db.all<NoticeRow>(
    `SELECT message_id, idempotency_key, run_id, role_key, target_session_id, binding_generation, status, reason_code,
            attempts, failure_class, payload_json FROM outbox
      WHERE kind = 'CEO_NOTIFICATION' AND status IN ('PENDING', 'SENT') AND NOT ${ceoNoticeBacklogSql("outbox")}
      ORDER BY created_at, rowid`,
  );
  for (const row of rows) {
    const asked = requestOf(db, row);
    const concluded = asked === null ? null : conclusionOf(db, row, asked.request, asked.incident);
    if (asked === null || concluded === null) continue;
    const written = db.txDecision((): Decision<boolean> => {
      const changed = transition(db, OUTBOX_LIFECYCLE, {
        from: [row.status as OutboxStatus], to: "REJECTED",
        set: "reason_code = ?, claim_token = NULL, claimed_at = NULL, retry_eligible = 0, next_attempt_at = NULL",
        setParams: [ReasonCode.CEO_NOTIFICATION_COVERED],
        where: "message_id = ? AND kind = 'CEO_NOTIFICATION'", params: [row.message_id],
      });
      if (changed !== 1) return allow(ReasonCode.OK, false);
      const recorded = audit.record({
        kind: CEO_NOTIFICATION_COVERED,
        reasonCode: ReasonCode.CEO_NOTIFICATION_COVERED,
        runId: row.run_id,
        roleKey: row.role_key,
        sessionId: row.target_session_id,
        evidence: {
          messageId: row.message_id,
          // What it was, an outcome-unknown send disclosed as one (FCR-17).
          ...outboxDeliveryReadback({ status: row.status, failureClass: row.failure_class }),
          attempts: row.attempts,
          failureClass: row.failure_class,
          priorReasonCode: row.reason_code,
          generation: row.binding_generation,
          targetSessionId: row.target_session_id,
          request: { ...asked.request },
          concludedBy: { ...concluded },
        },
      });
      return recorded.allowed ? allow(ReasonCode.CEO_NOTIFICATION_COVERED, true) : recorded as unknown as Decision<boolean>;
    });
    if (written.allowed && written.value) settled.push(row.message_id);
  }
  return settled;
};

const withoutWhy = (payload: Record<string, unknown>): Record<string, unknown> => {
  const { whyItMatters: _whyItMatters, ...rest } = payload;
  return rest;
};

/**
 * The episode's notice already covers the incident. H5-1 — it stands for this incident too: one progress does not
 * settle is recorded (CEO_NOTIFICATION_COVERED), with the wait it is stated for if any (H6-1), unless a statement
 * of the episode already holds it open as long (one naming no wait, or the same wait), so the notice stays owed
 * after its run moves on while this incident is open.
 */
const covered = (
  ports: Pick<NoticePorts, "db" | "audit">,
  incident: Incident,
  state: NoticeState,
  messageId: string | null,
): Decision<NoticeDelivery> => {
  if (
    incident.settlesOnProgress !== true && incident.runId !== null && incident.subject === incident.runId
    && !episodeHeldOpenOnProgress(ports.db, incident, incident.runId, incident.waitEpisode ?? null)
  ) {
    const recorded = ports.audit.record({
      kind: CEO_NOTIFICATION_COVERED,
      runId: incident.runId,
      evidence: {
        incidentClass: incident.cls,
        correlation: correlationOf(incident.cls, incident.subject),
        episode: incident.episode,
        messageId,
        ...(incident.waitEpisode !== undefined ? { waitEpisode: incident.waitEpisode } : {}),
      },
    });
    if (!recorded.allowed) return recorded as unknown as Decision<NoticeDelivery>;
  }
  return allow(ReasonCode.OUTBOX_DUPLICATE_SUPPRESSED, { state, messageId, created: false, redelivery: false });
};

/**
 * Delivers an open incident's notice, at most once per episode and CEO generation, and is asked on every
 * pass that still finds the incident:
 * - no notice yet (never tried, refused or unknown): delivered now;
 * - a notice queued or sent, not ACKed: nothing; it follows the CEO role's holder;
 * - ACKED or REJECTED: nothing for the CEO it went to; for a CEO generation it never went to, delivered
 *   once more under the same correlation when the class says so;
 * - RESOLVED: nothing, ever.
 * The outbox row, not the enqueue's answer, says whether the notice exists: a refused enqueue and one whose
 * outcome is unknown (it threw) are the same refusal, and the next pass asks again. A refusal writes
 * nothing: on its own it rolls back here, and inside a caller's transaction it is the caller's to handle.
 */
export const deliverIncident = (ports: NoticePorts, incident: Incident): Decision<NoticeDelivery> =>
  ports.db.txDecision(() => {
    const status = noticeStatus(ports, incident);
    if (status.state === "RESOLVED") {
      return allow(ReasonCode.CEO_INCIDENT_RESOLVED, { state: "RESOLVED", messageId: null, created: false, redelivery: false });
    }
    const backlog = incident.replacesBacklog === true ? backlogOf(ports.db, status.deliveries) : new Set<string>();
    // A notice that expired undelivered (CEO notices expired until ACP-R2-01) never reached the CEO: while its incident is
    // still stated it counts as not sent, and is sent once more under its own key. A second one is never sent.
    const unsent = status.deliveries.filter((delivery) => delivery.status === "EXPIRED" && delivery.again !== true);
    const sendAgain = unsent.length > 0 && !status.deliveries.some((delivery) => delivery.again === true);
    const deliveries = status.deliveries.filter((delivery) => !backlog.has(delivery.messageId) && !(sendAgain && unsent.includes(delivery)));
    const state: NoticeState = deliveries.length === 0 ? "NOT_ENQUEUED"
      : deliveries.some((delivery) => UNSETTLED.has(delivery.status)) ? "ENQUEUED"
        : deliveries.some((delivery) => delivery.status === "ACKED") ? "ACKED" : "REJECTED";
    const live = deliveries.find((delivery) => UNSETTLED.has(delivery.status));
    if (live) return covered(ports, incident, "ENQUEUED", live.messageId);
    const ceo = ports.bindings.active(roleKeyFor(Role.CEO));
    if (!ceo) {
      return deny(ReasonCode.GATE_AUTHORITY_DENIED, "no CEO binding can receive the notice", {
        correlation: status.correlation,
        episode: incident.episode,
      });
    }
    const rule = CLASS_RULES[incident.cls];
    const redelivery = state !== "NOT_ENQUEUED";
    if (redelivery) {
      const toCurrent = deliveries.find((delivery) => delivery.generation === ceo.bindingGeneration);
      if (toCurrent || !rule.redeliverToNewCeo) {
        return covered(ports, incident, state, (toCurrent ?? deliveries.at(-1))?.messageId ?? null);
      }
    }
    // Beside a backlog notice to this generation, under its own key: replaying that key would name the backlog again.
    const beside = status.deliveries.filter((delivery) => backlog.has(delivery.messageId) && delivery.generation === ceo.bindingGeneration).at(-1);
    const key = `${deliveryKey(incident, ceo.bindingGeneration)}${beside ? `|after:${beside.messageId}` : ""}${sendAgain ? SENT_AGAIN : ""}`;
    const payload = incident.describe ? { ...incident.payload, ...incident.describe() } : incident.payload;
    let refusal: { reasonCode: ReasonCode; outcome: "REFUSED" | "UNKNOWN"; error?: string } | null = null;
    try {
      const enqueued = enqueueCeoNotice(ports.outbox, ceo, {
        idempotencyKey: key,
        runId: incident.runId,
        payload: {
          notification: rule.notification,
          runId: incident.runId,
          ...payload,
          incidentClass: incident.cls,
          correlation: status.correlation,
          episode: incident.episode,
          ...(incident.settlesOnProgress === true ? { settlesOnProgress: true } : {}),
          ...(incident.waitEpisode !== undefined ? { waitEpisode: incident.waitEpisode } : {}),
          ...(redelivery ? { redelivery: true } : {}),
        },
      });
      if (!enqueued.allowed) refusal = { reasonCode: enqueued.reasonCode, outcome: "REFUSED" };
    } catch (error) {
      refusal = { reasonCode: ReasonCode.INTERNAL_ERROR, outcome: "UNKNOWN", error: error instanceof Error ? error.message : String(error) };
    }
    const row = ports.outbox.byIdempotencyKey(key);
    if (!row) {
      return deny(refusal?.reasonCode ?? ReasonCode.OUTBOX_TARGET_NOT_CURRENT, "the CEO notice was not queued; a later pass delivers it", {
        correlation: status.correlation,
        episode: incident.episode,
        outcome: refusal?.outcome ?? "REFUSED",
        ...(refusal?.error ? { error: refusal.error } : {}),
      });
    }
    // The delivery record is what a later pass reads the incident's opening from. If AuditLog refuses the
    // incident's facts (an unreviewed field holding free text), the record keeps the incident's identity.
    const identity = {
      notification: rule.notification,
      incidentClass: incident.cls,
      correlation: status.correlation,
      episode: incident.episode,
      messageId: row.messageId,
      generation: ceo.bindingGeneration,
      redelivery,
      // H5-1 — the delivering incident's own statement of its episode, as `episodeHeldOpenOnProgress` reads it.
      ...(incident.settlesOnProgress === true ? { settlesOnProgress: true } : {}),
      // H6-1 — and the wait it is stated for, whose end ends that statement.
      ...(incident.waitEpisode !== undefined ? { waitEpisode: incident.waitEpisode } : {}),
    };
    const delivery = { kind: rule.record, runId: incident.runId, roleKey: ceo.roleKey, sessionId: ceo.sessionId };
    const recorded = ports.audit.record({ ...delivery, evidence: { ...identity, ...(incident.record ?? withoutWhy(payload)) } });
    if (!recorded.allowed) {
      const kept = ports.audit.record({ ...delivery, evidence: identity });
      if (!kept.allowed) return kept as unknown as Decision<NoticeDelivery>;
    }
    return allow(ReasonCode.OK, { state: "ENQUEUED", messageId: row.messageId, created: true, redelivery });
  });

/**
 * A notice refused while the fact it reports was kept (a CTO escalation opened while no ready CEO session
 * took it): recorded with what the delivery needs, inside the caller's transaction, for
 * `retryDeferredNotices`.
 */
export const deferIncidentNotice = (ports: Pick<NoticePorts, "audit">, incident: Incident, refusal: Decision<unknown>): void => {
  const { whyItMatters, ...evidence } = incident.payload;
  ports.audit.record({
    kind: CEO_NOTIFICATION_DEFERRED,
    runId: incident.runId,
    reasonCode: refusal.reasonCode,
    evidence: {
      notification: CLASS_RULES[incident.cls].notification,
      incidentClass: incident.cls,
      subject: incident.subject,
      correlation: correlationOf(incident.cls, incident.subject),
      episode: incident.episode,
      openedEventId: incident.openedEventId ?? null,
      evidence,
      ...(typeof whyItMatters === "string" ? { detail: whyItMatters } : {}),
    },
  });
};

/** Every deferred notice whose incident is still open (`resolutionOf`), delivered once. */
export const retryDeferredNotices = (ports: NoticePorts): Array<{ correlation: string; episode: string; delivery: Decision<NoticeDelivery> }> => {
  const results: Array<{ correlation: string; episode: string; delivery: Decision<NoticeDelivery> }> = [];
  for (const row of ports.db.all<{ run_id: string | null; evidence_json: string }>(
    `SELECT run_id, evidence_json FROM audit_events WHERE kind = ? ORDER BY event_id`,
    [CEO_NOTIFICATION_DEFERRED],
  )) {
    let deferred: unknown;
    try {
      deferred = JSON.parse(row.evidence_json);
    } catch {
      continue;
    }
    if (!isRecord(deferred)) continue;
    const cls = deferred["incidentClass"];
    const subject = deferred["subject"];
    const episode = deferred["episode"];
    if (typeof cls !== "string" || !(cls in CLASS_RULES) || typeof subject !== "string" || typeof episode !== "string") continue;
    const opened = deferred["openedEventId"];
    const incident: Incident = {
      cls: cls as IncidentClass,
      subject,
      runId: row.run_id,
      episode,
      openedEventId: typeof opened === "number" ? opened : null,
      payload: {
        ...(isRecord(deferred["evidence"]) ? deferred["evidence"] : {}),
        ...(typeof deferred["detail"] === "string" ? { whyItMatters: deferred["detail"] } : {}),
      },
    };
    const status = noticeStatus(ports, incident);
    if (status.state !== "NOT_ENQUEUED") continue;
    results.push({ correlation: status.correlation, episode, delivery: deliverIncident(ports, incident) });
  }
  return results;
};

/**
 * A notification no incident states (a direct `ProductionGate.notify`): keyed by its payload, as before.
 * A refused enqueue is reported, never dropped: the caller is told and nothing claims a notice was sent.
 */
export const enqueueAdHocNotice = (
  ports: NoticePorts,
  kind: NotificationKind,
  runId: string | null,
  payload: Record<string, unknown>,
): Decision<void> => {
  const auditEvidence = { notification: kind, ...withoutWhy(payload) };
  const ceo = ports.bindings.active(roleKeyFor(Role.CEO));
  if (!ceo) {
    ports.audit.record({
      kind: "CEO_NOTIFICATION_BLOCKED",
      runId,
      reasonCode: ReasonCode.GATE_AUTHORITY_DENIED,
      roleKey: "CEO",
      evidence: auditEvidence,
    });
    return deny(ReasonCode.GATE_AUTHORITY_DENIED, "no CEO binding can receive notification", { runId, notification: kind });
  }
  const key = `notify:${kind}:${runId}:${digestOf(payload)}`;
  let refused: ReasonCode | null = null;
  let created = false;
  try {
    const enqueued = enqueueCeoNotice(ports.outbox, ceo, {
      idempotencyKey: key,
      runId,
      payload: { notification: kind, runId, ...payload },
    });
    if (!enqueued.allowed) refused = enqueued.reasonCode;
    else created = enqueued.reasonCode === ReasonCode.OK;
  } catch {
    refused = ReasonCode.INTERNAL_ERROR;
  }
  if (!ports.outbox.byIdempotencyKey(key)) {
    const reasonCode = refused ?? ReasonCode.OUTBOX_TARGET_NOT_CURRENT;
    ports.audit.record({ kind: "CEO_NOTIFICATION_BLOCKED", runId, reasonCode, roleKey: ceo.roleKey, evidence: auditEvidence });
    return deny(reasonCode, "the CEO notification was not queued", { runId, notification: kind });
  }
  if (created) ports.audit.record({ kind: "CEO_NOTIFICATION", runId, roleKey: ceo.roleKey, evidence: auditEvidence });
  return allow(ReasonCode.OK, undefined);
};
