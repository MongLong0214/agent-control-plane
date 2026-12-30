import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

import { HostProvisionerError, type HostProjectProvisioner } from "../runtime/host-project-provisioner.ts";
import { currentCanonicalCeoBuzzRoute, daemonBuzzSigner, isBuzzRecipientRefusal, isBuzzSignerRefusal } from "../outbox/ceo-buzz-signer.ts";
import { MessageKind } from "../outbox/envelope.ts";

import type { Clock } from "../core/clock.ts";
import { type Decision, acpError, allow, deny, isAcpError } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { AuditLog } from "../db/audit.ts";
import type { Db } from "../db/database.ts";
import type { OutboxMessage } from "../outbox/outbox.ts";
import { liveDeliveryTarget, type Outbox } from "../outbox/outbox.ts";
import type { BindingRegistry } from "../session/binding-registry.ts";
import { ceoNotificationBuzzDestination } from "../session/ceo-buzz-identity.ts";
import type { SessionRegistry } from "../session/session-registry.ts";
import { renderEnvelope } from "./buzz-envelope.ts";
import { reaskCtoQuestionsBeforeSend } from "./cto-question-reminders.ts";

const exec = promisify(execFile);

/**
 * What the relay says it did with one send (#760).
 *
 * `mentionPubkeys` is the relay's own resolution, not an echo of what was asked for. That
 * distinction is the whole point: a `@name` in the body may be presentation-only text the
 * relay never resolved to a member, and reading the body cannot tell the two apart. The relay
 * already answers the question; before this it was discarded at the `stdio` boundary.
 */
export interface BuzzSendReceipt {
  eventId: string;
  mentionPubkeys: readonly string[];
}

/** Transport seam so delivery can be exercised without a live relay. */
export interface BuzzTransport {
  /** Resolve or create the address a session is reachable at. */
  openChannel(purpose: string): Promise<string>;
  /**
   * `recipients` are Buzz channel identities that must be notified by this message.
   *
   * A required argument rather than an option, because the defect being closed is a send
   * that addressed nobody and reported success. There is no shape of this call that omits
   * the recipients and still compiles, which is the only version of the rule that survives
   * a caller who has not read #760.
   */
  send(
    channel: string,
    content: string,
    recipients: readonly string[],
    /** Aborted when the row this send carries is withdrawn: a send not yet posted then posts nothing. */
    options?: { signal?: AbortSignal },
  ): Promise<BuzzSendReceipt>;
  /**
   * Whether this transport can actually be used. Given a purpose it must answer for that
   * purpose — "the binary runs" and "the relay has rooms" are not the same question, and
   * answering the easier one is how #423 shipped.
   */
  available(purpose?: string): Promise<boolean>;
  /** Read a room's posts (`messages get`), the newest `limit` of them, inside `window` (unix seconds) when given. Never posts. */
  readBack?(channel: string, limit: number, window?: { since: number; before: number }): Promise<BuzzCliMessage[]>;
  /** The pubkey this transport signs with, or null when it has none. */
  signer?(): string | null;
}

/**
 * A channel as the installed CLI reports it. `buzz channels list` and `buzz channels get`
 * both key the identity as `channel_id`; there is no `id` field. Captured from the
 * installed CLI against the live relay — see `tests/fixtures/buzz-cli/`.
 */
interface BuzzCliChannel {
  channel_id: string;
  name?: string;
  description?: string;
  created_at?: number;
}

/** A message as `buzz messages get` reports it. There is no `messages list` subcommand. */
export interface BuzzCliMessage {
  id: string;
  content: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
}

/**
 * The CLI writes errors as JSON on stderr and exits non-zero, so a non-zero exit is already
 * an exception here. This guards the other direction: a zero exit whose stdout is not the
 * payload we expect must not be read as an empty channel list, which `available()` would
 * then report as a healthy-but-empty relay.
 */
const parseJson = (stdout: string, what: string): unknown => {
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`buzz ${what} returned unparseable output: ${stdout.trim().slice(0, 200)}`);
  }
};

/**
 * A channel is only a channel once it carries the identity this adapter will send to.
 *
 * Parsing to `as BuzzCliChannel` was a cast, not a check: a row that matched by name while
 * omitting `channel_id` produced `undefined`, `available()` reported the transport usable,
 * and the undefined address reached delivery — which is #423's original defect wearing the
 * new field name. Validating here is what makes the cast honest.
 */
const asChannel = (value: unknown, what: string): BuzzCliChannel => {
  if (
    typeof value !== "object" || value === null ||
    typeof (value as { channel_id?: unknown }).channel_id !== "string" ||
    (value as { channel_id: string }).channel_id.length === 0
  ) {
    throw new Error(`buzz ${what} returned a channel without a channel_id`);
  }
  return value as BuzzCliChannel;
};

const asChannelList = (value: unknown, what: string): BuzzCliChannel[] => {
  if (!Array.isArray(value)) throw new Error(`buzz ${what} did not return a list of channels`);
  return value.map((entry) => asChannel(entry, what));
};

