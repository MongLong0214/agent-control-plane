import { describe, expect, it } from "vitest";

import { type CtoPorts, type CtoRecord, runCtoCommand } from "../../src/cli/cto-command.ts";
import { parseProcessTable } from "../../src/cto/one-cto-per-project.ts";
import { BUZZ_CHANNEL_SERVER, CHANNEL_DEV_FLAG } from "../../src/runtime/cto-channel-launch.ts";

/**
 * On 2026-12-22 a stray `pkill` ended every MCP server of a running CTO. `cto list` read only the launch flag, so it
 * said the channel was attached while two CEO messages waited for that session.
 */
const PROJECT = "listed";
const CONVERSATION = "77777777-7777-4777-8777-777777777777";
const CLAUDE = 900_100;
const CHANNEL_SERVER = `/runtime/dist/bin/node /runtime/dist/cli/buzz-channel.js --project-id ${PROJECT}`;

const list = async (input: { flag: boolean; server: { ppid: number; command?: string } | null }) => {
  const argv = ["/opt/claude/claude", "--resume", CONVERSATION, ...(input.flag ? [CHANNEL_DEV_FLAG, `server:${BUZZ_CHANNEL_SERVER}`] : [])];
  const uid = process.getuid!();
  const startedAt = "Tue Dec 22 23:11:00 2026";
  const record: CtoRecord = {
    projectId: PROJECT, name: PROJECT, retiredAt: null, kind: "canonical", repositories: [], conversation: CONVERSATION, generation: 4,
    session: { pid: CLAUDE, startedAt, workdir: "/work" }, room: null, actorId: null, resident: null, lastBuzzAt: null,
  };
  const lines: Record<string, unknown>[] = [];
  const ports = {
    home: "/nowhere",
    state: {
      projects: () => [record],
      queuedMessages: () => ["msg_waiting"],
      roleScope: () => ({ projectId: PROJECT, conversationIds: [CONVERSATION], checkouts: [], bound: [] }),
    },
    ctoProcesses: {
      // The rows as `ps` prints them: macOS pads the start time, so blanks stand before the command.
      table: async () => parseProcessTable([
        [process.pid, 1, "node agentctl"], [CLAUDE, 1, argv.join(" ")],
        ...(input.server ? [[900_200, input.server.ppid, input.server.command ?? CHANNEL_SERVER]] : []),
      ].map(([pid, ppid, command]) => ` ${pid} ${ppid}   ${uid} S+   ${startedAt}     ${command}`).join("\n")),
      argv: (pid: number) => (pid === CLAUDE ? argv : null),
      cwds: async (pids: readonly number[]) => new Map(pids.map((pid) => [pid, "/work"])),
      tmuxPanes: async () => new Map<number, string>(),
      alive: () => true,
      startToken: () => null,
    },
    files: { exists: () => false },
    write: (line: Record<string, unknown>) => { lines.push(line); },
  } as unknown as CtoPorts;
  expect(await runCtoCommand(["list"], ports)).toBe(0);
  return (lines[0]!["ctos"] as Array<{ session: Array<{ channel: boolean }>; queuedMessages: string[] }>)[0]!;
};

describe("agentctl cto list", () => {
  it.each([
    { name: "the flag and its own channel server", flag: true, server: { ppid: CLAUDE }, channel: true },
    { name: "the flag and no channel server", flag: true, server: null, channel: false },
    { name: "the flag and another session's channel server", flag: true, server: { ppid: 900_300 }, channel: false },
    { name: "the flag and only a shell command that names the server", flag: true, server: { ppid: CLAUDE, command: `/bin/zsh -c pgrep -f '${CHANNEL_SERVER}'` }, channel: false },
    { name: "a channel server and no flag", flag: false, server: { ppid: CLAUDE }, channel: false },
  ])("a session with $name is listed with channel=$channel", async ({ flag, server, channel }) => {
    expect((await list({ flag, server })).session.map((one) => one.channel)).toEqual([channel]);
  });

  it("lists the messages still queued for the CTO", async () => {
    expect((await list({ flag: true, server: null })).queuedMessages).toEqual(["msg_waiting"]);
  });
});
