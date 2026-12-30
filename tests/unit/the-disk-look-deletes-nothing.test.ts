import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, expectTypeOf, it, vi } from "vitest";

import { runDiskCommand } from "../../src/cli/disk-command.ts";
import { allow } from "../../src/core/errors.ts";
import { ReasonCode } from "../../src/core/reason-codes.ts";
import { startWorkSocket } from "../../src/daemon/agentcpd.ts";
import { DELETES_NOTHING, DiskLook, diskPorts, READS, startDiskLook, type DiskPorts } from "../../src/disk/disk-look.ts";
import { FlowSource } from "../../src/flow/flow-source.ts";
import { WorkLedger } from "../../src/flow/ledger.ts";
import { ProjectSettings } from "../../src/flow/project-settings.ts";
import { cleanupTempDirs, gitSync, makeCore, tempDir } from "../helpers/fixtures.ts";

/** The disk look (PRD §9.4) over a real repository with real worktrees: real git, du, find and lsof. */

afterAll(cleanupTempDirs);

const HOUR = 60 * 60 * 1000;
const NOW = "2026-12-31T00:00:00.000Z";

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

/** The timer started as the daemon starts it and stopped at its first look: what that look found and wrote. */
const firstLook = (disk: DiskLook, options: Parameters<typeof startDiskLook>[1]) =>
  new Promise<Awaited<ReturnType<DiskLook["warn"]>>>((resolve, reject) => {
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

describe("ACP's disk module only looks", () => {
  it("leaves every file, its bytes and mtime, and every worktree as they were, whichever way it is reached", { timeout: 120_000 }, async () => {
    const parent = tempDir("acp-disk-look-");
    const seed = join(parent, "seed");
    mkdirSync(join(seed, ".agent-control-plane"), { recursive: true });
    gitSync(parent, ["init", "-q", "-b", "main", seed]);
    writeFileSync(join(seed, ".gitignore"), "node_modules/\n.build/\n*.blend\n.env.local\ncache/\nlink\n");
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
    for (const [name, text] of Object.entries(files)) {
      for (const root of [checkout, merged]) {
        mkdirSync(dirname(join(root, name)), { recursive: true });
        writeFileSync(join(root, name), text);
      }
    }
    // The merged worktree's own folders are the largest.
    writeFileSync(join(merged, "node_modules/left-pad/index.js"), "x".repeat(200_000));
    writeFileSync(join(merged, ".build/debug/App"), "x".repeat(100_000));
    const months = new Date("2026-06-01T00:00:00Z");
    utimesSync(join(merged, "scene.blend"), months, months);
    symlinkSync(outside, join(checkout, "link"));
    const detached = join(parent, "detached");
    gitSync(checkout, ["worktree", "add", "-q", "--detach", detached, "origin/main"]);
    writeFileSync(join(detached, "scene.blend"), "a review's render\n");

    const core = makeCore();
    const { db } = core;
    db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('p1', 'p1', ?)", [NOW]);
    db.run("INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r1', 'local:test/one', ?, 'p1', 'primary', ?)", [checkout, NOW]);
    const ledger = new WorkLedger({ db, clock: core.clock, audit: core.audit, flows: new FlowSource({ db, onProblem: () => undefined }) });
    const settings = new ProjectSettings({ db, configDir: null, onProblem: () => undefined });
    // As agentcpd.ts makes it.
    const made = (ports: Partial<DiskPorts> = {}, now = Date.now): DiskLook =>
      new DiskLook({ db, ports: { ...diskPorts(), ...ports }, clean: (id) => settings.forRepository(id).clean, ledger, onProblem: () => undefined, now });
    const low = { free: async () => ({ free: 5, total: 100 }) };
    const before = { files: snapshot(parent), worktrees: gitSync(checkout, ["worktree", "list", "--porcelain"]) };
    expect(Object.keys(before.files).length).toBeGreaterThan(40);

    // Show, through the work socket and agentctl.
    const disk = made();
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
    const view = await disk.show();
    const project = view.projects[0]!;
    // Only what work.yaml names is a candidate; the link is left out, and so is every folder not named.
    const real = realpathSync(parent);
    expect(project.candidates.map((folder) => folder.path)).toEqual([join(real, "checkout/cache"), join(real, "merged/cache")]);
    expect(project.left).toEqual([{ path: join(real, "checkout/link"), bytes: null, why: "a symbolic link" }]);
    expect(project.largest.slice(0, 2)).toEqual([
      { path: join(real, "merged/node_modules"), bytes: expect.any(Number) as unknown, why: "not named under clean:" },
      { path: join(real, "merged/.build"), bytes: expect.any(Number) as unknown, why: "not named under clean:" },
    ]);

    // With half the disk free, warn reads free space and starts no command.
    const started: string[] = [];
    const ports = diskPorts();
    expect(await made({ free: async () => ({ free: 50, total: 100 }), run: (read, cwd, path) => { started.push(read); return ports.run(read, cwd, path); } }).warn()).toBeNull();
    expect(started).toEqual([]);

    // A restart: made again and started as the daemon does, with less than 10 % free: one item.
    const first = await firstLook(made(low), { checkMs: 10 });
    expect(first).toMatch(/^w\d+$/u);
    const item = ledger.get(first!)!;
    expect(item.open?.roleKey).toBe("PRIMARY_CTO:p1");
    expect(item.request).toContain(DELETES_NOTHING);
    expect(item.request).toMatch(/- \d+(\.\d)? [KMG]?B {2}\S+merged\/node_modules\n/u);

    expect({ files: snapshot(parent), worktrees: gitSync(checkout, ["worktree", "list", "--porcelain"]) }).toEqual(before);

    // One item at a time: a new largest folder, then a restart, while it is open; then a second item only the next day.
    mkdirSync(join(merged, "renders"));
    writeFileSync(join(merged, "renders", "take.mov"), "x".repeat(400_000));
    expect(await made(low).warn()).toBeNull();
    expect(await firstLook(made(low), { checkMs: 10 })).toBeNull();
    expect(ledger.drop(first!, "freed").allowed).toBe(true);
    expect(await made(low).warn()).toBeNull();
    const next = await made(low, () => Date.now() + 24 * HOUR).warn();
    expect(next).toMatch(/^w\d+$/u);
    expect(ledger.get(next!)!.request).toMatch(/merged\/renders\n/u);
  });

  it("can start only reading commands and holds no way to delete, move or write", () => {
    expectTypeOf<keyof DiskPorts>().toEqualTypeOf<"run" | "stat" | "realpath" | "free">();
    expectTypeOf<Parameters<DiskPorts["run"]>[0]>().toEqualTypeOf<keyof typeof READS>();
    expect(Object.fromEntries(Object.entries(READS).map(([name, read]) => [name, read("P").join(" ")]))).toEqual({
      worktrees: "git worktree list --porcelain -z",
      untracked: "git status --porcelain=v1 -z --ignored=matching --untracked-files=normal",
      own: "git ls-files -z -t --cached --others --exclude-standard -- P",
      repository: "find P -name .git -print -quit",
      size: "du -sk P",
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
          return null as never;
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
