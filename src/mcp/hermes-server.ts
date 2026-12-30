import { frontierReviewPolicy } from "./frontier-simplify.ts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { AuditLog } from "../db/audit.ts";
import type { Clock } from "../core/clock.ts";
import { type Decision, allow, deny } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import type { Db } from "../db/database.ts";
import type { Doctor, DoctorScope } from "../doctor/doctor.ts";
import { Role, roleKeyFor } from "../domain/types.ts";
import type { RepairService } from "../doctor/repair.ts";
import { CanonicalSessionRegistry, transferCanonicalEntitlementAudited, type CanonicalEntitlementTransferRequest } from "../registry/canonical-session-registry.ts";
import type { ProjectRegistry } from "../registry/project-registry.ts";
import type { RepositoryRegistry } from "../registry/repository-registry.ts";
import type { BindingRegistry } from "../session/binding-registry.ts";
import { type CeoWorkSource, createCeoWorkPort, registerCeoWorkTools } from "./ceo-work-tools.ts";
import {
  admitHermesProvenance,
  type HermesAdmittedTurn,
  type HermesProvenanceAnchor,
  HERMES_READ_ONLY_TOOLS,
  type HermesToolCall,
} from "./hermes-provenance.ts";
import {
  type AuthenticatedMcpPeer,
  authenticateMcpPeer,
  createMcpMutationPort,
  guarded,
  ok,
  type McpMutationRequest,
  type McpMutationSource,
  type McpPeerAuthenticator,
  respond,
  type ToolResult,
} from "./shared.ts";

const mutation = { idempotencyKey: z.string().min(1) };
/**
 * What the adopted CEO relay may send again after a daemon restart cut a call's answer off (`resendable` in
 * src/cli/attach-relay.ts). `READ_ONLY` marks a tool that writes nothing at all: not `doctor_run`, which records a
 * DOCTOR_REPORT and refreshes measurements. `KEYED` marks a tool whose handler runs under `write`, so under
 * `idempotentMcpMutation`, which reserves the call's key before it runs and answers a repeat from that record. A tool
 * that only takes an `idempotencyKey` argument is neither: the SDK strips an argument the schema does not name.
 */
const READ_ONLY = { readOnlyHint: true } as const;
const KEYED = { idempotentHint: true } as const;

/**
 * Inputs from the composition root are reduced to function-only capabilities before a server
 * is built. Server factories never accept this shape, so a handler cannot receive a fixture or
 * production composition root through a compatibility shortcut (#352).
 */
export interface HermesMcpSource extends McpMutationSource {
  readonly db: Db;
  readonly audit: AuditLog;
  readonly clock: Clock;
  readonly doctor: Doctor;
  readonly projects: ProjectRegistry;
  readonly repair: RepairService;
  readonly repositories: RepositoryRegistry;
  readonly bindings: BindingRegistry;
  /** The state directory and `gh` the CEO's own work tools use (`ceo-work-tools.ts`). */
  readonly config: CeoWorkSource["config"];
}

/** Only ports constructed below may be attached to an MCP server. */
const HERMES_MCP_PORTS = new WeakSet<object>();

/**
 * Builds function-only Hermes operations. The returned object deliberately exposes neither a
 * database facade nor a service instance, so an MCP tool handler cannot recover raw SQL from
 * the daemon's composition root (#352).
 */