/**
 * The subject of a purpose: the last `:` segment. A purpose is `role:subject` — the callers
 * build `primary-cto:${projectId}` (`cto-lifecycle.ts:852`), `continuity:${role}`, and so
 * on — so the subject is the part that could name a room, and the role prefix never is.
 *
 * Two narrower rules than the obvious one, both for the same reason. Substring matching was
 * tried and dropped: on a shared relay `commitlore-x` contains `commitlore`, so a purpose
 * could resolve to somebody else's room. Matching *any* segment was then tried and dropped
 * too: `primary-cto:prj_7` would match a room literally named `primary-cto`, which is a
 * plausible room name on a relay whose members talk about their agents, and every project
 * would deliver into it.
 */
const purposeSubject = (purpose: string): string | null => {
  const segments = purpose.split(":").filter((s) => s.length > 0);
  return segments.length > 0 ? segments[segments.length - 1]! : null;
};

/**
 * Real transport over the `buzz` CLI.
 *
 * The relay credential lives in the daemon's environment and is never forwarded to an
 * agent session or a verification subprocess (§33.3).
 *
 * Every argv here is pinned by `tests/unit/buzz-cli-surface.test.ts` against the surface
 * the installed CLI actually exposes. The previous implementation passed `--json` to
 * `channels list`, which that CLI rejects outright, and read `id` from a payload that
 * carries `channel_id` — neither of which any modelled test could see, because the tests
 * replace this class with a double.
 */
export class BuzzCliTransport implements BuzzTransport {
  // Pin the same credential for readback and send, including across an awaited roster read.
  private readonly signingKey = process.env["BUZZ_PRIVATE_KEY"];
  #environment(): NodeJS.ProcessEnv { return { ...process.env, BUZZ_PRIVATE_KEY: this.signingKey ?? "" }; }

  signer(): string | null {
    return daemonBuzzSigner(this.signingKey);
  }

  constructor(
    private readonly binary = "buzz",
    private readonly defaultChannel: string | null = null,
  ) {}

