import { generateSecretKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it } from "vitest";

import { BuzzChannelRelay } from "../../src/buzz/buzz-channel.ts";
import { stillRedelivered, windowBacklog } from "../../src/buzz/buzz-channel-daemon-reads.ts";
import { Role } from "../../src/domain/types.ts";
import { BoardRunner, BoardSource, tellCtoByOutbox } from "../../src/flow/board-canvas.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { bindReady, flowWorld, HOUR, MINUTE, value, type FlowWorld } from "../helpers/flow-world.ts";

afterAll(cleanupTempDirs);

/**
 * The reviewer's seven findings on #1654 (packet R), each as it reproduced them: a notice withdrawn while the channel shows
 * the row before it, a notice about two pull requests after one got its item, the project a pasted command lands in, stuck
 * in the stall rule and in the brief alike, a long problem, a problem against running work, and the hour between notices.
 */

const runnerOf = (w: FlowWorld): BoardRunner => new BoardRunner({
  db: w.db, clock: w.clock, source: new BoardSource({ db: w.db, clock: w.clock, flows: w.flows }), buzz: null,
  takeNext: () => w.ledger.takeNext(), deliver: () => w.delivery.deliverOpenSteps(), tell: tellCtoByOutbox(w.db, w.core.outbox, w.clock),
});

