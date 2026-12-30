import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { allow, deny } from "../../src/core/errors.ts";
import { digestOf } from "../../src/core/digest.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { createHermesMcpPort, createHermesServer } from "../../src/mcp/hermes-server.ts";
import { HERMES_PROVENANCE_META_KEY } from "../../src/mcp/hermes-provenance.ts";
import { idempotentMcpMutation, ok, type McpMutationRequest } from "../../src/mcp/shared.ts";
import { isMcpReservationInFlight } from "../../src/ingress/ingress-guard.ts";
import { cleanupTempDirs, seedRun } from "../helpers/fixtures.ts";
import { bindCeo, makeHarness, type Harness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);
afterEach(() => vi.restoreAllMocks());
type Args = Record<string, unknown>;

async function hermes(h: Harness, sessionId: string, name: string, args: Args, provenance: Args = {}) {
  const lineage = digestOf("review lineage");
  const server = createHermesServer(createHermesMcpPort(h.cp), () => allow(ReasonCode.OK, {
    actor: sessionId, sessionId, sessionIncarnation: h.cp.sessions.require(sessionId).incarnation,
  }), { provenance: { liveHermesSessionId: "review-head", lineageRootDigest: lineage } });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "idem-sibling-review", version: "1" });
  await client.connect(ct);
  try {
    const result = await client.callTool({ name, arguments: args, _meta: {
      [HERMES_PROVENANCE_META_KEY]: { principal: "owner", session_id: "review-head", lineage_root_digest: lineage, cron: false, delegation_depth: 0, ...provenance },
    } });
    return result.structuredContent as Args;
  } finally { await client.close(); await server.close(); }
}

type Fixture = ReturnType<typeof fixture>;
function fixture() {
  const h = makeHarness();
  const run = seedRun({ db: h.cp.db, clock: h.clock, repoPath: h.repoPath, claim: false });
  const ceo = bindCeo(h);
  const peer = { sessionId: run.sessionId, incarnation: "inc-1" };
  return { h, run, ceo, peer };
}
function value<T>(d: { allowed: boolean; value?: T; message?: string }): T {
  if (!d.allowed) throw new Error(d.message);
  return d.value!;
}

interface Case {
  name: string; server: "cto" | "hermes";
  setup(f: Fixture): { first: Args; changed: Args; spy: ReturnType<typeof vi.spyOn>; check?: () => void } | Promise<{ first: Args; changed: Args; spy: ReturnType<typeof vi.spyOn>; check?: () => void }>;
}

const cases: Case[] = [
  { name: "cto_suspend", server: "hermes", setup(f) {
    f.h.cp.projects.register({ projectId: "project-a", name: "a" });
    f.h.cp.projects.register({ projectId: "project-b", name: "b" });
    return { first: { projectId: "project-a", reason: "first" }, changed: { projectId: "project-b", reason: "second" }, spy: vi.spyOn(f.h.cp.cto, "suspendProject"),
      check: () => expect(f.h.cp.projects.get("project-b")?.suspended).toBe(false) };
  } },
  { name: "cto_resume", server: "hermes", setup(f) {
    f.h.cp.projects.setSuspended(f.run.projectId, true, true);
    return { first: { projectId: f.run.projectId }, changed: { projectId: "project-b" }, spy: vi.spyOn(f.h.cp.cto, "resumeProject") };
  } },
  { name: "repair_execute", server: "hermes", setup(f) {
    value(f.h.cp.claims.acquire({ runId: f.run.runId, ownerSessionId: f.run.sessionId, ownerBindingGeneration: 1,
      ownerRoleKey: f.run.roleKey, repositoryIdentity: f.run.identity, declaredPaths: ["first.ts"], ttlMs: 1 }));
    f.h.clock.advance(2);
    return { first: { operationId: "expire_stale_claims", authorizedBy: "HERMES", dryRun: true },
      changed: { operationId: "expire_stale_claims", authorizedBy: "HERMES", dryRun: false }, spy: vi.spyOn(f.h.cp.repair, "execute"),
      check: () => expect(f.h.cp.db.get<{ status: string }>("SELECT status FROM resource_claims")?.status).toBe("HELD") };
  } },
];