  /**
   * Proves this transport can open the channel it is about to use — not that the binary is
   * installed, and not that the relay has rooms in it.
   *
   * `--help` succeeds with no relay, no credential and no network, which is how the old
   * check reported a healthy channel right up until the first `openChannel` failed at
   * dispatch time. Answering "some channel exists" has the same defect in a new form: no
   * production purpose is named after a room — they are all `role:projectId` — so a relay
   * full of other people's rooms would still report healthy and still fail at connect.
   *
   * So `available` asks the same question `openChannel` will, for the same purpose. Called
   * without one it can only prove the authenticated round-trip, and it says so by requiring
   * a bound `defaultChannel` before claiming more.
   */
  async available(purpose?: string): Promise<boolean> {
    if (!this.signingKey) return false;
    try {
      if (purpose !== undefined) {
        await this.openChannel(purpose);
        return true;
      }
      if (this.defaultChannel) {
        await this.#requireChannel(this.defaultChannel);
        return true;
      }
      // No purpose and no bound channel: nothing here can name a channel to open, so
      // claiming the transport is usable would be the #423 defect again.
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Resolves the channel a purpose is reachable at, refusing rather than guessing.
   *
   * A configured `defaultChannel` is verified to exist before it is returned: an address
   * that does not resolve is a connect-time failure, not a delivery-time one.
   */
  async openChannel(purpose: string): Promise<string> {
    if (this.defaultChannel) return (await this.#requireChannel(this.defaultChannel)).channel_id;

    const channels = await this.#listChannels();
    const subject = purposeSubject(purpose);
    const match = subject === null
      ? undefined
      : channels.find((c) => c.name === subject);
    // Falling back to `channels[0]` was tried and dropped: an unmatched purpose would
    // deliver a fenced envelope into whichever room the relay happened to list first.
    //
    // Name resolution is a convenience for a relay whose rooms are named after projects.
    // Production purposes carry a project *id* (`cto:prj_…`, `cto-lifecycle.ts:852`), which
    // will not match a human room name — so a deployment binds `ACP_BUZZ_CHANNEL` and takes
    // the verified default-channel path above. Refusing here is what makes that visible at
    // connect time instead of delivering somewhere arbitrary.
    if (!match) {
      throw new Error(
        `no buzz channel matches purpose ${purpose}` +
          ` (available: ${channels.map((c) => c.name ?? "?").join(", ")};` +
          ` set ACP_BUZZ_CHANNEL to bind one explicitly)`,
      );
    }
    return match.channel_id;
  }

  /** `messages get` — the CLI has no `messages list`. Used to read a delivery back. */
  async readBack(channel: string, limit = 10, window?: { since: number; before: number }): Promise<BuzzCliMessage[]> {
    const { stdout } = await exec(
      this.binary,
      BUZZ_CLI_INVOCATIONS.messagesGet(channel, limit, window),
      { encoding: "utf8", timeout: 30_000, env: this.#environment() },
    );
    const messages = parseJson(stdout, "messages get");
    if (!Array.isArray(messages)) throw new Error("buzz messages get did not return a list");
    return messages as BuzzCliMessage[];
  }

  async #listChannels(): Promise<BuzzCliChannel[]> {
    // No `--json`: the installed CLI rejects the flag and already emits JSON without it.
    const { stdout } = await exec(this.binary, BUZZ_CLI_INVOCATIONS.channelsList(), {
      encoding: "utf8",
      timeout: 30_000, env: this.#environment(),
    });
    return asChannelList(parseJson(stdout, "channels list"), "channels list");
  }

  /**
   * Resolves a channel id and proves the relay answered about *that* channel.
   *
   * The identity check is the point: `channels get` takes a `--channel` argument the relay
   * is free to interpret, and a configured value that resolves to a different room must be
   * a refusal rather than a silent redirect of every envelope this daemon sends.
   */
  async #requireChannel(channelId: string): Promise<BuzzCliChannel> {
    const { stdout } = await exec(this.binary, BUZZ_CLI_INVOCATIONS.channelsGet(channelId), {
      encoding: "utf8",
      timeout: 30_000, env: this.#environment(),
    });
    const channel = asChannel(parseJson(stdout, "channels get"), "channels get");
    if (channel.channel_id !== channelId) {
      throw new Error(`buzz channel ${channelId} resolved to ${channel.channel_id}`);
    }
    return channel;
  }

  async send(
    channel: string,
    content: string,
    recipients: readonly string[],
    options: { signal?: AbortSignal } = {},
  ): Promise<BuzzSendReceipt> {
    const named = normaliseRecipients(recipients);
    // Before the spawn, not after it. A send that addresses nobody has nothing to gain from
    // being transmitted, and transmitting it is what produces the `accepted: true` that reads
    // as success afterwards.
    if (named.length === 0) {
      throw acpError(
        ReasonCode.BUZZ_SEND_UNADDRESSED,
        `buzz send to ${channel} named no recipient`,
        { channel },
      );
    }
    if (options.signal?.aborted) throw new Error("buzz send withdrawn before the CLI started");

    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        this.binary,
        BUZZ_CLI_INVOCATIONS.messagesSend(channel, named),
        // stdout was `ignore` here, which is where the relay's answer about who it notified
        // was being thrown away. A withdrawal while the child runs kills it: one that has not
        // posted yet posts nothing, and one the relay already accepted is not recalled.
        {
          stdio: ["pipe", "pipe", "pipe"], env: this.#environment(),
          ...(options.signal ? { signal: options.signal, killSignal: "SIGKILL" as const } : {}),
        },
      );
      let settled = false;
      let stderr = "";
      let out = "";
      const finish = (error?: Error, value?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve(value ?? "");
      };
      const timeout = setTimeout(() => {
        child.kill("SIGTERM");
        finish(new Error("buzz send timed out after 60000ms"));
      }, 60_000);

      child.once("error", (error) => finish(error));
      child.stdout?.on("data", (chunk: Buffer) => {
        out = `${out}${chunk.toString("utf8")}`.slice(-64_000);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString("utf8")}`.slice(-2_000);
      });
      child.once("close", (code, signal) => {
        if (code === 0) finish(undefined, out);
        else {
          finish(
            new Error(
              `buzz send failed${signal ? ` (${signal})` : ""}${stderr ? `: ${stderr.trim()}` : ""}`,
            ),
          );
        }
      });
      child.stdin?.once("error", (error) => finish(error));
      child.stdin?.end(content, "utf8");
    });

    const receipt = asSendReceipt(stdout);
    const unresolved = named.filter((pubkey) => !receipt.mentionPubkeys.includes(pubkey));
    // Exit 0 is the relay saying it stored the event. It is not the relay saying it notified
    // the identities this message named, and those are the two facts #760 stopped conflating.
    if (unresolved.length > 0) {
      throw acpError(
        ReasonCode.BUZZ_MENTION_NOT_RESOLVED,
        `buzz relay did not resolve ${unresolved.length} recipient(s) on ${channel}`,
        { channel, unresolved, resolved: receipt.mentionPubkeys, eventId: receipt.eventId },
      );
    }
    return receipt;
  }
}

/** Recipients, trimmed and de-duplicated, preserving the caller's order. */
const normaliseRecipients = (recipients: readonly string[]): string[] => [
  ...new Set(recipients.map((pubkey) => pubkey.trim()).filter((pubkey) => pubkey.length > 0)),
];

/**
 * Reads the send result the CLI prints.
 *
 * A missing or unparseable `mention_pubkeys` is an error rather than an empty list: treating
 * "the relay did not say" as "the relay notified nobody" would be a guess, and treating it as
 * success would restore exactly the hole this closes. Both readings are wrong, so neither is
 * taken.
 */
const asSendReceipt = (stdout: string): BuzzSendReceipt => {
  const parsed = parseJson(stdout, "messages send");
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("buzz messages send did not return an object");
  }
  const record = parsed as Record<string, unknown>;
  const mentions = record.mention_pubkeys;
  if (!Array.isArray(mentions) || mentions.some((value) => typeof value !== "string")) {
    throw new Error("buzz messages send did not report mention_pubkeys");
  }
  const eventId = record.event_id;
  if (typeof eventId !== "string" || eventId.length === 0) {
    throw new Error("buzz messages send did not report an event_id");
  }
  return { eventId, mentionPubkeys: (mentions as string[]).map((pubkey) => pubkey.trim()) };
};

/** In-memory transport for scenario tests; records what would have been delivered. */
export class InMemoryBuzzTransport implements BuzzTransport {
  readonly sent: Array<{ channel: string; content: string; recipients: readonly string[] }> = [];
  #available = true;
  #nextEventId = 0;
  #unresolvable = new Set<string>();

  /** Makes the fake relay decline to resolve a pubkey, the way a non-member is declined. */
  setUnresolvable(pubkeys: readonly string[]): void {
    this.#unresolvable = new Set(pubkeys);
  }

  setAvailable(available: boolean): void {
    this.#available = available;
  }

  async available(_purpose?: string): Promise<boolean> {
    return this.#available;
  }

  async openChannel(purpose: string): Promise<string> {
    if (!this.#available) throw new Error("buzz transport unavailable");
    return `channel:${purpose}`;
  }

  async send(
    channel: string,
    content: string,
    recipients: readonly string[],
    options: { signal?: AbortSignal } = {},
  ): Promise<BuzzSendReceipt> {
    // The same refusals as the real transport, in the same order. A fake that accepts
    // what production rejects makes every scenario test a statement about the fake.
    const named = normaliseRecipients(recipients);
    if (named.length === 0) {
      throw acpError(
        ReasonCode.BUZZ_SEND_UNADDRESSED,
        `buzz send to ${channel} named no recipient`,
        { channel },
      );
    }
    if (options.signal?.aborted) throw new Error("buzz send withdrawn before the CLI started");
    if (!this.#available) throw new Error("buzz transport unavailable");
    const receipt: BuzzSendReceipt = {
      eventId: `event:${(this.#nextEventId += 1)}`,
      mentionPubkeys: named.filter((pubkey) => !this.#unresolvable.has(pubkey)),
    };
    const unresolved = named.filter((pubkey) => !receipt.mentionPubkeys.includes(pubkey));
    // As the relay does, the post is stored whether or not its mention resolved.
    this.sent.push({ channel, content, recipients: named });
    if (unresolved.length > 0) {
      throw acpError(
        ReasonCode.BUZZ_MENTION_NOT_RESOLVED,
        `buzz relay did not resolve ${unresolved.length} recipient(s) on ${channel}`,
        { channel, unresolved, resolved: receipt.mentionPubkeys, eventId: receipt.eventId },
      );
    }
    return receipt;
  }
}

/**
 * PRD §27.2, §27.5.
 *
 * Buzz is a transport, not an authority. An inbound Buzz channel identity is mapped to an *active
 * role binding* before it can act; a display name grants nothing. Outbound delivery
 * only ever carries fenced envelopes whose generation is still current.
 */
/**
 * Every buzz CLI invocation this adapter makes, in one place (#520).
 *
 * The CLI has no `--version`, so a contract mismatch cannot be detected at startup — it surfaces
 * as an argument-parse error inside whatever operation was running. #423 was exactly that. These
 * are named here so `scripts/verify-buzz-cli-contract.mjs` can check each one against the
 * installed CLI's declared options rather than against someone's memory of them.
 *
 * The builders return the real argv the adapter passes, so the check exercises the same values
 * the transport does. A table that merely described the calls would drift from them silently,
 * which is the failure this exists to prevent.
 */
export const BUZZ_CLI_INVOCATIONS = {
  channelsList: () => ["channels", "list"],
  channelsMembers: (channelId: string) => ["channels", "members", "--channel", channelId],
  channelsGet: (channelId: string) => ["channels", "get", "--channel", channelId],
  messagesGet: (channel: string, limit: number, window?: { since: number; before: number }) =>
    ["messages", "get", "--channel", channel, "--limit", String(limit),
      ...(window ? ["--since", String(window.since), "--before", String(window.before)] : [])],
  messagesSend: (channel: string, recipients: readonly string[]) => [
    "messages",
    "send",
    "--channel",
    channel,
    // stdin, never an argv-borne body: a shell that eats a backtick in the content still
    // produces exit 0 and an accepted event, so the argument form has no failure mode a
    // caller can see.
    "--content",
    "-",
    ...recipients.flatMap((pubkey) => ["--mention", pubkey]),
  ],
} as const;

export class BuzzAdapter {
  /**
   * The sends in flight, by message id: a row withdrawn while a send of it runs aborts every such send. One id can
   * have several at once — a sweep sending to a successor's room while an earlier sweep's send to the replaced room
   * has not settled — so each keeps its own controller.
   */
  readonly #inFlightSends = new Map<string, Set<AbortController>>();
  /** When each held CEO notice's room was last read back, so a row is read at most once a minute. */
  readonly #lastReadBack = new Map<string, number>();
  /** When the host was last asked to add the daemon's signer to the CEO's room. */
  #lastSignerEnsure = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly audit: AuditLog,
    private readonly sessions: SessionRegistry,
    private readonly bindings: BindingRegistry,
    private readonly outbox: Outbox,
    private readonly transport: BuzzTransport,
    private readonly host: HostProjectProvisioner | null = null,
  ) {
    this.outbox.onWithdrawn((messageId) => {
      for (const send of this.#inFlightSends.get(messageId) ?? []) send.abort();
    });
  }

  /**
   * The relay refused a CEO notice because the daemon's signer is not a member of the CEO's room: ask the host to add it,
   * at most once a minute. Nothing waits on this: the refused notice is tried again on its own pause, the others go on.
   */
  async #ensureCeoSigner(): Promise<void> {
    if (this.host === null) return;
    const now = Date.parse(this.clock.nowIso());
    if (now - this.#lastSignerEnsure < SIGNER_ENSURE_INTERVAL_MS) return;
    this.#lastSignerEnsure = now;
    const route = currentCanonicalCeoBuzzRoute(this.db);
    const signer = this.transport.signer?.() ?? null;
    if (!route || !signer) return;
    let state = "SUCCEEDED";
    let refusal: { code: string; message: string } | undefined;
    try {
      await this.host.invoke("ensure-buzz", { mode: "ceo-route-signer", route, signer });
    } catch (error) {
      state = error instanceof HostProvisionerError ? error.outcome : "FAILED";
      refusal = error instanceof HostProvisionerError ? error.refusal : undefined;
    }
    this.audit.record({ kind: "CEO_BUZZ_SIGNER_ENSURE", reasonCode: state === "SUCCEEDED" ? ReasonCode.OK : ReasonCode.BUZZ_SIGNER_NOT_REGISTERED,
      evidence: { route, signer, state, ...(refusal ? { refusal } : {}) } });
  }

  async connect(sessionId: string, purpose: string): Promise<Decision<string>> {
    if (!(await this.transport.available(purpose))) {
      return deny(ReasonCode.PROBE_FAILED, "buzz transport is not available", { sessionId, purpose });
    }
    try {
      const address = await this.transport.openChannel(purpose);
      // The address and its audit commit together or not at all: an address the log does not record
      // is a room history nothing can prove.
      this.db.tx(() => {
        this.sessions.setBuzzAddress(sessionId, address);
        this.audit.record({
          kind: "BUZZ_CONNECTED",
          sessionId,
          evidence: { purpose, address },
        });
      });
      return allow(ReasonCode.OK, address);
    } catch (err) {
      return deny(ReasonCode.PROBE_FAILED, `buzz connect failed: ${(err as Error).message}`, {
        sessionId,
        purpose,
      });
    }
  }

  async disconnect(sessionId: string): Promise<void> {
    this.sessions.setBuzzAddress(sessionId, null);
  }

  /**
   * One readable line before a CEO notification's envelope naming its project and where an answer goes, since every
   * notice lands in the CEO's room. Null for any other kind, or a notice with no project or repository name. Built
   * from the run and the registry only; the payload is unchanged. Send and its policy check render the same text.
   */
  #noticeLine(message: OutboxMessage, room: string): string | null {
    if (message.kind !== MessageKind.CEO_NOTIFICATION || message.runId === null) return null;
    const run = this.db.get<{ project_id: string | null; name: string | null }>(
      `SELECT r.project_id, p.name FROM runs r LEFT JOIN projects p ON p.project_id = r.project_id WHERE r.run_id = ?`,
      [message.runId],
    );
    if (!run) return null;
    const repository = run.project_id === null
      ? this.db.get<{ identity: string }>(
        `SELECT r.identity FROM run_repositories rr JOIN repositories r ON r.repository_id = rr.repository_id
          WHERE rr.run_id = ? ORDER BY r.identity LIMIT 1`, [message.runId])?.identity.split("/").at(-1) ?? null
      : null;
    const name = run.name ?? repository;
    if (!name) return null;
    const projectRoom = run.project_id === null ? null : this.#ctoRoomOf(run.project_id);
    const payload = message.payload as Record<string, unknown>;
    const notification = typeof payload["notification"] === "string" ? payload["notification"] : "CEO notification";
    if (notification !== "TRUE_ESCALATION" || typeof payload["escalationId"] !== "number") {
      return `[${name}] ${notification}.${projectRoom ? ` Project room ${projectRoom}.` : ""}`;
    }
    const answer = `Answer with escalation_resolve${projectRoom ? `, or in the project's room ${projectRoom}` : ""}.`;
    const roomOwner = this.db.get<{ name: string }>(
      `SELECT p.name FROM assignments a JOIN sessions s ON s.session_id = a.session_id JOIN projects p ON p.project_id = a.project_id
        WHERE a.status = 'ACTIVE' AND a.role_key LIKE 'PRIMARY_CTO:%' AND s.buzz_address = ? LIMIT 1`, [room])?.name;
    const elsewhere = projectRoom === room ? "" : ` A reply here reaches the ${roomOwner ?? "room's"} CTO, not this one.`;
    return `[${name}] CTO question, escalation ${payload["escalationId"]}. ${answer}${elsewhere}`;
  }

  /** The Buzz room the project's current CTO is routed to, or null. */
  #ctoRoomOf(projectId: string): string | null {
    return this.db.get<{ buzz_address: string | null }>(
      `SELECT s.buzz_address FROM assignments a JOIN sessions s ON s.session_id = a.session_id
        WHERE a.role_key = ? AND a.status = 'ACTIVE' ORDER BY a.binding_generation DESC LIMIT 1`, [`PRIMARY_CTO:${projectId}`],
    )?.buzz_address || null;
  }

  /**
   * Where a message goes on Buzz: its target session's own room and key, and for a CEO notification the CEO's route,
   * which may be a key inherited by a re-adoption of the same CEO (`ceoNotificationBuzzDestination`).
   */
  #destination(message: OutboxMessage): { channel: string | null; recipient: string | null } {
    if (message.kind === MessageKind.CEO_NOTIFICATION) {
      const ceo = ceoNotificationBuzzDestination(this.db, message.targetSessionId);
      if (ceo) return { channel: ceo.room, recipient: ceo.recipient };
    }
    const session = this.sessions.get(message.targetSessionId);
    return { channel: session?.buzzAddress ?? null, recipient: session?.buzzActorId ?? null };
  }

  /**
   * A CEO notice whose send timed out may be at the relay already. Read the recorded room back (at most once a minute per
   * row) around the send: ACP's own post of exactly this message (signed with the key the send was signed with, or the
   * present one, in the recorded room, a p-tag of the recorded recipient, an envelope carrying this messageId and
   * payloadDigest) settles it as delivered. Only a read that proves it absent sends it again: made with the key that sent
   * it, every entry a post, the whole window answered (fewer posts than asked for), and the window closed. Any other read
   * proves nothing and leaves it held for a later pass.
   */
  async #settleUnconfirmedCeoNotices(): Promise<void> {
    if (!this.transport.readBack) return;
    const now = Date.parse(this.clock.nowIso());
    for (const held of this.outbox.unconfirmedCeoNotices()) {
      const last = this.#lastReadBack.get(held.messageId);
      if (last !== undefined && now - last < READBACK_INTERVAL_MS) continue;
      this.#lastReadBack.set(held.messageId, now);
      let signer: string | null = null;
      let posts: unknown;
      const sentAt = Math.floor(Date.parse(held.sentAt) / 1000);
      try {
        signer = this.transport.signer?.() ?? null;
        if (!signer) continue;
        posts = await this.transport.readBack(held.room, READBACK_LIMIT,
          { since: sentAt - READBACK_SLACK_SECONDS, before: sentAt + READBACK_SLACK_SECONDS });
      } catch { return; } // The relay is not answering: the other rows wait for a later pass.
      if (!Array.isArray(posts)) continue;
      const destination = { room: held.room, recipient: held.recipient };
      const signers = [signer, ...(held.signer === null ? [] : [held.signer])];
      const match = posts.find((post) => signers.some((key) => isOwnPost(post, key, held)));
      if (match) {
        if (this.outbox.settleFromRelayReadBack(held.messageId, destination, match.id).allowed) this.#lastReadBack.delete(held.messageId);
        continue;
      }
      if (held.signer === signer && posts.every(isPost) && posts.length < READBACK_LIMIT && now >= (sentAt + READBACK_SLACK_SECONDS) * 1000) {
        if (this.outbox.resendAbsentCeoNotice(held.messageId, destination).allowed) this.#lastReadBack.delete(held.messageId);
      }
    }
  }

