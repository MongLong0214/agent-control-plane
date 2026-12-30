import { execFile } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";

/**
 * The GitHub webhook (docs/prd/FLOW_ENGINE_PRD.md §9): only a nudge to read a repository now. An HTTP server on 127.0.0.1
 * at the port the settings name, behind a public tunnel, so every request must carry GitHub's signature with the secret in
 * `<state dir>/webhook.secret`. Nothing of the payload but the repository's name is used; the five-minute pass reads
 * anyway, so a hook that is missed or a server that cannot listen loses nothing.
 */

export const WEBHOOK_EVENTS = ["pull_request", "check_run", "check_suite", "workflow_run", "status", "push"] as const;
export const MAX_BODY_BYTES = 5 * 1024 * 1024;

/** The shared secret, made at first use (0600) by whichever of the daemon and the CLI comes first. Never logged. */
export const webhookSecret = (stateDir: string): string => {
  const path = join(stateDir, "webhook.secret");
  try {
    writeFileSync(path, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return readFileSync(path, "utf8").trim();
};

const signatureMatches = (secret: string, body: Buffer, header: string | undefined): boolean => {
  if (typeof header !== "string" || !header.startsWith("sha256=")) return false;
  const given = Buffer.from(header.slice("sha256=".length), "hex");
  const wanted = createHmac("sha256", secret).update(body).digest();
  return given.length === wanted.length && timingSafeEqual(given, wanted);
};

export class WebhookServer {
  readonly #stateDir: string;
  readonly #readNow: (repository: string) => Promise<void>;
  readonly #onProblem: (problem: string) => void;
  #server: Server | null = null;
  #port: number | null = null;
  #reported: string | null = null;
  /** Starts and stops one after another, so two ticks never listen twice and a stop is never overtaken by a start. */
  #serial: Promise<void> = Promise.resolve();

  constructor({ stateDir, readNow, onProblem = (problem) => process.stderr.write(`work: ${problem}\n`) }: {
    stateDir: string;
    readNow: (repository: string) => Promise<void>;
    onProblem?: (problem: string) => void;
  }) {
    this.#stateDir = stateDir;
    this.#readNow = readNow;
    this.#onProblem = onProblem;
  }

  /** The port listened on now, or null. */
  get port(): number | null {
    const address = this.#server?.address();
    return typeof address === "object" && address !== null ? address.port : null;
  }

  /** The address listened on now, or null. */
  get host(): string | null {
    const address = this.#server?.address();
    return typeof address === "object" && address !== null ? address.address : null;
  }

  /** Listens as the settings say: on their port, on another when it changed, not at all when they name none. */
  apply(webhook: { port: number } | null): Promise<void> {
    return this.#then(() => this.#apply(webhook));
  }

  stop(): Promise<void> {
    return this.#then(() => this.#close());
  }

  #then(step: () => Promise<void>): Promise<void> {
    const next = this.#serial.then(step);
    this.#serial = next.catch(() => undefined);
    return next;
  }

  async #apply(webhook: { port: number } | null): Promise<void> {
    if ((webhook?.port ?? null) === this.#port && (this.#server !== null || webhook === null)) return;
    await this.#close();
    if (webhook === null) return;
    this.#port = webhook.port;
    let secret: string;
    try {
      secret = webhookSecret(this.#stateDir);
    } catch (error) {
      this.#report(`the webhook secret could not be made or read, so no webhook is received; the five-minute read goes on: ${(error as Error).message}`);
      return;
    }
    const server = createServer((request, response) => {
      const answer = (status: number): void => {
        if (!response.headersSent) response.writeHead(status, { "content-type": "text/plain", connection: "close" }).end();
      };
      if (request.method !== "POST" || request.url !== "/github") {
        answer(404);
        request.resume();
        return;
      }
      if (Number(request.headers["content-length"] ?? 0) > MAX_BODY_BYTES) {
        answer(413);
        request.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      request.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          answer(413);
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on("error", () => undefined);
      request.on("end", () => {
        if (size > MAX_BODY_BYTES) return;
        const body = Buffer.concat(chunks);
        const signature = request.headers["x-hub-signature-256"];
        if (!signatureMatches(secret, body, Array.isArray(signature) ? signature[0] : signature)) {
          answer(403);
          return;
        }
        answer(202);
        let repository: unknown;
        try {
          repository = (JSON.parse(body.toString("utf8")) as { repository?: { full_name?: unknown } }).repository?.full_name;
        } catch {
          return;
        }
        if (typeof repository === "string") void this.#readNow(repository).catch(() => undefined);
      });
    });
    server.on("clientError", (_error, socket) => socket.destroy());
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(webhook.port, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
    } catch (error) {
      this.#report(`the webhook cannot listen on 127.0.0.1:${webhook.port}, so it is not received; the five-minute read goes on: ${(error as Error).message}`);
      server.close();
      return;
    }
    this.#server = server;
    this.#reported = null;
  }

  async #close(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    this.#port = null;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  #report(problem: string): void {
    if (this.#reported === problem) return;
    this.#reported = problem;
    try {
      this.#onProblem(problem);
    } catch {
      /* a report that cannot be written changes nothing */
    }
  }
}

/** `gh` with a body on stdin, so the secret never stands on a command line. */
export type GhInput = (args: readonly string[], input?: string) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export const ghWithInput = (program = "gh"): GhInput => (args, input) =>
  new Promise((resolve) => {
    const child = execFile(program, [...args], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8", env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" } },
      (error, stdout, stderr) => resolve({
        code: error === null ? 0 : typeof (error as NodeJS.ErrnoException).code === "number" ? Number((error as NodeJS.ErrnoException).code) : null,
        stdout: String(stdout ?? ""),
        stderr: error !== null && String(stderr ?? "") === "" ? error.message : String(stderr ?? ""),
      }));
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input ?? "");
  });

