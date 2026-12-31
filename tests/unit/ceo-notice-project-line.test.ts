import { afterAll, expect, it } from "vitest";
import { BuzzAdapter, InMemoryBuzzTransport } from "../../src/buzz/buzz-adapter.ts";
import { enqueueAdHocNotice, enqueueCeoNotice, NotificationKind } from "../../src/ceo/ceo-incident-notices.ts";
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

/** A CEO notice whose payload names the project (`project`), as the flow engine's notices do; or names none. */
const notify = (f: ReturnType<typeof fixture>, project: string | null): void => {
  const queued = enqueueAdHocNotice(f.h.cp, NotificationKind.CRITICAL_SYSTEM_FAILURE, null,
    { ...(project === null ? {} : { project }), whyItMatters: "x" });
  if (!queued.allowed) throw new Error(queued.message);
};

it("a CEO notice in the CEO's room names its project, read from its payload, and the project's room, before the unchanged envelope", async () => {
  const f = fixture("jobbalancer-room");
  try {
    notify(f, f.run.projectId);
    const { delivered } = await f.adapter.deliverPending();
    expect(delivered).toHaveLength(1);
    const [sent] = f.transport.sent;
    expect(sent!.channel).toBe(CEO_ROOM);
    const [line, ...rest] = sent!.content.split("\n");
    expect(line).toBe("[jobbalancer] CRITICAL_SYSTEM_FAILURE. Project room jobbalancer-room.");
    expect(rest.join("\n")).toMatch(/^<acp-envelope [^>]*messageId="[^"]+"[^>]*>\nCEO_NOTIFICATION\n/);
    const row = f.h.cp.db.get<{ payload_json: string }>(`SELECT payload_json FROM outbox WHERE kind = 'CEO_NOTIFICATION'`)!;
    expect(rest.join("\n")).toContain(JSON.stringify(JSON.parse(row.payload_json), null, 2));
  } finally { f.h.cp.close(); }
});

it("leaves out the room part when the project has no routed room", async () => {
  const f = fixture(null);
  try {
    notify(f, f.run.projectId);
    await f.adapter.deliverPending();
    expect(f.transport.sent[0]!.content.split("\n")[0]).toBe("[jobbalancer] CRITICAL_SYSTEM_FAILURE.");
  } finally { f.h.cp.close(); }
});

/**
 * How the CEO's side knows an ACP notice: `_ACP_NOTICE_LINE` of the Hermes bridge's acp-canonical-shim.py (outside this
 * repository), its `[A-Z_]+` form. A line it does not know makes the CEO post its "[SILENT]" into the room as a message.
 */
const SHIM_NOTICE_LINE = /^\[[^\]\n]+\] [A-Z_]+\.(?: Project room [0-9a-f-]{36}\.)?$/;

it("a work step to the CEO, and a notice of no named kind, say what they are in the one form the CEO's side knows", async () => {
  const room = "0b6f2b8e-6a0e-4c4e-9a43-3f1f1f2f8d10";
  const f = fixture(room);
  try {
    const ceo = f.h.cp.db.get<{ roleKey: string; bindingGeneration: number; sessionId: string }>(
      `SELECT role_key AS roleKey, binding_generation AS bindingGeneration, session_id AS sessionId FROM assignments
        WHERE role_key = 'CEO' AND status = 'ACTIVE'`)!;
    const enqueue = (key: string, payload: unknown): void => {
      if (!enqueueCeoNotice(f.h.cp.outbox, ceo, { idempotencyKey: key, runId: null, payload }).allowed) throw new Error(key);
    };
    enqueue("step", { workStep: "wst_1", item: "w51", project: f.run.projectId, node: "plan", text: "x" });
    enqueue("bare", { project: f.run.projectId, whyItMatters: "x" });
    await f.adapter.deliverPending();
    const lines = f.transport.sent.map((sent) => sent.content.split("\n")[0]!);
    expect(lines.sort()).toEqual([`[jobbalancer] CEO_NOTIFICATION. Project room ${room}.`, `[jobbalancer] WORK_STEP. Project room ${room}.`]);
    for (const line of lines) expect(line).toMatch(SHIM_NOTICE_LINE);
  } finally { f.h.cp.close(); }
});

it("puts no line before a notice whose payload names no project", async () => {
  const f = fixture("jobbalancer-room");
  try {
    notify(f, null);
    await f.adapter.deliverPending();
    expect(f.transport.sent[0]!.content).toMatch(/^<acp-envelope /);
  } finally { f.h.cp.close(); }
});