  /**
   * Deliver everything currently deliverable. `claimDeliverable` already filters to the generation that is active, so a
   * message addressed to a revoked binding is never transmitted (§27.5). Each message is judged by the relay's answer to
   * its own send; a refusal pauses that message alone, and one that throws holds back none of the others.
   */
  async deliverPending(limit = 25): Promise<{ delivered: string[]; failed: string[] }> {
    const delivered: string[] = [];
    const failed: string[] = [];
    for (const message of this.outbox.claimDeliverable(limit)) {
      try {
        const outcome = await this.#deliverOne(message);
        if (outcome === "DELIVERED") delivered.push(message.messageId);
        else if (outcome === "FAILED") failed.push(message.messageId);
      } catch (error) {
        try {
          this.outbox.markAttemptFailed(message.messageId, message.claimToken, { failureClass: "transient", retryable: true,
            error: `delivery failed before the relay answered: ${error instanceof Error ? error.message : String(error)}` });
        } catch { /* the claim lease returns it to the queue */ }
        failed.push(message.messageId);
      }
    }

    // After the sends, so a relay that is slow to read delays none of them.
    await this.#settleUnconfirmedCeoNotices();

    if (delivered.length > 0 || failed.length > 0) {
      this.audit.record({
        kind: "BUZZ_DELIVERY",
        evidence: { delivered: delivered.length, failed: failed.length, at: this.clock.nowIso() },
      });
    }
    return { delivered, failed };
  }

