import { afterAll, expect, it } from "vitest";
import { type CtoPorts, runCtoCommand } from "../../src/cli/cto-command.ts";
import { backgroundBash, tool, transcriptLines } from "../helpers/claude-transcript.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

process.env["HOME"] = tempDir();
afterAll(cleanupTempDirs);

it.each(["refused stop", "two log readers"])("leaves the other make after the first exits with %s", async scenario => {
  const dir = tempDir();
  const now = Date.now();
  const time = (secondsAgo: number) => new Date(now - secondsAgo * 1000).toISOString();
  const readers = scenario === "two log readers";
  const transcript = transcriptLines([
    ...backgroundBash(time(65), "first", "b1", "make", dir),
    ...backgroundBash(time(60), "second", "b2", "make", dir),
    ...(readers ? [
      ...backgroundBash(time(50), "reader", "b3", "tail -f " + dir + "/b1.output", dir),
      ...backgroundBash(time(40), "watch", "b4", "less +F " + dir + "/b1.output", dir),
    ] : [
      tool(time(1), "stop", "TaskStop", { task_id: "b1" }),
      { type: "user", timestamp: time(0), message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "stop", is_error: true, content: "Task b1 is not running" },
      ] } },
    ]),
  ]);
  const signals: number[] = [];
  const ports = {
    state: { project: () => ({ projectId: "p" }) },
    handovers: { unfinished: () => [{ pid: 100, startToken: "old", transcript: "t", movedAt: time(10) }] },
    files: { read: () => transcript }, startToken: () => "old", now: Date.now, write() {},
    run(bin: string, args: string[]) {
      if (bin.endsWith("lsof")) {
        const pids = args.includes(dir + "/b1.output") ? (readers ? [103, 104] : []) : args.includes(dir + "/b2.output") ? [102] : [];
        const stdout = pids.map(pid => args.includes("-t") ? pid + "\n" : "p" + pid + (pid === 102 ? "\nf1\naw" : "\nf3\nar") + "\n").join("");
        return { status: pids.length ? 0 : 1, stdout, stderr: "" };
      }
      const ps = ["102 100 01:00 /bin/sh -c source shell-snapshots/x && eval 'make'"];
      if (readers) ps.push(
        "103 100 00:50 /bin/sh -c source shell-snapshots/x && eval 'tail -f " + dir + "/b1.output'",
        "104 100 00:40 /bin/sh -c source shell-snapshots/x && eval 'less +F " + dir + "/b1.output'");
      return { status: 0, stdout: ps.join("\n"), stderr: "" };
    },
    signal(pid: number) { signals.push(pid); },
  } as unknown as CtoPorts;
  await runCtoCommand(["finish", "p", "--job", "first", "--apply"], ports);
  expect(signals).toEqual([]);
});