describe("completed MCP keys bind the parsed request", () => {
  it.each(cases)("$server/$name", async c => {
    const f = fixture();
    try {
      const s = await c.setup(f);
      const key = `review:${c.name}`;
      const call = (args: Args) => hermes(f.h, f.ceo, c.name, args);
      const first = await call({ ...s.first, idempotencyKey: key });
      expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
      const stored = f.h.cp.db.get("SELECT * FROM inbound_messages WHERE channel = 'mcp' AND nonce = ?", [key]);
      const calls = s.spy.mock.calls.length;
      expect(calls).toBeGreaterThan(0);
      const replay = await call({ ...s.changed, idempotencyKey: key });
      expect(replay).toMatchObject({ ok: false, reasonCode: ReasonCode.CONFLICT });
      expect(s.spy.mock.calls).toHaveLength(calls);
      expect(f.h.cp.db.get("SELECT * FROM inbound_messages WHERE channel = 'mcp' AND nonce = ?", [key])).toEqual(stored);
      s.check?.();
    } finally { f.h.cp.close(); }
  });
});

it("hermes returns the first success on a legitimate lost-response retry", async () => {
  const f = fixture();
  try {
    const c = cases.find(c => c.name === "cto_resume")!;
    const setup = await c.setup(f);
    const args = { ...setup.first, idempotencyKey: "lost-response" };
    const call = () => hermes(f.h, f.ceo, c.name, args);
    const first = await call();
    expect(first).toMatchObject({ ok: true });
    const count = setup.spy.mock.calls.length;
    const rows = f.h.cp.db.all("SELECT * FROM inbound_messages WHERE channel = 'mcp'");
    f.h.clock.advance(120_000);
    expect(await call()).toEqual(first);
    expect(setup.spy.mock.calls).toHaveLength(count);
    expect(f.h.cp.db.all("SELECT * FROM inbound_messages WHERE channel = 'mcp'")).toEqual(rows);
    expect(rows).toHaveLength(1);
  } finally { f.h.cp.close(); }
});

const request = (arguments_: Record<string, unknown> = {}): McpMutationRequest => ({
  toolName: "fingerprint-test", arguments: arguments_, authority: () => allow(ReasonCode.OK, {}),
});

it.each([
  ["line\r\nend", "line\nend"], ["line\rend", "line\nend"],
  [" padded ", "padded"], ["é", "e\u0301"],
  [{ a: { idempotencyKey: "nested-a" } }, { a: { idempotencyKey: "nested-b" } }],
  [["a", "b"], ["b", "a"]], [null, "null"], [1, "1"],
])("canonical requests preserve meaningful values: %j vs %j", async (first, changed) => {
  const h = makeHarness();
  const effect = vi.fn(() => ok("first"));
  try {
    await idempotentMcpMutation(h.cp, { actor: "peer" }, "canonical", effect, request({ value: first }));
    const before = h.cp.db.all("SELECT * FROM inbound_messages");
    expect((await idempotentMcpMutation(h.cp, { actor: "peer" }, "canonical", effect, request({ value: changed }))).structuredContent)
      .toMatchObject({ ok: false, reasonCode: ReasonCode.CONFLICT });
    expect(effect).toHaveBeenCalledTimes(1);
    expect(h.cp.db.all("SELECT * FROM inbound_messages")).toEqual(before);
  } finally { h.cp.close(); }
});

it("canonical requests ignore object order and only the top-level idempotencyKey", async () => {
  const h = makeHarness();
  const effect = vi.fn(() => ok("first"));
  try {
    const first = await idempotentMcpMutation(h.cp, { actor: "peer" }, "order", effect, request({ a: { c: 1, b: " x " }, z: 2, idempotencyKey: "ignored-a" }));
    expect(await idempotentMcpMutation(h.cp, { actor: "peer" }, "order", effect, request({ idempotencyKey: "ignored-b", z: 2, a: { b: " x ", c: 1 } }))).toEqual(first);
    expect(effect).toHaveBeenCalledTimes(1);
  } finally { h.cp.close(); }
});

