import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { DiskClean, diskPorts, type DiskOutcome, type DiskPorts } from "../../src/disk/disk-clean.ts";
import { SessionLifecycle } from "../../src/domain/types.ts";
import { ProjectSettings } from "../../src/flow/project-settings.ts";
import { cleanupTempDirs, gitSync, makeCore, tempDir } from "../helpers/fixtures.ts";

/**
 * The reviewer's reproductions of #1649, each a way the clean-up removed what existed nowhere else, over real git, find,
 * du, rm and lsof in a temporary directory. `now` is 13 hours ahead, so what a test just wrote counts as untouched.
 */

afterAll(cleanupTempDirs);

const HOUR = 60 * 60 * 1000;
const NOW = "2026-12-30T00:00:00.000Z";
const later = (): number => Date.now() + 13 * HOUR;

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

const write = (root: string, files: Record<string, string>): void => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
};

const commit = (root: string, files: Record<string, string>, message = "work"): string => {
  write(root, files);
  gitSync(root, ["add", "-A"]);
  gitSync(root, ["commit", "-q", "-m", message]);
  return gitSync(root, ["rev-parse", "HEAD"]);
};

/** A bare remote whose main holds `files`. */
const remote = (files: Record<string, string>): string => {
  const seed = tempDir("acp-disk-seed-");
  gitSync(seed, ["init", "-q", "-b", "main"]);
  commit(seed, files, "seed");
  const bare = join(tempDir("acp-disk-remote-"), "remote.git");
  gitSync(seed, ["clone", "-q", "--bare", seed, bare]);
  return bare;
};

const BASE = { ".gitignore": "node_modules/\nout/\ndist/\n.build/\n__pycache__/\n.worktrees/\n", "package.json": "{\"scripts\":{\"build\":\"make\"}}\n", "package-lock.json": "{}\n", "README.md": "# fixture\n" };

const world = ({ files = BASE, identity = "local:test/one", registration = "REGISTERED" }: { files?: Record<string, string>; identity?: string; registration?: string } = {}) => {
  const core = makeCore();
  const { db } = core;
  db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('p1', 'p1', ?)", [NOW]);
  const bare = remote(files);
  const checkout = join(tempDir("acp-disk-"), "checkout");
  gitSync(dirname(checkout), ["clone", "-q", bare, checkout]);
  db.run(
    "INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, registration, created_at) VALUES ('r1', ?, ?, 'p1', 'primary', ?, ?)",
    [identity, checkout, registration, NOW],
  );
  return { core, db, bare, checkout, stateDir: tempDir("acp-disk-state-") };
};
type World = ReturnType<typeof world>;

const worktree = (w: World, name: string, { detach = false, at = join(dirname(w.checkout), name) } = {}): string => {
  gitSync(w.checkout, ["worktree", "add", "-q", ...(detach ? ["--detach"] : ["-b", name]), at, "origin/main"]);
  return realpathSync(at);
};

const cleaner = (w: World, ports: Partial<DiskPorts> = {}, more: Partial<ConstructorParameters<typeof DiskClean>[0]> = {}): DiskClean =>
  new DiskClean({ db: w.db, ports: { ...diskPorts(w.stateDir), now: later, ...ports }, onProblem: () => undefined, enabled: true, ...more });

const why = (outcome: DiskOutcome, path: string): string | undefined => outcome.skips.find((skip) => skip.path === path)?.reason;

/** A process that holds `file` open until the test ends. */
const holder = async (file: string): Promise<void> => {
  children.push(spawn("sh", ["-c", "exec 3<\"$0\"; exec sleep 60", file], { cwd: "/", stdio: "ignore" }));
  await new Promise((resolve) => setTimeout(resolve, 300));
};

