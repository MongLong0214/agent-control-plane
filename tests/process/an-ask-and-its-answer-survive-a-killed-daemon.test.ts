import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { isWithin, LIVE_STATE_ROOT } from "../helpers/live-state-root.ts";

/**
 * PRD §13.3 against a real daemon (`agentcpd` main) in a temporary state root, with a flow that exists only in this test and a
 * fake `hermes`: one question, one answer applied; an answer written before the question; one with an old number; no number with
 * one and with two questions open; the approved copy unchanged after the original changes. The daemon is killed before the
 * question is sent, while it is sent, after it was sent and after the answer. Never the real hermes, Telegram or state root.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const roots: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const RUNNER = `
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { main } from ${JSON.stringify(join(ROOT, "src/daemon/agentcpd.ts"))};
import { ControlPlane, defaultConfig } from ${JSON.stringify(join(ROOT, "src/app/control-plane.ts"))};
import { systemClock } from ${JSON.stringify(join(ROOT, "src/core/clock.ts"))};
import { Role, SessionLifecycle } from ${JSON.stringify(join(ROOT, "src/domain/types.ts"))};
import { ScriptedAdapter } from ${JSON.stringify(join(ROOT, "tests/helpers/scripted-adapter.ts"))};
import { HeadlessRuntimeDouble } from ${JSON.stringify(join(ROOT, "tests/helpers/headless-runtime.ts"))};

class StartupAdapter extends ScriptedAdapter { isProduction = true; }
const [mode, root] = process.argv.slice(2);
const stateRoot = join(root, ".agent-control-plane");
const config = {
  ...defaultConfig(stateRoot),
  adapters: [new HeadlessRuntimeDouble(systemClock, "claude"), new StartupAdapter(systemClock, "gpt")],
  ctoPreference: { provider: "claude", model: "scripted-cto", effort: null },
};

if (mode === "seed") {
  const credentials = join(stateRoot, "credentials");
  mkdirSync(credentials, { recursive: true, mode: 0o700 });
  chmodSync(credentials, 0o700);
  const key = join(credentials, "github-app.private-key.pem");
  writeFileSync(key, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }), { mode: 0o600 });
  writeFileSync(join(credentials, "github-app.env"), ["GITHUB_APP_ID=4586878", "GITHUB_APP_INSTALLATION_ID=153553922", "GITHUB_APP_PRIVATE_KEY_PATH=" + key].join("\\n"), { mode: 0o600 });
  // The one hermes setting, for notices and questions alike: the fake one.
  writeFileSync(join(stateRoot, "settings.json"), JSON.stringify({ hermes: process.env.FAKE_HERMES }));
  const cp = new ControlPlane(config);
  const project = cp.projects.register({ name: "work-test", projectId: "p1" });
  if (!project.allowed) throw new Error(project.message);
  const checkout = join(root, "checkout");
  const flows = join(checkout, ".agent-control-plane", "flows");
  mkdirSync(join(flows, "briefs"), { recursive: true });
  writeFileSync(join(flows, "briefs", "make.md"), "목표\\nmake the draft\\n");
  writeFileSync(join(flows, "briefs", "publish.md"), "목표\\npublish the approved draft\\n");
  writeFileSync(join(flows, "look.yaml"), [
    "flow: look",
    "start: make",
    "nodes:",
    "  make:    { kind: task, to: cto, brief: briefs/make.md, in: [request], maybe: [answer], sets: [draft_file], next: { ok: look } }",
    "  look:    { kind: ask, send: draft_file, sets: [approved_file], next: { good: publish, change: make } }",
    "  publish: { kind: task, to: cto, brief: briefs/publish.md, in: [approved_file], sets: [answer], next: { ok: done } }",
    "  done:    { kind: end, evidence: answer }",
    "",
  ].join("\\n"));
  // Not on GitHub, so its flow is read from the checkout.
  cp.db.run(
    "INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r1', 'local:widget', ?, 'p1', 'primary', ?)",
    [checkout, new Date().toISOString()],
  );
  const session = cp.sessions.create({ provider: "claude", model: "scripted-cto", effort: "high" });
  cp.sessions.transition(session.sessionId, SessionLifecycle.READY, "ask test cto");
  const bound = cp.bindings.bind({ role: Role.PRIMARY_CTO, projectId: "p1", sessionId: session.sessionId });
  if (!bound.allowed) throw new Error(bound.message);
  cp.close();
  process.stdout.write("seeded\\n");
} else {
  await main({ config, waitForShutdown: async () => { process.stdout.write("flow daemon ready\\n"); await new Promise(() => {}); } });
}
`;

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

const run = (args: string[], env: NodeJS.ProcessEnv, input?: string): Promise<Run> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", ...args], { cwd: ROOT, env, stdio: ["pipe", "pipe", "pipe"] });
    children.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ?? "");
  });

const startDaemon = async (runner: string, root: string, env: NodeJS.ProcessEnv): Promise<{ kill(): Promise<void>; output(): string }> => {
  const child = spawn(process.execPath, ["--import", "tsx", runner, "daemon", root], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let stdout = "";
  let stderr = "";
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the daemon did not start\n${stdout}\n${stderr}`)), 90_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes("flow daemon ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    void exited.then(() => {
      clearTimeout(timer);
      reject(new Error(`the daemon exited before it was ready\n${stdout}\n${stderr}`));
    });
  });
  return {
    kill: async () => {
      child.kill("SIGKILL");
      await exited;
    },
    output: () => `stdout:\n${stdout}\nstderr:\n${stderr}`,
  };
};

const until = async (what: string, check: () => boolean, detail: () => string, timeoutMs = 60_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen in ${timeoutMs / 1000}s\n${detail()}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
};

describe("a question to the owner and its answer (PRD §13.3)", () => {
  it("is sent once and answered once, across a daemon killed at every point", { timeout: 900_000 }, async () => {
    const root = mkdtempSync(join("/tmp", "acp-ask-"));
    roots.push(root);
    expect(isWithin(root, LIVE_STATE_ROOT)).toBe(false);
    const runner = join(root, "runner.mts");
    writeFileSync(runner, RUNNER);
    const hermesDir = join(root, "hermes");
    mkdirSync(hermesDir);
    const hermes = join(hermesDir, "hermes");
    writeFileSync(hermes, [
      "#!/bin/sh",
      `d=${JSON.stringify(hermesDir)}`,
      'sleep "$(cat "$d/sleep" 2>/dev/null || echo 0)"',
      '{ printf -- "--- %s\\n" "$*"; cat; } >> "$d/sent.log"',
      "",
    ].join("\n"));
    chmodSync(hermes, 0o755);
    const sends = (): string[] => (existsSync(join(hermesDir, "sent.log")) ? readFileSync(join(hermesDir, "sent.log"), "utf8").split(/^--- /mu).filter(Boolean) : []);
    const env: NodeJS.ProcessEnv = {
      ...process.env, HOME: root, USER: "ask-test-owner", FAKE_HERMES: hermes, PATH: `${hermesDir}:${process.env["PATH"] ?? ""}`,
      ACP_MCP_TOKEN: "ask-test-mcp-token", ACP_OPERATOR_TOKEN: "ask-test-operator-token", ACP_OPERATOR_ACTOR: "ask-test-owner", ACP_BUZZ_BINARY: "/usr/bin/false",
    };
    for (const name of [
      "ACP_STATE_DIR", "ACP_BUZZ_INGRESS_SECRET", "ACP_BUZZ_ALLOWED_ACTORS", "BUZZ_PRIVATE_KEY", "ACP_BUZZ_CHANNEL", "ACP_CANONICAL_SESSIONS_JSON",
      "ACP_CANONICAL_CTO_PEER_PROTOCOL", "ACP_CANONICAL_CTO_BUZZ_PURPOSE", "ACP_GITHUB_APP_ENV_FILE", "ACP_GITHUB_APP_PRIVATE_KEY_PATH", "ACP_OPERATOR_TOKEN_FILE",
      "GH_TOKEN", "GITHUB_TOKEN",
    ]) delete env[name];
    expect((await run([runner, "seed", root], env)).stdout).toContain("seeded");
    const cliEnv: NodeJS.ProcessEnv = { ...env, ACP_STATE_DIR: join(root, ".agent-control-plane") };
    delete cliEnv["ACP_OPERATOR_TOKEN"];
    const work = (args: string[], input?: string) => run([join(ROOT, "src/cli/agentctl.ts"), "work", ...args], cliEnv, input);
    const db = <T>(sql: string, params: unknown[] = []): T[] => {
      const handle = new Database(join(root, ".agent-control-plane", "state.sqlite"));
      try {
        return handle.prepare(sql).all(...params) as T[];
      } finally {
        handle.close();
      }
    };
    const askState = (step: string): string | undefined => db<{ state: string }>("SELECT state FROM work_effects WHERE step_id = ? AND kind = 'ask_owner'", [step])[0]?.state;
    const sentAt = (step: string): string => db<{ at: string }>("SELECT json_extract(input_json, '$.result.sentAt') AS at FROM work_effects WHERE step_id = ? AND kind = 'ask_owner'", [step])[0]!.at;
    const draft = join(root, "cover.txt");
    writeFileSync(draft, "version 1");

    // Killed before the question went: the effect is written with the step, and sent after the restart, once.
    let daemon = await startDaemon(runner, root, env);
    const added = await work(["add", "the cover", "--project", "work-test", "--flow", "look", "--request", "-"], "make the cover\n");
    expect(added.stdout, added.stderr).toContain("w1 open at make, open step w1.1");
    const made = await work(["done", "w1.1", "ok", "--set", `draft_file=${draft}`]);
    expect(made.stdout, made.stderr).toContain("w1 open at look, open step w1.2");
    await daemon.kill();
    daemon = await startDaemon(runner, root, env);
    await until("w1.2 sent", () => askState("w1.2") === "done", daemon.output);
    expect(sends()).toHaveLength(1);

    // Killed after it went: nothing goes again.
    await daemon.kill();
    daemon = await startDaemon(runner, root, env);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(sends()).toHaveLength(1);
    const first = sentAt("w1.2");
    const before = new Date(Date.parse(first) - 60_000).toISOString();
    const after = new Date(Date.parse(first) + 5_000).toISOString();

    // An answer written before the question was sent is not its answer, with a number or without one.
    const early = await work(["done", "w1.2", "good", "--written", before]);
    expect(early.stdout).toContain(`w1.2: the answer was written at ${before}, before the question was sent at ${first}; nothing changed`);
    const earlyNoNumber = await work(["answer", "good", "--written", before]);
    expect(earlyNoNumber.stdout).toContain(`Open questions: w1.2 "the cover" sent ${first}`);
    expect(db<{ node: string }>("SELECT node FROM work_items WHERE id = 1")[0]!.node).toBe("look");

    // Change, word for word, back to make; the same call again is answered and not applied twice.
    const change = await work(["done", "w1.2", "change", "--note", "제목을 더 크게, 배경은 흰색으로", "--written", after]);
    expect(change.stdout, change.stderr).toContain("w1 open at make, open step w1.3");
    const again = await work(["done", "w1.2", "change", "--note", "제목을 더 크게, 배경은 흰색으로", "--written", after]);
    expect(again.stdout).toContain("w1.2 was already closed with change");
    expect(again.stdout).toContain("open step w1.3");
    const shown = JSON.parse((await work(["show", "w1", "--json"])).stdout) as { vars: Record<string, unknown> };
    expect(shown.vars["answer"]).toBe("제목을 더 크게, 배경은 흰색으로");

    // The second question; the daemon is killed while hermes sends it.
    writeFileSync(draft, "version 2");
    writeFileSync(join(hermesDir, "sleep"), "4");
    expect((await work(["done", "w1.3", "ok", "--set", `draft_file=${draft}`])).stdout).toContain("open step w1.4");
    await until("w1.4 being sent", () => existsSync(join(root, ".agent-control-plane", "asks", "w1.4", "sending.json")), daemon.output);
    await daemon.kill();
    writeFileSync(join(hermesDir, "sleep"), "0");
    daemon = await startDaemon(runner, root, env);
    await until("w1.4 sent", () => askState("w1.4") === "done", daemon.output);
    expect(sends()).toHaveLength(2);
    writeFileSync(draft, "version 3");

    // An answer with the old number changes nothing and says what that step ended with.
    const old = await work(["done", "w1.2", "good"]);
    expect(old.stdout).toMatch(/w1\.2 is not open; it ended with change at \S+; the open step is w1\.4/u);

    // No number, one question open, written after it was sent: applied, to the copy that was shown.
    const written = new Date(Date.parse(sentAt("w1.4")) + 2_000).toISOString();
    const good = await work(["answer", "good", "--written", written]);
    expect(good.stdout, good.stderr).toContain("w1 open at publish, open step w1.5");
    const repeated = await work(["answer", "good", "--written", written]);
    expect(repeated.stdout).toContain("w1.4 was already closed with good");
    const copy = join(root, ".agent-control-plane", "asks", "w1.4", "files", "cover.txt");
    const approved = (JSON.parse((await work(["show", "w1", "--json", "--full"])).stdout) as { vars: Record<string, unknown> }).vars["approved_file"];
    expect(approved).toBe(copy);
    expect(readFileSync(copy, "utf8")).toBe("version 2");
    await daemon.kill();

    // Two questions open: nothing is applied, both are listed.
    daemon = await startDaemon(runner, root, env);
    for (const [item, title] of [["w2", "the poster"], ["w3", "the banner"]] as const) {
      expect((await work(["add", title, "--project", "work-test", "--flow", "look"])).stdout).toContain(`${item} open at make`);
      expect((await work(["done", `${item}.1`, "ok", "--set", `draft_file=${draft}`])).stdout).toContain(`${item} open at look`);
    }
    await until("w2.2 and w3.2 sent", () => askState("w2.2") === "done" && askState("w3.2") === "done", daemon.output);
    const two = await work(["answer", "good", "--written", new Date().toISOString()]);
    expect(two.stdout).toContain("2 questions to the owner are open; nothing changed");
    expect(two.stdout).toContain(`w2.2 "the poster" sent ${sentAt("w2.2")}`);
    expect(two.stdout).toContain(`w3.2 "the banner" sent ${sentAt("w3.2")}`);
    await daemon.kill();

    // After the answers, a restart sends nothing more.
    daemon = await startDaemon(runner, root, env);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await daemon.kill();
    const all = sends();
    expect(all).toHaveLength(4);
    expect(all.map((text) => /^send --to telegram --quiet\n(w\d+\.\d+)/u.exec(text)?.[1])).toEqual(["w1.2", "w1.4", "w2.2", "w3.2"]);
    expect(all[1]).toContain(`MEDIA:${copy}`);
    expect(all.some((text) => text.includes("다시 보냄"))).toBe(false);
    expect(db<{ node: string; state: string }>("SELECT node, state FROM work_items ORDER BY id")).toEqual([
      { node: "publish", state: "open" }, { node: "look", state: "open" }, { node: "look", state: "open" },
    ]);
  });
});
