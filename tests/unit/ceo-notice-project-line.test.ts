import { afterAll, expect, it } from "vitest";
import { BuzzAdapter, InMemoryBuzzTransport } from "../../src/buzz/buzz-adapter.ts";
import { cleanupTempDirs, seedRun } from "../helpers/fixtures.ts";
import { bindCeo, makeHarness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

const CEO_ROOM = "ceo-room";

function fixture(ctoRoom: string | null) {
  const h = makeHarness();
  const run = seedRun({ db: h.cp.db, clock: h.clock, repoPath: h.repoPath, claim: false });
  h.cp.db.run(`UPDATE projects SET name = 'jobbalancer' WHERE project_id = ?`, [run.projectId]);
  h.cp.db.run(`UPDATE sessions SET buzz_address = ? WHERE session_id = ?`, [ctoRoom, run.sessionId]);
  const ceo = bindCeo(h);
  h.cp.db.run(`UPDATE sessions SET buzz_address = ?, buzz_actor_id = 'ceo-key' WHERE session_id = ?`, [CEO_ROOM, ceo]);
  const transport = new InMemoryBuzzTransport();
  const adapter = new BuzzAdapter(h.cp.db, h.cp.clock, h.cp.audit, h.cp.sessions, h.cp.bindings, h.cp.outbox, transport, null);
  return { h, run, transport, adapter };
}

const escalate = (f: ReturnType<typeof fixture>) => {
  const opened = f.h.cp.ceo.openEscalation({ runId: f.run.runId, question: "which?", options: ["a"], ctoRecommendation: "a",
    whyItMatters: "x", blocksCriticalPath: false, openedBySessionId: f.run.sessionId, openedAt: f.h.clock.nowIso() });
  if (!opened.allowed) throw new Error(opened.message);
  return opened.value.escalationId!;
};

it("an escalation notice in the CEO's room names its project and the project's room, before the unchanged envelope", async () => {
  const f = fixture("jobbalancer-room");
  try {
    const id = escalate(f);
    const { delivered } = await f.adapter.deliverPending();
    expect(delivered).toHaveLength(1);
    const [sent] = f.transport.sent;
    expect(sent!.channel).toBe(CEO_ROOM);
    const [line, ...rest] = sent!.content.split("\n");
    expect(line).toBe(`[jobbalancer] CTO question, escalation ${id}. Answer with escalation_resolve, or in the project's room ` +
      `jobbalancer-room. A reply here reaches the room's CTO, not this one.`);
    expect(rest.join("\n")).toMatch(/^<acp-envelope [^>]*messageId="[^"]+"[^>]*>\nCEO_NOTIFICATION\n/);
    const row = f.h.cp.db.get<{ payload_json: string }>(`SELECT payload_json FROM outbox WHERE kind = 'CEO_NOTIFICATION'`)!;
    expect(rest.join("\n")).toContain(JSON.stringify(JSON.parse(row.payload_json), null, 2));
  } finally { f.h.cp.close(); }
});

it("leaves out the room part when the project has no routed room", async () => {
  const f = fixture(null);
  try {
    const id = escalate(f);
    await f.adapter.deliverPending();
    expect(f.transport.sent[0]!.content.split("\n")[0]).toBe(
      `[jobbalancer] CTO question, escalation ${id}. Answer with escalation_resolve. A reply here reaches the room's CTO, not this one.`);
  } finally { f.h.cp.close(); }
});

it("drops the reply-here sentence when the project owns the room the notice is posted in", async () => {
  const f = fixture(CEO_ROOM);
  try {
    const id = escalate(f);
    await f.adapter.deliverPending();
    expect(f.transport.sent[0]!.content.split("\n")[0]).toBe(
      `[jobbalancer] CTO question, escalation ${id}. Answer with escalation_resolve, or in the project's room ${CEO_ROOM}.`);
  } finally { f.h.cp.close(); }
});