export const createHermesMcpPort = (source: HermesMcpSource) => {
  const port = Object.freeze({
    mutation: createMcpMutationPort(source),
    // Authentication owns admission; capture the role that authorized a session-bearing peer.
    peerAuthority: (peer: AuthenticatedMcpPeer): Decision<Record<string, unknown>> => {
      if (!peer.sessionId) return allow(ReasonCode.OK, {});
      const binding = source.bindings.active(roleKeyFor(Role.CEO));
      if (!binding || binding.sessionId !== peer.sessionId || binding.sessionIncarnation !== peer.sessionIncarnation) {
        return deny(ReasonCode.BINDING_GENERATION_STALE, "Hermes peer is no longer the current CEO");
      }
      return allow(ReasonCode.OK, { roleKey: binding.roleKey, bindingGeneration: binding.bindingGeneration });
    },
    projectView: (projectId: string) => {
      const project = source.projects.get(projectId);
      return project
        ? {
            project,
            repositories: source.repositories.byProject(projectId),
            primaryCto: source.bindings.activePrimaryCto(projectId),
          }
        : null;
    },
    // v57 — a PENDING transfer of the project's canonical entitlement, in one transaction with its audit row;
    // the old conversation keeps everything until the new one's self-claim takes the role.
    transferCanonicalEntitlement: (input: CanonicalEntitlementTransferRequest, requestedBy: string) =>
      transferCanonicalEntitlementAudited(source, input, requestedBy),
    cancelCanonicalEntitlementTransfer: (projectId: string, transferId: string, requestedBy: string) =>
      source.db.txDecision(() => {
        const cancelled = new CanonicalSessionRegistry(source.db).cancel(projectId, transferId, source.clock.nowIso());
        if (!cancelled.allowed) return cancelled;
        const recorded = source.audit.record({
          kind: "CANONICAL_ENTITLEMENT_TRANSFER_CANCELLED",
          reasonCode: ReasonCode.OK,
          projectId,
          roleKey: roleKeyFor(Role.PRIMARY_CTO, { projectId }),
          actor: requestedBy,
          evidence: { transferId, fromSessionUuid: cancelled.value.fromSessionUuid, toSessionUuid: cancelled.value.toSessionUuid },
        });
        return recorded.allowed ? cancelled : recorded as Decision<never>;
      }),
    // A suspended project gets no new steps (`StepDelivery`); its CTO and binding are left as they are.
    suspendProject: (projectId: string, reason: string, actor: string): Decision<void> =>
      source.db.txDecision(() => {
        const suspended = source.projects.setSuspended(projectId, true, true);
        if (!suspended.allowed) return suspended;
        const recorded = source.audit.record({ kind: "PROJECT_SUSPENDED", projectId, actor, evidence: { reason, ownerApproved: true } });
        return recorded.allowed ? suspended : recorded as Decision<never>;
      }),
    resumeProject: (projectId: string) => source.projects.setSuspended(projectId, false, true),
    doctorRun: (scope?: DoctorScope, target?: string) => source.doctor.run(scope, target),
    executeRepair: (input: Parameters<RepairService["execute"]>[0]) => source.repair.execute(input),
    ceoWork: createCeoWorkPort(source),
  });
  HERMES_MCP_PORTS.add(port);
  return port;
};

export type HermesMcpPort = ReturnType<typeof createHermesMcpPort>;

const assertHermesMcpPort = (port: HermesMcpPort): void => {
  if (!HERMES_MCP_PORTS.has(port)) {
    throw new Error("createHermesServer requires a sealed HermesMcpPort from createHermesMcpPort");
  }
};

/** How one Hermes MCP connection is served; chosen by the transport, never by the peer. */
export interface HermesServerOptions {
  /**
   * The adopted CEO's tool channel (#1037): the bound Hermes session and lineage its admission
   * read. Every tool outside `HERMES_READ_ONLY_TOOLS` — including any the caller registers on the
   * returned server afterwards — is admitted only when the call's `params._meta` provenance names
   * a top-level, non-scheduled turn in that session and lineage: the owner's, or a peer's carrying a
   * well-formed peer grant. A refusal happens before the idempotency
   * reservation, so it writes nothing. The admitted turn reaches the tools' audit evidence.
   */
  provenance?: HermesProvenanceAnchor;
}

type ToolCallbackArgs = readonly unknown[];

/**
 * Wraps every tool registered on `server` from this point on, so the channel's admission is a
 * property of the server object rather than of each handler remembering to ask. That covers any
 * tool added later, which is guarded until it is named in `HERMES_READ_ONLY_TOOLS`.
 *
 * The SDK calls a tool with `(args, extra)` when it has an input schema and `(extra)` when it has
 * none, so the request context is always the last argument. `extra._meta` is the request's
 * `params._meta`; `args` is never consulted.
 */
const requireToolProvenance = (
  server: McpServer,
  admit: (call: HermesToolCall, extra: unknown) => ReturnType<typeof admitHermesProvenance>,
): void => {
  const register = server.registerTool.bind(server) as (
    name: string,
    config: unknown,
    callback: (...callArgs: ToolCallbackArgs) => unknown,
  ) => ReturnType<McpServer["registerTool"]>;
  const guardedRegister = (
    name: string,
    config: unknown,
    callback: (...callArgs: ToolCallbackArgs) => unknown,
  ): ReturnType<McpServer["registerTool"]> =>
    register(
      name,
      config,
      HERMES_READ_ONLY_TOOLS.has(name)
        ? callback
        : (...callArgs: ToolCallbackArgs) => {
            const extra = callArgs[callArgs.length - 1];
            // The parsed arguments are the very object the callback receives, so a peer's
            // `ceo_decision_submit` is admitted on the decision it then executes.
            const admitted = admit({ tool: name, arguments: callArgs.length > 1 ? callArgs[0] : undefined }, extra);
            if (!admitted.allowed) return respond(admitted);
            rememberAdmittedTurn(extra, admitted.value);
            return callback(...callArgs);
          },
    );
  server.registerTool = guardedRegister as McpServer["registerTool"];
};

