import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it } from "vitest";

import { BuzzChannelRelay, CLOSES_TAG, type ReplyInput, type SignedEvent, type WindowRow } from "../../src/buzz/buzz-channel.ts";
import { buildChannelMcpServer, CHANNEL_INSTRUCTIONS } from "../../src/buzz/buzz-channel-mcp.ts";
import { closeAnsweredCtoQuestions, recordCtoQuestion, remindUnansweredCtoQuestions } from "../../src/buzz/cto-question-reminders.ts";
import type { BuzzRelaySocketHandlers } from "../../src/buzz/buzz-mention-subscriber.ts";
import { FlowSource } from "../../src/flow/flow-source.ts";
import type { Flows } from "../../src/flow/ledger.ts";
import { PrReader, ghTipReader } from "../../src/flow/pr-reader.ts";
import { ProjectSettings } from "../../src/flow/project-settings.ts";
import { GhGitHub } from "../../src/flow/github-state.ts";
import { createCeoWorkPort, maskSecrets } from "../../src/mcp/ceo-work-tools.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { flowWorld, job } from "../helpers/flow-world.ts";
import { bindCeo, makeHarness } from "../helpers/harness.ts";

afterAll(cleanupTempDirs);

/**
 * Three follow-ups (#1653 review): a CTO closes its own question with a report that says so in a tag; what the CEO's work
 * tools return is masked by the credential shapes first; a red default branch becomes a one-task `chore` item when the
 * project has that flow.
 */

const ROOM = "11111111-1111-4111-8111-111111111111";
const cto = generateSecretKey();
const ctoPub = getPublicKey(cto);
const ceo = generateSecretKey();
const ceoPub = getPublicKey(ceo);

