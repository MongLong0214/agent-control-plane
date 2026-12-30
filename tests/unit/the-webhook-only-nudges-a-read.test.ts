import { createHmac } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { request } from "node:http";
import { connect, createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { WebhookServer, configureRepositoryHook, webhookSecret, type GhInput } from "../../src/flow/webhook.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";
import { flowWorld } from "../helpers/flow-world.ts";

afterAll(cleanupTempDirs);

/**
 * The GitHub webhook over real HTTP (packet A5 §4): a signed request for a repository the engine reads makes one read, a
 * wrong signature, a foreign repository and a body over 5 MB make none, and it listens on 127.0.0.1 only. And the hook
 * itself, made through a fake `gh`: twice leaves one.
 */

const post = (port: number, path: string, body: Buffer | string, headers: Record<string, string> = {}): Promise<number> =>
  new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", () => resolve(-1));
    req.end(body);
  });

const signed = (secret: string, body: string): Record<string, string> => ({
  "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
  "x-github-event": "check_run",
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

describe("the webhook server", () => {
  it("reads once on a good signature, and nothing on a wrong one, a foreign repository, a 6 MB body or another path", async () => {
    const w = await flowWorld();
    const stateDir = tempDir("acp-webhook-");
    const problems: string[] = [];
    const server = new WebhookServer({ stateDir, readNow: (repository) => w.reader.readNow(repository), onProblem: (problem) => problems.push(problem) });
    await server.apply({ port: 0 });
    const port = server.port!;
    const secret = readFileSync(join(stateDir, "webhook.secret"), "utf8").trim();
    expect(statSync(join(stateDir, "webhook.secret")).mode & 0o777).toBe(0o600);
    const reads = () => w.count("api graphql");

    let before = reads();
    const good = JSON.stringify({ action: "completed", repository: { full_name: "acme/widget" }, sender: { login: "x" } });
    expect(await post(port, "/github", good, signed(secret, good))).toBe(202);
    await settle();
    // The repository query and the default branch.
    expect(reads() - before).toBe(2);

    before = reads();
    expect(await post(port, "/github", good, signed("not the secret", good))).toBe(403);
    expect(await post(port, "/github", good)).toBe(403);
    const foreign = JSON.stringify({ repository: { full_name: "stranger/repo" } });
    expect(await post(port, "/github", foreign, signed(secret, foreign))).toBe(202);
    const huge = Buffer.alloc(6 * 1024 * 1024, 0x20);
    expect([413, -1]).toContain(await post(port, "/github", huge, { "x-hub-signature-256": "sha256=00" }));
    expect(await post(port, "/other", good, signed(secret, good))).toBe(404);
    await settle();
    expect(reads() - before).toBe(0);
    expect(problems).toEqual([]);
    await server.stop();
  });

  it("listens on 127.0.0.1 only, moves with the settings, and says once that it cannot listen", async () => {
    const stateDir = tempDir("acp-webhook-");
    const problems: string[] = [];
    const server = new WebhookServer({ stateDir, readNow: async () => undefined, onProblem: (problem) => problems.push(problem) });
    await server.apply({ port: 0 });
    const first = server.port!;
    expect(first).toBeGreaterThan(0);
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const taken = (blocker.address() as { port: number }).port;
    await server.apply({ port: taken });
    await server.apply({ port: taken });
    expect(server.port).toBeNull();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`cannot listen on 127.0.0.1:${taken}`);
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    await server.apply({ port: taken });
    expect(server.port).toBe(taken);
    await server.apply(null);
    expect(server.port).toBeNull();
    // The secret is made once and kept.
    expect(webhookSecret(stateDir)).toBe(readFileSync(join(stateDir, "webhook.secret"), "utf8").trim());
  });

  it("is bound to the loopback address and to nothing else", async () => {
    const server = new WebhookServer({ stateDir: tempDir("acp-webhook-"), readNow: async () => undefined });
    await server.apply({ port: 0 });
    expect(server.host).toBe("127.0.0.1");
    expect(await post(server.port!, "/nothing", "{}")).toBe(404);
    // Another address of this machine does not reach it.
    const outside = Object.values(networkInterfaces()).flat().find((one) => one !== undefined && one.family === "IPv4" && !one.internal)?.address;
    if (outside !== undefined) {
      const reached = await new Promise<boolean>((resolve) => {
        const socket = connect({ host: outside, port: server.port! });
        socket.setTimeout(2_000, () => { socket.destroy(); resolve(false); });
        socket.once("connect", () => { socket.destroy(); resolve(true); });
        socket.once("error", () => resolve(false));
      });
      expect(reached).toBe(false);
    }
    await server.stop();
  });
});

describe("agentctl work webhook", () => {
  const fakeGh = () => {
    const hooks: { id: number; config: { url: string; secret?: string }; events: string[] }[] = [];
    const calls: { args: readonly string[]; input: string | undefined }[] = [];
    let next = 1;
    const gh: GhInput = async (args, input) => {
      calls.push({ args, input });
      const [, ...rest] = args;
      const method = rest[0] === "-X" ? rest[1]! : "GET";
      const path = rest[0] === "-X" ? rest[2]! : rest[0]!;
      const id = Number(/hooks\/(\d+)$/.exec(path)?.[1] ?? NaN);
      if (method === "GET") return { code: 0, stdout: JSON.stringify(hooks), stderr: "" };
      if (method === "DELETE") {
        hooks.splice(hooks.findIndex((hook) => hook.id === id), 1);
        return { code: 0, stdout: "", stderr: "" };
      }
      const body = JSON.parse(input ?? "{}") as { config: { url: string; secret: string }; events: string[] };
      if (method === "POST") hooks.push({ id: next++, config: body.config, events: body.events });
      else Object.assign(hooks.find((hook) => hook.id === id)!, { config: body.config, events: body.events });
      return { code: 0, stdout: "{}", stderr: "" };
    };
    return { gh, hooks, calls };
  };

  it("creates the hook, updates it on a second run leaving one, removes extras and removes it, the secret never on a command line", async () => {
    const { gh, hooks, calls } = fakeGh();
    const options = { repository: "acme/widget", url: "https://box.example.ts.net:8443/github", secret: "s3cret", remove: false };
    expect(await configureRepositoryHook(gh, options)).toMatchObject({ ok: true, did: expect.stringContaining("created") });
    expect(await configureRepositoryHook(gh, options)).toMatchObject({ ok: true, did: expect.stringContaining("updated") });
    expect(hooks).toEqual([{ id: 1, config: { url: options.url, content_type: "json", secret: "s3cret", insecure_ssl: "0" }, events: ["pull_request", "check_run", "check_suite", "workflow_run", "status", "push"] }]);
    hooks.push({ id: 9, config: { url: options.url }, events: [] }, { id: 10, config: { url: "https://elsewhere/hook" }, events: [] });
    await configureRepositoryHook(gh, options);
    expect(hooks.map((hook) => hook.id)).toEqual([1, 10]);
    expect(await configureRepositoryHook(gh, { ...options, remove: true })).toMatchObject({ ok: true, did: expect.stringContaining("removed 1") });
    expect(hooks.map((hook) => hook.id)).toEqual([10]);
    expect(calls.every((call) => !call.args.join(" ").includes("s3cret"))).toBe(true);
  });

  it("says what failed when gh fails", async () => {
    const gh: GhInput = async () => ({ code: 1, stdout: "", stderr: "HTTP 404: Not Found\nmore" });
    expect(await configureRepositoryHook(gh, { repository: "acme/none", url: "https://x/github", secret: "s", remove: false }))
      .toEqual({ ok: false, reason: "listing the hooks of acme/none failed (gh exited 1): HTTP 404: Not Found" });
  });
});
