import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { createCtoPorts, runCtoCommand } from "../../src/cli/cto-command.ts";
import { ctoWorkMethods } from "../../src/cto/handover-daemon.ts";
import { canonicalCtoFixture, CLAUDE_TOKEN, CONVERSATION, PROJECT } from "../helpers/canonical-cto-reattach.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

process.env["HOME"] = tempDir();
afterAll(cleanupTempDirs);

it("does not launch a resident for a transfer withdrawn before the CLI gets the reply", async () => {
  const { h } = canonicalCtoFixture();
  h.cp.db.run("INSERT INTO canonical_session_entitlements (session_uuid, project_id, buzz_actor_id, buzz_address) VALUES (?, ?, ?, ?)",
    [CONVERSATION, PROJECT, "a".repeat(64), "room"]);
  const ports = await createCtoPorts({ databasePath: h.cp.config.databasePath,
    env: { HOME: h.root, ACP_CLAUDE_TMP_ROOT: h.root, ACP_CTO_FRESH_DETACHED: "1" } });
  const handle = ctoWorkMethods(h.cp, { async handleOperatorRequest() { throw new Error("unexpected"); } }, "owner");
  const record = ports.state.project(PROJECT)!;
  ports.state.project = () => ({ ...record, kind: "resident", session: { ...record.session!, workdir: h.repoPath } });
  const request = join(h.root, ".claude", "watchers", "fleet", `acp-${PROJECT}.resident.json`);
  mkdirSync(dirname(request), { recursive: true });
  writeFileSync(request, JSON.stringify({ allocation: { sessionUuid: CONVERSATION } }));
  const withdrawn: string[] = [];
  ports.operator.request = async (method, params) => {
    const answer = await handle(method.replace("canonicalCto.", "cto."), params)!;
    if (method === "canonicalCto.transfer" && answer.allowed && (await handle("cto.cancelTransfer", params)!).allowed)
      withdrawn.push(String(params!.toSessionUuid));
    return answer;
  };
  ports.ctoProcesses.table = async () => [{ pid: process.pid, ppid: 1, uid: 0, startedAt: "now", command: "node" }];
  ports.ctoProcesses.tmuxPanes = async () => new Map();
  ports.startToken = () => CLAUDE_TOKEN;
  ports.signal = () => {};
  ports.write = () => {};
  ports.scripts.provisioner = "fixture";
  const launches: string[] = [];
  ports.run = (_bin, _args, options) => {
    const call = JSON.parse(options?.input ?? "{}");
    if (call.operation === "ensure-resident") launches.push(call.allocation.sessionUuid);
    return { status: 1, stdout: "", stderr: "unavailable" };
  };
  ports.runAsync = async () => ({ status: 1, stdout: "", stderr: "" });
  expect(await runCtoCommand(["relaunch", PROJECT, "--fresh", "--apply"], ports)).toBe(1);
  expect(withdrawn).toHaveLength(1);
  expect(ports.state.pendingTransfer(PROJECT)).toBeNull();
  expect(launches).not.toContain(withdrawn[0]);
});