it.each(["tool", "session", "incarnation", "role", "generation", "provenance"])("fingerprint separates %s", async changed => {
  const h = makeHarness();
  const effect = vi.fn(() => ok("first"));
  const peer = { actor: "peer", sessionId: "s", sessionIncarnation: "i" };
  const original: McpMutationRequest = { ...request(), authority: () => allow(ReasonCode.OK, { roleKey: "r", bindingGeneration: 1 }), provenance: { principal: "owner", lineage: "a" } };
  try {
    await idempotentMcpMutation(h.cp, peer, "principal", effect, original);
    const before = h.cp.db.all("SELECT * FROM inbound_messages");
    const retry = { ...original };
    const retryPeer = { ...peer };
    if (changed === "tool") retry.toolName = "sibling-tool";
    if (changed === "session") retryPeer.sessionId = "other";
    if (changed === "incarnation") retryPeer.sessionIncarnation = "other";
    if (changed === "role" || changed === "generation") retry.authority = () => allow(ReasonCode.OK, { roleKey: changed === "role" ? "other" : "r", bindingGeneration: changed === "generation" ? 2 : 1 });
    if (changed === "provenance") retry.provenance = { principal: "peer", lineage: "a" };
    expect((await idempotentMcpMutation(h.cp, retryPeer, "principal", effect, retry)).structuredContent).toMatchObject({ ok: false, reasonCode: ReasonCode.CONFLICT });
    expect(effect).toHaveBeenCalledTimes(1);
    expect(h.cp.db.all("SELECT * FROM inbound_messages")).toEqual(before);
  } finally { h.cp.close(); }
});

it.each([JSON.stringify(ok("legacy")), "", "{}", "invalid json", '{"kind":"mcp-mutation","version":2}'])("completed legacy row is unverifiable and preserved: %s", async resultJson => {
  const h = makeHarness();
  const effect = vi.fn(() => ok("must not run"));
  try {
    h.cp.db.run("INSERT INTO inbound_messages (channel, nonce, actor, received_at, result_json) VALUES ('mcp', 'legacy', 'peer', ?, ?)", [h.clock.nowIso(), resultJson]);
    const before = h.cp.db.all("SELECT * FROM inbound_messages");
    h.clock.advance(120_000);
    const result = await idempotentMcpMutation(h.cp, { actor: "peer" }, "legacy", effect, request());
    expect(result.structuredContent).toMatchObject({ ok: false, reasonCode: ReasonCode.MCP_REPLAY_UNVERIFIABLE, message: "MCP replay has no verifiable request fingerprint" });
    expect(effect).not.toHaveBeenCalled();
    expect(h.cp.db.all("SELECT * FROM inbound_messages")).toEqual(before);
  } finally { h.cp.close(); }
});

it.each([0, 60_000, 120_000])("legacy pending rows are unverifiable and unchanged at age %i", async age => {
  const h = makeHarness();
  const effect = vi.fn(() => ok("must not run"));
  try {
    h.cp.db.run("INSERT INTO inbound_messages (channel, nonce, actor, received_at) VALUES ('mcp', 'legacy-pending', 'peer', ?)", [h.clock.nowIso()]);
    const before = h.cp.db.all("SELECT * FROM inbound_messages");
    h.clock.advance(age);
    expect((await idempotentMcpMutation(h.cp, { actor: "peer" }, "legacy-pending", effect, request())).structuredContent).toMatchObject({ ok: false, reasonCode: ReasonCode.MCP_REPLAY_UNVERIFIABLE });
    expect(h.cp.db.all("SELECT * FROM inbound_messages")).toEqual(before);
    expect(effect).not.toHaveBeenCalled();
  } finally { h.cp.close(); }
});

it("new reservations persist their fingerprint before the effect and refuse concurrent/other-peer retries", async () => {
  const h = makeHarness();
  const peer = { actor: "peer" };
  let finish!: () => void;
  const effect = vi.fn(() => new Promise<ReturnType<typeof ok>>(resolve => { finish = () => resolve(ok("first")); }));
  const first = idempotentMcpMutation(h.cp, peer, "pending", effect, request({ value: 1 }));
  try {
    const before = h.cp.db.all("SELECT * FROM inbound_messages");
    expect(isMcpReservationInFlight(h.cp.db, "pending", "peer")).toBe(true);
    expect(isMcpReservationInFlight(h.cp.db, "pending", "other")).toBe(false);
    expect(JSON.parse((before[0] as { result_json: string }).result_json)).toMatchObject({ kind: "mcp-mutation", version: 1, fingerprint: expect.stringMatching(/^sha256:/), result: null });
    h.clock.advance(120_000);
    expect((await idempotentMcpMutation(h.cp, peer, "pending", effect, request({ value: 1 }))).structuredContent).toMatchObject({ ok: false, reasonCode: ReasonCode.INGRESS_REPLAY_IGNORED });
    expect((await idempotentMcpMutation(h.cp, { actor: "other" }, "pending", effect, request({ value: 1 }))).structuredContent).toMatchObject({ ok: false, reasonCode: ReasonCode.MCP_PEER_UNAUTHENTICATED });
    expect(effect).toHaveBeenCalledTimes(1);
    expect(h.cp.db.all("SELECT * FROM inbound_messages")).toEqual(before);
  } finally { finish(); await first; }
  try {
    expect(isMcpReservationInFlight(h.cp.db, "pending", "peer")).toBe(false);
    const before = h.cp.db.all("SELECT * FROM inbound_messages");
    expect((await idempotentMcpMutation(h.cp, { actor: "other" }, "pending", effect, request({ value: 1 }))).structuredContent).toMatchObject({ ok: false, reasonCode: ReasonCode.MCP_PEER_UNAUTHENTICATED });
    expect(h.cp.db.all("SELECT * FROM inbound_messages")).toEqual(before);
  } finally { h.cp.close(); }
});

