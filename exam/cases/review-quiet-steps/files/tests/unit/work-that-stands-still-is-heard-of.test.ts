import { afterAll, it } from "vitest";
import { Role, roleKeyFor } from "../../src/domain/types.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { HOUR, MINUTE, flowWorld, type FlowWorld } from "../helpers/flow-world.ts";
afterAll(cleanupTempDirs);
const CTO = roleKeyFor(Role.PRIMARY_CTO, { projectId: "p1" });
const owner = (w: FlowWorld) => w.db.all<{ kind: string }>("SELECT kind FROM work_effects").map((r) => r.kind);
/** Ticks every ten minutes; what the CTO and the CEO are sent is shown to them at once unless `show` says no. */
const run = (w: FlowWorld, hours: number, on: { show?: (role: "cto" | "ceo") => boolean; tick?: (h: number) => void } = {}) => {
  const log: string[] = [];
  for (let m = 10; m <= hours * 60; m += 10) {
    w.clock.advance(10 * MINUTE); on.tick?.(m / 60); const p = w.stall.pass();
    if (p.asked.length) log.push(`${(m / 60).toFixed(1)}h CTO asked`); if (p.ceo.length) log.push(`${(m / 60).toFixed(1)}h CEO told`); if (p.owner.length) log.push(`${(m / 60).toFixed(1)}h OWNER told`);
    for (const r of w.rows("work-ask")) if (r.status === "PENDING" && (on.show?.(r.kind === "CEO_NOTIFICATION" ? "ceo" : "cto") ?? true)) w.show(r.message_id);
  }
  return log;
};
it("Q1 the CTO answers with a problem", async () => { const w = await flowWorld(); const i = w.add(); let done = false; const log = run(w, 5, { tick: (h) => { if (h >= 1.3 && !done) { done = true; console.log("Q1 problem:", w.service.handle("work.problem", { step: `w${i.id}.1`, text: "no access to the server" }).allowed); } } }); console.log("Q1", log.join(" | ")); console.log("Q1 CEO text:", w.rows("work-ask-ceo:")[0]?.payload.text.replace(/\n/g, " / ").slice(0, 420)); });
it("Q2 the CEO is told and does nothing for three days", async () => { const w = await flowWorld(); w.add(); console.log("Q2", run(w, 72).join(" | "), "| effects", owner(w).join(",")); });
it("Q3 nobody holds the role for three days", async () => { const w = await flowWorld(); w.add(); w.core.bindings.revoke(CTO, "gone"); console.log("Q3", run(w, 72).join(" | ") || "nobody is told anything", "| effects", owner(w).join(",")); });
it("Q4 no CEO either", async () => { const w = await flowWorld(); w.add(); w.core.bindings.revoke(roleKeyFor(Role.CEO), "gone"); console.log("Q4", run(w, 72).join(" | "), "| effects", owner(w).join(",")); });
it("Q5 the CTO keeps answering with wait, for ever", async () => { const w = await flowWorld(); const i = w.add(); console.log("Q5", run(w, 48, { tick: () => { const s = w.item(i.id).open!; if (!s.againAt || Date.parse(s.againAt) <= w.clock.now().getTime()) w.ledger.wait(s.id, new Date(w.clock.now().getTime() + 6 * HOUR).toISOString()); } }).join(" | ") || "nobody is told", "| effects", owner(w).join(",")); });
it("Q6 the session is dead from the start", async () => { const w = await flowWorld(); w.add(); console.log("Q6", run(w, 12, { show: (r) => r !== "cto" }).join(" | ")); });
