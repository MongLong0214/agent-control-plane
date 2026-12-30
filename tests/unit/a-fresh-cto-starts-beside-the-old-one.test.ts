import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { type CtoPorts, type CtoRecord, type HandoverStore, openHandoverStore, runCtoCommand } from "../../src/cli/cto-command.ts";
import { allow, deny } from "../../src/core/errors.ts";
import { resumeNoticeFileOf } from "../../src/cto/handover-resume.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { Db } from "../../src/db/database.ts";
import {
  BUZZ_CHANNEL_SERVER, CHANNEL_DEV_FLAG, CHANNEL_REGISTERED_LINE, ctoHandoffFile, freshSocketOf, launchFolderTrust,
} from "../../src/runtime/cto-channel-launch.ts";
import { at, backgroundAgent, owner, said, transcriptLines } from "../helpers/claude-transcript.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * `agentctl cto relaunch --fresh --apply` with the two conversations overlapping (PRD §9.2 A): the new conversation is
 * started in its own tmux session with its own messaging socket while the old process runs on, nothing waits for the
 * old one's jobs and nothing stops it, and the role moves when the new one claims. A start that fails at any step
 * leaves the old one with the role. The handoff is optional and never cut. The host (process table, tmux, the
 * daemon's records) is stated by the test; the handover records are a real database.
 */

const PROJECT = "proj";
const OLD = "55555555-5555-4555-8555-555555555555";
const ACTOR = "a".repeat(64);
const ROOM = "843af167-67ce-48d8-8ed8-605252611cbc";
const OLD_PID = 900_100;
const token = (pid: number): string => `test-token:${pid}`;

type Failure = "tmux" | "channel" | "claim" | "one-cto" | null;

const host = (input: { handoff?: string | null; fail?: Failure; conversation?: string; jobs?: boolean } = {}) => {
  const home = tempDir("acp-fresh-overlap-");
  const stateDir = join(home, "state");
  const cwd = join(home, "work");
  for (const dir of [stateDir, cwd]) mkdirSync(dir, { recursive: true });
  new Db(join(stateDir, "state.sqlite")).close();
  const conversation = input.conversation ?? OLD;
  if (input.handoff !== null) {
    mkdirSync(dirname(ctoHandoffFile(home, PROJECT)), { recursive: true });
    writeFileSync(ctoHandoffFile(home, PROJECT), input.handoff ?? "Goal: ship the parser.");
  }
  const transcripts = join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(transcripts, { recursive: true });
  const base = Date.parse("2026-12-30T00:00:00Z");
  writeFileSync(join(transcripts, `${conversation}.jsonl`), transcriptLines([
    owner(at(base, 0), "owner: keep the render going"),
    ...(input.jobs === false ? [] : backgroundAgent(at(base, 1), "toolu_agent", "a1b2c3d4", "Review the parser", "review it")),
    said(at(base, 2), "working"),
  ]));
  let record: CtoRecord = {
    projectId: PROJECT, name: PROJECT, retiredAt: null, kind: "canonical", repositories: [], conversation, generation: 4,
    session: { pid: OLD_PID, startedAt: token(OLD_PID), workdir: cwd }, room: ROOM, actorId: ACTOR, resident: null, lastBuzzAt: null,
  };
  let pending: { from: string; to: string } | null = null;
  const alive = new Map<number, string[]>([[OLD_PID, ["/opt/claude/claude", "--resume", conversation, CHANNEL_DEV_FLAG, `server:${BUZZ_CHANNEL_SERVER}`,
    "--name", "proj CTO", "--messaging-socket-path", "/s/old.sock", "--permission-mode", "bypassPermissions"]]]);
  const sessions = new Set<string>(["acp-old"]);
  const seen = { lines: [] as Record<string, unknown>[], runs: [] as string[][], signals: [] as number[] };
  let handovers!: HandoverStore;
  const launcher = join(stateDir, `cto-launch-${PROJECT}.sh`);
  let nextPid = 900_200;
  let clock = Date.now();
  const uid = process.getuid?.() ?? 0;
  const ports: CtoPorts = {
    home, stateDir, databasePath: join(stateDir, "state.sqlite"),
    env: { ACP_CLAUDE_BINARY: "/opt/claude/claude", ACP_CTO_FRESH_DETACHED: "1", ACP_CLAUDE_TMP_ROOT: join(home, "tmp") },
    operator: {
      request: async (method, params) => {
        if (method !== "canonicalCto.transfer") return allow(ReasonCode.OK, {});
        if (pending !== null) return deny(ReasonCode.CONFLICT, "another transfer of this project is pending", {});
        pending = { from: String(params!["fromSessionUuid"]), to: String(params!["toSessionUuid"]) };
        return allow(ReasonCode.OK, {});
      },
    },
    state: {
      projects: () => [record], project: () => record, openRuns: () => [],
      roleScope: () => ({
        projectId: PROJECT, conversationIds: [conversation, ...(pending ? [pending.to] : [])], checkouts: [cwd],
        bound: record.session?.pid ? [{ pid: record.session.pid, startedAt: record.session.startedAt }] : [],
        finishing: handovers.unfinished(PROJECT).flatMap((row) => (row.pid !== null && row.startToken !== null ? [{ pid: row.pid, startedAt: row.startToken }] : [])),
      }),
      pendingTransfer: () => pending,
      ledger: () => ({ items: [{ id: 3, title: "Parser", node: "build", flow: "code", pr: null, due: null }], steps: [] }),
    },
    run: (bin, args) => {
      seen.runs.push([bin, ...args]);
      if (bin !== "tmux") return { status: bin === ports.env["ACP_CLAUDE_BINARY"] ? 0 : 1, stdout: "", stderr: "" };
      const [verb] = args;
      if (verb === "has-session") return { status: sessions.has(String(args[2]).replace(/^=/, "")) ? 0 : 1, stdout: "", stderr: "" };
      if (verb === "list-panes") return { status: 0, stdout: `${OLD_PID} %3\n`, stderr: "" };
      if (verb === "kill-session") { sessions.delete(String(args[2]).replace(/^=/, "")); return { status: 0, stdout: "", stderr: "" }; }
      if (verb === "new-session") {
        if (input.fail === "tmux") return { status: 1, stdout: "", stderr: "tmux: server exited" };
        sessions.add(String(args[args.indexOf("-s") + 1]));
        const recorded = JSON.parse(readFileSync(launcher, "utf8").split("\n").find((l) => l.startsWith("# cto-launch: "))!.slice("# cto-launch: ".length)) as { resume: string[] };
        const pid = nextPid++;
        alive.set(pid, ["/opt/claude/claude", ...recorded.resume.slice(0, 2), CHANNEL_DEV_FLAG, `server:${BUZZ_CHANNEL_SERVER}`]);
        // The new claude's acp-cto entry claims: the role and its session move to it, and the transfer is consumed.
        if (input.fail !== "claim" && input.fail !== "channel") {
          record = { ...record, conversation: recorded.resume[1]!, generation: (record.generation ?? 0) + 1, session: { pid, startedAt: token(pid), workdir: cwd } };
          pending = null;
        }
        return { status: 0, stdout: "%5\n", stderr: "" };
      }
      if (verb === "display-message") {
        const format = args.at(-1);
        return { status: 0, stdout: format === "#{pane_id}" ? "%5\n" : `${launcher}\n`, stderr: "" };
      }
      if (verb === "capture-pane") return { status: 0, stdout: input.fail === "channel" ? "Select login method:\nEnter to confirm · Esc to cancel" : `${CHANNEL_REGISTERED_LINE} · restart`, stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    },
    ctoProcesses: {
      table: async () => [
        { pid: process.pid, ppid: 1, uid, startedAt: "Wed Dec 30 00:00:00 2026", command: "node agentctl" },
        ...[...alive.keys()].map((pid) => ({ pid, ppid: 1, uid, startedAt: "Wed Dec 30 00:00:00 2026", command: alive.get(pid)!.join(" ") })),
        ...(input.fail === "one-cto" ? [{ pid: 900_300, ppid: 1, uid, startedAt: "Wed Dec 30 00:00:00 2026", command: `/opt/claude/claude --resume ${conversation}` }] : []),
      ],
      argv: (pid) => alive.get(pid) ?? (pid === 900_300 ? ["/opt/claude/claude", "--resume", conversation] : null),
      cwds: async (pids) => new Map(pids.map((pid) => [pid, cwd])),
      tmuxPanes: async () => new Map(),
      alive: (pid) => alive.has(pid) || (input.fail === "one-cto" && pid === 900_300),
      startToken: (pid) => (alive.has(pid) || (input.fail === "one-cto" && pid === 900_300) ? token(pid) : null),
    },
    startToken: (pid) => (alive.has(pid) ? token(pid) : null),
    kernelGone: (pid) => !alive.has(pid),
    signal: (pid) => { seen.signals.push(pid); alive.delete(pid); },
    files: {
      exists: existsSync,
      read: (path) => readFileSync(path, "utf8"),
      replace: (path, body, mode = 0o600) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body, { mode }); },
      move: (from, to) => { mkdirSync(dirname(to), { recursive: true }); renameSync(from, to); },
      remove: (path) => rmSync(path, { recursive: true, force: true }),
      mtimeMs: (path) => { try { return statSync(path).mtimeMs; } catch { return null; } },
      real: (path) => { try { const real = realpathSync(path); return { path: real, directory: statSync(real).isDirectory() }; } catch { return null; } },
    },
    publicKeyOf: () => ACTOR,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    newUuid: () => randomUUID(),
    write: (line) => { seen.lines.push(line); },
    node: process.execPath,
    scripts: { provisioner: null },
  };
  const ready = async (): Promise<CtoPorts> => {
    handovers = await openHandoverStore(join(stateDir, "state.sqlite"));
    ports.handovers = handovers;
    return ports;
  };
  const launched = (): string[] => {
    const line = readFileSync(launcher, "utf8").split("\n").find((l) => l.startsWith("# cto-launch: "))!;
    return (JSON.parse(line.slice("# cto-launch: ".length)) as { resume: string[] }).resume;
  };
  return { home, stateDir, cwd, ports, ready, seen, launched, record: () => record, pending: () => pending, sessions, alive, handovers: () => handovers };
};