it("a matching replay must pass the current authority hook without changing the stored success", async () => {
  const h = makeHarness();
  const effect = vi.fn(() => ok("first"));
  let current = true;
  const r: McpMutationRequest = { ...request(), authority: () => current ? allow(ReasonCode.OK, {}) : deny(ReasonCode.BINDING_GENERATION_STALE, "authority lost") };
  try {
    const first = await idempotentMcpMutation(h.cp, { actor: "peer" }, "authority", effect, r);
    const before = h.cp.db.all("SELECT * FROM inbound_messages");
    current = false;
    expect((await idempotentMcpMutation(h.cp, { actor: "peer" }, "authority", effect, r)).structuredContent).toMatchObject({ ok: false, reasonCode: ReasonCode.BINDING_GENERATION_STALE });
    expect(h.cp.db.all("SELECT * FROM inbound_messages")).toEqual(before);
    current = true;
    expect(await idempotentMcpMutation(h.cp, { actor: "peer" }, "authority", effect, r)).toEqual(first);
    expect(effect).toHaveBeenCalledTimes(1);
  } finally { h.cp.close(); }
});

it("fingerprinted abandoned reservations refuse unknown outcomes without executing or changing evidence", async () => {
  const h = makeHarness();
  const peer = { actor: "peer" };
  const effect = vi.fn(() => ok("first"));
  try {
    await idempotentMcpMutation(h.cp, peer, "abandoned", effect, request({ value: 1 }));
    const row = h.cp.db.get<{ result_json: string }>("SELECT result_json FROM inbound_messages WHERE nonce = 'abandoned'")!;
    const pending = { ...JSON.parse(row.result_json), result: null };
    h.cp.db.run("UPDATE inbound_messages SET result_json = ? WHERE nonce = 'abandoned'", [JSON.stringify(pending)]);
    const before = h.cp.db.all("SELECT * FROM inbound_messages");
    h.clock.advance(60_000);
    expect((await idempotentMcpMutation(h.cp, peer, "abandoned", effect, request({ value: 2 }))).structuredContent).toMatchObject({ ok: false, reasonCode: ReasonCode.CONFLICT });
    expect(h.cp.db.all("SELECT * FROM inbound_messages")).toEqual(before);
    expect((await idempotentMcpMutation(h.cp, peer, "abandoned", effect, request({ value: 1 }))).structuredContent).toMatchObject({ ok: false, reasonCode: ReasonCode.MCP_MUTATION_OUTCOME_UNKNOWN });
    expect(h.cp.db.all("SELECT * FROM inbound_messages")).toEqual(before);
    expect(effect).toHaveBeenCalledTimes(1);
    expect(h.cp.db.all("SELECT * FROM inbound_messages")).toHaveLength(1);
  } finally { h.cp.close(); }
});

it("Hermes provenance separates owner and peer turns sharing a transport principal", async () => {
  const f = fixture();
  f.h.cp.projects.setSuspended(f.run.projectId, true, true);
  const effect = vi.spyOn(f.h.cp.cto, "resumeProject");
  try {
    const args = { idempotencyKey: "provenance", projectId: f.run.projectId };
    const first = await hermes(f.h, f.ceo, "cto_resume", args);
    expect(first).toMatchObject({ ok: true });
    const before = f.h.cp.db.all("SELECT * FROM inbound_messages");
    expect(await hermes(f.h, f.ceo, "cto_resume", args, { principal: "peer", peer_grant: digestOf("grant") })).toMatchObject({ ok: false, reasonCode: ReasonCode.CONFLICT });
    expect(await hermes(f.h, f.ceo, "cto_resume", args, { cron: true })).toMatchObject({ ok: false, reasonCode: ReasonCode.MCP_TOOL_PROVENANCE_REFUSED });
    expect(await hermes(f.h, f.ceo, "cto_resume", args)).toEqual(first);
    expect(effect).toHaveBeenCalledTimes(1);
    expect(f.h.cp.db.all("SELECT * FROM inbound_messages")).toEqual(before);
  } finally { f.h.cp.close(); }
});

