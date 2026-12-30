import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { runDiskCommand } from "../../src/cli/disk-command.ts";
import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { startWorkSocket } from "../../src/daemon/agentcpd.ts";
import { DiskClean, diskPorts, type DiskPorts } from "../../src/disk/disk-clean.ts";
import { SessionLifecycle } from "../../src/domain/types.ts";
import { FlowSource } from "../../src/flow/flow-source.ts";
import { WorkLedger } from "../../src/flow/ledger.ts";
import { cleanupTempDirs, gitSync, makeCore, tempDir } from "../helpers/fixtures.ts";

/**
 * The disk clean-up (PRD §9.4) over real git repositories and real folders in a temporary directory: real git, find, du,
 * rm and lsof. A test moves `now` 13 hours ahead, so the files it just wrote count as untouched for 12 hours.
 */

afterAll(cleanupTempDirs);

const HOUR = 60 * 60 * 1000;
const NOW = "2026-12-30T00:00:00.000Z";
const later = (): number => Date.now() + 13 * HOUR;

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

/** A bare remote whose main has a package manifest with its lock, and a .gitignore. */
const remote = (): string => {
  const seed = tempDir("acp-disk-seed-");
  gitSync(seed, ["init", "-q", "-b", "main"]);
  writeFileSync(join(seed, ".gitignore"), "node_modules/\n*.mp4\nout/\nlink\n");
  writeFileSync(join(seed, "package.json"), "{\"name\":\"fixture\"}\n");
  writeFileSync(join(seed, "package-lock.json"), "{}\n");
  writeFileSync(join(seed, "README.md"), "# fixture\n");
  gitSync(seed, ["add", "-A"]);
  gitSync(seed, ["commit", "-q", "-m", "seed"]);
  const bare = join(tempDir("acp-disk-remote-"), "remote.git");
  gitSync(seed, ["clone", "-q", "--bare", seed, bare]);
  return bare;
};

const world = (identities: string[] = ["local:test/one"]) => {
  const core = makeCore();
  const { db } = core;
  db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('p1', 'p1', ?)", [NOW]);
  const checkouts = identities.map((identity, at) => {
    const parent = tempDir("acp-disk-");
    const checkout = join(parent, "checkout");
    gitSync(parent, ["clone", "-q", remote(), checkout]);
    db.run(
      "INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES (?, ?, ?, 'p1', ?, ?)",
      [`r${at + 1}`, identity, checkout, at === 0 ? "primary" : "secondary", NOW],
    );
    return checkout;
  });
  return { core, db, stateDir: tempDir("acp-disk-state-"), checkouts, checkout: checkouts[0]! };
};
type World = ReturnType<typeof world>;

const worktree = (checkout: string, name: string, branch = name): string => {
  const path = join(dirname(checkout), name);
  gitSync(checkout, ["worktree", "add", "-q", "-b", branch, path, "origin/main"]);
  return path;
};