const step = (lines: Record<string, unknown>[], id: string) => lines.filter((line) => line["step"] === id).at(-1);
const FRESH = ["relaunch", PROJECT, "--fresh", "--apply"];

describe("relaunch --fresh with the two conversations overlapping", () => {
  it("takes the record's time before the transcript is read: what the owner writes while the file is put together falls after it", async () => {
    const h = host();
    const ports = await h.ready();
    const transcript = join(h.home, ".claude", "projects", h.cwd.replace(/[^A-Za-z0-9]/g, "-"), `${OLD}.jsonl`);
    const ledger = ports.state.ledger!;
    let written: string | null = null;
    ports.state.ledger = (project) => {
      // Read after the transcript: the owner types meanwhile.
      if (written === null) {
        void ports.sleep(5_000);
        written = new Date(ports.now()).toISOString();
        appendFileSync(transcript, transcriptLines([owner(written, "배포는 내일로 미뤄")]));
        void ports.sleep(5_000);
      }
      return ledger(project);
    };
    expect(await runCtoCommand(FRESH, ports)).toBe(0);
    const row = h.handovers().get(OLD)!;
    expect(written).not.toBeNull();
    expect(readFileSync(join(h.stateDir, "handover", OLD, "handover.md"), "utf8")).not.toContain("배포는 내일로 미뤄");
    // The daemon forwards what is later than the record's time; this message is.
    expect(Date.parse(row.createdAt)).toBeLessThan(Date.parse(written!));
  });

  it("starts the new conversation in its own tmux session and socket beside the old one, stops nothing, and the role moves to it", async () => {
    const h = host();
    expect(await runCtoCommand(FRESH, await h.ready())).toBe(0);
    const next = h.record().conversation!;
    expect(next).not.toBe(OLD);
    // The old process was never signalled, and no step waited for its subagent.
    expect(h.seen.signals).toEqual([]);
    expect(h.alive.has(OLD_PID)).toBe(true);
    expect(h.seen.lines.map((line) => line["step"]).filter(Boolean)).toEqual(
      ["transfer", "record", "handoff-aside", "trust", "channel", "one-cto", "launcher", "mcp", "launch", "claimed", "moved"]);
    const resume = h.launched();
    expect(resume.slice(0, 2)).toEqual(["--session-id", next]);
    expect(resume).toContain(freshSocketOf(h.stateDir, PROJECT, next));
    expect(resume).not.toContain("/s/old.sock");
    expect(h.seen.runs.find((run) => run[1] === "new-session")).toContain(`cto-${PROJECT}-${next.slice(0, 8)}`);
    expect(h.sessions.has("acp-old")).toBe(true);
    // The first prompt names the file that holds the handoff with what ACP read, and the old one's address for the one check.
    const file = join(h.stateDir, "handover", OLD, "handover.md");
    expect(resume.at(-1)!).toContain(`Read all of ${file} before anything else`);
    expect(resume.at(-1)!).toContain("SendMessage to uds:/s/old.sock");
    const handover = readFileSync(file, "utf8");
    expect(handover).toContain("Goal: ship the parser.");
    expect(handover).toContain("owner: keep the render going");
    expect(handover).toContain("subagent toolu_agent (task a1b2c3d4): Review the parser");
    expect(handover).toContain("w3 at build (code)");
    // The old conversation is recorded as finishing, with the role moved; the handoff went into its folder.
    const row = h.handovers().get(OLD)!;
    expect(row).toMatchObject({ next, pid: OLD_PID, startToken: token(OLD_PID), tmux: "%3", socket: "/s/old.sock", open: ["toolu_agent"] });
    expect(row.movedAt).not.toBeNull();
    expect(existsSync(ctoHandoffFile(h.home, PROJECT))).toBe(false);
    expect(readdirSync(join(h.stateDir, "handover", OLD)).some((name) => name.startsWith("handoff-"))).toBe(true);
    // The untrusted folder was registered as trusted before the launch.
    expect(launchFolderTrust(h.cwd, { home: h.home, env: {} }).trusted).toBe(true);
    // No operator token was read or needed.
    expect(h.ports.env["ACP_OPERATOR_TOKEN"]).toBeUndefined();
  });

  it("the started process carries ACP_PROJECT_ID, so its subagents, jobs and Codex runs inherit whose work they are", async () => {
    const h = host();
    const fake = join(h.home, "claude");
    writeFileSync(fake, `#!/bin/sh\nprintf '%s' "$ACP_PROJECT_ID" > '${join(h.home, "seen-project")}'\n`, { mode: 0o755 });
    (h.ports.env as Record<string, string>)["ACP_CLAUDE_BINARY"] = fake;
    expect(await runCtoCommand(FRESH, await h.ready())).toBe(0);
    const started = spawnSync("/bin/sh", [join(h.stateDir, `cto-launch-${PROJECT}.sh`)], { env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: h.home } });
    expect(started.status).toBe(0);
    expect(readFileSync(join(h.home, "seen-project"), "utf8")).toBe(PROJECT);
  });

  it.each([["tmux", "launch"], ["channel", "launch"], ["claim", "claimed"], ["one-cto", "one-cto"]] as const)(
    "a start that fails at %s leaves the old conversation with the role and nothing changed for it", async (fail, at) => {
      const h = host({ fail });
      expect(await runCtoCommand(FRESH, await h.ready())).toBe(1);
      expect(step(h.seen.lines, at)).toMatchObject({ result: "failed" });
      expect(h.record()).toMatchObject({ conversation: OLD, session: { pid: OLD_PID } });
      expect(h.seen.signals.filter((pid) => pid === OLD_PID)).toEqual([]);
      expect(h.alive.has(OLD_PID)).toBe(true);
      expect(h.handovers().get(OLD)).toBeNull();
      expect([...h.sessions]).toEqual(["acp-old"]);
    });

  it.each([
    ["missing", null, "There is none: the old CTO wrote no"],
    ["empty", "   ", "is empty"],
  ])("a %s handoff does not stop the switch: what ACP reads is written anyway", async (_name, handoff, says) => {
    const h = host({ handoff });
    expect(await runCtoCommand(FRESH, await h.ready())).toBe(0);
    const handover = readFileSync(join(h.stateDir, "handover", OLD, "handover.md"), "utf8");
    expect(handover).toContain(says);
    expect(handover).toContain("owner: keep the render going");
    expect(h.launched().at(-1)!).not.toContain("keep the render going");
  });

  it("a 300 KB handoff: its beginning in the first file the prompt names, the whole beside it", async () => {
    const big = `Goal line one\n${Array.from({ length: 6_000 }, (_, n) => `line ${n} ${"x".repeat(40)}`).join("\n")}\nTHE LAST LINE`;
    expect(Buffer.byteLength(big)).toBeGreaterThan(290_000);
    const h = host({ handoff: big });
    expect(await runCtoCommand(FRESH, await h.ready())).toBe(0);
    const prompt = h.launched().at(-1)!;
    const file = join(h.stateDir, "handover", OLD, "handover.md");
    expect(prompt).toContain(`Read all of ${file} before anything else`);
    expect(prompt).not.toContain("Goal line one");
    expect(readFileSync(file, "utf8")).toContain("Goal line one");
    expect(readFileSync(file, "utf8").length).toBeLessThanOrEqual(40_000);
    expect(readFileSync(join(h.stateDir, "handover", OLD, "handover-handoff.md"), "utf8")).toContain(big);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("a second switch while the first old conversation still finishes is allowed: both are followed", async () => {
    const h = host();
    const ports = await h.ready();
    expect(await runCtoCommand(FRESH, ports)).toBe(0);
    const first = h.record().conversation!;
    // The first new conversation now holds the role; it is replaced in turn while the oldest still runs.
    expect(await runCtoCommand(FRESH, ports)).toBe(0);
    const second = h.record().conversation!;
    expect(new Set([OLD, first, second]).size).toBe(3);
    expect(h.handovers().unfinished(PROJECT).map((row) => [row.conversation, row.next])).toEqual([[OLD, first], [first, second]]);
    expect(h.handovers().get(first)!.movedAt).not.toBeNull();
    expect(h.seen.signals).toEqual([]);
  });

  it("a plain relaunch after a crash resumes the conversation with what its previous process left unfinished as its first message, in a file the command line names", async () => {
    const h = host();
    h.alive.delete(OLD_PID);
    expect(await runCtoCommand(["relaunch", PROJECT, "--apply"], await h.ready())).toBe(0);
    const resume = h.launched();
    expect(resume.slice(0, 2)).toEqual(["--resume", OLD]);
    const file = resumeNoticeFileOf(h.stateDir, OLD);
    expect(resume.at(-1)).toContain("ACP handover: this conversation was resumed in a new process");
    expect(resume.at(-1)).toContain(file);
    // What the subagent was asked and did is private: in the 0600 file, never on a command line any process can read.
    const launcherText = readFileSync(join(h.stateDir, `cto-launch-${PROJECT}.sh`), "utf8");
    for (const text of [resume.join(" "), launcherText]) {
      expect(text).not.toContain("Review the parser");
      expect(text).not.toContain("review it");
    }
    expect(readFileSync(file, "utf8")).toContain("subagent toolu_agent (task a1b2c3d4): Review the parser");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("a relaunch whose notice cannot be written stops before the stop, and the running CTO is left alone", async () => {
    const h = host();
    // The notices' folder cannot be made: a file has its name.
    writeFileSync(join(h.stateDir, "resume"), "occupied");
    expect(await runCtoCommand(["relaunch", PROJECT, "--apply"], await h.ready())).toBe(1);
    expect(step(h.seen.lines, "launcher")).toMatchObject({ result: "failed" });
    expect(JSON.stringify(step(h.seen.lines, "launcher"))).toContain("the resume notice cannot be written");
    expect(h.seen.signals).toEqual([]);
    expect(h.alive.has(OLD_PID)).toBe(true);
  });

  it("a relaunch refused before its stop leaves the running process's notice as it was", async () => {
    const h = host();
    h.alive.delete(OLD_PID);
    const ports = await h.ready();
    expect(await runCtoCommand(["relaunch", PROJECT, "--apply"], ports)).toBe(0);
    const file = resumeNoticeFileOf(h.stateDir, OLD);
    expect(h.launched().at(-1)).toContain(file);
    // The started process reads its notice and starts a job of its own, which is alive.
    const base = Date.parse("2026-12-30T00:00:00Z");
    appendFileSync(join(h.home, ".claude", "projects", h.cwd.replace(/[^A-Za-z0-9]/g, "-"), `${OLD}.jsonl`), transcriptLines([
      owner(at(base, 3), h.launched().at(-1)!), ...backgroundAgent(at(base, 4), "toolu_live", "e5f6a7b8", "Live job", "still running")]));
    const run = ports.run;
    ports.run = (bin, args, options) => (args[0] === "mcp" && args[1] === "add" ? { status: 1, stdout: "", stderr: "mcp add failed" } : run(bin, args, options));
    expect(await runCtoCommand(["relaunch", PROJECT, "--apply"], ports)).toBe(1);
    expect(h.seen.signals).toEqual([]);
    expect(readFileSync(file, "utf8")).toContain("Review the parser");
    expect(readFileSync(file, "utf8")).not.toContain("Live job");
  });
});
