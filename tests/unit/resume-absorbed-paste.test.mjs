import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resumeNotice } from "../../src/cto/handover-resume.ts";
import { at, notification, said, transcriptLines } from "../helpers/claude-transcript.ts";

const dir = mkdtempSync(".resume-");
try {
  const file = dir + "/old.jsonl";
  const prompt = notification("toolu_1", "t1", "failed", "CI failed") + "\nWhy did CI fail?";
  writeFileSync(file, transcriptLines([
    said(at(0, 1), "Working", "tool_use"),
    { type: "queue-operation", operation: "enqueue", timestamp: at(0, 2) },
    { type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", commandUuid: "c1", timestamp: at(0, 3), content: prompt },
    { type: "attachment", timestamp: at(0, 2), attachment: { type: "queued_command", source_uuid: "c1", origin: { kind: "human" }, prompt } },
  ]));
  const notice = resumeNotice(file, "p") ?? "";
  assert.ok(notice.includes("Why did CI fail?") || notice.includes(at(0, 2)), notice);
} finally {
  rmSync(dir, { recursive: true });
}
