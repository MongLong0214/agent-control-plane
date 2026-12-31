import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resumeNotice, resumeNoticePrompt } from "../../src/cto/handover-resume.ts";
import { at, owner, said, transcriptLines } from "../helpers/claude-transcript.ts";

const dir = mkdtempSync(".resume-");
try {
  const file = dir + "/old.jsonl";
  const content = "Deploy once";
  writeFileSync(file, transcriptLines([
    { type: "queue-operation", operation: "enqueue", timestamp: at(0, 1), content },
    owner(at(0, 2), resumeNoticePrompt(dir + "/resume.md")),
    said(at(0, 3), "Confirm deployment?"),
    owner(at(0, 3.5), "Check CI"),
    said(at(0, 3.6), "Checking", "tool_use"),
    { type: "queue-operation", operation: "enqueue", timestamp: at(0, 4), content },
    { type: "queue-operation", operation: "dequeue", timestamp: at(0, 5) },
    owner(at(0, 5), content),
    said(at(0, 6), "Deployed."),
  ]));
  assert.doesNotMatch(resumeNotice(file, "p") ?? "", /Deploy once/);
} finally {
  rmSync(dir, { recursive: true });
}