  async #deliverOne(message: OutboxMessage & { claimToken: string }): Promise<"DELIVERED" | "FAILED" | "HELD"> {
    const { channel, recipient } = this.#destination(message);
    // #760 — a target with no room, or no bound channel identity to address in it, is refused rather than sent an
    // unaddressed message. Nothing was sent: the route is absent, and its return re-arms the row.
    if (!channel || !recipient) {
      this.outbox.markAttemptFailed(message.messageId, message.claimToken, {
        failureClass: "contract", retryable: false, routeAbsent: true,
        error: !channel ? "target session has no buzz address" : "target session has no bound buzz channel identity to address",
      });
      return "FAILED";
    }
    // FCR-08: a row that may already be at this destination (accepted there, or a send of unknown outcome) is not sent there
    // again; FCR-14: a send there still in flight is waited for, never doubled.
    const destination = { room: channel, recipient };
    const already = this.outbox.sentTo(message.messageId, destination);
    if (already === "IN_FLIGHT") {
      this.outbox.awaitSendInFlight(message.messageId, message.claimToken);
      return "HELD";
    }
    if (already !== null) {
      this.outbox.markAlreadySent(message.messageId, message.claimToken, already, destination);
      return "HELD";
    }
    // A reminder of a CTO's questions is asked again right before its send: an answered question is not sent.
    if (!reaskCtoQuestionsBeforeSend({ db: this.db, outbox: this.outbox, audit: this.audit, clock: this.clock }, message)) return "HELD";
    const content = renderEnvelope(message, this.#noticeLine(message, channel));
    const ceoNotice = message.kind === MessageKind.CEO_NOTIFICATION;
    this.outbox.recordSendInFlight(message.messageId, destination, ceoNotice ? (this.transport.signer?.() ?? null) : null);
    // A holder or room change since the claim must not authorize a post to the old binding.
    const now = this.#destination(message);
    const current = now.channel === channel && now.recipient === recipient && !!this.db.get(`SELECT 1 FROM outbox o
      WHERE o.message_id = ? AND o.status = 'IN_FLIGHT' AND o.claim_token = ?
        AND o.target_session_id = ? AND o.binding_generation = ? AND ${liveDeliveryTarget("o")}`,
    [message.messageId, message.claimToken, message.targetSessionId, message.bindingGeneration]);
    if (!current) {
      this.outbox.markAttemptFailed(message.messageId, message.claimToken,
        { failureClass: "contract", retryable: false, error: "target changed before Buzz post", destination, routeAbsent: true });
      return "HELD";
    }
    // From here a withdrawal of this row aborts the send (`Outbox.onWithdrawn`). Only a revision request is ever
    // withdrawn (its run ended), so only its send carries the signal.
    const withdrawal = message.kind === MessageKind.REVISION_REQUEST ? new AbortController() : null;
    const sends = this.#inFlightSends.get(message.messageId) ?? new Set<AbortController>();
    if (withdrawal) this.#inFlightSends.set(message.messageId, sends.add(withdrawal));
    try {
      await (withdrawal
        ? this.transport.send(channel, content, [recipient], { signal: withdrawal.signal })
        : this.transport.send(channel, content, [recipient]));
      // Where it landed is recorded first, whatever happens to the claim next.
      this.outbox.recordAcceptedSend(message.messageId, destination);
      // A compare-and-set on the claim: a row reclaimed or retargeted meanwhile stays eligible rather than marked sent.
      return this.outbox.markSent(message.messageId, message.claimToken).allowed ? "DELIVERED" : "FAILED";
    } catch (err) {
      // The relay stored a CEO notice and did not resolve its recipient: the CEO reads the room, so it counts as sent, and
      // what is wrong with the recipient is said once, with it. Any other kind goes to a CTO who is told only by the mention:
      // it keeps its failure below, stays pending, and the watchdog reports it.
      if (message.kind === MessageKind.CEO_NOTIFICATION && isAcpError(err) && err.reasonCode === ReasonCode.BUZZ_MENTION_NOT_RESOLVED &&
        typeof err.evidence["eventId"] === "string") {
        const stored = err.evidence["eventId"];
        return this.db.tx(() => {
          this.outbox.recordAcceptedSend(message.messageId, destination);
          const sent = this.outbox.markSent(message.messageId, message.claimToken).allowed;
          this.audit.record({ kind: "BUZZ_MENTION_NOT_RESOLVED", reasonCode: ReasonCode.BUZZ_MENTION_NOT_RESOLVED,
            roleKey: message.roleKey, sessionId: message.targetSessionId, runId: message.runId,
            evidence: { messageId: message.messageId, ...destination, eventId: stored, unresolved: err.evidence["unresolved"] ?? [] } });
          return sent ? "DELIVERED" as const : "FAILED" as const;
        });
      }
      const said = err instanceof Error ? err.message : String(err);
      this.outbox.markAttemptFailed(message.messageId, message.claimToken, {
        ...classifyTransportFailure(err), destination,
        ...(ceoNotice ? { ceoRefusal: {
          scope: isBuzzRecipientRefusal(said) ? "DESTINATION" as const : "SENDER" as const,
          targetSessionId: message.targetSessionId, bindingGeneration: message.bindingGeneration, attemptNumber: message.attempts + 1,
        } } : {}),
      });
      if (ceoNotice && isBuzzSignerRefusal(said)) await this.#ensureCeoSigner();
      return "FAILED";
    } finally {
      if (withdrawal) {
        sends.delete(withdrawal);
        if (sends.size === 0 && this.#inFlightSends.get(message.messageId) === sends) this.#inFlightSends.delete(message.messageId);
      }
    }
  }
}

const READBACK_INTERVAL_MS = 60_000;
const SIGNER_ENSURE_INTERVAL_MS = 60_000;
const READBACK_SLACK_SECONDS = 120;
const READBACK_LIMIT = 50;

/** A whole post as `messages get` reports one: a read holding anything else is not a whole read. */
const isPost = (post: unknown): post is BuzzCliMessage => {
  if (typeof post !== "object" || post === null) return false;
  const p = post as Partial<BuzzCliMessage>;
  return typeof p.id === "string" && p.id.length > 0 && typeof p.pubkey === "string" && typeof p.content === "string" &&
    typeof p.created_at === "number" && Array.isArray(p.tags) && p.tags.every((tag) => Array.isArray(tag));
};

/** ACP's own post of exactly this message in exactly this room, addressed to exactly this recipient. */
const isOwnPost = (post: unknown, signer: string,
  held: { room: string; recipient: string; messageId: string; payloadDigest: string }): post is BuzzCliMessage => {
  if (!isPost(post) || post.pubkey !== signer) return false;
  const tags = post.tags;
  // A room's posts carry its channel as an `h` tag (`tests/fixtures/buzz-cli/messages-get.json`).
  if (!tags.some((t) => t[0] === "h" && t[1] === held.room) || tags.some((t) => t[0] === "h" && t[1] !== held.room)) return false;
  if (!tags.some((t) => t[0] === "p" && t[1] === held.recipient)) return false;
  const envelope = /<acp-envelope [^>]*>/.exec(post.content)?.[0];
  return !!envelope && envelope.includes(` messageId="${held.messageId}"`) &&
    envelope.includes(` payloadDigest="${held.payloadDigest}"`);
};

const classifyTransportFailure = (error: unknown): {
  failureClass: "transient" | "contract" | "security" | "unknown_observed";
  retryable: boolean;
  error: string;
} => {
  const message = error instanceof Error ? error.message : String(error);
  // #760 — matched by type, above the regexes. These two carry a reason code, and keying them
  // on their wording would make a reworded message silently reclassify itself; every pattern
  // below is a guess about a string some other program produced, which is why they are guesses
  // and these are not. Both are `contract`: an unaddressed message and a recipient the relay
  // does not consider a member are facts about this message, not about the network, and
  // sending it again unchanged reproduces them exactly.
  if (
    isAcpError(error) &&
    (error.reasonCode === ReasonCode.BUZZ_SEND_UNADDRESSED ||
      error.reasonCode === ReasonCode.BUZZ_MENTION_NOT_RESOLVED)
  ) {
    return { failureClass: "contract", retryable: false, error: message };
  }
  // #451 — a timeout is the one transport failure where the outcome is genuinely unknown. The
  // frame may already be at the far end: `send` returning late says nothing about whether it
  // arrived. Retrying then delivers the same envelope twice, which is the destination
  // exactly-once gap this issue names.
  //
  // The other patterns here are different in kind. A refused connection, an unresolved host or
  // an unavailable service failed *before* anything left, so retrying is safe. Grouping the
  // timeout with them collapsed "I do not know" into "it did not happen" — the same fold as
  // A1 (#448), where an unknown is reported as a definite answer.
  //
  // `unknown_observed` already existed for exactly this and the timeout was not in it.
  if (/timed out|timeout|etimedout/i.test(message)) {
    return { failureClass: "unknown_observed", retryable: false, error: message };
  }
  if (/econn|enotfound|network|temporar|unavailable/i.test(message)) {
    return { failureClass: "transient", retryable: true, error: message };
  }
  if (/auth|permission|forbidden|credential/i.test(message)) {
    return { failureClass: "security", retryable: false, error: message };
  }
  if (/channel|target|invalid|not found/i.test(message)) {
    return { failureClass: "contract", retryable: false, error: message };
  }
  return { failureClass: "unknown_observed", retryable: false, error: message };
};
