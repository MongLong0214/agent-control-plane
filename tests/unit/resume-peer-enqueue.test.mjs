import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resumeNotice } from "../../src/cto/handover-resume.ts";
import { at, transcriptLines } from "../helpers/claude-transcript.ts";

const dir = mkdtempSync(".resume-");
try {
  const file = dir + "/old.jsonl";
  const content = 'Another Claude session sent a message:\n<cross-session-message from="uds:/ops.sock">Ship now</cross-session-message>';
  writeFileSync(file, transcriptLines([
    { type: "queue-operation", operation: "enqueue", timestamp: at(0, 1), content },
  ]));
  assert.doesNotMatch(resumeNotice(file, "p") ?? "", /owner typed[^]*Ship now/);
} finally {
  rmSync(dir, { recursive: true });
}