it("hermes authenticates every retry before replay", async () => {
  const f = fixture();
  let current = true;
  f.h.cp.projects.setSuspended(f.run.projectId, true, true);
  const authenticate = () => current ? allow(ReasonCode.OK, { actor: f.ceo, sessionId: f.ceo, sessionIncarnation: f.h.cp.sessions.require(f.ceo).incarnation, binding: { roleKey: f.run.roleKey, bindingGeneration: 1 } }) : deny<never>(ReasonCode.MCP_PEER_UNAUTHENTICATED, "credential revoked");
  const server = createHermesServer(createHermesMcpPort(f.h.cp), authenticate);
  const args = { idempotencyKey: "auth", projectId: f.run.projectId };
  const invoke = (server as unknown as { _registeredTools: Record<string, { handler: (args: Args) => Promise<{ structuredContent?: Args }> }> })._registeredTools["cto_resume"]!.handler;
  try {
    expect((await invoke(args)).structuredContent).toMatchObject({ ok: true });
    const before = f.h.cp.db.all("SELECT * FROM inbound_messages");
    current = false;
    expect((await invoke(args)).structuredContent).toMatchObject({ ok: false, reasonCode: ReasonCode.MCP_PEER_UNAUTHENTICATED });
    expect(f.h.cp.db.all("SELECT * FROM inbound_messages")).toEqual(before);
  } finally { await server.close(); f.h.cp.close(); }
});

it("replay rechecks authority after the reservation lookup yields", async () => {
  const h = makeHarness();
  let current = true;
  const effect = vi.fn(() => ok("first"));
  const r: McpMutationRequest = { ...request(), authority: () => current ? allow(ReasonCode.OK, {}) : deny(ReasonCode.BINDING_GENERATION_STALE, "authority lost") };
  try {
    await idempotentMcpMutation(h.cp, { actor: "peer" }, "replay-race", effect, r);
    const before = h.cp.db.all("SELECT * FROM inbound_messages");
    const retry = idempotentMcpMutation(h.cp, { actor: "peer" }, "replay-race", effect, r);
    current = false;
    expect((await retry).structuredContent).toMatchObject({ ok: false, reasonCode: ReasonCode.BINDING_GENERATION_STALE });
    expect(effect).toHaveBeenCalledTimes(1);
    expect(h.cp.db.all("SELECT * FROM inbound_messages")).toEqual(before);
  } finally { h.cp.close(); }
});

it("response-store failure retains the fingerprint and refuses every uncertain retry", async () => {
  const h = makeHarness();
  const effect = vi.fn(() => ok("first"));
  const original = h.cp.db.run.bind(h.cp.db);
  let failed = false;
  vi.spyOn(h.cp.db, "run").mockImplementation((sql, params) => {
    if (!failed && sql.includes("UPDATE inbound_messages SET result_json")) {
      failed = true;
      throw new Error("response store failed");
    }
    return original(sql, params);
  });
  try {
    await expect(idempotentMcpMutation(h.cp, { actor: "peer" }, "store-failure", effect, request())).rejects.toThrow("response store failed");
    const before = h.cp.db.all("SELECT * FROM inbound_messages");
    expect(before).toHaveLength(1);
    expect(JSON.parse((before[0] as { result_json: string }).result_json)).toMatchObject({ version: 1, result: null });
    expect((await idempotentMcpMutation(h.cp, { actor: "peer" }, "store-failure", effect, request())).structuredContent).toMatchObject({ ok: false, reasonCode: ReasonCode.MCP_MUTATION_OUTCOME_UNKNOWN });
    expect(effect).toHaveBeenCalledTimes(1);
    expect(h.cp.db.all("SELECT * FROM inbound_messages")).toEqual(before);
    h.clock.advance(60_000);
    expect((await idempotentMcpMutation(h.cp, { actor: "peer" }, "store-failure", effect, request())).structuredContent).toMatchObject({ ok: false, reasonCode: ReasonCode.MCP_MUTATION_OUTCOME_UNKNOWN });
    expect(effect).toHaveBeenCalledTimes(1);
    expect(h.cp.db.all("SELECT * FROM inbound_messages")).toEqual(before);
  } finally { h.cp.close(); }
});
