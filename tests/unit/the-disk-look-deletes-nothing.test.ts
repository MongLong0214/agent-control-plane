import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, expectTypeOf, it, vi } from "vitest";

import { runDiskCommand } from "../../src/cli/disk-command.ts";
import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { startWorkSocket } from "../../src/daemon/agentcpd.ts";
import { Db } from "../../src/db/database.ts";
import { DELETES_NOTHING, DiskLook, diskPorts, NAMED, READS, startDiskLook, type DiskPorts, type DiskView, size } from "../../src/disk/disk-look.ts";
import { FlowSource } from "../../src/flow/flow-source.ts";
import { WorkLedger } from "../../src/flow/ledger.ts";
import { ProjectSettings } from "../../src/flow/project-settings.ts";
import { cleanupTempDirs, gitSync, makeCore, makeRepo, tempDir, writeFiles } from "../helpers/fixtures.ts";

/** The disk look (PRD §9.4) over real repositories with real worktrees: real git, find and du. */

afterAll(cleanupTempDirs);

const HOUR = 60 * 60 * 1000;
const NOW = "2026-12-31T00:00:00.000Z";
const LINKED = "a symbolic link or reached through one, not measured";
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

/** Project p1 with its registered checkout, the ledger, and the disk look as agentcpd.ts makes it; `commands` are what it started. */
const world = (checkout: string) => {
  const core = makeCore();
  const { db } = core;
  db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('p1', 'p1', ?), ('p2', 'p2', ?)", [NOW, NOW]);
  const register = (id: string, path: string, projectId = "p1"): void =>
    void db.run("INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      [id, `local:test/${id}`, path, projectId, id === "r1" || projectId !== "p1" ? "primary" : "secondary", NOW]);
  register("r1", checkout);
  const ledger = new WorkLedger({ db, clock: core.clock, audit: core.audit, flows: new FlowSource({ db, onProblem: () => undefined }) });
  const settings = new ProjectSettings({ db, configDir: tempDir("acp-disk-config-"), onProblem: () => undefined });
  const commands: string[] = [];
  const made = (ports: Partial<DiskPorts> = {}, now = Date.now): DiskLook => {
    const real = diskPorts();
    const run: DiskPorts["run"] = (read, cwd, path) => { commands.push(`${read} ${path ?? cwd}`); return real.run(read, cwd, path); };
    return new DiskLook({ db, ports: { ...real, run, ...ports }, clean: (id) => settings.cleanPaths(id), ledger, now });
  };
  return { db, ledger, commands, made, register };
};

const project = (view: DiskView, id = "p1") => view.projects.find((one) => one.projectId === id)!;

describe("ACP's disk module only looks", () => {
  it("leaves every file, its bytes and mtime, objects included, and every worktree as they were, whichever way it is reached", { timeout: 120_000 }, async () => {
    const parent = realpathSync(tempDir("acp-disk-look-"));
    const seed = join(parent, "seed");
    mkdirSync(join(seed, ".agent-control-plane"), { recursive: true });
    gitSync(parent, ["init", "-q", "-b", "main", seed]);
    gitSync(seed, ["config", "uploadpack.allowFilter", "true"]);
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
    utimesSync(join(checkout, gitSync(checkout, ["rev-parse", "--shared-index-path"])), months, months);
    // A partial clone that lacks its trees: a look must fetch none.
    const partial = join(parent, "partial");
    gitSync(parent, ["clone", "-q", "--filter=tree:0", "--no-checkout", `file://${seed}`, partial]);
    writeFiles(partial, { ".agent-control-plane/work.yaml": "clean: [cache]\n", "cache/data": "keep\n" });

    const w = world(checkout);
    w.register("r2", partial);
    const before = { files: snapshot(parent), worktrees: gitSync(checkout, ["worktree", "list", "--porcelain"]) };
    expect(Object.keys(before.files).length).toBeGreaterThan(40);

    // Show, through the work socket and agentctl.
    const disk = w.made();
    const cp = { workService: { handle: () => allow(ReasonCode.OK, null) }, stepDelivery: { deliverOpenSteps: () => undefined }, bindings: { onSwitch: () => undefined } };
    const socket = await startWorkSocket(cp as unknown as Parameters<typeof startWorkSocket>[0], tempDir("acp-disk-state-"), { lock: { held: () => true } }, { disk });
    let out = "";
    const io = { socketPath: socket.socketPath, databasePath: "", stdout: { write: (text: string) => (out += text) }, stderr: { write: (text: string) => (out += text) } };
    try {
      expect(await runDiskCommand([], io)).toBe(0);
      expect(out).toContain(`${DELETES_NOTHING}\np1\n  largest folders:\n`);
      expect(out).toContain(`  ${NAMED}:\n`);
      expect(out).not.toMatch(/candidate|reclaim/iu);
      out = "";
      expect(await runDiskCommand(["clean"], io)).toBe(2);
      expect(out).toMatch(/^unknown disk arguments: clean\n/u);
      expect(out).toContain(DELETES_NOTHING);
      expect(await disk.handle("disk.clean", {})).toMatchObject({ allowed: false, reasonCode: ReasonCode.INVALID_ARGUMENT });
    } finally {
      await socket.close();
    }
    const shown = project(await disk.show());
    // Named only in the registered checkouts, as written; the link is named and not measured.
    expect(shown.named).toEqual([
      { path: join(checkout, "cache"), bytes: expect.any(Number) as unknown, note: null },
      { path: join(checkout, "link"), bytes: null, note: LINKED },
      { path: join(partial, "cache"), bytes: expect.any(Number) as unknown, note: null },
    ]);
    expect(shown.largest.slice(0, 2).map((folder) => folder.path)).toEqual([join(merged, "node_modules"), join(merged, ".build")]);

    // With half the disk free, warn reads free space and starts no command.
    w.commands.length = 0;
    expect(await w.made({ free: async () => ({ free: 50, total: 100 }) }).warn()).toBeNull();
    expect(w.commands).toEqual([]);

    // A restart: made again and started as the daemon does, with less than 10 % free: one item.
    const first = await firstLook(w.made(low), { checkMs: 10 });
    const item = w.ledger.get(first!)!;
    expect(item.open?.roleKey).toBe("PRIMARY_CTO:p1");
    expect(item.request).toContain(DELETES_NOTHING);
    expect(item.request).toMatch(/- \d+(\.\d)? (?:[KMG]i)?B {2}\S+merged\/node_modules\n/u);

    expect({ files: snapshot(parent), worktrees: gitSync(checkout, ["worktree", "list", "--porcelain"]) }).toEqual(before);
  });

  it("answers --free by itself and at once, with no daemon and no folder measured", async () => {
    const state = tempDir("acp-disk-free-");
    const checkout = realpathSync(makeRepo());
    const databasePath = join(state, "state.sqlite");
    const db = new Db(databasePath);
    db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('p1', 'p1', ?)", [NOW]);
    db.run("INSERT INTO repositories (repository_id, identity, checkout_path, project_id, created_at) VALUES ('r1', 'local:test/r1', ?, 'p1', ?)", [checkout, NOW]);
    db.close();
    let out = "";
    const io = { socketPath: join(state, "no-daemon.sock"), databasePath, stdout: { write: (text: string) => (out += text) }, stderr: { write: (text: string) => (out += text) } };
    expect(await runDiskCommand(["--free"], io)).toBe(0);
    expect(out).toMatch(/^free space: \S+ (?:[KMGT]i)?B of \S+ (?:[KMGT]i)?B \(\d+\.\d%\) at .+\n$/u);
    out = "";
    expect(await runDiskCommand(["--free", "--json"], io)).toBe(0);
    expect(JSON.parse(out)).toEqual({ free: { path: checkout, free: expect.any(Number), total: expect.any(Number), ratio: expect.any(Number) } });
    out = "";
    expect(await runDiskCommand(["--free"], { ...io, databasePath: join(state, "gone.sqlite") })).toBe(1);
    expect(out).toBe("free space: cannot be read\n");
  });

  it("measures once for everyone who asks while a look runs, and anew after it", async () => {
    const w = world(makeRepo());
    const disk = w.made();
    const [first, second] = await Promise.all([disk.show(), disk.show()]);
    const once = w.commands.length;
    expect(second).toBe(first);
    expect(once).toBeGreaterThan(0);
    await disk.show();
    expect(w.commands).toHaveLength(2 * once);
  });

  it("looks at a registered place only where git answers it as its own, and repeats what the project wrote, unchecked", async () => {
    const checkout = realpathSync(makeRepo({ ".gitignore": "cache/\n" }));
    const other = realpathSync(tempDir("acp-disk-other-"));
    writeFiles(other, { "renders/clip": "x".repeat(262_144) });
    writeFiles(checkout, {
      ".agent-control-plane/work.yaml": "clean: [cache, shared/renders, link, ../elsewhere, missing]\n",
      "cache/data": "made again\n", "art\t2026/file": "x\n", "frames\nold/file": "y\n",
    });
    symlinkSync(other, join(checkout, "shared"));
    symlinkSync(join(checkout, "cache"), join(checkout, "link"));
    const beside = realpathSync(tempDir("acp-disk-beside-"));
    // A worktree is looked at; one whose path another repository took is not, and that is said.
    const worktree = join(beside, "wt");
    gitSync(checkout, ["worktree", "add", "-q", "--detach", worktree]);
    writeFiles(worktree, { "cache/data": "x".repeat(1_000_000) });
    const job = join(beside, "job");
    gitSync(checkout, ["worktree", "add", "-q", "--detach", job]);
    renameSync(job, `${job}-moved`);
    gitSync(beside, ["init", "-q", job]);
    writeFiles(job, { "cache/only.blend": "x".repeat(2_000_000) });
    // A registered folder that lost its git and lies inside another repository.
    const outer = realpathSync(makeRepo({ ".gitignore": "lost/\n", "personal/archive": "another project's\n" }));
    writeFiles(outer, { "lost/cache/data": "x\n" });

    const w = world(checkout);
    w.register("r2", join(outer, "lost"), "p2");
    const view = await w.made().show();
    const shown = project(view);
    expect(shown.named).toEqual([
      { path: join(checkout, "cache"), bytes: expect.any(Number) as unknown, note: null },
      { path: join(checkout, "shared/renders"), bytes: null, note: LINKED },
      { path: join(checkout, "link"), bytes: null, note: LINKED },
      { path: "../elsewhere", bytes: null, note: "outside the checkout, not measured" },
      { path: join(checkout, "missing"), bytes: null, note: "not there" },
    ]);
    expect(w.commands.filter((command) => command.includes(other) || command.includes("shared"))).toEqual([]);
    // Names as they are, tab and line break included; no .git, no link.
    expect(shown.largest.map((folder) => folder.path).sort()).toEqual(
      [".agent-control-plane", "art\t2026", "cache", "frames\nold"].map((name) => join(checkout, name)).concat(join(worktree, "cache")).sort());
    expect(shown.skipped).toEqual([{ path: job, bytes: null, note: expect.stringContaining("git there answers another repository") as unknown }]);
    expect(project(view, "p2")).toEqual({ projectId: "p2", largest: [], named: [], skipped: [{ path: join(outer, "lost"), bytes: null, note: `git there answers ${outer} as its top level` }] });

    // Only what the settings say now: a work.yaml that does not parse names nothing.
    writeFileSync(join(checkout, ".agent-control-plane/work.yaml"), "clean: [\n");
    expect(project(await w.made().show()).named).toEqual([]);
  });

  it("warns once about the least free space, about the folders there only, and not while any disk item is open", async () => {
    vi.useFakeTimers();
    try {
      // The timer: a disk that lives at 9.9 %, goes back and forth over the line, recovers, falls again, falls further.
      const ratios = [0.099, 0.099, 0.101, 0.099, 0.13, 0.099, 0.099, 0.08, 0.078, 0.078];
      let checks = 0;
      let looks = 0;
      let clock = 0;
      const timer = startDiskLook({
        warn: async () => { looks += 1; return null; },
        free: async () => {
          const ratio = ratios[Math.min(checks++, ratios.length - 1)]!;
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

    // 1 % where p1's first checkout is, 9 % where its second is, 70 % for p2: only the 1 % counts.
    const least = realpathSync(makeRepo({ "small/data": "x\n" }));
    const nine = realpathSync(makeRepo({ "large/data": "x".repeat(1_000_000) }));
    const roomy = realpathSync(makeRepo({ "larger/data": "x".repeat(2_000_000) }));
    const w = world(least);
    w.register("r2", nine);
    w.register("r3", roomy, "p2");
    const volumes = { free: async (path: string) => (path.startsWith(least) ? { free: 1, total: 100 } : path.startsWith(nine) ? { free: 9, total: 100 } : { free: 70, total: 100 }) };
    // A warning of the clean-up before this build is still open: nothing is measured, nothing written.
    const old = w.ledger.add({ projectId: "p2", flow: "chore", title: "old", request: "old", origin: "disk-clean:p2:2026-12-30T00:00:00.000Z" });
    expect(await w.made(volumes).warn()).toBeNull();
    expect(w.commands).toEqual([]);
    expect(w.ledger.drop(old.allowed ? old.value.id : 0, "done").allowed).toBe(true);
    const first = await w.made(volumes).warn();
    const request = w.ledger.get(first!)!.request;
    expect(request).toMatch(/is free \(1\.0%\)/u);
    expect(request).toContain(join(least, "small"));
    expect(request).not.toContain(nine);
    expect(request).not.toContain(roomy);

    // One at a time: while it is open, a restart measures nothing; then at most one a day.
    w.commands.length = 0;
    expect(await firstLook(w.made(volumes), { checkMs: 10 })).toBeNull();
    expect(w.commands).toEqual([]);
    expect(w.ledger.drop(first!, "freed").allowed).toBe(true);
    expect(await w.made(volumes).warn()).toBeNull();
    expect(await w.made(volumes, () => Date.now() + 24 * HOUR).warn()).toMatch(/^w\d+$/u);
  });

  it("can start only reading commands and holds no way to delete, move or write", () => {
    expectTypeOf<keyof DiskPorts>().toEqualTypeOf<"run" | "realpath" | "free">();
    expectTypeOf<Parameters<DiskPorts["run"]>[0]>().toEqualTypeOf<keyof typeof READS>();
    expect(Object.fromEntries(Object.entries(READS).map(([name, read]) => [name, read("P").join(" ")]))).toEqual({
      worktrees: "git worktree list --porcelain -z",
      where: "git rev-parse --path-format=absolute --show-toplevel --git-common-dir",
      folders: "find P -mindepth 1 -maxdepth 1 -type d ! -name .git -print0",
      size: "du -x -sk P",
    });
    // What src/disk takes from node: named imports only, from these, and one spawn, the one that runs `READS`.
    const dir = join(import.meta.dirname, "../../src/disk");
    for (const name of readdirSync(dir)) {
      const source = readFileSync(join(dir, name), "utf8");
      expect(source, name).not.toMatch(/\brequire\(|\bimport\(|\bprocess\.binding\b/u);
      const imports = [...source.matchAll(/^import (?:type )?\{([^}]*)\} from "([^"]+)";$/gmu)];
      expect(imports.length, name).toBe(source.match(/\bfrom "/gu)?.length ?? 0);
      const node = imports.filter((found) => found[2]!.startsWith("node:")).map((found) => `${found[2]!} ${found[1]!.trim()}`);
      expect(node).toEqual(["node:child_process spawn", "node:fs/promises realpath, statfs", "node:path isAbsolute, join, normalize, relative, sep"]);
      expect(source.match(/\bspawn\(/gu)?.length ?? 0, name).toBe(1);
    }
  });
});

it("names the unit it counts in: 1024 and not 1000", () => {
  expect([size(70 * 1024 ** 3), size(70_000_000_000), size(1536), size(5), size(null)]).toEqual(["70.0 GiB", "65.2 GiB", "1.5 KiB", "5 B", "?"]);
});
