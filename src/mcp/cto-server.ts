import { frontierReviewPolicy } from "./frontier-simplify.ts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Doctor, DoctorScope } from "../doctor/doctor.ts";
import { authenticateMcpPeer, guarded, ok, type AuthenticatedMcpPeer, type McpPeerAuthenticator, respond, type ToolResult } from "./shared.ts";

/**
 * Composition inputs are accepted only while the daemon constructs a sealed port. Server factories never accept this
 * shape, so a handler cannot be handed a raw database executor or the control plane as a convenience shortcut (#352).
 */
export interface CtoMcpSource {
  readonly doctor: Doctor;
}

/** Only ports constructed below may be attached to an MCP server. */
const CTO_MCP_PORTS = new WeakSet<object>();

/** The CTO's one MCP operation: a read-only doctor pass. Its work goes through `agentctl work`, not through tools. */
export const createCtoMcpPort = (source: CtoMcpSource) => {
  const port = Object.freeze({
    doctorRun: (scope?: DoctorScope, target?: string) => source.doctor.run(scope, target),
  });
  CTO_MCP_PORTS.add(port);
  return port;
};

export type CtoMcpPort = ReturnType<typeof createCtoMcpPort>;

const assertCtoMcpPort = (port: CtoMcpPort): void => {
  if (!CTO_MCP_PORTS.has(port)) {
    throw new Error("createCtoServer requires a sealed CtoMcpPort from createCtoMcpPort");
  }
};

/**
 * This scope deliberately receives only the port. Every registered handler closes over this parameter, so even a
 * future tool cannot reach a construction-time source by accident (#352).
 */
const createCtoServerFromPort = (port: CtoMcpPort, authenticate: McpPeerAuthenticator): McpServer => {
  const server = new McpServer({ name: "agent-control-plane-cto", version: "1.3.0" }, { instructions: frontierReviewPolicy() });
  const read = (execute: (peer: AuthenticatedMcpPeer) => Promise<ToolResult> | ToolResult) =>
    guarded(() => {
      const peer = authenticateMcpPeer(authenticate);
      return peer.allowed ? execute(peer.value) : respond(peer);
    });

  server.registerTool(
    "doctor_run",
    { description: "Read-only doctor pass.", inputSchema: { scope: z.enum(["system", "project", "cto", "session"]).default("project"), target: z.string().optional() } },
    async (args) => read(async () => ok(await port.doctorRun(args.scope, args.target))),
  );
  return server;
};

/** PRD §28.2 — CTO tools operate only as an authenticated, fenced session peer. */
export const createCtoServer = (port: CtoMcpPort, authenticate: McpPeerAuthenticator): McpServer => {
  assertCtoMcpPort(port);
  return createCtoServerFromPort(port, authenticate);
};
