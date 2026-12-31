import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { daemonBuzzSigner } from "../../src/outbox/ceo-buzz-signer.ts";
import { BuzzCliTransport } from "../../src/buzz/buzz-adapter.ts";
import { holdSigningKey, signingKey } from "../../src/core/daemon-credentials.ts";
import { cleanEnv as examEnv, writeAtomically as examWrite } from "../../src/exam/proc.ts";
import { projectEnv } from "../../src/flow/project-path.ts";
import { cleanEnv as reviewEnv } from "../../src/flow/review/git.ts";
import { writeAtomically as reviewWrite } from "../../src/flow/review/jobs.ts";
import { ExecFileHostProjectProvisioner } from "../../src/runtime/host-project-provisioner.ts";

/**
 * On 2026-12-31 the key that signs in Buzz was found in the environment of every review by another company's model and in
 * the files the reviews keep. Nothing the daemon starts gets one of its credentials, whoever adds the next way to start one.
 */

const KEY = "11".repeat(32);
const CREDENTIALS = [
  "BUZZ_PRIVATE_KEY", "ACP_OPERATOR_TOKEN", "ACP_OPERATOR_TOKEN_FILE", "ACP_MCP_TOKEN", "ACP_BUZZ_INGRESS_SECRET", "ACP_HERMES_GATEWAY_API_KEY",
  "ACP_TELEGRAM_BOT_TOKEN", "ACP_TELEGRAM_EXTERNAL_SECRET", "GH_TOKEN", "GITHUB_TOKEN",
];

afterEach(() => {
  vi.unstubAllEnvs();
  holdSigningKey();
});

describe("the daemon's credentials stay with it", () => {
  it("gives none to a project's command, a review or an exam", () => {
    for (const name of CREDENTIALS) vi.stubEnv(name, KEY);
    vi.stubEnv("HOME", "/home/someone");
    vi.stubEnv("ACP_STATE_DIR", "/state");
    const command = projectEnv();
    for (const env of [command, reviewEnv(), examEnv()]) {
      expect(env["HOME"]).toBe("/home/someone");
      // What says where things are is no credential.
      if (env === command) expect(env["ACP_STATE_DIR"]).toBe("/state");
      expect(Object.values(env)).not.toContain(KEY);
    }
  });

  it("holds the signing key in its memory: what it starts with its own environment has none, and Buzz still signs", () => {
    vi.stubEnv("BUZZ_PRIVATE_KEY", KEY);
    holdSigningKey();
    expect(execFileSync("/bin/sh", ["-c", "echo ${BUZZ_PRIVATE_KEY:-none}"], { env: process.env, encoding: "utf8" }).trim()).toBe("none");
    expect(signingKey()).toBe(KEY);
    expect(new BuzzCliTransport().signer()).toBe(daemonBuzzSigner(KEY));
  });

  it("gives the signing key to the one host operation that signs with it, and no credential to the others", async () => {
    for (const name of CREDENTIALS) vi.stubEnv(name, KEY);
    holdSigningKey();
    const dir = mkdtempSync(join(tmpdir(), "acp-key-host-"));
    try {
      // Stands in for the provisioner: says which variables hold the key, and refuses.
      const script = join(dir, "host.mjs");
      writeFileSync(script, `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(dir, "got"))}, Object.keys(process.env).filter((name) => process.env[name] === ${JSON.stringify(KEY)}).join(","));
process.exit(1);`);
      const host = new ExecFileHostProjectProvisioner(script, dir, dir);
      const got = async (...call: Parameters<ExecFileHostProjectProvisioner["invoke"]>): Promise<string> => {
        await host.invoke(...call).catch(() => undefined);
        return readFileSync(join(dir, "got"), "utf8");
      };
      const project = { projectId: "p1" } as unknown as Parameters<ExecFileHostProjectProvisioner["invoke"]>[1];
      for (const operation of ["ensure-checkout", "ensure-buzz", "ensure-routing", "ensure-resident", "acknowledge-resident-exit", "observe", "verify-retire", "retire"] as const) expect(await got(operation, project), operation).toBe("");
      expect(await got("ensure-buzz", { mode: "ceo-route-signer" } as unknown as typeof project)).toBe("BUZZ_PRIVATE_KEY");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does so at the start of the real daemon", { timeout: 60_000 }, () => {
    const root = mkdtempSync(join("/tmp", "acp-key-"));
    try {
      const script = `
        const { main } = await import(${JSON.stringify(fileURLToPath(new URL("../../src/daemon/agentcpd.ts", import.meta.url)))});
        // main() ends with the daemon: it is up when it says so on stdout.
        let up; const said = new Promise((resolve) => { up = resolve; });
        const write = process.stdout.write.bind(process.stdout);
        process.stdout.write = (text, ...rest) => { if (String(text).includes('"started"')) up(); return write(text, ...rest); };
        void main();
        const { signingKey } = await import(${JSON.stringify(fileURLToPath(new URL("../../src/core/daemon-credentials.ts", import.meta.url)))});
        const { execFileSync } = await import("node:child_process");
        await said;
        console.log("CHILD " + execFileSync("/bin/sh", ["-c", "echo \${BUZZ_PRIVATE_KEY:-none}"], { env: process.env, encoding: "utf8" }).trim() + " HELD " + (signingKey() === ${JSON.stringify(KEY)}));
        process.kill(process.pid, "SIGTERM");`;
      const ran = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
        cwd: fileURLToPath(new URL("../..", import.meta.url)), encoding: "utf8", timeout: 50_000,
        env: {
          ...process.env, HOME: root, USER: "startup-owner", ACP_MCP_TOKEN: "startup-mcp-token", ACP_OPERATOR_TOKEN: "startup-operator-token",
          ACP_OPERATOR_ACTOR: "startup-owner", BUZZ_PRIVATE_KEY: KEY, ACP_BUZZ_INGRESS_SECRET: "startup-ingress-secret-0123456789abcdef",
          ACP_BUZZ_ALLOWED_ACTORS: "startup-actor", ACP_BUZZ_BINARY: "/usr/bin/false", ACP_STATE_DIR: undefined, ACP_BUZZ_CHANNEL: undefined,
        },
      });
      expect(ran.stdout, ran.stderr.slice(-2000)).toContain("CHILD none HELD true");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes a job's files for the owner's eyes only", () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-key-files-"));
    try {
      for (const [name, write] of [["review", reviewWrite], ["exam", examWrite]] as const) {
        write(join(dir, name), "{}");
        expect(existsSync(join(dir, name)) && (statSync(join(dir, name)).mode & 0o777)).toBe(0o600);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
