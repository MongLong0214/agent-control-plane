import { describe, expect, it } from "vitest";

import { assertNoOtherCtoProcess, type CtoProcessReader, type CtoRoleScope } from "../../src/cto/one-cto-per-project.ts";

/**
 * PRD §9.2 A.8: only the role's conversation id or its bound pid makes a second CTO. An interactive session in the same
 * folder is the owner's or a tool's, a process whose argv cannot be read elsewhere is skipped, and a conversation the role
 * moved away from that still finishes its jobs (`cto_handovers`) is not counted.
 */

const OLD = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";
const uid = process.getuid?.() ?? 0;
const row = (pid: number, command: string) => ({ pid, ppid: 1, uid, startedAt: "Wed Dec 30 00:00:00 2026", command });

const reader = (processes: Array<{ pid: number; argv: string[] | null }>): CtoProcessReader => ({
  table: async () => [row(process.pid, "node test"), ...processes.map((one) => row(one.pid, one.argv?.join(" ") ?? "/opt/claude/claude"))],
  argv: (pid) => processes.find((one) => one.pid === pid)?.argv ?? null,
  cwds: async (pids) => new Map(pids.map((pid) => [pid, "/work/project"])),
  tmuxPanes: async () => new Map(),
  alive: () => true,
  startToken: (pid) => `token:${pid}`,
});
const scope = (extra: Partial<CtoRoleScope> = {}): CtoRoleScope =>
  ({ projectId: "p", conversationIds: [OLD, NEW], checkouts: ["/work/project"], bound: [], ...extra });

describe("the one-CTO check", () => {
  it("does not count an interactive claude that only works in the project's folder", async () => {
    expect(await assertNoOtherCtoProcess(scope(), reader([{ pid: 900_001, argv: ["/opt/claude/claude", "--model", "x"] }]))).toEqual({ ok: true });
  });

  it("skips a claude-looking process whose argv cannot be read", async () => {
    expect(await assertNoOtherCtoProcess(scope(), reader([{ pid: 900_002, argv: null }]))).toEqual({ ok: true });
  });

  it("counts a process that names the role's conversation, and the bound pid", async () => {
    const named = await assertNoOtherCtoProcess(scope(), reader([{ pid: 900_003, argv: ["/opt/claude/claude", "--resume", NEW] }]));
    expect(named).toMatchObject({ ok: false, reasonCode: "CTO_ALREADY_RUNNING" });
    const bound = await assertNoOtherCtoProcess(scope({ bound: [{ pid: 900_004, startedAt: "token:900004" }] }), reader([{ pid: 900_004, argv: ["/bin/sh"] }]));
    expect(bound).toMatchObject({ ok: false, reasonCode: "CTO_ALREADY_RUNNING" });
  });

  it("does not count the finishing conversation's process while it has its recorded start, and counts a pid reused by another", async () => {
    const old = [{ pid: 900_005, argv: ["/opt/claude/claude", "--resume", OLD] }];
    expect(await assertNoOtherCtoProcess(scope({ finishing: [{ pid: 900_005, startedAt: "token:900005" }] }), reader(old))).toEqual({ ok: true });
    expect(await assertNoOtherCtoProcess(scope({ finishing: [{ pid: 900_005, startedAt: "token:another" }] }), reader(old)))
      .toMatchObject({ ok: false, reasonCode: "CTO_ALREADY_RUNNING" });
  });
});
