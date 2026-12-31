import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resumeNotice } from "../../src/cto/handover-resume.ts";
import { at, owner, said, transcriptLines } from "../helpers/claude-transcript.ts";

const dir = mkdtempSync(".resume-");
try {
  const file = dir + "/old.jsonl";
  const prompt = "You are the CTO reviewing this release. Do not deploy until I approve.";
  writeFileSync(file, transcriptLines([
    owner(at(0, 1), "Check the release"),
    said(at(0, 2), "Checking CI", "tool_use"),
    { type: "queue-operation", operation: "enqueue", timestamp: at(0, 3) },
    { type: "attachment", timestamp: at(0, 3), attachment: { type: "queued_command", origin: { kind: "human" }, prompt } },
  ]));
  const notice = resumeNotice(file, "p") ?? "";
  assert.ok(notice.includes(prompt), notice);
} finally {
  rmSync(dir, { recursive: true });
}
