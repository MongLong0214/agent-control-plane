import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import { runDiskCommand } from "../../src/cli/disk-command.ts";
import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { startWorkSocket } from "../../src/daemon/agentcpd.ts";
import { DELETES_NOTHING, DiskLook, diskPorts, READS, startDiskLook, type DiskPorts, type DiskView } from "../../src/disk/disk-look.ts";
import { SessionLifecycle } from "../../src/domain/types.ts";
import { FlowSource } from "../../src/flow/flow-source.ts";
import { WorkLedger } from "../../src/flow/ledger.ts";
import { ProjectSettings } from "../../src/flow/project-settings.ts";
import { copyPath } from "../../src/flow/repo-config.ts";
import { cleanupTempDirs, gitSync, makeCore, makeRepo, tempDir, writeFiles } from "../helpers/fixtures.ts";

/** The disk look (PRD §9.4) over real repositories with real worktrees: real git, du, find and lsof. */

afterAll(cleanupTempDirs);
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

const HOUR = 60 * 60 * 1000;
const NOW = "2026-12-31T00:00:00.000Z";
/** Less than 10 % free everywhere. */
const low = { free: async () => ({ free: 5, total: 100 }) };

/** Every path under `root`, with its kind, bytes, mtime and link target: what a deletion or a write would change. */
const snapshot = (root: string): Record<string, string> => {
  const seen: Record<string, string> = {};
  const walk = (path: string): void => {
    const stat = lstatSync(path);
    const what = stat.isSymbolicLink() ? `link ${readlinkSync(path)}`
      : stat.isFile() ? `file ${createHash("sha256").update(readFileSync(path)).digest("hex")}` : "dir";
    seen[path] = `${what} ${stat.size} ${stat.mtimeMs}`;
    if (stat.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
  };
  walk(root);
  return seen;
};

/** The timer started as the daemon starts it and stopped at its first look: what that look wrote. */
const firstLook = (disk: DiskLook, options: Parameters<typeof startDiskLook>[1]) =>
  new Promise<string | null>((resolve, reject) => {
    const timer = startDiskLook({
      free: () => disk.free(),
      warn: () => {
        timer.stop();
        const turn = disk.warn();
        turn.then(resolve, reject);
        return turn;
      },
    }, options);
  });

/** One project with its registered checkout, the ledger, and the disk look as agentcpd.ts makes it. */
const world = (checkout: string) => {
  const core = makeCore();
  const { db } = core;
  db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('p1', 'p1', ?)", [NOW]);
  db.run("INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r1', 'local:test/one', ?, 'p1', 'primary', ?)", [checkout, NOW]);
  const ledger = new WorkLedger({ db, clock: core.clock, audit: core.audit, flows: new FlowSource({ db, onProblem: () => undefined }) });
  const configDir = tempDir("acp-disk-config-");
  const settings = new ProjectSettings({ db, configDir, onProblem: () => undefined });
  const commands: string[] = [];
  const made = (ports: Partial<DiskPorts> = {}, now = Date.now): DiskLook => {
    const real = diskPorts();
    const run: DiskPorts["run"] = (read, cwd, path) => { commands.push(read); return real.run(read, cwd, path); };
    return new DiskLook({ db, ports: { ...real, run, ...ports }, clean: (id) => settings.cleanPaths(id), ledger, now });
  };
  return { core, db, ledger, configDir, commands, made };
};

const project = (view: DiskView) => view.projects[0]!;

describe("ACP's disk module only looks", () => {
  it("leaves every file, its bytes and mtime, and every worktree as they were, whichever way it is reached", { timeout: 120_000 }, async () => {
    const parent = realpathSync(tempDir("acp-disk-look-"));
    const seed = join(parent, "seed");
    mkdirSync(join(seed, ".agent-control-plane"), { recursive: true });
    gitSync(parent, ["init", "-q", "-b", "main", seed]);
    writeFileSync(join(seed, ".gitignore"), "node_modules/\n.build/\n*.blend\n.env.local\ncache/\nlink\n");
    writeFileSync(join(seed, ".gitattributes"), "doc filter=copy\n");
    writeFileSync(join(seed, "doc"), "draft\n");
    writeFileSync(join(seed, "package.json"), "{\"name\":\"fixture\"}\n");
    writeFileSync(join(seed, "package-lock.json"), "{}\n");
    writeFileSync(join(seed, ".agent-control-plane", "work.yaml"), "clean: [cache, link]\n");
    gitSync(seed, ["add", "-A"]);
    gitSync(seed, ["commit", "-q", "-m", "seed"]);
    const checkout = join(parent, "checkout");
    gitSync(parent, ["clone", "-q", seed, checkout]);
    const outside = join(parent, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "not this repository's\n");

    // As on 2026-12-30: a merged, clean worktree whose ignored files were someone's work.
    const merged = join(parent, "merged");
    gitSync(checkout, ["worktree", "add", "-q", "-b", "merged", merged, "origin/main"]);
    const files: Record<string, string> = {
      ".env.local": "TOKEN_NAME_ONLY=1\n",
      ".build/debug/App": "binary\n",
      "scene.blend": "months of work\n",
      "node_modules/left-pad/index.js": "module.exports = 1;\n",
      "cache/data.bin": "made again\n",
    };
    for (const root of [checkout, merged]) writeFiles(root, files);
    // The merged worktree's own folders are the largest.
    writeFileSync(join(merged, "node_modules/left-pad/index.js"), "x".repeat(1_000_000));
    writeFileSync(join(merged, ".build/debug/App"), "x".repeat(500_000));
    const months = new Date("2026-06-01T00:00:00Z");
    utimesSync(join(merged, "scene.blend"), months, months);
    symlinkSync(outside, join(checkout, "link"));
    const detached = join(parent, "detached");
    gitSync(checkout, ["worktree", "add", "-q", "--detach", detached, "origin/main"]);
    writeFileSync(join(detached, "scene.blend"), "a review's render\n");
    // A clean filter that writes a file whenever git hashes `doc`, which looks changed; and a split index.
    gitSync(checkout, ["config", "filter.copy.clean", "tee .git/doc-copy"]);
    writeFileSync(join(checkout, "doc"), "DRAFT\n");
    utimesSync(join(checkout, "doc"), 100, 100);
    gitSync(checkout, ["update-index", "--split-index"]);
    const shared = join(checkout, gitSync(checkout, ["rev-parse", "--shared-index-path"]));
    utimesSync(shared, months, months);

    const w = world(checkout);
    const before = { files: snapshot(parent), worktrees: gitSync(checkout, ["worktree", "list", "--porcelain"]) };
    expect(Object.keys(before.files).length).toBeGreaterThan(40);

    // Show, through the work socket and agentctl.
    const disk = w.made();
    const cp = { workService: { handle: () => allow(ReasonCode.OK, null) }, stepDelivery: { deliverOpenSteps: () => undefined }, bindings: { onSwitch: () => undefined } };
    const socket = await startWorkSocket(cp as unknown as Parameters<typeof startWorkSocket>[0], tempDir("acp-disk-state-"), { lock: { held: () => true } }, { disk });
    let out = "";
    const io = { socketPath: socket.socketPath, stdout: { write: (text: string) => (out += text) }, stderr: { write: (text: string) => (out += text) } };
    try {
      expect(await runDiskCommand([], io)).toBe(0);
      expect(out).toContain(`${DELETES_NOTHING}\np1\n  largest folders:\n`);
      out = "";
      expect(await runDiskCommand(["clean"], io)).toBe(2);
      expect(out).toMatch(/^unknown disk arguments: clean\n/u);
      expect(out).toContain(DELETES_NOTHING);
      expect(await disk.handle("disk.clean", {})).toMatchObject({ allowed: false, reasonCode: ReasonCode.INVALID_ARGUMENT });
    } finally {
      await socket.close();
    }
    const shown = project(await disk.show());
    // Nothing in a worktree is named; in the checkout, the shared index and the link speak against both clean: paths.
    expect(shown.candidates).toEqual([]);
    expect(shown.left).toEqual([
      { path: join(checkout, "cache"), bytes: expect.any(Number) as unknown, why: "the repository has a shared index, which reading would touch" },
      { path: join(checkout, "link"), bytes: expect.any(Number) as unknown, why: "a symbolic link" },
    ]);
    expect(shown.largest.slice(0, 2).map((folder) => folder.path)).toEqual([join(merged, "node_modules"), join(merged, ".build")]);

    // With half the disk free, warn reads free space and starts no command.
    w.commands.length = 0;
    expect(await w.made({ free: async () => ({ free: 50, total: 100 }) }).warn()).toBeNull();
    expect(w.commands).toEqual([]);

    // A restart: made again and started as the daemon does, with less than 10 % free: one item.
    const first = await firstLook(w.made(low), { checkMs: 10 });
    expect(first).toMatch(/^w\d+$/u);
    const item = w.ledger.get(first!)!;
    expect(item.open?.roleKey).toBe("PRIMARY_CTO:p1");
    expect(item.request).toContain(DELETES_NOTHING);
    expect(item.request).toMatch(/- \d+(\.\d)? [KMG]?B {2}\S+merged\/node_modules\n/u);

    expect({ files: snapshot(parent), worktrees: gitSync(checkout, ["worktree", "list", "--porcelain"]) }).toEqual(before);

    // One disk item at a time: while it is open a new largest folder and a restart measure nothing; then one a day.
    writeFiles(merged, { "renders/take.mov": "x".repeat(2_000_000) });
    w.commands.length = 0;
    expect(await w.made(low).warn()).toBeNull();
    expect(await firstLook(w.made(low), { checkMs: 10 })).toBeNull();
    expect(w.commands).toEqual([]);
    expect(w.ledger.drop(first!, "freed").allowed).toBe(true);
    expect(await w.made(low).warn()).toBeNull();
    const next = await w.made(low, () => Date.now() + 24 * HOUR).warn();
    expect(next).toMatch(/^w\d+$/u);
    expect(w.ledger.get(next!)!.request).toMatch(/merged\/renders\n/u);
  });

  it("calls a clean: path of the checkout a candidate only when nothing speaks against it", { timeout: 120_000 }, async () => {
    const checkout = realpathSync(makeRepo({ ".gitignore": "cache/\n*.tmp\nvia\n", "assets/scene.blend": "tracked\n" }));
    const rows: [string, string | null][] = [
      ["cache/ok", null],
      ["cache/link", "a symbolic link"],
      ["via/inner", "reached through the link"],
      ["cache/file.txt", "not a folder"],
      ["../elsewhere", "not a folder inside the checkout"],
      ["reports", "the folder itself is not ignored by git"],
      ["assets", "HEAD tracks assets/scene.blend"],
      ["cache/staged", "the index has cache/staged/f"],
      ["cache/frames", "named hold"],
      ["cache/linked", "it holds the link"],
      ["cache/history", "which looks like a git repository"],
      ["cache/shared", "has another hard link"],
      ["cache/clone", "a git repository"],
      ["cache/busy", "open in a process"],
    ];
    writeFiles(checkout, {
      ".agent-control-plane/work.yaml": `clean: [${rows.map(([given]) => given).join(", ")}]\n`,
      "cache/ok/data": "made again\n", "cache/file.txt": "a file\n", "elsewhere/data": "x\n", "reports/data.tmp": "x\n",
      "cache/staged/f": "x\n", "cache/frames/hold/scene.blend": "the only copy\n", "cache/linked/data": "x\n",
      "cache/shared/data": "x\n", "cache/busy/data": "x\n", "original": "shared source\n", "inner/data": "x\n",
    });
    symlinkSync(join(checkout, "cache/ok"), join(checkout, "cache/link"));
    symlinkSync(checkout, join(checkout, "via"));
    // Taken out of the index and ignored since, but HEAD still has it.
    writeFileSync(join(checkout, ".gitignore"), "cache/\n*.tmp\nvia\nassets/\n");
    gitSync(checkout, ["rm", "-q", "--cached", "assets/scene.blend"]);
    gitSync(checkout, ["add", "-f", "cache/staged/f"]);
    symlinkSync(join(checkout, "original"), join(checkout, "cache/linked/source"));
    gitSync(checkout, ["init", "-q", "--bare", join(checkout, "cache/history/old.git")]);
    linkSync(join(checkout, "original"), join(checkout, "cache/shared/source"));
    gitSync(checkout, ["init", "-q", join(checkout, "cache/clone")]);
    const busy = spawn("sh", ["-c", "exec 3<\"$0\"; exec sleep 60", join(checkout, "cache/busy/data")], { stdio: "ignore" });
    children.push(busy);
    await new Promise((resolve) => setTimeout(resolve, 300));
    // A worktree is somebody's work: its clean: paths are never named. A worktree path another repository took is not looked at.
    const beside = realpathSync(tempDir("acp-disk-beside-"));
    const worktree = join(beside, "wt");
    gitSync(checkout, ["worktree", "add", "-q", "--detach", worktree]);
    writeFiles(worktree, { "cache/ok/data": "x".repeat(1_000_000) });
    const job = join(beside, "job");
    gitSync(checkout, ["worktree", "add", "-q", "--detach", job]);
    renameSync(job, `${job}-moved`);
    gitSync(dirname(job), ["init", "-q", job]);
    writeFiles(job, { ".gitignore": "cache/\n", "cache/only.blend": "x".repeat(3_000_000) });

    const w = world(checkout);
    const shown = project(await w.made().show());
    const why = (given: string): string | null | undefined =>
      [...shown.candidates, ...shown.left].find((folder) => folder.path === (given.startsWith("..") ? given : join(checkout, given)))?.why;
    for (const [given, reason] of rows) expect([given, why(given)]).toEqual([given, reason === null ? null : expect.stringContaining(reason)]);
    expect(shown.left.every((folder) => folder.why !== null && (folder.path.startsWith("..") || folder.bytes !== null))).toBe(true);
    expect([...shown.candidates, ...shown.left].filter((folder) => folder.path.startsWith(`${worktree}/`))).toEqual([]);
    expect(shown.largest.map((folder) => folder.path)).toContain(join(worktree, "cache"));
    expect(shown.largest.filter((folder) => folder.path.startsWith(`${job}/`))).toEqual([]);

    // What holds the whole checkout: each line holds the ordinary folder, then is put back, so the next line's reason is the first.
    const write = (text: string): void => writeFileSync(join(checkout, ".agent-control-plane/work.yaml"), text);
    const good = readFileSync(join(checkout, ".agent-control-plane/work.yaml"), "utf8");
    const locked = join(beside, "locked");
    let session = "";
    const repoRows: [string, () => void, () => void, string | null][] = [
      ["work.yaml does not parse now", () => write("clean: [\n"), () => write(good), null],
      ["the GitHub copy names work.yaml broken", () => {
        w.db.run("UPDATE repositories SET identity = 'github:owner/one' WHERE repository_id = 'r1'");
        writeFiles(copyPath(w.configDir, "r1"), { "work.yaml": good, "ids.json": JSON.stringify({ files: {}, broken: { "work.yaml": "x" } }) });
      }, () => w.db.run("UPDATE repositories SET identity = 'local:test/one' WHERE repository_id = 'r1'"), null],
      ["an open item on the repository; a disk item does not count", () => {
        w.ledger.add({ projectId: "p1", flow: "chore", title: "disk", request: "disk", origin: "disk:p1:2026-12-30" });
        w.ledger.add({ projectId: "p1", title: "review", request: "keep ./cache/ok until the review is done" });
      }, () => w.db.run("UPDATE work_items SET state = 'dropped'"), "w2 is open on this repository"],
      ["the checkout is a locked worktree", () => {
        gitSync(checkout, ["worktree", "add", "-q", "--detach", locked]);
        writeFiles(locked, { ".agent-control-plane/work.yaml": good, "cache/ok/data": "x\n" });
        gitSync(checkout, ["worktree", "lock", "--reason", "hold for recovery", locked]);
        w.db.run("UPDATE repositories SET checkout_path = ? WHERE repository_id = 'r1'", [locked]);
      }, () => {
        gitSync(checkout, ["worktree", "unlock", locked]);
        w.db.run("UPDATE repositories SET checkout_path = ? WHERE repository_id = 'r1'", [checkout]);
      }, "the checkout is locked"],
      ["a live session works in the checkout", () => {
        session = w.core.sessions.create({ provider: "claude", model: "claude-test", effort: "high", workdir: join(checkout, "src") }).sessionId;
        expect(w.core.sessions.transition(session, SessionLifecycle.READY, "test").allowed).toBe(true);
      }, () => expect(w.core.sessions.transition(session, SessionLifecycle.STOPPED, "test").allowed).toBe(true), "a live session works in this checkout"],
      // Last: a shared index file stays after --no-split-index until git expires it.
      ["a shared index", () => gitSync(checkout, ["update-index", "--split-index"]), () => undefined, "the repository has a shared index, which reading would touch"],
    ];
    for (const [what, apply, undo, reason] of repoRows) {
      apply();
      const view = project(await w.made().show());
      const at = w.db.all<{ checkout_path: string }>("SELECT checkout_path FROM repositories WHERE repository_id = 'r1'")[0]!.checkout_path;
      const found = [...view.candidates, ...view.left].find((folder) => folder.path === join(at, "cache/ok"));
      expect([what, found?.why ?? null, found === undefined]).toEqual([what, reason, reason === null]);
      undo();
    }
  });

  it("warns about the filesystem that is low, and not while any disk item is open", async () => {
    const full = realpathSync(makeRepo({ "cache/data": "x\n" }));
    const roomy = realpathSync(makeRepo({ "cache/data": "x".repeat(2_000_000) }));
    const w = world(full);
    w.db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('p2', 'p2', ?)", [NOW]);
    w.db.run("INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r2', 'local:test/two', ?, 'p2', 'primary', ?)", [roomy, NOW]);
    const volumes = { free: async (path: string) => (path.startsWith(full) ? { free: 5, total: 100 } : { free: 70, total: 100 }) };
    // A warning of the clean-up before this build is still open: nothing is measured, nothing written.
    const old = w.ledger.add({ projectId: "p2", flow: "chore", title: "old", request: "old", origin: "disk-clean:p2:2026-12-30T00:00:00.000Z" });
    expect(await w.made(volumes).warn()).toBeNull();
    expect(w.commands).toEqual([]);
    expect(w.ledger.drop(old.allowed ? old.value.id : 0, "done").allowed).toBe(true);
    const id = await w.made(volumes).warn();
    expect(w.ledger.get(id!)).toMatchObject({ projectId: "p1" });
    expect(w.ledger.get(id!)!.request).not.toContain(roomy);
    // The repository's own .git is never named as a folder to look at for space.
    expect(w.ledger.get(id!)!.request).toContain(`${full}/cache`);
    expect(w.ledger.get(id!)!.request).not.toContain(".git");
  });

  it("can start only reading commands and holds no way to delete, move or write", () => {
    expectTypeOf<keyof DiskPorts>().toEqualTypeOf<"run" | "stat" | "realpath" | "free">();
    expectTypeOf<Parameters<DiskPorts["run"]>[0]>().toEqualTypeOf<keyof typeof READS>();
    expect(Object.fromEntries(Object.entries(READS).map(([name, read]) => [name, read("P").join(" ")]))).toEqual({
      worktrees: "git worktree list --porcelain -z",
      gitDirs: "git rev-parse --path-format=absolute --git-dir --git-common-dir",
      entries: "du -x -k -d 1 P",
      size: "du -x -sk P",
      ignored: "git check-ignore --no-index -q -- P",
      inHead: "git ls-tree -r --name-only -z HEAD -- P",
      inIndex: "git ls-files -z -- P",
      sharedIndex: "find P -maxdepth 1 -name sharedindex.* -print -quit",
      content: "find P ( -type l -o -type f -links +1 -o -name .git -o -name HEAD -o -name objects -o -iname *hold* -o -iname *held* -o -iname *keep* "
        + "-o -iname *review* -o -iname *inspect* -o -iname *recover* -o -iname *backup* -o -iname *rescue* -o -iname *보류* -o -iname *검수* "
        + "-o -iname *복구* -o -iname *보존* ) -print",
      open: "lsof -n -P -w -F n",
    });
    // What src/disk takes from node: named imports only, from these, and one spawn, the one that runs `READS`.
    const dir = join(import.meta.dirname, "../../src/disk");
    for (const name of readdirSync(dir)) {
      const source = readFileSync(join(dir, name), "utf8");
      expect(source, name).not.toMatch(/\brequire\(|\bimport\(|\bprocess\.binding\b/u);
      const imports = [...source.matchAll(/^import (?:type )?\{([^}]*)\} from "([^"]+)";$/gmu)];
      expect(imports.length, name).toBe(source.match(/\bfrom "/gu)?.length ?? 0);
      const node = imports.filter((found) => found[2]!.startsWith("node:")).map((found) => `${found[2]!} ${found[1]!.trim()}`);
      expect(node.every((line) => ["node:child_process spawn", "node:fs/promises lstat, realpath, statfs", "node:path basename, dirname, isAbsolute, join, normalize, relative, sep"].includes(line)), node.join("\n")).toBe(true);
      expect(source.match(/\bspawn\(/gu)?.length ?? 0, name).toBeLessThanOrEqual(1);
    }
  });
});

describe("the disk look's timer", () => {
  it("looks on low space once, then again only after it was above 12 % or fell by another 2 % of the disk", async () => {
    vi.useFakeTimers();
    try {
      // Each check reads the next value: a disk that lives at 9.9 %, goes back and forth over the line, recovers, falls again, falls further.
      const ratios = [0.099, 0.099, 0.101, 0.099, 0.13, 0.099, 0.099, 0.08, 0.078, 0.078];
      let checks = 0;
      let looks = 0;
      let clock = 0;
      const timer = startDiskLook({
        warn: async () => {
          looks += 1;
          return null;
        },
        free: async () => {
          const ratio = ratios[Math.min(checks, ratios.length - 1)]!;
          checks += 1;
          return { path: "/", free: ratio * 1000, total: 1000, ratio };
        },
      }, { checkMs: 10 * 60 * 1000, now: () => clock });
      const after = [] as number[];
      for (let at = 0; at < ratios.length; at += 1) {
        clock += 2 * HOUR;
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        after.push(looks);
      }
      timer.stop();
      expect(after).toEqual([1, 1, 1, 1, 1, 2, 2, 2, 3, 3]);
    } finally {
      vi.useRealTimers();
    }
  });
});