const requestMeta = (extra: unknown): unknown =>
  typeof extra === "object" && extra !== null ? (extra as { _meta?: unknown })._meta : undefined;

/**
 * The turn each admitted call was made by, keyed by that call's own request context, so a handler
 * can put it in its mutation's audit evidence without reading `_meta` a second time. A call on a
 * server with no provenance anchor has no entry, and its audit evidence is as it was.
 */
const admittedTurns = new WeakMap<object, HermesAdmittedTurn>();

const rememberAdmittedTurn = (extra: unknown, turn: HermesAdmittedTurn): void => {
  if (typeof extra === "object" && extra !== null) admittedTurns.set(extra, turn);
};

const admittedTurnOf = (extra: unknown): HermesAdmittedTurn | undefined =>
  typeof extra === "object" && extra !== null ? admittedTurns.get(extra) : undefined;

/**
 * This scope deliberately receives only the port. Every registered handler closes over this
 * parameter, so a future Hermes tool cannot recover its construction-time source (#352).
 */
const createHermesServerFromPort = (
  port: HermesMcpPort,
  authenticate: McpPeerAuthenticator,
  options: HermesServerOptions,
): McpServer => {
  const server = new McpServer({ name: "agent-control-plane-hermes", version: "1.3.0" }, { instructions: frontierReviewPolicy() });
  // The adopted-CEO relay forwards this SDK notification unchanged to Hermes's stdio client.
  // connect() precedes initialization; only the client's initialized notification opens this door.
  let toolListAnnounced = false;
  server.server.oninitialized = () => {
    if (toolListAnnounced) return;
    toolListAnnounced = true;
    void server.server.sendToolListChanged().catch(() => {
      process.stderr.write("hermes tool list change notification not sent\n");
    });
  };
  const anchor = options.provenance;
  if (anchor !== undefined) {
    requireToolProvenance(server, (call, extra) => {
      // The connection's authority first, so a channel whose binding moved is refused as stale
      // rather than as a provenance mismatch; then the one call-level question.
      const peer = authenticateMcpPeer(authenticate);
      if (!peer.allowed) return peer as ReturnType<typeof admitHermesProvenance>;
      return admitHermesProvenance(requestMeta(extra), anchor, call);
    });
  }
  const read = (execute: () => Promise<ToolResult> | ToolResult) =>
    guarded(() => {
      const peer = authenticateMcpPeer(authenticate);
      return peer.allowed ? execute() : respond(peer);
    });
  const write = (
    toolName: string,
    args: Record<string, unknown> & { idempotencyKey: string },
    extra: unknown,
    execute: (fingerprint: string) => Promise<ToolResult> | ToolResult,
    durableReplay?: McpMutationRequest["durableReplay"],
    durableReplaySupersedesStored = false,
  ) => guarded(async () => {
    const peer = authenticateMcpPeer(authenticate);
    if (!peer.allowed) return respond(peer);
    return port.mutation.execute(peer.value, args.idempotencyKey, execute, {
      toolName, arguments: args,
      ...(durableReplay === undefined ? {} : { durableReplay }),
      ...(durableReplaySupersedesStored ? { durableReplaySupersedesStored } : {}),
      authority: () => {
        const current = authenticateMcpPeer(authenticate);
        return current.allowed ? port.peerAuthority(peer.value) : current;
      },
      provenance: anchor === undefined ? null : { ...anchor, ...admittedTurnOf(extra) },
    });
  });
  const writeAsOwner = (
    toolName: string,
    args: Record<string, unknown> & { idempotencyKey: string },
    extra: unknown,
    refusal: string,
    execute: (actor: string) => Promise<ToolResult> | ToolResult,
  ) => guarded(() => {
    const peer = authenticateMcpPeer(authenticate);
    if (!peer.allowed) return respond(peer);
    // Check before reserving a key or replaying its result: peers share the owner's channel actor.
    if (admittedTurnOf(extra)?.principal !== "owner") {
      return respond(deny(ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE, refusal));
    }
    return write(toolName, args, extra, () => execute(peer.value.actor));
  });

  server.registerTool(
    "project_get",
    { description: "Project identity, its repositories and its bound CTO.", inputSchema: { projectId: z.string() }, annotations: READ_ONLY },
    async (args) => read(() => {
      const view = port.projectView(args.projectId);
      return view ? ok(view) : respond(deny(ReasonCode.NOT_FOUND, "unknown project", { projectId: args.projectId }));
    }),
  );

  server.registerTool(
    "cto_entitlement_transfer",
    {
      description: "Record a PENDING move of a project's canonical PRIMARY_CTO entitlement from its current conversation to another running " +
        "conversation. Current CEO only. projectId, fromSessionUuid (the current canonical conversation) and expectedBindingGeneration (the role's " +
        "highest generation) must match exactly; toSessionUuid must never have been entitled. Refused for a retired project, while any execution or " +
        "pipeline attempt of the project's runs is RUNNING, and while another transfer of the project is pending. Until toSessionUuid self-claims, " +
        "the old conversation keeps its entitlement, binding and Buzz path; that claim revokes the old entitlement and binding, stops its session " +
        "and moves its unfinished runs to the new binding. cto_entitlement_transfer_cancel withdraws a pending transfer. Same key replays the recorded result.",
      inputSchema: {
        ...mutation, projectId: z.string().min(1), fromSessionUuid: z.string().min(1), toSessionUuid: z.string().min(1),
        expectedBindingGeneration: z.number().int().nonnegative(),
      },
      annotations: KEYED,
    },
    async (args, extra) => write("cto_entitlement_transfer", args, extra, () => {
      const peer = authenticateMcpPeer(authenticate);
      if (!peer.allowed) return respond(peer);
      return respond(port.transferCanonicalEntitlement({
        projectId: args.projectId, fromSessionUuid: args.fromSessionUuid, toSessionUuid: args.toSessionUuid,
        expectedBindingGeneration: args.expectedBindingGeneration,
      }, peer.value.actor));
    }),
  );

  server.registerTool(
    "cto_entitlement_transfer_cancel",
    {
      description: "Cancel a PENDING (unclaimed) canonical entitlement transfer of a project, by its transferId. Current CEO only. Nothing else " +
        "changes: the project's current canonical conversation never stopped holding it. A claimed or cancelled transfer is refused.",
      inputSchema: { ...mutation, projectId: z.string().min(1), transferId: z.string().min(1) },
      annotations: KEYED,
    },
    async (args, extra) => write("cto_entitlement_transfer_cancel", args, extra, () => {
      const peer = authenticateMcpPeer(authenticate);
      if (!peer.allowed) return respond(peer);
      return respond(port.cancelCanonicalEntitlementTransfer(args.projectId, args.transferId, peer.value.actor));
    }),
  );

  server.registerTool(
    "cto_suspend",
    { description: "Suspend a project on an authenticated owner turn.", inputSchema: { ...mutation, projectId: z.string(), reason: z.string() }, annotations: KEYED },
    async (args, extra) => writeAsOwner("cto_suspend", args, extra,
      "project suspension requires an authenticated owner turn",
      (actor) => respond(port.suspendProject(args.projectId, args.reason, actor))),
  );
  server.registerTool(
    "cto_resume",
    { description: "Resume a suspended project.", inputSchema: { ...mutation, projectId: z.string() }, annotations: KEYED },
    async (args, extra) => write("cto_resume", args, extra, () => respond(port.resumeProject(args.projectId))),
  );
  server.registerTool(
    "doctor_run",
    { description: "Run a read-only doctor pass.", inputSchema: { scope: z.enum(["system", "project", "cto", "session"]).default("system"), target: z.string().optional() } },
    async (args) => read(async () => ok(await port.doctorRun(args.scope, args.target))),
  );

  server.registerTool(
    "repair_execute",
    {
      description: "Run an allowlisted repair. Owner-authorised repairs require owner ingress.",
      inputSchema: { ...mutation, operationId: z.string(), parameters: z.record(z.string()).default({}), authorizedBy: z.enum(["HERMES", "OWNER"]), dryRun: z.boolean().default(true) },
      annotations: KEYED,
    },
    async (args, extra) => write("repair_execute", args, extra, async () => {
      if (args.authorizedBy === "OWNER") {
        return respond(deny(ReasonCode.OWNER_AUTHORITY_NOT_DELEGABLE, "Hermes MCP cannot assert owner repair authority", { operationId: args.operationId }));
      }
      return respond(await port.executeRepair({
        operationId: args.operationId, parameters: args.parameters, authorizedBy: "HERMES",
        dryRun: args.dryRun, runId: null,
      }));
    }),
  );

  // agentctl, room_send, github_read and file_read: the CEO's own work in a turn a CTO's or the daemon's message started.
  registerCeoWorkTools(server, port.ceoWork, { read, turnOf: admittedTurnOf });

  return server;
};

/**
 * PRD §28.1 — exactly the Hermes operations, and nothing else. The factory is called
 * only after the local transport has authenticated the peer; identity is not a tool
 * argument, because an MCP caller may assert any string it likes.
 */
export const createHermesServer = (
  port: HermesMcpPort,
  authenticate: McpPeerAuthenticator,
  options: HermesServerOptions = {},
): McpServer => {
  assertHermesMcpPort(port);
  return createHermesServerFromPort(port, authenticate, options);
};