/**
 * Creates or updates a repository's hook for the flow engine's events at `url`, or removes it. One hook per url: a second
 * run updates the first and removes any other at the same url. Answers what it did.
 */
export const configureRepositoryHook = async (gh: GhInput, { repository, url, secret, remove }: {
  repository: string;
  url: string;
  secret: string;
  remove: boolean;
}): Promise<{ ok: true; did: string } | { ok: false; reason: string }> => {
  const failed = (what: string, result: { code: number | null; stderr: string }): { ok: false; reason: string } =>
    ({ ok: false, reason: `${what} failed (gh exited ${result.code ?? "by a signal"}): ${result.stderr.trim().split("\n")[0] ?? ""}` });
  const listed = await gh(["api", `repos/${repository}/hooks?per_page=100`]);
  if (listed.code !== 0) return failed(`listing the hooks of ${repository}`, listed);
  let hooks: { id: number; config?: { url?: string } }[];
  try {
    hooks = JSON.parse(listed.stdout) as typeof hooks;
    if (!Array.isArray(hooks)) throw new Error("not a list");
  } catch {
    return { ok: false, reason: `the hooks of ${repository} did not read as a list` };
  }
  const ours = hooks.filter((hook) => hook.config?.url === url);
  const [keep, ...extra] = remove ? [undefined, ...ours] : ours;
  for (const hook of extra) {
    const removed = await gh(["api", "-X", "DELETE", `repos/${repository}/hooks/${hook!.id}`]);
    if (removed.code !== 0) return failed(`removing hook ${hook!.id} of ${repository}`, removed);
  }
  if (remove) return { ok: true, did: ours.length === 0 ? `${repository} has no hook at ${url}` : `removed ${ours.length} hook(s) of ${repository} at ${url}` };
  const body = JSON.stringify({ name: "web", active: true, events: WEBHOOK_EVENTS, config: { url, content_type: "json", secret, insecure_ssl: "0" } });
  const written = keep === undefined
    ? await gh(["api", "-X", "POST", `repos/${repository}/hooks`, "--input", "-"], body)
    : await gh(["api", "-X", "PATCH", `repos/${repository}/hooks/${keep.id}`, "--input", "-"], body);
  if (written.code !== 0) return failed(`${keep === undefined ? "creating" : "updating"} the hook of ${repository}`, written);
  return { ok: true, did: `${keep === undefined ? "created" : "updated"} the hook of ${repository} at ${url} for ${WEBHOOK_EVENTS.join(", ")}` };
};