const nodeModules = (root: string): string => {
  mkdirSync(join(root, "node_modules", "left-pad"), { recursive: true });
  writeFileSync(join(root, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
  return join(root, "node_modules");
};

const cleaner = (w: World, ports: Partial<DiskPorts> = {}, more: Partial<ConstructorParameters<typeof DiskClean>[0]> = {}): DiskClean =>
  new DiskClean({ db: w.db, ports: { ...diskPorts(w.stateDir), now: later, ...ports }, onProblem: () => undefined, ...more });

const reasonFor = (skips: { path: string; reason: string }[], path: string): string | undefined =>
  skips.find((skip) => skip.path.endsWith(path.split("/").slice(-2).join("/")))?.reason;

/** A process that holds `file` open, or whose working directory is `cwd`, until the test ends. */
const holder = async (options: { file?: string; cwd?: string }): Promise<void> => {
  const child = spawn("sh", ["-c", options.file ? "exec 3<\"$0\"; exec sleep 60" : "exec sleep 60", options.file ?? ""], {
    cwd: options.cwd ?? "/",
    stdio: "ignore",
  });
  children.push(child);
  await new Promise((resolve) => setTimeout(resolve, 300));
};

describe("the disk clean-up", () => {
  it("removes a finished worktree with only rebuilt folders in it, logs each removal, and finds nothing on a second run", async () => {
    const w = world();
    const done = worktree(w.checkout, "done");
    nodeModules(done);
    // A worktree another registration uses as its checkout is a checkout, never a candidate.
    const registered = worktree(w.checkout, "registered");
    nodeModules(registered);
    w.db.run("INSERT INTO repositories (repository_id, identity, checkout_path, project_id, created_at) VALUES ('r9', 'local:test/registered', ?, 'p1', ?)", [registered, NOW]);
    const disk = cleaner(w);

    const shown = await disk.show();
    expect(shown.removals.map((removal) => removal.kind)).toEqual(["folder", "worktree"]);
    expect(existsSync(join(done, "node_modules"))).toBe(true);

    const first = await disk.clean();
    expect(first.removed.map((removal) => removal.kind)).toEqual(["folder", "worktree"]);
    expect(existsSync(done)).toBe(false);
    expect(existsSync(join(registered, "node_modules"))).toBe(true);
    expect(gitSync(w.checkout, ["branch", "--list", "done"])).toContain("done");
    const log = readFileSync(join(w.stateDir, "disk-clean.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(log).toHaveLength(2);
    expect(log[0]).toEqual({ path: expect.stringMatching(/done\/node_modules$/u), bytes: expect.any(Number), at: expect.any(String) });

    const second = await disk.clean();
    expect(second.removals).toEqual([]);
    expect(second.removed).toEqual([]);
  });

  it("keeps a worktree with an unpushed commit, and its node_modules", async () => {
    const w = world();
    const ahead = worktree(w.checkout, "ahead");
    writeFileSync(join(ahead, "work.txt"), "not pushed\n");
    gitSync(ahead, ["add", "work.txt"]);
    gitSync(ahead, ["commit", "-q", "-m", "local work"]);
    nodeModules(ahead);

    const outcome = await cleaner(w).clean();
    expect(outcome.removed).toEqual([]);
    expect(existsSync(join(ahead, "node_modules"))).toBe(true);
    expect(reasonFor(outcome.skips, ahead)).toContain("not in the default branch");
  });

  it("keeps a worktree with a changed or an untracked file", async () => {
    const w = world();
    const changed = worktree(w.checkout, "changed");
    writeFileSync(join(changed, "README.md"), "# changed\n");
    const untracked = worktree(w.checkout, "untracked");
    writeFileSync(join(untracked, "notes.txt"), "mine\n");
    const disk = cleaner(w);

    expect((await disk.show()).removals.filter((removal) => removal.kind === "worktree")).toEqual([]);
    const outcome = await disk.clean();
    expect(outcome.removed).toEqual([]);
    expect(readFileSync(join(changed, "README.md"), "utf8")).toBe("# changed\n");
    expect(existsSync(join(untracked, "notes.txt"))).toBe(true);
    expect(reasonFor(outcome.skips, changed)).toContain("1 changed");
    expect(reasonFor(outcome.skips, untracked)).toContain("1 untracked");
  });

  it("keeps a worktree with an ignored file nothing rebuilds, while its node_modules goes", async () => {
    const w = world();
    const render = worktree(w.checkout, "render");
    nodeModules(render);
    writeFileSync(join(render, "final.mp4"), "frames\n");

    const outcome = await cleaner(w).clean();
    expect(outcome.removed.map((removal) => removal.kind)).toEqual(["folder"]);
    expect(existsSync(join(render, "node_modules"))).toBe(false);
    expect(existsSync(join(render, "final.mp4"))).toBe(true);
    expect(reasonFor(outcome.skips, render)).toContain("other ignored, like final.mp4");
  });

  it("keeps node_modules with no lock file beside it", async () => {
    const w = world();
    const unlocked = worktree(w.checkout, "unlocked");
    gitSync(unlocked, ["rm", "-q", "package-lock.json"]);
    gitSync(unlocked, ["commit", "-q", "-m", "no lock"]);
    gitSync(unlocked, ["push", "-q", "origin", "HEAD:main"]);
    gitSync(w.checkout, ["fetch", "-q", "origin"]);
    nodeModules(unlocked);

    const outcome = await cleaner(w).clean();
    expect(outcome.removed).toEqual([]);
    expect(existsSync(join(unlocked, "node_modules"))).toBe(true);
  });

  it("keeps what a process has open, or works in", async () => {
    const w = world();
    const open = worktree(w.checkout, "open");
    const folder = nodeModules(open);
    await holder({ file: join(folder, "left-pad", "index.js") });
    const cwd = worktree(w.checkout, "cwd");
    nodeModules(cwd);
    await holder({ cwd });

    const outcome = await cleaner(w).clean();
    expect(existsSync(folder)).toBe(true);
    expect(existsSync(open)).toBe(true);
    expect(outcome.skips.find((skip) => skip.path.endsWith("open/node_modules"))?.reason).toContain("left-pad/index.js open");
    // Its node_modules has no open file, so it goes; the worktree, where a process works, stays.
    expect(existsSync(join(cwd, "node_modules"))).toBe(false);
    expect(existsSync(cwd)).toBe(true);
    expect(reasonFor(outcome.skips, cwd)).toMatch(/a process has .*cwd open/u);
  });

  it("keeps a worktree an open item, a live session or a lock holds", async () => {
    const w = world();
    w.db.run("INSERT INTO work_items (project_id, flow, node, title, request, created_at, updated_at) VALUES ('p1', 'code', 'build', 't', 'r', ?, ?)", [NOW, NOW]);
    const id = w.db.get<{ id: number }>("SELECT max(id) AS id FROM work_items")!.id;
    const item = worktree(w.checkout, "item", `fix/w${id}-thing`);
    const session = worktree(w.checkout, "session");
    const locked = worktree(w.checkout, "locked");
    for (const path of [item, session, locked]) nodeModules(path);
    const live = w.core.sessions.create({ provider: "claude", model: "claude-test", effort: "high", workdir: join(session, "src") });
    expect(w.core.sessions.transition(live.sessionId, SessionLifecycle.READY, "test").allowed).toBe(true);
    gitSync(w.checkout, ["worktree", "lock", locked]);

    const outcome = await cleaner(w).clean();
    expect(outcome.removed).toEqual([]);
    for (const path of [item, session, locked]) expect(existsSync(join(path, "node_modules"))).toBe(true);
    expect(reasonFor(outcome.skips, item)).toBe(`open item w${id} uses it`);
    expect(reasonFor(outcome.skips, session)).toBe("a live session works in it");
    expect(reasonFor(outcome.skips, locked)).toBe("the worktree is locked");
  });

  it("removes a worktree whose merged pull request has its HEAD, unless an open item has that pull request", async () => {
    const w = world(["github:acme/widget"]);
    const merged = worktree(w.checkout, "merged", "feat/merged");
    writeFileSync(join(merged, "work.txt"), "squashed upstream\n");
    gitSync(merged, ["add", "work.txt"]);
    gitSync(merged, ["commit", "-q", "-m", "work"]);
    const head = gitSync(merged, ["rev-parse", "HEAD"]);
    nodeModules(merged);
    const gh: string[][] = [];
    const real = diskPorts(w.stateDir);
    const run: DiskPorts["run"] = async (command, args, cwd) => {
      if (command !== "gh") return real.run(command, args, cwd);
      gh.push([...args]);
      return { code: 0, stdout: JSON.stringify([{ number: 5, state: "MERGED", headRefOid: head }]), stderr: "" };
    };
    w.db.run("INSERT INTO work_items (project_id, flow, node, title, request, repository_id, pr_number, created_at, updated_at) VALUES ('p1', 'code', 'landing', 't', 'r', 'r1', 5, ?, ?)", [NOW, NOW]);

    const held = await cleaner(w, { run }, { gh: "gh" }).clean();
    expect(held.removed).toEqual([]);
    expect(reasonFor(held.skips, merged)).toMatch(/^open item w\d+ uses it through pull request #5$/u);
    expect(gh[0]).toEqual(expect.arrayContaining(["--repo", "acme/widget", "--head", "feat/merged"]));

    w.db.run("UPDATE work_items SET state = 'dropped'");
    const freed = await cleaner(w, { run }, { gh: "gh" }).clean();
    expect(freed.removed.map((removal) => removal.kind)).toEqual(["folder", "worktree"]);
    expect(existsSync(merged)).toBe(false);
  });

  it("keeps a worktree something wrote in within 12 hours", async () => {
    const w = world();
    const fresh = worktree(w.checkout, "fresh");
    nodeModules(fresh);

    const outcome = await cleaner(w, { now: () => Date.now() }).clean();
    expect(outcome.removed).toEqual([]);
    expect(existsSync(join(fresh, "node_modules"))).toBe(true);
    expect(reasonFor(outcome.skips, fresh)).toBe("something wrote in it within 12 hours");
  });

  it("removes clean: paths whatever their age, and never one outside the repository or through a symbolic link", async () => {
    const w = world();
    const outside = tempDir("acp-disk-outside-");
    mkdirSync(join(outside, "cache"));
    writeFileSync(join(outside, "cache", "keep.bin"), "mine\n");
    symlinkSync(outside, join(w.checkout, "link"));
    mkdirSync(join(w.checkout, "out"));
    writeFileSync(join(w.checkout, "out", "frame.png"), "frame\n");
    const fresh = worktree(w.checkout, "fresh");
    mkdirSync(join(fresh, "out"));
    writeFileSync(join(fresh, "out", "frame.png"), "frame\n");
    const clean = ["out", "../" + outside.split("/").pop()!, outside, "link/cache", "README.md"];

    const outcome = await cleaner(w, { now: () => Date.now() }, { clean: () => clean }).clean();
    expect(outcome.removed.map((removal) => removal.kind)).toEqual(["clean", "clean"]);
    expect(existsSync(join(w.checkout, "out"))).toBe(false);
    expect(existsSync(join(fresh, "out"))).toBe(false);
    expect(existsSync(join(outside, "cache", "keep.bin"))).toBe(true);
    expect(existsSync(join(w.checkout, "README.md"))).toBe(true);
    const reasons = outcome.skips.map((skip) => skip.reason);
    expect(reasons.filter((reason) => reason.includes("is not a path inside the repository"))).toHaveLength(4);
    expect(reasons.filter((reason) => reason.includes("link/cache goes through a symbolic link"))).toHaveLength(1);
    expect(reasons.filter((reason) => reason.includes("README.md is not ignored by git"))).toHaveLength(2);
  });

  it("skips the repository whose git fails and cleans the next one", async () => {
    const w = world(["local:test/one", "local:test/two"]);
    const first = worktree(w.checkouts[0]!, "first");
    const second = worktree(w.checkouts[1]!, "second");
    nodeModules(first);
    nodeModules(second);
    const real = diskPorts(w.stateDir);
    const failing = (await real.realpath(w.checkouts[0]!))!;
    const run: DiskPorts["run"] = async (command, args, cwd) =>
      command === "git" && cwd === failing && args[0] === "worktree" ? { code: 128, stdout: "", stderr: "fatal: broken" } : real.run(command, args, cwd);

    const outcome = await cleaner(w, { run }).clean();
    expect(existsSync(join(first, "node_modules"))).toBe(true);
    expect(existsSync(second)).toBe(false);
    expect(outcome.skips.find((skip) => skip.path === failing)?.reason).toBe("git worktree list failed: fatal: broken");
  });

  it("removes nothing when the open files cannot be read, and says why", async () => {
    const w = world();
    const done = worktree(w.checkout, "done");
    nodeModules(done);
    const real = diskPorts(w.stateDir);
    const run: DiskPorts["run"] = async (command, args, cwd) =>
      command === "lsof" ? { code: 1, stdout: "", stderr: "lsof: cannot read" } : real.run(command, args, cwd);

    const outcome = await cleaner(w, { run }).clean();
    expect(outcome.removed).toEqual([]);
    expect(existsSync(join(done, "node_modules"))).toBe(true);
    expect(outcome.skips.filter((skip) => skip.reason === "open files cannot be read: lsof: cannot read")).toHaveLength(2);
  });

  it("asks the project's CTO about its largest ignored folders when too little is free, once while that item is open", async () => {
    const w = world();
    mkdirSync(join(w.checkout, "out"));
    writeFileSync(join(w.checkout, "out", "render.bin"), "x".repeat(64 * 1024));
    const ledger = new WorkLedger({ db: w.db, clock: w.core.clock, audit: w.core.audit, flows: new FlowSource({ db: w.db, onProblem: () => undefined }) });
    const disk = cleaner(w, { free: async () => ({ free: 5, total: 100 }) }, { ledger });

    const first = await disk.clean();
    expect(first.asked).toHaveLength(1);
    const item = ledger.get(first.asked[0]!)!;
    expect(item.flow).toBe("chore");
    expect(item.open?.roleKey).toBe("PRIMARY_CTO:p1");
    expect(item.request).toMatch(/checkout\/out\//u);

    expect((await disk.clean()).asked).toEqual([]);
  });

  it("answers agentctl disk through the work socket", async () => {
    const w = world();
    nodeModules(worktree(w.checkout, "done"));
    const disk = cleaner(w);
    const cp = { workService: { handle: () => allow(ReasonCode.OK, null) }, stepDelivery: { deliverOpenSteps: () => undefined }, bindings: { onSwitch: () => undefined } };
    const socket = await startWorkSocket(cp as unknown as Parameters<typeof startWorkSocket>[0], w.stateDir, { lock: { held: () => true } }, { disk });
    try {
      let out = "";
      const io = { socketPath: socket.socketPath, stdout: { write: (text: string) => (out += text) }, stderr: { write: (text: string) => (out += text) } };
      expect(await runDiskCommand([], io)).toBe(0);
      expect(out).toMatch(/would remove:\n.*folder .*done\/node_modules\n.*worktree .*done\n/u);
      out = "";
      expect(await runDiskCommand(["clean", "--json"], io)).toBe(0);
      expect((JSON.parse(out) as { removed: unknown[] }).removed).toHaveLength(2);
    } finally {
      await socket.close();
    }
  });
});
