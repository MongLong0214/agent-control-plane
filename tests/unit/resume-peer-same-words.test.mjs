import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resumeNotice } from "../../src/cto/handover-resume.ts";
import { at, said, transcriptLines } from "../helpers/claude-transcript.ts";

const dir = mkdtempSync(".resume-");
try {
  const file = dir + "/old.jsonl";
  const msg = from => '<cross-session-message from="' + from + '">Ready</cross-session-message>';
  const enqueue = (n, from) => ({ type: "queue-operation", operation: "enqueue", timestamp: at(0, n), content: msg(from) });
  writeFileSync(file, transcriptLines([
    enqueue(1, "uds:/qa.sock"), enqueue(2, "uds:/ops.sock"),
    { type: "attachment", timestamp: at(0, 2), attachment: { type: "queued_command",
      origin: { kind: "peer" }, prompt: msg("uds:/ops.sock") } },
    said(at(0, 3), "Ops confirmed"),
  ]));
  const notice = resumeNotice(file, "p") ?? "";
  assert.doesNotMatch(notice, /ops\.sock/);
} finally {
  rmSync(dir, { recursive: true });
}
