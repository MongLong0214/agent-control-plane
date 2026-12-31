import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resumeNotice } from "../../src/cto/handover-resume.ts";
import { at, owner, transcriptLines } from "../helpers/claude-transcript.ts";

const dir = mkdtempSync(".resume-");
try {
  const file = dir + "/old.jsonl";
  writeFileSync(file, transcriptLines([
    { type: "queue-operation", operation: "enqueue", timestamp: at(0, 1), content: "/model sonnet" },
    { type: "queue-operation", operation: "enqueue", timestamp: at(0, 2), content: "/model opus" },
    { type: "queue-operation", operation: "dequeue", timestamp: at(0, 3) },
    owner(at(0, 3), "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>"),
    owner(at(0, 4), "<local-command-stdout>Set model to opus</local-command-stdout>"),
  ]));
  assert.doesNotMatch(resumeNotice(file, "p") ?? "", /\/model opus/);
} finally {
  rmSync(dir, { recursive: true });
}
