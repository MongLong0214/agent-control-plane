import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { freshWorktree, removeWorktree, sweep } from "../../src/flow/review/git.ts";
import { review, sweepReviewWorktrees, workDirOf, type ReviewOutcome, type ReviewRequest } from "../../src/flow/review/index.ts";
import { defect, reviewFixture, workSettings, type ReviewFixture } from "./review-fixture.ts";

/**
 * Rule 10 of the review packet: a daemon killed at any stage of a review, and `review` called again with the same `dir`,
 * picks up what runs or ended instead of starting it again; the reviewer is started once and no worktree is left. The
 * review runs as a detached job of its own; a kill here takes that job with the daemon, as when both stop at once.
 */

const driver = fileURLToPath(new URL("./review-driver.ts", import.meta.url));
let f: ReviewFixture;
let daemons: ChildProcess[] = [];

const savedTmp = process.env["TMPDIR"];

beforeEach(() => {
  f = reviewFixture();
});
afterEach(() => {
  for (const daemon of daemons) daemon.kill("SIGKILL");
  daemons = [];
  // Back before the close, which reads the temporary folder.
  if (savedTmp === undefined) delete process.env["TMPDIR"];
  else process.env["TMPDIR"] = savedTmp;
  f.close();
});

/** A temporary folder of this test's own, inherited by the review's jobs, so that nothing made there is anybody else's. */
const ownTmp = (): string => {
  const dir = join(f.root, "tmp");
  mkdirSync(dir);
  process.env["TMPDIR"] = dir;
  return realpathSync(dir);
};

/** Fails at the head and on the merge base, slowly enough to be killed in. */
const slowCheck = defect("value.txt는 3이어야 한다", "sleep 0.4; sh checks/value.sh", { "checks/value.sh": 'test "$(cat value.txt)" = "3"\n' });

const prepare = (): { request: ReviewRequest; work: string } => {
  workSettings(f, "setup: sleep 0.4; echo ok > .installed\n");
  f.commit({ "value.txt": "2\n" }, "value 2");
  const head = f.pushPr();
  const request = f.request(head);
  return { request, work: join(request.dir, head) };
};