/** A fake gh: `open` answers `--state open`, everything else answers no pull request. */
const gh = (w: World, open: unknown[] = []): Partial<DiskPorts> => {
  const real = diskPorts(w.stateDir);
  return {
    run: async (command, args, cwd) =>
      command !== "gh" ? real.run(command, args, cwd) : { code: 0, stdout: JSON.stringify(args.includes("open") ? open : []), stderr: "" },
  };
};

describe("the disk clean-up looks again before each removal", () => {
  it("never takes git's own folder, a repository inside a clean: path, or an installer in a clean: dist", async () => {
    const w = world({ files: { ...BASE, ".gitignore": "out/\n.*\n!.gitignore\ndist/\n" } });
    const checkout = realpathSync(w.checkout);
    // One level down: git itself does not call a folder ignored whose child is a repository.
    write(checkout, { "out/a/mine/notes": "only copy\n", "dist/final.dmg": "release\n" });
    gitSync(join(checkout, "out", "a", "mine"), ["init", "-q"]);

    const outcome = await cleaner(w, {}, { clean: () => ["out", "dist", ".git/objects"] }).clean();
    expect(outcome.removed).toEqual([]);
    for (const path of ["out/a/mine/notes", "dist/final.dmg", ".git/objects"]) expect(existsSync(join(checkout, path))).toBe(true);
    expect(why(outcome, join(checkout, "out"))).toBe("it holds a git repository, a/mine");
    expect(why(outcome, join(checkout, "dist"))).toMatch(/^it holds final\.dmg, a kind of file a build does not make/u);
    expect(outcome.skips.map((skip) => skip.reason)).toContain("clean: .git/objects is in git's own folder");
  });

  it("keeps a .build whose SwiftPM clone has a commit or an edit its remote lacks, and a node_modules holding a bare repository", async () => {
    const w = world({ files: { ...BASE, "Package.swift": "// swift-tools-version:6.0\n" } });
    const dependency = remote({ "Sources/Lib.swift": "public let x = 1\n" });
    const swift = (name: string): { path: string; checkout: string; mirror: string } => {
      const path = worktree(w, name);
      const mirror = join(path, ".build", "repositories", "lib-1a2b");
      gitSync(path, ["clone", "-q", "--mirror", dependency, mirror]);
      const checkout = join(path, ".build", "checkouts", "lib");
      gitSync(path, ["clone", "-q", mirror, checkout]);
      return { path, checkout, mirror };
    };
    const clean = swift("clean");
    const committed = swift("committed");
    commit(committed.checkout, { "patch.swift": "// mine\n" }, "unpublished");
    // Pushed into the mirror beside it, which goes with the .build: still only here.
    const pushed = swift("pushed");
    commit(pushed.checkout, { "patch.swift": "// mine\n" }, "unpublished");
    gitSync(pushed.checkout, ["push", "-q", "origin", "HEAD:refs/heads/mine"]);
    const edited = swift("edited");
    write(edited.checkout, { "notes.txt": "mine\n" });
    const bare = worktree(w, "bare");
    gitSync(bare, ["clone", "-q", "--bare", dependency, join(bare, "node_modules", "lib.git")]);

    const outcome = await cleaner(w).clean();
    expect(existsSync(clean.path)).toBe(false);
    expect(existsSync(join(committed.checkout, "patch.swift"))).toBe(true);
    expect(why(outcome, committed.path)).toContain("checkouts/lib stands at a commit its remote does not have");
    expect(why(outcome, pushed.path)).toContain("checkouts/lib stands at a commit its remote does not have");
    expect(why(outcome, edited.path)).toContain("checkouts/lib has edits");
    expect(existsSync(join(bare, "node_modules", "lib.git", "HEAD"))).toBe(true);
    expect(why(outcome, bare)).toContain("it holds a bare git repository, lib.git");
  });

  it("keeps what stands at a worktree's old path when it is another clone now, or no checkout of its own", async () => {
    const w = world();
    const review = worktree(w, "review", { detach: true });
    renameSync(review, join(dirname(review), "moved"));
    gitSync(dirname(review), ["clone", "-q", w.bare, review]);
    write(review, { "out/notes": "another checkout\n" });
    // A worktree inside the checkout that lost its .git: git there is the checkout's.
    const inner = worktree(w, "inner", { detach: true, at: join(w.checkout, ".worktrees", "inner") });
    rmSync(join(inner, ".git"));
    write(inner, { "out/data": "only copy\n" });

    const outcome = await cleaner(w, {}, { clean: () => ["out"] }).clean();
    expect(existsSync(join(review, "out", "notes"))).toBe(true);
    expect(why(outcome, review)).toMatch(/^it is not a worktree of .*: its git is .*review\/\.git$/u);
    expect(existsSync(join(inner, "out", "data"))).toBe(true);
    expect(why(outcome, inner)).toBe(`git's checkout here begins at ${realpathSync(w.checkout)}`);
  });

  it("keeps a folder holding a file taken out of git but kept on disk, in a worktree and under clean:", async () => {
    const w = world({ files: { ...BASE, ".gitignore": "", "node_modules/local.js": "baseline\n", "out/kept.txt": "baseline\n" } });
    const review = worktree(w, "review", { detach: true });
    const checkout = realpathSync(w.checkout);
    for (const [root, file] of [[review, "node_modules/local.js"], [checkout, "out/kept.txt"]] as const) {
      write(root, { ".gitignore": "node_modules/\nout/\n" });
      gitSync(root, ["rm", "-q", "--cached", file]);
      write(root, { [file]: "my own words\n" });
    }

    const outcome = await cleaner(w, {}, { clean: () => ["out"] }).clean();
    expect(outcome.removed).toEqual([]);
    expect(existsSync(join(review, "node_modules", "local.js"))).toBe(true);
    expect(why(outcome, review)).toContain("node_modules/ (git sees node_modules/local.js in it as changed or not ignored)");
    expect(existsSync(join(checkout, "out", "kept.txt"))).toBe(true);
    expect(why(outcome, join(checkout, "out"))).toBe("git sees out/kept.txt in it as changed or not ignored");
  });

  it("keeps a clean: path with an open file under a Korean name", async () => {
    const w = world();
    const file = join(realpathSync(w.checkout), "out", "한글", "파일");
    write(w.checkout, { "out/한글/파일": "in use\n" });
    await holder(file);

    const outcome = await cleaner(w, {}, { clean: () => ["out/한글"] }).clean();
    expect(existsSync(file)).toBe(true);
    expect(why(outcome, dirname(file))).toBe(`a process has ${file} open`);
  });

  it("keeps a clean: path in the checkout that a live session works in", async () => {
    const w = world();
    const checkout = realpathSync(w.checkout);
    write(checkout, { "out/session/state": "unfinished\n" });
    const session = w.core.sessions.create({ provider: "claude", model: "claude-test", effort: "high", workdir: join(checkout, "out", "session") });
    expect(w.core.sessions.transition(session.sessionId, SessionLifecycle.READY, "test").allowed).toBe(true);

    const outcome = await cleaner(w, {}, { clean: () => ["out"] }).clean();
    expect(existsSync(join(checkout, "out", "session", "state"))).toBe(true);
    expect(why(outcome, join(checkout, "out"))).toBe("a live session works in it");
  });

  it("keeps a worktree without a branch at the head of an open item's pull request, or of any open pull request", async () => {
    const w = world({ identity: "github:acme/widget" });
    const review = worktree(w, "review", { detach: true });
    const head = commit(review, { feature: "in review\n" });
    gitSync(review, ["push", "-q", "origin", "HEAD:refs/heads/feature"]);
    w.db.run(
      "INSERT INTO work_items (project_id, flow, node, title, request, repository_id, pr_number, vars_json, created_at, updated_at) VALUES ('p1', 'code', 'review', 't', 'r', 'r1', 9, ?, ?, ?)",
      [JSON.stringify({ $: { head: null, seen: { head, at: NOW } } }), NOW, NOW],
    );
    const id = w.db.get<{ id: number }>("SELECT max(id) AS id FROM work_items")!.id;

    const held = await cleaner(w, gh(w), { gh: "gh" }).clean();
    expect(existsSync(review)).toBe(true);
    expect(why(held, review)).toBe(`open item w${id} has pull request #9 at its commit`);

    w.db.run("UPDATE work_items SET state = 'dropped'");
    const open = await cleaner(w, gh(w, [{ number: 12, state: "OPEN", headRefOid: head, headRefName: "feature" }]), { gh: "gh" }).clean();
    expect(existsSync(review)).toBe(true);
    expect(why(open, review)).toBe("pull request #12 is open at its commit");

    expect((await cleaner(w, gh(w), { gh: "gh" }).clean()).removed.map((removal) => removal.path)).toEqual([review]);
  });

  it("asks the remote, not a local remote-tracking ref, whether a commit is pushed, and keeps when it does not answer", async () => {
    const w = world();
    const review = worktree(w, "review", { detach: true });
    commit(review, { draft: "only here\n" });
    gitSync(review, ["push", "-q", "origin", "HEAD:refs/heads/review"]);
    gitSync(w.checkout, ["fetch", "-q", "origin"]);
    gitSync(w.bare, ["branch", "-D", "review"]);

    const outcome = await cleaner(w).clean();
    expect(existsSync(join(review, "draft"))).toBe(true);
    expect(why(outcome, review)).toBe("it has no branch and its HEAD is on no remote branch");

    const away = world();
    const merged = worktree(away, "merged", { detach: true });
    gitSync(away.checkout, ["remote", "set-url", "origin", join(tempDir("acp-disk-gone-"), "nothing.git")]);
    const silent = await cleaner(away).clean();
    expect(existsSync(merged)).toBe(true);
    expect(why(silent, merged)).toMatch(/^whether its commits are on the remote cannot be read: git ls-remote origin failed/u);
  });

  it("reads open files after the size: a file opened while du runs keeps the worktree", async () => {
    const w = world();
    const review = worktree(w, "review", { detach: true });
    const real = diskPorts(w.stateDir);
    let sizes = 0;
    const run: DiskPorts["run"] = async (command, args, cwd) => {
      if (command === "du" && args[1] === review && ++sizes === 2) await holder(join(review, "README.md"));
      return real.run(command, args, cwd);
    };

    const outcome = await cleaner(w, { run }).clean();
    expect(sizes).toBe(2);
    expect(existsSync(join(review, "README.md"))).toBe(true);
    expect(why(outcome, review)).toBe(`a process has ${join(review, "README.md")} open`);
  });

  it("cleans nothing of a TEMPORARY repository, nor a worktree that is one's checkout", async () => {
    const w = world({ registration: "TEMPORARY" });
    write(w.checkout, { "out/only": "run data\n" });
    expect((await cleaner(w, {}, { clean: () => ["out"] }).clean()).removals).toEqual([]);
    expect(existsSync(join(w.checkout, "out", "only"))).toBe(true);

    const registered = world();
    const run = worktree(registered, "run", { detach: true });
    registered.db.run(
      "INSERT INTO repositories (repository_id, identity, checkout_path, registration, created_at) VALUES ('t1', 'local:test/run', ?, 'TEMPORARY', ?)",
      [run, NOW],
    );
    expect((await cleaner(registered).clean()).removals).toEqual([]);
    expect(existsSync(run)).toBe(true);
  });

  it("takes clean: only from settings that read now: the default branch's copy for a GitHub repository, nothing without one", async () => {
    const w = world();
    const checkout = realpathSync(w.checkout);
    const settings = new ProjectSettings({ db: w.db, onProblem: () => undefined });
    const disk = cleaner(w, {}, { clean: (id) => settings.cleanPaths(id) });
    write(checkout, { ".agent-control-plane/work.yaml": "clean: [out]\n" });
    expect(settings.cleanPaths("r1")).toEqual(["out"]);
    expect(settings.forCheckout(w.checkout).clean).toEqual(["out"]);
    write(checkout, { ".agent-control-plane/work.yaml": "clean: [\n", "out/keep": "local\n" });
    expect(settings.forCheckout(w.checkout).clean).toEqual(["out"]);
    expect((await disk.clean()).removals).toEqual([]);
    expect(existsSync(join(checkout, "out", "keep"))).toBe(true);

    // On GitHub the checkout may stand on an old commit that still has the path; the default branch's copy decides.
    w.db.run("UPDATE repositories SET identity = 'github:acme/widget'");
    const configDir = tempDir("acp-disk-config-");
    const copy = new ProjectSettings({ db: w.db, configDir, onProblem: () => undefined });
    const github = cleaner(w, {}, { clean: (id) => copy.cleanPaths(id) });
    write(checkout, { ".agent-control-plane/work.yaml": "clean: [out]\n" });
    expect((await github.clean()).removals).toEqual([]);
    write(join(configDir, "r1"), { "ids.json": JSON.stringify({ files: { "work.yaml": "a1" }, broken: {} }), "work.yaml": "ci: none\n" });
    expect((await github.clean()).removals).toEqual([]);
    write(join(configDir, "r1"), { "ids.json": JSON.stringify({ files: { "work.yaml": "a1" }, broken: { "work.yaml": "b2" } }), "work.yaml": "clean: [out]\n" });
    expect((await github.clean()).removals).toEqual([]);
    expect(existsSync(join(checkout, "out", "keep"))).toBe(true);
    write(join(configDir, "r1"), { "ids.json": JSON.stringify({ files: { "work.yaml": "a1" }, broken: {} }) });
    expect((await github.clean()).removed.map((removal) => removal.path)).toEqual([join(checkout, "out")]);
  });

  it("keeps a path whose size cannot be read", async () => {
    const w = world();
    write(w.checkout, { "out/unreadable/file": "only copy\n" });
    const real = diskPorts(w.stateDir);
    const run: DiskPorts["run"] = async (command, args, cwd) =>
      command === "du" ? { code: 1, stdout: "4\tout\n", stderr: "du: out/unreadable: Permission denied" } : real.run(command, args, cwd);

    const outcome = await cleaner(w, { run }, { clean: () => ["out"] }).clean();
    expect(existsSync(join(w.checkout, "out", "unreadable", "file"))).toBe(true);
    expect(why(outcome, join(realpathSync(w.checkout), "out"))).toBe("its size cannot be read: du: out/unreadable: Permission denied");
  });

  it("keeps a worktree with a merge under way, even when nothing in it changed", async () => {
    const w = world();
    const integration = worktree(w, "integration");
    gitSync(integration, ["switch", "-q", "-c", "topic"]);
    commit(integration, { new: "new\n" }, "topic");
    gitSync(integration, ["switch", "-q", "integration"]);
    gitSync(integration, ["merge", "-q", "-s", "ours", "--no-commit", "topic"]);

    const outcome = await cleaner(w).clean();
    expect(existsSync(integration)).toBe(true);
    expect(why(outcome, integration)).toBe("a merge is under way in it");
  });

  it("keeps a dist that holds any kind of file a web build does not write, and removes one that holds only those", async () => {
    const w = world();
    const media = worktree(w, "media", { detach: true });
    write(media, { "dist/app.js": "1\n", "dist/final.mpeg": "video\n" });
    const archive = worktree(w, "archive", { detach: true });
    write(archive, { "dist/release.tar.zst": "archive\n" });
    const web = worktree(w, "web", { detach: true });
    write(web, { "dist/app.js": "1\n", "dist/app.js.map": "{}\n", "dist/index.html": "<p>\n", "dist/assets/app.css": "p{}\n" });

    const outcome = await cleaner(w).clean();
    expect(existsSync(join(media, "dist", "final.mpeg"))).toBe(true);
    expect(why(outcome, media)).toContain("dist/ (it holds final.mpeg, a kind of file a build does not make");
    expect(existsSync(join(archive, "dist", "release.tar.zst"))).toBe(true);
    expect(existsSync(web)).toBe(false);
  });

  it("keeps a __pycache__ whose bytecode has no source beside it", async () => {
    const w = world();
    const only = worktree(w, "only", { detach: true });
    write(only, { "__pycache__/only.cpython-312.pyc": "only copy\n" });
    const sourced = worktree(w, "sourced", { detach: true });
    commit(sourced, { "tool.py": "print(1)\n" });
    gitSync(sourced, ["push", "-q", "origin", "HEAD:refs/heads/sourced"]);
    write(sourced, { "__pycache__/tool.cpython-312.pyc": "bytecode\n", "__pycache__/tool.cpython-312.opt-1.pyc": "bytecode\n" });

    const outcome = await cleaner(w).clean();
    expect(existsSync(join(only, "__pycache__", "only.cpython-312.pyc"))).toBe(true);
    expect(why(outcome, only)).toContain("1 other ignored, like __pycache__/");
    expect(existsSync(sourced)).toBe(false);
  });

  it("looks at each path again right before it goes: an installer written into dist during the run keeps it", async () => {
    const w = world({ files: { ...BASE, ".gitignore": `${BASE[".gitignore"]}trigger\n` } });
    const review = worktree(w, "review", { detach: true });
    write(review, { "dist/app.js": "generated\n" });
    write(w.checkout, { trigger: "go\n" });
    const real = diskPorts(w.stateDir);
    const remove: DiskPorts["remove"] = async (path) => {
      if (path.endsWith("/trigger")) write(review, { "dist/final.dmg": "release\n" });
      return real.remove(path);
    };

    const outcome = await cleaner(w, { remove }, { clean: () => ["trigger"] }).clean();
    expect(outcome.removed.map((removal) => removal.kind)).toEqual(["clean"]);
    expect(existsSync(join(review, "dist", "final.dmg"))).toBe(true);
    expect(why(outcome, join(review, "dist"))).toMatch(/^it holds final\.dmg, a kind of file a build does not make/u);
  });

  it("keeps a clean: path the settings no longer name when its turn comes", async () => {
    const w = world();
    write(w.checkout, { "out/a/one": "1\n", "out/b/two": "2\n" });
    const clean = ["out/a", "out/b"];
    const real = diskPorts(w.stateDir);
    const remove: DiskPorts["remove"] = async (path) => {
      clean.pop();
      return real.remove(path);
    };

    const outcome = await cleaner(w, { remove }, { clean: () => clean }).clean();
    expect(existsSync(join(w.checkout, "out", "a"))).toBe(false);
    expect(existsSync(join(w.checkout, "out", "b", "two"))).toBe(true);
    expect(why(outcome, join(realpathSync(w.checkout), "out", "b"))).toBe("clean: out/b is not in the settings as they read now");
  });

  it("keeps what is left of a repository retired during the run", async () => {
    const w = world();
    write(w.checkout, { "out/a/one": "1\n", "out/b/two": "2\n" });
    const real = diskPorts(w.stateDir);
    const remove: DiskPorts["remove"] = async (path) => {
      w.db.run("UPDATE repositories SET retired_at = ?", [NOW]);
      return real.remove(path);
    };

    const outcome = await cleaner(w, { remove }, { clean: () => ["out/a", "out/b"] }).clean();
    expect(existsSync(join(w.checkout, "out", "b", "two"))).toBe(true);
    expect(why(outcome, join(realpathSync(w.checkout), "out", "b"))).toBe("the repository is no longer registered");
  });
});
