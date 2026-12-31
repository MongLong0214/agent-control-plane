import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resumeNotice } from "../../src/cto/handover-resume.ts";
import { at, owner, said, transcriptLines } from "../helpers/claude-transcript.ts";

const dir = mkdtempSync(".resume-");
try {
  const file = dir + "/old.jsonl";
  writeFileSync(file, transcriptLines([
    said(at(0, 1), "Checking the block types", "tool_use"),
    { type: "queue-operation", operation: "enqueue", timestamp: at(0, 2) },
    { type: "queue-operation", operation: "dequeue", timestamp: at(0, 3) },
    owner(at(0, 3), "tool_result"),
    said(at(0, 4), "Updated the tool_result block."),
  ]));
  assert.equal(resumeNotice(file, "p"), null);
} finally {
  rmSync(dir, { recursive: true });
}
