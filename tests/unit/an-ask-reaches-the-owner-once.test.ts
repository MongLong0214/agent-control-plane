import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { askHandler } from "../../src/flow/effects/ask.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { engineWorld, value, type EngineWorld } from "../helpers/flow-engine-world.ts";

afterAll(cleanupTempDirs);

/**
 * The `ask` step's sending (PRD §6.3, §9, §13.3) with a fake `hermes`: never the real one, never Telegram. Sent once by a detached
 * helper; sent again, marked "다시 보냄", only when the Mac stopped in between; and a helper that died without saying is not
 * followed by a second message.
 */

const fakeHermes = (): { program: string; dir: string; sends: () => string[] } => {
  const dir = tempDir("acp-fake-hermes-");
  const program = join(dir, "hermes");
  writeFileSync(program, [
    "#!/bin/sh",
    `d=${JSON.stringify(dir)}`,
    'sleep "$(cat "$d/sleep" 2>/dev/null || echo 0)"',
    '{ printf -- "--- %s\\n" "$*"; cat; } >> "$d/sent.log"',
    'exit "$(cat "$d/exit" 2>/dev/null || echo 0)"',
    "",
  ].join("\n"));
  chmodSync(program, 0o755);
  return {
    program,
    dir,
    sends: () => (existsSync(join(dir, "sent.log")) ? readFileSync(join(dir, "sent.log"), "utf8").split(/^--- /mu).filter(Boolean) : []),
  };
};

const withFlow = (world: EngineWorld): void => {
  const dir = join(world.checkout, ".agent-control-plane", "flows");
  mkdirSync(join(dir, "briefs"), { recursive: true });
  writeFileSync(join(dir, "briefs", "make.md"), "목표\nmake the draft\n");
  writeFileSync(join(dir, "look.yaml"), [
    "flow: look",
    "start: make",
    "nodes:",
    "  make: { kind: task, to: cto, brief: briefs/make.md, in: [request], maybe: [answer], sets: [draft_file], next: { ok: look } }",
    "  look: { kind: ask, send: draft_file, sets: [approved_file], next: { good: done, change: make } }",
    "  done: { kind: end, evidence: answer }",
    "",
  ].join("\n"));
};

const asked = (world: EngineWorld, draft: unknown): number => {
  withFlow(world);
  const item = value(world.ledger.add({ projectId: "p1", title: "The cover", request: "make the cover", flow: "look" }));
  value(world.ledger.done(item.open!.id, "ok", { set: { draft_file: draft } }));
  expect(world.item(item.id).open).toMatchObject({ node: "look", roleKey: "OWNER" });
  return item.id;
};

