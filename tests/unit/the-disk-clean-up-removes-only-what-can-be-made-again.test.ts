import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { runDiskCommand } from "../../src/cli/disk-command.ts";
import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { startWorkSocket } from "../../src/daemon/agentcpd.ts";
import { DiskClean, diskPorts, startDiskClean, type DiskPorts } from "../../src/disk/disk-clean.ts";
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
  new DiskClean({ db: w.db, ports: { ...diskPorts(w.stateDir), now: later, ...ports }, onProblem: () => undefined, enabled: true, ...more });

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

  it("removes a worktree without a branch when its commit is on a remote branch, and keeps it when the commit is only here", async () => {
    const w = world();
    const commit = (name: string, push: boolean): string => {
      const made = worktree(w.checkout, `${name}-made`);
      writeFileSync(join(made, `${name}.txt`), name);
      gitSync(made, ["add", "-A"]);
      gitSync(made, ["commit", "-q", "-m", name]);
      if (push) gitSync(made, ["push", "-q", "origin", `HEAD:refs/heads/${name}`]);
      gitSync(w.checkout, ["fetch", "-q"]);
      const look = join(dirname(w.checkout), `${name}-look`);
      gitSync(w.checkout, ["worktree", "add", "-q", "--detach", look, gitSync(made, ["rev-parse", "HEAD"])]);
      return look;
    };
    const pushed = commit("pushed", true);
    const local = commit("local", false);
    const outcome = await cleaner(w).clean();
    expect(outcome.removed.map((removal) => removal.path.split("/").at(-1))).toEqual(["pushed-look"]);
    expect(existsSync(pushed)).toBe(false);
    expect(reasonFor(outcome.skips, local)).toBe("it has no branch and its HEAD is on no remote branch");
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
    expect(reasonFor(outcome.skips, join(done, "node_modules"))).toBe("open files cannot be read: lsof: cannot read");
    expect(reasonFor(outcome.skips, done)).toBe("something in the worktree was not removed");
  });

  it("asks the project's CTO about its ignored folders of 1 GB or more, each with why it stayed, once while that item is open", async () => {
    const w = world();
    mkdirSync(join(w.checkout, "out"));
    writeFileSync(join(w.checkout, "out", "render.bin"), "frames\n");
    mkdirSync(join(w.checkout, "out-small"));
    const ahead = worktree(w.checkout, "ahead");
    writeFileSync(join(ahead, "work.txt"), "not pushed\n");
    gitSync(ahead, ["add", "work.txt"]);
    gitSync(ahead, ["commit", "-q", "-m", "local work"]);
    nodeModules(ahead);
    const real = diskPorts(w.stateDir);
    // du of a folder of gigabytes, without writing gigabytes.
    const large = new Map([[join(realpathSync(w.checkout), "out"), 2 * 1024 * 1024], [join(realpathSync(ahead), "node_modules"), 1536 * 1024]]);
    const run: DiskPorts["run"] = async (command, args, cwd) =>
      command === "du" && large.has(args[1]!) ? { code: 0, stdout: `${large.get(args[1]!)!}\t${args[1]!}\n`, stderr: "" } : real.run(command, args, cwd);
    const ledger = new WorkLedger({ db: w.db, clock: w.core.clock, audit: w.core.audit, flows: new FlowSource({ db: w.db, onProblem: () => undefined }) });
    const disk = cleaner(w, { run, free: async () => ({ free: 5, total: 100 }) }, { ledger });

    const first = await disk.clean();
    expect(first.asked).toHaveLength(1);
    const item = ledger.get(first.asked[0]!)!;
    expect(item.flow).toBe("chore");
    expect(item.open?.roleKey).toBe("PRIMARY_CTO:p1");
    const lines = item.request.split("\n").filter((line) => line.startsWith("- "));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^- 2\.0 GB {2}\S+checkout\/out\/ {2}\(not known to be rebuildable\)$/u);
    expect(lines[1]).toMatch(/^- 1\.5 GB {2}\S+ahead\/node_modules\/ {2}\(in use: its HEAD is not in the default branch/u);

    expect((await disk.clean()).asked).toEqual([]);
  });

  it("adds no item when no ignored folder of 1 GB or more stayed", async () => {
    const w = world();
    mkdirSync(join(w.checkout, "out"));
    writeFileSync(join(w.checkout, "out", "render.bin"), "frames\n");
    const ledger = new WorkLedger({ db: w.db, clock: w.core.clock, audit: w.core.audit, flows: new FlowSource({ db: w.db, onProblem: () => undefined }) });

    expect((await cleaner(w, { free: async () => ({ free: 5, total: 100 }) }, { ledger }).clean()).asked).toEqual([]);
  });

  it("keeps a worktree with an edit git status was told not to look at", async () => {
    for (const flag of ["--skip-worktree", "--assume-unchanged"]) {
      const w = world();
      const local = worktree(w.checkout, "local-edit");
      gitSync(local, ["update-index", flag, "README.md"]);
      writeFileSync(join(local, "README.md"), "# my own words, committed nowhere\n");

      const outcome = await cleaner(w).clean();
      expect(outcome.removed).toEqual([]);
      expect(readFileSync(join(local, "README.md"), "utf8")).toBe("# my own words, committed nowhere\n");
      expect(reasonFor(outcome.skips, local)).toBe("the worktree stays: 1 hidden from git status, like README.md");
    }
  });

  it("keeps a node_modules that holds a git repository of its own, and its worktree", async () => {
    const w = world();
    const nested = worktree(w.checkout, "nested");
    const own = join(nested, "node_modules", "mine");
    mkdirSync(own, { recursive: true });
    gitSync(own, ["init", "-q"]);
    writeFileSync(join(own, "a.txt"), "only here\n");
    gitSync(own, ["add", "-A"]);
    gitSync(own, ["commit", "-q", "-m", "only here"]);

    const outcome = await cleaner(w).clean();
    expect(outcome.removed).toEqual([]);
    expect(existsSync(join(own, ".git"))).toBe(true);
    expect(reasonFor(outcome.skips, nested)).toBe("the worktree stays: 1 other ignored, like node_modules/ (it holds a git repository, mine)");
  });

  it("removes a .build with the clones SwiftPM made in it, and keeps one with any other repository", async () => {
    const w = world();
    const repository = (at: string): void => {
      mkdirSync(at, { recursive: true });
      gitSync(at, ["init", "-q"]);
    };
    const swift = (name: string): string => {
      const path = worktree(w.checkout, name);
      writeFileSync(join(path, "Package.swift"), `// swift-tools-version:6.0\n// ${name}\n`);
      writeFileSync(join(path, ".gitignore"), ".build/\n");
      gitSync(path, ["add", "-A"]);
      gitSync(path, ["commit", "-q", "-m", name]);
      gitSync(path, ["push", "-q", "--force", "origin", "HEAD:main"]);
      gitSync(w.checkout, ["fetch", "-q"]);
      return path;
    };
    const built = swift("built");
    // As SwiftPM makes them: a mirror of the dependency's remote, and a checkout cloned from that mirror.
    const dependency = remote();
    gitSync(built, ["clone", "-q", "--mirror", dependency, join(built, ".build", "repositories", "swift-log-1a2b")]);
    gitSync(built, ["clone", "-q", join(built, ".build", "repositories", "swift-log-1a2b"), join(built, ".build", "checkouts", "swift-log")]);
    expect((await cleaner(w).clean()).removed.map((removal) => removal.kind)).toEqual(["folder", "worktree"]);
    expect(existsSync(built)).toBe(false);

    const mixed = swift("mixed");
    repository(join(mixed, ".build", "checkouts", "swift-log"));
    repository(join(mixed, ".build", "mine"));
    const outcome = await cleaner(w).clean();
    expect(outcome.removed).toEqual([]);
    expect(reasonFor(outcome.skips, mixed)).toBe("the worktree stays: 1 other ignored, like .build/ (it holds a git repository, mine)");
  });

  it("keeps a dist that holds an installer, and says so", async () => {
    const w = world();
    const release = worktree(w.checkout, "release");
    writeFileSync(join(release, "package.json"), "{\"name\":\"fixture\",\"scripts\":{\"build\":\"make\"}}\n");
    writeFileSync(join(release, ".gitignore"), "dist/\n");
    gitSync(release, ["add", "-A"]);
    gitSync(release, ["commit", "-q", "-m", "build"]);
    gitSync(release, ["push", "-q", "origin", "HEAD:main"]);
    gitSync(w.checkout, ["fetch", "-q", "origin"]);
    mkdirSync(join(release, "dist", "mac"), { recursive: true });
    writeFileSync(join(release, "dist", "mac", "Final-3.2.0-notarized.dmg"), "disk image\n");

    const outcome = await cleaner(w).clean();
    expect(outcome.removed).toEqual([]);
    expect(existsSync(join(release, "dist", "mac", "Final-3.2.0-notarized.dmg"))).toBe(true);
    expect(reasonFor(outcome.skips, release)).toContain("dist/ (it holds Final-3.2.0-notarized.dmg, a kind of file a build does not make");
  });

  it.each([
    ["target", "Cargo.toml", "release/bundle/dmg/App_1.0.0.dmg", "release/deps/vendored.tar.gz", "App_1.0.0.dmg"],
    ["DerivedData", "Package.swift", "Logs/Test/Run.xcresult/Info.plist", "Build/Products/lib.o", "Run.xcresult"],
  ])("keeps a %s that holds what a build does not make again, and removes one that does not", async (folder, manifest, product, built, named) => {
    const w = world();
    const make = (name: string, file: string): string => {
      const path = worktree(w.checkout, name);
      writeFileSync(join(path, manifest), `# ${name}\n`);
      writeFileSync(join(path, ".gitignore"), `${folder}/\n`);
      gitSync(path, ["add", "-A"]);
      gitSync(path, ["commit", "-q", "-m", name]);
      gitSync(path, ["push", "-q", "--force", "origin", `HEAD:refs/heads/${name}`]);
      gitSync(path, ["checkout", "-q", "--detach"]);
      gitSync(w.checkout, ["fetch", "-q", "origin"]);
      mkdirSync(dirname(join(path, folder, file)), { recursive: true });
      writeFileSync(join(path, folder, file), "x\n");
      return path;
    };
    const kept = make("kept", product);
    const gone = make("gone", built);
    const outcome = await cleaner(w).clean();
    expect(existsSync(join(kept, folder, product))).toBe(true);
    expect(reasonFor(outcome.skips, kept)).toContain(`${folder}/ (it holds ${named}`);
    expect(existsSync(gone)).toBe(false);
  });

  it("reads open files again right before each removal", async () => {
    const w = world();
    const first = worktree(w.checkout, "aaa");
    const second = worktree(w.checkout, "bbb");
    nodeModules(first);
    nodeModules(second);
    const real = diskPorts(w.stateDir);
    let started = false;
    const remove: DiskPorts["remove"] = async (path) => {
      // A job starts in the second worktree while the first is being cleaned.
      if (!started) {
        started = true;
        await holder({ cwd: second });
      }
      return real.remove(path);
    };

    const outcome = await cleaner(w, { remove }).clean();
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(true);
    expect(reasonFor(outcome.skips, second)).toMatch(/^a process has .*bbb open$/u);
  });

  it("looks at a worktree once more before it goes", async () => {
    const w = world();
    const late = worktree(w.checkout, "late");
    nodeModules(late);
    const real = diskPorts(w.stateDir);
    const remove: DiskPorts["remove"] = async (path) => {
      writeFileSync(join(late, "late.mp4"), "rendered during the run\n");
      return real.remove(path);
    };

    const outcome = await cleaner(w, { remove }).clean();
    expect(existsSync(join(late, "late.mp4"))).toBe(true);
    expect(reasonFor(outcome.skips, late)).toBe("the worktree stays: late.mp4 is in it");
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

describe("the disk clean-up's schedule", () => {
  it("runs on low space once, then again only after it was above 12 % or fell by another 2 % of the disk", async () => {
    vi.useFakeTimers();
    try {
      // Each check reads the next value: a disk that lives at 9.9 %, goes back and forth over the line, recovers, falls again, falls further.
      const ratios = [0.099, 0.099, 0.101, 0.099, 0.13, 0.099, 0.099, 0.08, 0.078, 0.078];
      let checks = 0;
      let runs = 0;
      let clock = 0;
      const schedule = startDiskClean({
        clean: async () => {
          runs += 1;
          return null as never;
        },
        free: async () => {
          const ratio = ratios[Math.min(checks, ratios.length - 1)]!;
          checks += 1;
          return { path: "/", free: ratio * 1000, total: 1000, ratio };
        },
        stop: () => undefined,
      }, { everyMs: 24 * HOUR, checkMs: 10 * 60 * 1000, now: () => clock });
      const after = [] as number[];
      for (let at = 0; at < ratios.length; at += 1) {
        clock += 2 * HOUR;
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        after.push(runs);
      }
      schedule.stop();
      expect(after).toEqual([1, 1, 1, 1, 1, 2, 2, 2, 3, 3]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the disk clean-up as the daemon makes it: off", () => {
  it("removes nothing in seven hours with 5 % free, even when its schedule is started, and refuses disk clean with the reason", async () => {
    const w = world();
    const done = worktree(w.checkout, "done");
    const modules = nodeModules(done);
    const commands: string[] = [];
    const removals: string[] = [];
    const real = diskPorts(w.stateDir);
    // As agentcpd.ts makes it: without `enabled`.
    const disk = new DiskClean({
      db: w.db, onProblem: () => undefined,
      ports: {
        ...real, now: later,
        run: (command, args, cwd) => { commands.push([command, ...args].join(" ")); return real.run(command, args, cwd); },
        remove: async (path) => { removals.push(path); return real.remove(path); },
        free: async () => ({ free: 50, total: 1000 }),
      },
    });
    const said = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.useFakeTimers();
    const schedule = startDiskClean(disk);
    try {
      expect((await disk.free())?.ratio).toBe(0.05);
      await vi.advanceTimersByTimeAsync(7 * HOUR);
      expect(said.mock.calls.join("\n")).toContain("the disk clean-up is off");
    } finally {
      schedule.stop();
      vi.useRealTimers();
      said.mockRestore();
    }
    expect({ commands, removals }).toEqual({ commands: [], removals: [] });
    expect([existsSync(modules), existsSync(done), existsSync(join(w.stateDir, "disk-clean.jsonl"))]).toEqual([true, true, false]);

    const refused = await new DiskClean({ db: w.db, ports: real }).handle("disk.clean", {});
    expect(refused).toMatchObject({ allowed: false, reasonCode: ReasonCode.OPERATOR_METHOD_NOT_ALLOWED, message: expect.stringContaining("the disk clean-up is off: nothing was removed") as unknown });
    expect(existsSync(modules)).toBe(true);
  });
});
