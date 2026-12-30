import { afterAll, expect, it } from "vitest";

import { ManualClock } from "../../src/core/clock.ts";
import { BoardSource } from "../../src/flow/board-canvas.ts";
import { FlowSource } from "../../src/flow/flow-source.ts";
import { WorkLedger } from "../../src/flow/ledger.ts";
import { cleanupTempDirs, makeCore } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

const NOW = "2026-12-30T00:00:00.000Z";

it("the CEO's brief does not call stuck a step its CTO is working on, two hours in", () => {
  const core = makeCore({ clock: new ManualClock(NOW) });
  core.db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('p1', 'p1', ?)", [NOW]);
  const flows = new FlowSource({ db: core.db, onProblem: () => undefined });
  const ledger = new WorkLedger({ db: core.db, clock: core.clock, audit: core.audit, flows });
  const added = ledger.add({ projectId: "p1", title: "a long render", request: "render the film" });
  expect(added.allowed).toBe(true);
  (core.clock as ManualClock).advance(2 * 60 * 60 * 1000);
  const source = new BoardSource({ db: core.db, clock: core.clock, flows, activity: () => "running" });
  expect(source.brief().text).toContain("a long render");
  expect(source.brief().text).not.toContain("멈춤");
});
