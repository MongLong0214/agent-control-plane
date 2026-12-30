import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { HandoverFollower } from "../../src/cto/handover-follow.ts";
import { canonicalCtoFixture, CONVERSATION, OTHER_CONVERSATION, PROJECT } from "../helpers/canonical-cto-reattach.ts";
import { at, backgroundAgent, notification, notified, said, tool, transcriptLines, type Entry } from "../helpers/claude-transcript.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

process.env["HOME"] = tempDir();
afterAll(cleanupTempDirs);

async function notices(events: Entry[], last: Entry, alive: boolean) {
  const { h } = canonicalCtoFixture();
  const { db, outbox } = h.cp;
  const file = join(h.root, "old.jsonl");
  writeFileSync(file, transcriptLines([...backgroundAgent(at(0, 0), "job", "abc12345", "review", "check"), ...events]));
  const dir = join(h.root, "old", "subagents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "agent-abc12345.jsonl"), transcriptLines([last]));
  db.run(`INSERT INTO cto_handovers (conversation, project_id, next_conversation, transcript, created_at, moved_at, open_json, pid, start_token)
    VALUES (?, ?, ?, ?, ?, ?, '["job"]', 100, 'old')`, [OTHER_CONVERSATION, PROJECT, CONVERSATION, file, at(0, 1), at(0, 2)]);
  for (let i = 0; i < 2; i++) {
    await new HandoverFollower({ db, outbox, stateDir: h.root, now: () => 600000, startToken: () => alive ? "old" : null, gone: () => !alive,
      ps: () => null, signal() {}, tmux: () => ({ status: 0 }), sleep: async () => {}, report(line) { throw new Error(line); } }).pass();
  }
  return db.all<{ payload_json: string }>("SELECT payload_json FROM outbox WHERE kind = 'CTO_NOTICE'").map(n => JSON.parse(n.payload_json).text as string);
}

it("keeps a reported failure when the old process dies without a final assistant turn", async () => {
  const texts = await notices([
    notified(at(0, 4), notification("job", "abc12345", "failed", "Review failed", "<result>quota exceeded during review</result>")),
  ], tool(at(0, 3), "t", "Bash", { command: "make" }), false);
  expect(texts.filter(t => t.includes("quota exceeded during review"))).toHaveLength(1);
});

it("keeps the final answer when the attempt to resume the subagent was denied", async () => {
  const texts = await notices([
    notified(at(0, 4), notification("job", "abc12345", "completed", "Review finished")),
    tool(at(0, 5), "send", "SendMessage", { to: "abc12345", message: "continue" }),
    { type: "user", timestamp: at(0, 5), message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "send", is_error: true, content: "Permission denied" },
    ] } },
  ], said(at(0, 3), "Do not release until CI passes"), true);
  expect(texts).toHaveLength(1);
  expect(texts[0]).toContain("Do not release until CI passes");
  expect(texts[0]).not.toContain("set going again");
});