describe("a CTO closes its own question", () => {
  /** The CTO's channel over a relay that accepts everything, shown one CEO message. */
  const channel = async () => {
    const sent: unknown[][] = [];
    let handlers!: BuzzRelaySocketHandlers;
    const event = finalizeEvent({ kind: 9, created_at: Math.floor(Date.now() / 1000), tags: [["h", ROOM], ["p", ctoPub]], content: "Can you take the backup job?" }, ceo);
    const rows: WindowRow[] = [{ messageId: "m-1", kind: "CEO_PEER_MESSAGE", principal: "ceo", runId: null, event }];
    const relay = new BuzzChannelRelay({
      relayUrl: "wss://relay.example.test",
      projectId: "p1",
      secretKey: cto,
      rooms: [ROOM],
      backlog: () => rows,
      onNotification: async () => undefined,
      onReceipt: () => true,
      openSocket: (_url, h) => {
        handlers = h;
        return {
          send: (raw) => {
            const frame = JSON.parse(raw) as [string, { id?: string } | string];
            sent.push(frame);
            if (frame[0] === "AUTH" || frame[0] === "EVENT") h.onFrame(JSON.stringify(["OK", (frame[1] as { id: string }).id, true, ""]));
            if (frame[0] === "REQ") h.onFrame(JSON.stringify(["EOSE", frame[1]]));
          },
          close: () => undefined,
        };
      },
    });
    relay.start();
    handlers.onFrame(JSON.stringify(["AUTH", "challenge"]));
    await relay.settled();
    await relay.drain();
    return { relay, event, published: () => sent.filter((frame) => frame[0] === "EVENT").map((frame) => frame[1] as SignedEvent) };
  };

  it("tags a report with closes with the CTO's own posts in that thread, and refuses closes on a question", async () => {
    const c = await channel();
    try {
      expect(await c.relay.reply({ room: ROOM, eventId: c.event.id, kind: "question", text: "Which bucket should it write to?" })).toMatchObject({ ok: true });
      const [question] = c.published();
      expect(await c.relay.reply({ room: ROOM, eventId: c.event.id, kind: "question", text: "x", closes: true }))
        .toMatchObject({ ok: false, reason: "closes goes with kind report: a question cannot close one" });
      expect(await c.relay.reply({ room: ROOM, eventId: c.event.id, kind: "report", text: "Found it in the runbook; no answer needed.", closes: true })).toMatchObject({ ok: true });
      const closing = c.published()[1]!;
      expect(closing.tags.filter((tag) => tag[0] === CLOSES_TAG)).toEqual([[CLOSES_TAG, question!.id]]);
      expect(closing.tags).toContainEqual(["acp-kind", "report"]);
      // A report without closes names nothing.
      expect(await c.relay.reply({ room: ROOM, eventId: c.event.id, kind: "report", text: "status" })).toMatchObject({ ok: true });
      expect(c.published()[2]!.tags.some((tag) => tag[0] === CLOSES_TAG)).toBe(false);
    } finally {
      c.relay.close();
    }
  });

  it("closes the asker's question on the daemon's side, and nothing else does it: not another author, not a question, not untagged", () => {
    const h = makeHarness();
    bindCeo(h);
    try {
      const now = (): number => Math.floor(Date.parse(h.clock.nowIso()) / 1000);
      const post = (key: Uint8Array, tags: string[][], text = "x") => finalizeEvent({ kind: 9, created_at: now(), tags: [["h", ROOM], ...tags], content: text }, key);
      const question = post(cto, [["p", ceoPub], ["acp-kind", "question"]], "Which bucket?");
      recordCtoQuestion(h.cp, "PRIMARY_CTO:demo", question, ceoPub);
      const open = () => h.cp.db.all<{ event_id: string }>("SELECT event_id FROM cto_questions WHERE closed_at IS NULL").map((row) => row.event_id);
      expect(open()).toEqual([question.id]);

      recordCtoQuestion(h.cp, "PRIMARY_CTO:demo", post(cto, [["acp-kind", "report"]], "an update"), ceoPub);
      // A question that carries the tag is a question of its own, and closes nothing.
      const another = post(cto, [["acp-kind", "question"], [CLOSES_TAG, question.id]], "And the retention?");
      recordCtoQuestion(h.cp, "PRIMARY_CTO:demo", another, ceoPub);
      closeAnsweredCtoQuestions(h.cp, post(generateSecretKey(), [["acp-kind", "report"], [CLOSES_TAG, question.id]]), ceoPub);
      expect(open().sort()).toEqual([question.id, another.id].sort());

      const closing = post(cto, [["p", ceoPub], ["acp-kind", "report"], [CLOSES_TAG, question.id]], "Found it; no answer needed.");
      recordCtoQuestion(h.cp, "PRIMARY_CTO:demo", closing, ceoPub);
      expect(open()).toEqual([another.id]);
      expect(h.cp.db.get<{ closed_by: string }>("SELECT closed_by FROM cto_questions WHERE event_id = ?", [question.id])!.closed_by).toBe(closing.id);
      h.clock.advance(10 * 60 * 60 * 1000);
      remindUnansweredCtoQuestions(h.cp);
      const reminded = h.cp.db.all<{ payload_json: string }>("SELECT payload_json FROM outbox WHERE json_extract(payload_json, '$.source') = 'UNANSWERED_CTO_QUESTIONS'")
        .flatMap((row) => (JSON.parse(row.payload_json) as { questions: { eventId: string }[] }).questions.map((one) => one.eventId));
      expect(reminded).toEqual([another.id]);
    } finally {
      h.cp.close();
    }
  });

  it("offers closes on the reply tool, says so in the tool and the channel's instructions, and passes it on", async () => {
    const asked: ReplyInput[] = [];
    const server = buildChannelMcpServer(async (input) => {
      asked.push(input);
      return { ok: true, eventId: "e".repeat(64), ack: "ACCEPTED" };
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(clientSide);
    try {
      const reply = (await client.listTools()).tools.find((tool) => tool.name === "reply")!;
      expect(reply.description).toContain("closes set to true closes the questions you asked in that thread");
      expect((reply.inputSchema.properties as Record<string, { type: string }>)["closes"]).toMatchObject({ type: "boolean" });
      expect(CHANNEL_INSTRUCTIONS).toContain("close it with a report in that thread with closes set to true");
      const base = { room: ROOM, event_id: "a".repeat(64), kind: "report", text: "done" };
      await client.callTool({ name: "reply", arguments: { ...base, closes: true } });
      await client.callTool({ name: "reply", arguments: base });
      expect(await client.callTool({ name: "reply", arguments: { ...base, closes: "yes" } })).toMatchObject({ isError: true });
      expect(asked.map((input) => input.closes)).toEqual([true, undefined]);
    } finally {
      await client.close();
    }
  });
});

describe("no secrets in the CEO's tools", () => {
  it("masks a token in a remote's URL and a log line, keeps commits and digests, and says that it masked", async () => {
    const h = makeHarness();
    try {
      const checkout = tempDir("acp-ceo-mask-");
      mkdirSync(join(checkout, ".git"), { recursive: true });
      writeFileSync(join(checkout, ".git", "config"), [
        "[remote \"origin\"]",
        "\turl = https://x-access-token:ghs_abcdefghijklmnopqrstuvwxyz0123456789@github.com/acme/widget.git",
        "[remote \"mirror\"]",
        "\turl = https://oauth2:glpat-Zy9xWv8uTs7rQp6@gitlab.example.com/acme/widget.git",
        "[branch \"main\"]",
        "\tremote = origin",
      ].join("\n"));
      h.cp.db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('p9', 'p9', ?)", [h.clock.nowIso()]);
      h.cp.db.run("INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r9', 'github:acme/widget', ?, 'p9', 'primary', ?)", [checkout, h.clock.nowIso()]);
      const gh = join(tempDir("acp-ceo-gh-"), "gh");
      const commit = "0123456789abcdef0123456789abcdef01234567";
      const digest = `sha256:${"ab".repeat(32)}`;
      writeFileSync(gh, `#!/bin/sh\nprintf '%s\\n' "deploy ${commit} ${digest}" "curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789' https://api.example.com" "API_TOKEN=s3cr3t-value done"\n`);
      chmodSync(gh, 0o755);
      const port = createCeoWorkPort({ db: h.cp.db, config: { databasePath: h.cp.config.databasePath, ghProgram: gh } });

      const config = await port.fileRead({ path: join(checkout, ".git", "config") });
      const text = config.content.map((part) => part.text).join("\n");
      expect(text).not.toContain("ghs_abcdefghijklmnopqrstuvwxyz0123456789");
      expect(text).not.toContain("glpat-Zy9xWv8uTs7rQp6");
      expect(text).toContain("https://x-access-token:[redacted]@github.com/acme/widget.git");
      expect(text).toContain("https://oauth2:[redacted]@gitlab.example.com/acme/widget.git");
      expect(text).toContain("remote = origin");
      expect(config.content.at(-1)!.text).toBe("[masked: what looked like a secret was replaced with [redacted]; the rest is as it was]");

      const log = (await port.githubRead({ args: ["run", "view", "12", "--log-failed"] })).content.map((part) => part.text).join("\n");
      expect(log).toContain(`deploy ${commit} ${digest}`);
      expect(log).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
      expect(log).not.toContain("s3cr3t-value");
      expect(log).toContain("[masked:");

      // Nothing to mask: the answer is as it was, without the line.
      expect(maskSecrets(`commit ${commit}, all green`)).toBe(`commit ${commit}, all green`);
      const branch = await port.fileRead({ path: join(checkout, ".git") });
      expect(branch.content.some((part) => part.text.startsWith("[masked:"))).toBe(false);
    } finally {
      h.cp.close();
    }
  });
});

describe("a red default branch becomes a chore", () => {
  const red = { branch: "main", sha: "m1", checks: [job("test", "FAILURE", { run: 5 })] };

  it("is a one-task chore item for the CTO when the project has that flow, saying a fix goes through a pull request of its own", async () => {
    const w = await flowWorld();
    w.gh.runs["5"] = { attempt: 1, status: "completed", headSha: "m1", log: "FAIL login.test.ts" };
    w.tips["acme/widget"] = red;
    await w.pass();
    const [item] = w.ledger.list().filter((one) => one.origin?.startsWith("red:"));
    expect(item).toMatchObject({ flow: "chore", node: "task", state: "open", origin: "red:acme/widget:m1" });
    expect(item!.request).toContain("Make them pass again. A fix goes through a pull request of its own.");
    expect(item!.request).toContain("FAIL login.test.ts");
  });

  it("stays a code item where the project has no chore flow", async () => {
    const w = await flowWorld();
    w.gh.runs["5"] = { attempt: 1, status: "completed", headSha: "m1", log: "FAIL" };
    w.tips["acme/widget"] = red;
    const source = new FlowSource({ db: w.db, onProblem: () => undefined });
    const noChore: Flows = { flowFor: (projectId, name, repositoryId) => (name === "chore" ? { ok: false, problem: "no chore flow" } as never : source.flowFor(projectId, name, repositoryId)) };
    const settings = new ProjectSettings({ db: w.db, onProblem: () => undefined });
    const reader = new PrReader({
      db: w.db, clock: w.clock, audit: w.core.audit, ledger: w.ledger, flows: noChore, settings: (id) => settings.forProject(id),
      delivery: w.delivery, github: new GhGitHub(w.ghExec), tips: ghTipReader(w.ghExec), pause: async () => undefined, onProblem: () => undefined,
    });
    await reader.start();
    await reader.readNow("acme/widget");
    const [item] = w.ledger.list().filter((one) => one.origin?.startsWith("red:"));
    expect(item).toMatchObject({ flow: "code", node: "triage" });
    expect(item!.request).not.toContain("pull request of its own");
  });
});
