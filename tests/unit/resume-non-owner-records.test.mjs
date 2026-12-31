import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resumeNotice } from "../../src/cto/handover-resume.ts";
import { at, owner, said, transcriptLines } from "../helpers/claude-transcript.ts";

const dir = mkdtempSync(".resume-");
try {
  const file = dir + "/old.jsonl";
  const summary = "This session is being continued from a previous conversation that ran out of context. Summary: Published build 42.";
  writeFileSync(file, transcriptLines([
    owner(at(0, 1), "Publish build 42"),
    said(at(0, 2), "Published"),
    { type: "system", subtype: "compact_boundary", timestamp: at(0, 3) },
    { ...owner(at(0, 3), summary), isCompactSummary: true },
    { type: "attachment", isSidechain: true, timestamp: at(0, 4),
      attachment: { type: "queued_command", prompt: "Check the release notes" } },
  ]));
  assert.doesNotMatch(resumeNotice(file, "p") ?? "", /Published build 42|Check the release notes/);
} finally {
  rmSync(dir, { recursive: true });
}
