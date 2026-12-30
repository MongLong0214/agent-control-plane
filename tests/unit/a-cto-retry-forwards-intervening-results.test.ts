import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { createCtoPorts, runCtoCommand } from "../../src/cli/cto-command.ts";
import { HandoverFollower } from "../../src/cto/handover-follow.ts";
import { CHANNEL_DEV_FLAG, ctoHandoffFile, firstPromptFileOf } from "../../src/runtime/cto-channel-launch.ts";
import { canonicalCtoFixture, CLAUDE_TOKEN, CONVERSATION as next, OTHER_CONVERSATION as old, PROJECT } from "../helpers/canonical-cto-reattach.ts";
import { at, backgroundBash, notification, notified, transcriptLines } from "../helpers/claude-transcript.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

process.env["HOME"] = tempDir();
afterAll(cleanupTempDirs);

it("still delivers a job result from between the first handover and a retry with updated notes", async () => {
  const { h } = canonicalCtoFixture();
  const { db, outbox } = h.cp;
  const p = await createCtoPorts({ databasePath: h.cp.config.databasePath,
    env: { HOME: h.root, ACP_CLAUDE_TMP_ROOT: h.root, ACP_CTO_FRESH_DETACHED: "1" } });
  const record = p.state.project(PROJECT)!;
  let claimed = false;
  p.state.project = () => ({ ...record, kind: "resident", conversation: claimed ? next : old,
    session: { pid: claimed ? 200 : 100, startedAt: CLAUDE_TOKEN, workdir: h.repoPath } });
  p.state.pendingTransfer = () => claimed ? null : { from: old, to: next };
  p.operator.request = async () => { throw new Error("unexpected transfer"); };
  p.ctoProcesses.table = async () => [{ pid: process.pid, ppid: 1, uid: 0, startedAt: "now", command: "node" }];
  p.ctoProcesses.tmuxPanes = async () => new Map();
  p.ctoProcesses.argv = async () => ["claude", CHANNEL_DEV_FLAG, "server:acp-buzz-channel"];
  p.startToken = () => CLAUDE_TOKEN;
  p.signal = () => {};
  p.write = () => {};
  p.now = () => 240000;
  p.sleep = async () => { throw new Error("claim missing"); };
  p.scripts.provisioner = "fixture";
  p.run = (_bin, _args, options) => {
    const call = JSON.parse(options?.input ?? "{}");
    if (call.operation === "ensure-resident") claimed = call.allocation.sessionUuid === next;
    return { status: claimed ? 0 : 1, stdout: "", stderr: "" };
  };
  p.runAsync = async () => ({ status: 1, stdout: "", stderr: "" });

  const transcript = join(h.root, ".claude", "projects", h.repoPath.replace(/[^A-Za-z0-9]/g, "-"), old + ".jsonl");
  const folder = join(p.stateDir, "handover", old);
  p.handovers!.record({ conversation: old, projectId: PROJECT, next, pid: 100, startToken: CLAUDE_TOKEN, tmux: null,
    transcript, socket: null, open: ["build"], createdAt: at(0, 1) });
  p.files.replace(firstPromptFileOf(p.stateDir, old), "Read the handover");
  p.files.replace(join(folder, "handover.md"), "Build is running");
  p.files.replace(join(folder, "handoff-60000.md"), "Check the build");
  p.files.replace(transcript, transcriptLines([
    ...backgroundBash(at(0, 0), "build", "b1", "make", h.root),
    notified(at(0, 2), notification("build", "b1", "failed", "make failed (exit code 2)", "<result>artifact missing</result>")),
  ]));
  p.files.replace(ctoHandoffFile(h.root, PROJECT), "Wait for approval");
  p.files.replace(join(h.root, ".claude", "watchers", "fleet", "acp-" + PROJECT + ".resident.json"),
    JSON.stringify({ allocation: { sessionUuid: old } }));
  expect(await runCtoCommand(["relaunch", PROJECT, "--fresh", "--apply"], p)).toBe(0);
  expect(claimed).toBe(true);
  await new HandoverFollower({ db, outbox, stateDir: p.stateDir, now: () => 300000, startToken: p.startToken, gone: () => false,
    ps: () => null, signal() {}, tmux: () => ({ status: 0 }), sleep: async () => {}, report(line) { throw new Error(line); } }).pass();
  const notices = db.all<{ payload_json: string }>("SELECT payload_json FROM outbox WHERE kind = 'CTO_NOTICE'");
  expect(notices.filter(n => n.payload_json.includes("artifact missing"))).toHaveLength(1);
});