/** A daemon of its own running `review`, until `marker` appears under the review's directory; then it is killed. */
const killWhen = async (request: ReviewRequest, path: string): Promise<void> => {
  const file = join(f.root, `request-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(request));
  const daemon = spawn(process.execPath, [driver, file], { stdio: "ignore", env: process.env });
  daemons.push(daemon);
  const deadline = Date.now() + 45_000;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`${path} never appeared`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  daemon.kill("SIGKILL");
  await new Promise((resolve) => (daemon.exitCode !== null || daemon.signalCode !== null ? resolve(null) : daemon.once("exit", resolve)));
  killJob(join(workDirOf(request), "main"));
};

const childrenOf = (pid: number): string[] => {
  try {
    return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

/** Kills a detached job's wrapper first, so that nothing is left to note how it ended, then what it ran. */
const killJob = (job: string): void => {
  let wrapper: number;
  try {
    wrapper = (JSON.parse(readFileSync(join(job, "pid.json"), "utf8")) as { pid: number }).pid;
  } catch {
    return;
  }
  const children = childrenOf(wrapper);
  try {
    process.kill(wrapper, "SIGKILL");
  } catch {
    // ended already
  }
  for (const child of children) {
    try {
      process.kill(-Number(child), "SIGKILL");
    } catch {
      // ended already
    }
  }
};

const expectFailed = (outcome: ReviewOutcome): void => {
  if (!outcome.done) throw new Error(`no verdict: ${outcome.why}`);
  expect(outcome.record).toMatchObject({ verdict: "fail", ranReviewer: true });
  expect(outcome.record.findings[0]!.failed).toBe(true);
  expect(outcome.record.findings[0]!.detail).toContain("merge base");
};

/**
 * No worktree stays: the review removes its own. Looked at before anything sweeps, so a worktree the review left is seen and
 * not swept away by the test; a removal still under way is waited for, untouched. That the next start removes what a gone
 * review left is its own case below.
 */
const expectNoWorktreeLeft = async (): Promise<void> => {
  for (let i = 0; i < 100 && f.reviewWorktrees().length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  expect(f.reviewWorktrees()).toEqual([]);
};

describe("a review whose daemon is killed", () => {
  it.each([
    ["during the reviewer's setup", "reviewer-1/setup/pid.json"],
    ["while the reviewer runs", "reviewer-1/codex/run-1/pid.json"],
    ["after the reviewer ended", "reviewer-1/codex/run-1/exit.json"],
    ["after the answer was kept", "reviewer-1/answer.json"],
    ["during a reproduction's setup", "reviewer-1/repro-1/head/setup/pid.json"],
    ["while a reproduction runs", "reviewer-1/repro-1/head/run/pid.json"],
    ["while it runs on the merge base", "reviewer-1/repro-1/base/run/pid.json"],
    ["after the record was written", "record.json"],
  ])("%s goes on when called again, with one reviewer run and no worktree left", async (_stage, marker) => {
    const { request, work } = prepare();
    f.writePlan({ codex: [{ sleepMs: 600, reply: { findings: [slowCheck] } }] });
    await killWhen(request, join(work, marker));
    expectFailed(await review(request));
    expect(f.calls()).toHaveLength(1);
    await expectNoWorktreeLeft();
    // And again: the same record, nothing run.
    expectFailed(await review(request));
    expect(f.calls()).toHaveLength(1);
  });

  it("gives no verdict when the reviewer died with it, as when the Mac stopped, and starts the reviewer again on the next call", async () => {
    const { request, work } = prepare();
    f.writePlan({ codex: [{ sleepMs: 3_000, reply: { findings: [] } }, { reply: { findings: [slowCheck] } }] });
    const run = join(work, "reviewer-1", "codex", "run-1");
    await killWhen(request, join(run, "pid.json"));
    // The fake notes its call before it sleeps: from then on the reviewer has been started.
    while (f.calls().length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    const wrapper = (JSON.parse(readFileSync(join(run, "pid.json"), "utf8")) as { pid: number }).pid;
    while (childrenOf(wrapper).length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    killJob(run);
    expect(await review(request)).toEqual({ done: false, why: "the codex reviewer stopped without an end" });
    expectFailed(await review(request));
    expect(f.calls()).toHaveLength(2);
    await expectNoWorktreeLeft();
  });

  it("keeps the daemon's event loop free while a git fetch of the review hangs", async () => {
    f.commit({ "value.txt": "2\n" }, "value 2");
    const head = f.pushPr();
    const hang = join(f.root, "hang.sh");
    writeFileSync(hang, "#!/bin/sh\nsleep 3\nexit 1\n", { mode: 0o755 });
    execFileSync("git", ["-C", f.checkout, "config", "remote.origin.uploadpack", hang]);
    let last = Date.now();
    let longest = 0;
    const ticks = setInterval(() => {
      longest = Math.max(longest, Date.now() - last);
      last = Date.now();
    }, 20);
    const started = Date.now();
    const outcome = await review(f.request(head));
    clearInterval(ticks);
    expect(outcome).toEqual({ done: false, why: expect.stringContaining("could not be fetched from origin") });
    expect(Date.now() - started).toBeGreaterThan(5_000);
    expect(longest).toBeLessThan(1_000);
  });

  it("removes at its end a worktree a killed attempt's git wrote under one of its names after its note was gone", async () => {
    const { request, work } = prepare();
    f.writePlan({ codex: [{ sleepMs: 600, reply: { findings: [slowCheck] } }] });
    const running = review(request);
    const run = join(work, "reviewer-1", "codex", "run-1");
    while (!existsSync(join(run, "pid.json"))) await new Promise((resolve) => setTimeout(resolve, 20));
    // Half made, as a `git worktree add` killed before it wrote the folder's `.git` leaves it: locked, with no note.
    const late = readFileSync(join(work, "reviewer-1", "worktree"), "utf8").replace(/-[0-9a-f]+$/, "-0dead0ff");
    execFileSync("git", ["-C", f.checkout, "worktree", "add", "--quiet", "--detach", late, "HEAD"]);
    const admin = execFileSync("git", ["-C", late, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
    writeFileSync(join(admin, "locked"), "initializing");
    rmSync(join(late, ".git"));
    expectFailed(await running);
    expect(f.reviewWorktrees()).toEqual([]);
  });

  /** A person's worktree at `path`, with a file nobody committed. */
  const personal = (path: string): string => {
    if (existsSync(path)) throw new Error(`${path} is there already`);
    execFileSync("git", ["-C", f.checkout, "worktree", "add", "--quiet", "--detach", path, "HEAD"]);
    writeFileSync(join(path, "notes"), "draft\n");
    return path;
  };
  const kept = (paths: string[]): void => {
    for (const path of paths) expect(readFileSync(join(path, "notes"), "utf8"), path).toBe("draft\n");
    expect(f.reviewWorktrees()).toEqual(expect.arrayContaining(paths));
  };

  it("leaves a person's worktrees named like its own, beside the checkout and beside or in its folder, through a sweep, a review and a start", async () => {
    const folder = join(ownTmp(), "acp-review");
    mkdirSync(folder);
    const paths = [join(f.root, "acp-review-notes"), join(folder, "..", "acp-review-mine"), join(folder, "acp-review-mine")].map(personal);
    sweep(f.checkout);
    const { request } = prepare();
    f.writePlan({ codex: [{ reply: { findings: [slowCheck] } }] });
    expectFailed(await review(request));
    await sweepReviewWorktrees(f.checkout);
    kept(paths.map((path) => realpathSync(path)));
  });

  it("leaves at its end what is named like its own worktrees but is a person's, or another review's", async () => {
    ownTmp();
    const { request, work } = prepare();
    f.writePlan({ codex: [{ sleepMs: 600, reply: { findings: [slowCheck] } }] });
    const running = review(request);
    while (!existsSync(join(work, "reviewer-1", "codex", "run-1", "pid.json"))) await new Promise((resolve) => setTimeout(resolve, 20));
    const own = readFileSync(join(work, "reviewer-1", "worktree"), "utf8");
    const elsewhere = personal(join(f.root, `${basename(own)}-personal`));
    // Inside the folder, in the exact form, but noted by another review that still runs.
    const other = join(f.root, "other-review", "reviewer-1");
    mkdirSync(other, { recursive: true });
    const noted = personal(own.replace(/-[0-9a-f]{8}$/, "-0ddba11e"));
    writeFileSync(`${noted}.owner`, other);
    expectFailed(await running);
    await sweepReviewWorktrees(f.checkout);
    kept([elsewhere, noted]);
  });

  it("says so and starts nothing when its temporary folder is a link", async () => {
    const elsewhere = join(f.root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(ownTmp(), "acp-review"));
    const { request } = prepare();
    f.writePlan({ codex: [{ reply: { findings: [slowCheck] } }] });
    expect(await review(request)).toEqual({ done: false, why: expect.stringContaining("is not a folder at its own place") });
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(f.reviewWorktrees()).toEqual([]);
  });

  it("takes away the locked registration of a worktree whose temporary folder was emptied, in a sweep and at a start", async () => {
    const folder = join(ownTmp(), "acp-review");
    // Registered and locked as a `git worktree add` killed half way leaves it, then the folder goes.
    const halfMade = (attempt: string): void => {
      mkdirSync(folder, { recursive: true });
      const path = join(folder, `acp-review-${"a".repeat(16)}-${attempt}`);
      execFileSync("git", ["-C", f.checkout, "worktree", "add", "--quiet", "--detach", path, "HEAD"]);
      const admin = execFileSync("git", ["-C", path, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
      writeFileSync(join(admin, "locked"), "initializing");
      rmSync(folder, { recursive: true });
      expect(f.reviewWorktrees()).toEqual([path]);
    };
    halfMade("0000000a");
    sweep(f.checkout);
    expect(f.reviewWorktrees()).toEqual([]);
    halfMade("0000000b");
    await sweepReviewWorktrees(f.checkout);
    expect(f.reviewWorktrees()).toEqual([]);
  });

  it("keeps the registration of a person's worktree whose folder is away for a moment, while it removes its own", async () => {
    ownTmp();
    const mine = join(f.root, "mine");
    const away = join(f.root, "away");
    execFileSync("git", ["-C", f.checkout, "worktree", "add", "--quiet", "--detach", mine, "HEAD"]);
    writeFileSync(join(mine, "staged.txt"), "x\n");
    execFileSync("git", ["-C", mine, "add", "staged.txt"]);
    const whileAway = async (act: () => Promise<void> | void): Promise<void> => {
      renameSync(mine, away);
      await act();
      renameSync(away, mine);
      expect(execFileSync("git", ["-C", mine, "status", "--porcelain"], { encoding: "utf8" })).toContain("A  staged.txt");
    };
    await whileAway(() => removeWorktree(f.checkout, freshWorktree(f.checkout, join(f.root, "reviews", "w1", "work"), f.main)));
    const gone = join(f.root, "reviews", "w2");
    const left = freshWorktree(f.checkout, join(gone, "work"), f.main);
    rmSync(gone, { recursive: true });
    await whileAway(() => sweepReviewWorktrees(f.checkout));
    expect(f.reviewWorktrees()).not.toContain(left);
  });

  it("leaves a worktree that the next start removes once its review is gone", async () => {
    const { request, work } = prepare();
    f.writePlan({ codex: [{ sleepMs: 300, reply: { findings: [] } }] });
    const run = join(work, "reviewer-1", "codex", "run-1");
    await killWhen(request, join(run, "pid.json"));
    while (!existsSync(join(run, "exit.json"))) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.reviewWorktrees()).toHaveLength(1);
    rmSync(request.dir, { recursive: true, force: true });
    await sweepReviewWorktrees(f.checkout);
    expect(f.reviewWorktrees()).toEqual([]);
  });
});
