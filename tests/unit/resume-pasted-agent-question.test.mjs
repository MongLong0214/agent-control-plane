import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resumeNotice } from "../../src/cto/handover-resume.ts";
import { at, transcriptLines } from "../helpers/claude-transcript.ts";

const dir = mkdtempSync(".resume-");
try {
  const file = dir + "/old.jsonl";
  const question = "Why did the reviewer reject this change?";
  const content = '<agent-message from="reviewer">Rejected</agent-message>\n' + question;
  writeFileSync(file, transcriptLines([
    { type: "queue-operation", operation: "enqueue", timestamp: at(0, 1), content },
    { type: "queue-operation", operation: "dequeue", timestamp: at(0, 2) },
    { type: "user", timestamp: at(0, 2), message: { role: "user", content } },
  ]));
  const notice = resumeNotice(file, "p") ?? "";
  assert.ok(notice.includes(question), notice);
} finally {
  rmSync(dir, { recursive: true });
}
