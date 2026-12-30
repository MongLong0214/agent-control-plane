import { afterAll, describe, expect, it } from "vitest";

import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { flowWorld } from "../helpers/flow-world.ts";

afterAll(cleanupTempDirs);

/**
 * A suspended project's open steps wait (plan-deletion §6 item 10): `cto_suspend` only sets the flag now, so step delivery
 * queues nothing for the project until it is resumed, and then the step is shown once.
 */
describe("step delivery and a suspended project", () => {
  it("queues no step of a suspended project, and the step once it is resumed", async () => {
    const w = await flowWorld();
    w.db.run("UPDATE projects SET suspended = 1 WHERE project_id = 'p1'");
    const item = w.add("while suspended");
    const other = w.add("another project", "p2");
    const steps = (): string[] => w.db.all<{ step: string }>(
      "SELECT json_extract(payload_json, '$.workStep') AS step FROM outbox WHERE idempotency_key LIKE 'work-step:%' ORDER BY rowid",
    ).map((row) => row.step);
    w.delivery.deliverOpenSteps();
    expect(steps()).toEqual([`w${other.id}.1`]);
    w.db.run("UPDATE projects SET suspended = 0 WHERE project_id = 'p1'");
    w.delivery.deliverOpenSteps();
    w.delivery.deliverOpenSteps();
    expect(steps()).toEqual([`w${other.id}.1`, `w${item.id}.1`]);
  });
});