describe("the CTO's notices of work off the book", () => {
  it("skips a notice withdrawn while the channel is showing the row before it", async () => {
    const w = await flowWorld();
    w.db.run(`INSERT INTO actor_target_bindings (target_binding_id, target_actor_id, executor_kind, target_locator, target_locator_digest, bound_at)
      SELECT 'tb', actor_id, 'claude-cli', 'conversation', 'sha256:test', created_at FROM assignments WHERE role_key = 'PRIMARY_CTO:p1'`);
    w.add();
    w.delivery.deliverOpenSteps();
    tellCtoByOutbox(w.db, w.core.outbox, w.clock)("p1", { text: "add PR 41", pulls: [{ repository: "r1", number: 41 }], stretch: null });
    const backlog = () => windowBacklog(w.db, "p1");
    expect(backlog().map((row) => row.kind)).toEqual(["WORK_STEP", "CTO_NOTICE"]);
    const shown: string[] = [];
    const relay = new BuzzChannelRelay({
      projectId: "p1", relayUrl: "wss://relay.example.test", rooms: ["room"], secretKey: generateSecretKey(),
      backlog, redeliverable: (id) => stillRedelivered(w.db, id),
      onNotification: async (notification) => {
        shown.push(notification.meta.kind!);
        // Written down while the step is being shown: the notice is withdrawn before its turn comes.
        if (notification.meta.kind === "WORK_STEP") value(w.service.handle("work.add", { project: "p1", title: "one", set: { pr: 41 } }));
      },
    });
    await relay.drain();
    relay.close();
    expect(w.rows("work-tell:")[0]!.status).toBe("REJECTED");
    expect(shown).toEqual(["WORK_STEP"]);
  });

  it("asks only for the pull request that is still off the book after another got its item", async () => {
    const w = await flowWorld();
    const runner = runnerOf(w);
    w.pull(41, { isDraft: true });
    w.pull(42, { isDraft: true });
    await w.pass();
    await runner.pass();
    expect(w.rows("work-tell:").map((row) => row.payload.text).join("\n")).toMatch(/--set pr=41/);
    w.clock.advance(MINUTE);
    value(w.service.handle("work.add", { project: "p1", title: "one", set: { pr: 41 } }));
    await runner.pass();
    const queued = w.rows("work-tell:").filter((row) => row.status === "PENDING").map((row) => row.payload.text).join("\n");
    expect(queued).toMatch(/--set pr=42/);
    expect(queued).not.toMatch(/--set pr=41/);
  });

  it("names the project by its id, so the pasted command lands in the project the notice was for", async () => {
    const w = await flowWorld();
    const runner = runnerOf(w);
    // A name that is another project's id.
    w.db.run("UPDATE projects SET name = 'p2' WHERE project_id = 'p1'");
    w.pull(41, { isDraft: true });
    await w.pass();
    await runner.pass();
    // The brief's command to look at what is off the book names the id too.
    expect(new BoardSource({ db: w.db, clock: w.clock, flows: w.flows }).brief().text).toContain("(agentctl board 'p1')");
    const text = w.rows("work-tell:")[0]!.payload.text;
    const project = /--project\s+["']?([^\s"']+)/.exec(text)![1]!;
    value(w.service.handle("work.add", { project, title: "PR 41", repo: "acme/widget", set: { pr: 41 } }));
    expect(w.item(1).projectId).toBe("p1");
  });

  it("counts the hour between two notices from when the first was shown, not from when it was made", async () => {
    const w = await flowWorld();
    const runner = runnerOf(w);
    w.pull(41, { isDraft: true });
    await w.pass();
    await runner.pass();
    w.clock.advance(59 * MINUTE);
    w.show(w.rows("work-tell:")[0]!.message_id);
    w.clock.advance(2 * MINUTE);
    w.pull(42, { isDraft: true });
    await w.pass();
    await runner.pass();
    expect(w.rows("work-tell:")).toHaveLength(1);
    w.clock.advance(59 * MINUTE);
    await runner.pass();
    expect(w.rows("work-tell:")[1]!.payload.text).toMatch(/--set pr=42/);
  });
});

describe("the brief", () => {
  it("keeps a step under 멈춤 when the stall rule takes it on to the owner after a new CTO is bound", async () => {
    const w = await flowWorld();
    const item = w.add("no answer");
    value(w.core.bindings.revoke("PRIMARY_CTO:p1", "session ended"));
    w.clock.advance(HOUR);
    const [notice] = w.stall.pass().ceo;
    w.show(notice!);
    bindReady(w.core, Role.PRIMARY_CTO, "p1");
    w.clock.advance(3 * HOUR);
    expect(w.stall.pass().owner).toEqual([item.open!.id]);
    const board = new BoardSource({ db: w.db, clock: w.clock, flows: w.flows, stuck: () => w.stall.stuck() });
    expect(board.brief().text).toMatch(/멈춤\n- w1 no answer/);
  });

  it("keeps a stuck item, its number and why, when its problems together are longer than the brief", async () => {
    const w = await flowWorld();
    const item = w.add("broken build");
    for (let n = 1; n <= 4; n += 1) value(w.ledger.problem(item.open!.id, `failure ${n} ${"log ".repeat(400)}`));
    w.clock.advance(HOUR);
    w.stall.pass();
    w.show(w.rows("work-ask:")[0]!.message_id);
    w.clock.advance(HOUR);
    expect(w.stall.stuck()[0]!.item).toBe(item.id);
    const { text } = new BoardSource({ db: w.db, clock: w.clock, flows: w.flows, stuck: () => w.stall.stuck() }).brief();
    expect(text.length).toBeLessThanOrEqual(6_000);
    expect(text).toMatch(/멈춤\n- w1 broken build .*멈춤: .* · 문제: failure 1 log .*… · 문제: failure 2 .* · 문제: 외 2건$/m);
  });

  it("keeps a reported problem before ordinary progress when the brief fills up", async () => {
    const w = await flowWorld();
    for (let n = 0; n < 48; n += 1) w.add(`normal ${n} ${"x".repeat(100)}`);
    const blocked = w.add("packaging", "p2");
    value(w.ledger.problem(blocked.open!.id, "missing release input"));
    const { text, omitted } = new BoardSource({ db: w.db, clock: w.clock, flows: w.flows }).brief();
    expect(omitted).toBeGreaterThan(0);
    expect(text.length).toBeLessThanOrEqual(6_000);
    expect(text).toContain("missing release input");
  });
});