const sent = async (world: EngineWorld, runner: ReturnType<EngineWorld["runner"]>): Promise<void> => {
  for (let round = 0; round < 200 && world.effects().find((effect) => effect.kind === "ask_owner")?.state !== "done"; round += 1) {
    await runner.pass();
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

describe("an ask", () => {
  it("sends a copy of the file with its step, what it is and how to answer, once; the approval names the copy", async () => {
    const world = engineWorld();
    const hermes = fakeHermes();
    const draft = join(tempDir("acp-draft-"), "cover.png");
    writeFileSync(draft, "version 1");
    const id = asked(world, draft);
    const runner = world.runner({ ask_owner: askHandler({ stateDir: world.stateDir, hermes: hermes.program, ledger: world.ledger }) });
    await sent(world, runner);
    await runner.pass();
    const copy = join(world.stateDir, "asks", "w1.2", "files", "cover.png");
    expect(hermes.sends()).toEqual([
      `send --to telegram --quiet\nw1.2 확인 요청: The cover (draft_file)\ncover.png (첨부)\n좋으면 "좋아", 고칠 점이 있으면 그 내용을 답해 주세요. (w1.2)\nMEDIA:${copy}\n`,
    ]);
    writeFileSync(draft, "version 2");
    const asking = world.ledger.askOf("w1.2")!;
    expect(asking).toMatchObject({ sets: "approved_file", state: "done", copy, again: false });
    expect(asking.sentAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u);
    value(world.ledger.done("w1.2", "good"));
    expect(world.item(id).vars["approved_file"]).toBe(copy);
    expect(readFileSync(copy, "utf8")).toBe("version 1");
  });

  it("refuses a holder's --set of what the ask approves, at the ledger, and says why", () => {
    const world = engineWorld();
    withFlow(world);
    const item = value(world.ledger.add({ projectId: "p1", title: "The cover", request: "make the cover", flow: "look" }));
    const refused = world.ledger.done(item.open!.id, "ok", { set: { draft_file: "/d", approved_file: "/elsewhere" } });
    expect(refused).toMatchObject({ allowed: false, reasonCode: "CONFLICT" });
    expect(!refused.allowed && refused.message).toBe("approved_file is set only by the ask look, to the copy the owner said good to; nothing else may set it");
    expect(world.item(item.id).node).toBe("make");
  });

  it("sends a text as it is", async () => {
    const world = engineWorld();
    const hermes = fakeHermes();
    asked(world, "The headline: 판결 3년");
    const runner = world.runner({ ask_owner: askHandler({ stateDir: world.stateDir, hermes: hermes.program, ledger: world.ledger }) });
    await sent(world, runner);
    expect(hermes.sends()[0]).toContain("\nThe headline: 판결 3년\n");
    expect(hermes.sends()[0]).not.toContain("MEDIA:");
    expect(world.ledger.askOf("w1.2")?.copy).toBe("The headline: 판결 3년");
  });

  it("is tried again when hermes could not deliver, and says why once", async () => {
    const world = engineWorld();
    const hermes = fakeHermes();
    writeFileSync(join(hermes.dir, "exit"), "1");
    asked(world, "a text");
    const runner = world.runner({ ask_owner: askHandler({ stateDir: world.stateDir, hermes: hermes.program, ledger: world.ledger }) });
    for (let round = 0; round < 100 && hermes.sends().length < 2; round += 1) {
      await runner.pass();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    writeFileSync(join(hermes.dir, "exit"), "0");
    await sent(world, runner);
    expect(hermes.sends().length).toBeGreaterThanOrEqual(3);
    // A failure the engine tries again is kept on the effect and said in the log, not written on the step for the CEO.
    expect(world.db.all("SELECT 1 FROM audit_events WHERE kind = 'WORK_PROBLEM'")).toEqual([]);
    expect(world.problems).toEqual(["ask_owner for w1.2 failed and is tried again: hermes send exited 1"]);
  });

  it("waits for a sender a killed daemon left running, and sends nothing more", async () => {
    const world = engineWorld();
    const hermes = fakeHermes();
    writeFileSync(join(hermes.dir, "sleep"), "1");
    asked(world, "a text");
    const first = world.runner({ ask_owner: askHandler({ stateDir: world.stateDir, hermes: hermes.program, ledger: world.ledger }) });
    await first.pass();
    expect(existsSync(join(world.stateDir, "asks", "w1.2", "sending.json"))).toBe(true);
    world.restart();
    const second = world.runner({ ask_owner: askHandler({ stateDir: world.stateDir, hermes: hermes.program, ledger: world.ledger }) });
    await sent(world, second);
    expect(hermes.sends()).toHaveLength(1);
  });

  it("does not send again when its sender stopped without saying on this boot, and says so on the step", async () => {
    const world = engineWorld();
    const hermes = fakeHermes();
    asked(world, "a text");
    const runner = world.runner({ ask_owner: askHandler({ stateDir: world.stateDir, hermes: hermes.program, ledger: world.ledger }) });
    const effect = world.effects().find((row) => row.kind === "ask_owner")!;
    value(world.ledger.startEffect(effect.id));
    // A sender that started on this boot and is gone: a pid that is no process now, and no outcome.
    const dir = join(world.stateDir, "asks", "w1.2");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "prepared.json"), JSON.stringify({ copy: "a text", attach: null }));
    writeFileSync(join(dir, "message.body"), "w1.2 확인 요청: The cover (draft_file)\na text\n");
    writeFileSync(join(dir, "sending.json"), JSON.stringify({ boot: Date.now() - uptime() * 1000, at: Date.now(), again: false }));
    writeFileSync(join(dir, "pid"), "999999 2026-12-30T00:00:00Z");
    const before = hermes.sends().length;
    await runner.pass();
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    await runner.pass();
    expect(hermes.sends().length).toBe(before);
    expect(world.effects().find((row) => row.kind === "ask_owner")?.state).toBe("started");
    const problems = world.db.all<{ problem: string }>("SELECT json_extract(evidence_json, '$.problem') AS problem FROM audit_events WHERE kind = 'WORK_PROBLEM'");
    expect(problems.at(-1)?.problem).toBe("the question of w1.2 may not have reached the owner: its sender stopped without saying whether it went. To ask again, move the item back to look: agentctl work move w1.2 look");
  });

  it("sends again, marked 다시 보냄, when the Mac stopped after its sender started", async () => {
    const world = engineWorld();
    const hermes = fakeHermes();
    asked(world, "a text");
    const effect = world.effects().find((row) => row.kind === "ask_owner")!;
    value(world.ledger.startEffect(effect.id));
    const dir = join(world.stateDir, "asks", "w1.2");
    mkdirSync(dir, { recursive: true });
    const handler = askHandler({ stateDir: world.stateDir, hermes: hermes.program, ledger: world.ledger });
    // Prepared and started on a boot an hour before this one, with no outcome: the Mac stopped meanwhile.
    writeFileSync(join(dir, "prepared.json"), JSON.stringify({ copy: "a text", attach: null }));
    writeFileSync(join(dir, "message.body"), "w1.2 확인 요청: The cover (draft_file)\na text\n");
    writeFileSync(join(dir, "sending.json"), JSON.stringify({ boot: Date.now() - uptime() * 1000 - 3_600_000, at: Date.now() - 3_600_000, again: false }));
    writeFileSync(join(dir, "pid"), "999999 2026-12-30T00:00:00Z");
    const runner = world.runner({ ask_owner: handler });
    await sent(world, runner);
    expect(hermes.sends()).toHaveLength(1);
    expect(hermes.sends()[0]).toContain("다시 보냄 — w1.2 확인 요청");
    expect(world.ledger.askOf("w1.2")).toMatchObject({ again: true, copy: "a text" });
  });
});
