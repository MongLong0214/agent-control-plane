import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { review, type ReviewOutcome, type ReviewRecord } from "../../src/flow/review/index.ts";
import { defect, opinion, reviewFixture, valueCheck, workSettings, type ReviewFixture } from "./review-fixture.ts";

/**
 * The reviewer of docs/prd/FLOW_ENGINE_PRD.md §8 against real git repositories, real detached processes and fake `codex`
 * and `claude` programs: each rule of the review packet, and §13.11 word for word.
 */

let f: ReviewFixture;
beforeEach(() => {
  f = reviewFixture();
});
afterEach(() => f.close());

const valueTwo = (): string => {
  f.commit({ "value.txt": "2\n" }, "value 2");
  return f.pushPr();
};

const record = (outcome: ReviewOutcome): ReviewRecord => {
  if (!outcome.done) throw new Error(`no verdict: ${outcome.why}`);
  return outcome.record;
};

describe("§13.11", () => {
  it("재현이 실패하지 않는 리뷰 지적은 병합을 막지 않는다.", async () => {
    workSettings(f, "review_minutes: 0.02\n");
    const head = valueTwo();
    f.writePlan({
      codex: [{
        reply: {
          findings: [
            opinion("설계가 무겁다"),
            defect("통과하는 재현", "true"),
            defect("없는 명령", "no-such-command-for-review"),
            defect("끝나지 않는 재현", "sleep 30; exit 1"),
            defect("밖에 쓰는 파일", "sh ../outside.sh", { "../outside.sh": "exit 1\n" }),
          ],
        },
      }],
    });
    const started = Date.now();
    const done = record(await review(f.request(head)));
    expect(Date.now() - started).toBeLessThan(25_000);
    expect(done.verdict).toBe("pass");
    expect(done.ranReviewer).toBe(true);
    expect(done.findings.map((finding) => finding.failed)).toEqual([false, false, false, false, false]);
    expect(done.findings[0]!.repro).toBeNull();
    expect(done.findings[1]!.detail).toContain("통과해 아무것도 증명하지 못한다");
    expect(done.findings[2]!.detail).toContain("missing or cannot run (exit 127)");
    expect(done.findings[3]!.detail).toContain("ran out of time after 0.02 minutes");
    expect(done.findings[4]!.detail).toContain("is not inside the repository");
    expect(f.reviewWorktrees()).toEqual([]);
  });

  it("두 번째 리뷰는 첫 번째 지적을 받고, 이전 재현이 아직 실패하면 통과하지 못한다.", async () => {
    const head1 = valueTwo();
    f.writePlan({ codex: [{ reply: { findings: [valueCheck("1")] } }, { reply: { findings: [] } }] });
    const first = record(await review(f.request(head1)));
    expect(first.verdict).toBe("fail");
    const [found] = first.findings;
    expect(found!.failed).toBe(true);
    expect(readFileSync(join(found!.repro!.dir, "checks", "value.txt.sh"), "utf8")).toContain('= "1"');
    expect(found!.repro!.command).toBe("sh checks/value.txt.sh");
    expect(found!.detail).not.toContain("merge base");

    // Not fixed: the earlier reproduction still fails, and the reviewer is not started.
    f.commit({ "other.txt": "x\n" }, "other");
    const head2 = f.pushPr();
    const second = record(await review(f.request(head2, [first])));
    expect(second).toMatchObject({ verdict: "fail", ranReviewer: false });
    expect(second.findings).toHaveLength(1);
    expect(second.findings[0]!.failed).toBe(true);
    expect(f.calls()).toHaveLength(1);

    // Fixed: the reviewer looks again, with the first finding and only what changed since the head it saw.
    f.commit({ "value.txt": "1\n" }, "fix");
    const head3 = f.pushPr();
    const third = record(await review(f.request(head3, [first, second])));
    expect(third).toMatchObject({ verdict: "pass", ranReviewer: true });
    const prompt = f.calls()[1]!.prompt;
    expect(prompt).toContain("value.txt는 1이어야 한다");
    expect(prompt).toContain("sh checks/value.txt.sh");
    expect(prompt).toContain("고쳐졌다");
    expect(prompt).toContain(`지난번에 본 head ${head1.slice(0, 12)}`);
    expect(prompt).toContain("+++ b/other.txt");
  });

  it("리뷰어는 한 item에 두 번까지만 실행된다.", async () => {
    f.commit({ "a.txt": "2\n", "b.txt": "2\n" }, "a and b");
    const head1 = f.pushPr();
    f.writePlan({ codex: [{ reply: { findings: [valueCheck("1", "a.txt")] } }, { reply: { findings: [valueCheck("1", "b.txt")] } }] });
    const first = record(await review(f.request(head1)));
    expect(first.verdict).toBe("fail");
    f.commit({ "a.txt": "1\n" }, "fix a");
    const second = record(await review(f.request(f.pushPr(), [first])));
    expect(second).toMatchObject({ verdict: "fail", ranReviewer: true });
    f.commit({ "c.txt": "1\n" }, "c");
    const third = record(await review(f.request(f.pushPr(), [first, second])));
    expect(third).toMatchObject({ verdict: "fail", ranReviewer: false });
    f.commit({ "b.txt": "1\n" }, "fix b");
    const fourth = record(await review(f.request(f.pushPr(), [first, second, third])));
    expect(fourth).toMatchObject({ verdict: "pass", ranReviewer: false, findings: [] });
    expect(f.calls()).toHaveLength(2);
  });
});

describe("the reviewer", () => {
  it("is another company's model than the writer's, from a table this Mac overrides, and the other one when it cannot start", async () => {
    const head = valueTwo();
    const empty = { reply: { findings: [] } };
    f.writePlan({ codex: [empty, empty, { quota: true }], claude: [empty, empty, empty] });
    const at = (name: string) => join(f.root, "reviews", name);

    const byClaude = record(await review(f.request(head, [], { writer: "claude", dir: at("claude") })));
    expect(byClaude.reviewer).toBe("codex gpt-6.3-astra (high)");
    const codexCall = f.calls()[0]!;
    expect(codexCall.argv).toEqual(expect.arrayContaining(["exec", "-m", "gpt-6.3-astra", "-C", codexCall.cwd, 'sandbox_mode="workspace-write"']));
    expect(codexCall.argv).toEqual(expect.arrayContaining(["sandbox_workspace_write.exclude_tmpdir_env_var=true", "sandbox_workspace_write.exclude_slash_tmp=true"]));

    const byCodex = record(await review(f.request(head, [], { writer: "codex", dir: at("codex") })));
    expect(byCodex.reviewer).toBe("claude claude-opus-5-6 (xhigh)");
    const claudeCall = f.calls()[1]!;
    expect(claudeCall.provider).toBe("claude");
    expect(claudeCall.argv).toEqual(expect.arrayContaining(["-p", "--model", "claude-opus-5-6", "--permission-mode", "acceptEdits", "--permission-prompts", "none"]));
    expect(JSON.parse(claudeCall.argv[claudeCall.argv.indexOf("--settings") + 1]!)).toMatchObject({ sandbox: { enabled: true, allowUnsandboxedCommands: false } });

    process.env["ACP_REVIEW_CODEX_MODEL"] = "gpt-for-this-mac";
    const overridden = record(await review(f.request(head, [], { writer: "unknown", dir: at("unknown") })));
    expect(overridden.reviewer).toBe("codex gpt-for-this-mac (high)");
    expect(f.calls()[2]!.argv).toEqual(expect.arrayContaining(["-m", "gpt-for-this-mac"]));
    delete process.env["ACP_REVIEW_CODEX_MODEL"];

    const noQuota = record(await review(f.request(head, [], { dir: at("quota") })));
    expect(noQuota.reviewer).toMatch(/^claude claude-opus-5-6 \(xhigh\), because codex did not start: .*usage limit/);

    process.env["ACP_REVIEW_CODEX_COMMAND"] = join(f.root, "no-such-codex");
    const missing = record(await review(f.request(head, [], { dir: at("missing") })));
    expect(missing.reviewer).toMatch(/^claude .*because codex did not start: .*could not start: ENOENT/);
  });

  it("works in a fresh worktree at the head after the project's setup, gets the request, the diff and the rules, and the worktree goes", async () => {
    workSettings(f, "setup: echo installed > .installed\n");
    const head = valueTwo();
    f.writePlan({ codex: [{ reply: { findings: [] } }] });
    record(await review(f.request(head)));
    const [call] = f.calls();
    expect(call!.head).toBe(head);
    expect(call!.cwd).not.toBe(f.checkout);
    expect(basename(call!.cwd)).toMatch(/^acp-review-/);
    expect(call!.files.some((line) => line.endsWith(".installed"))).toBe(true);
    expect(call!.tmpdir!.startsWith(call!.cwd)).toBe(true);
    expect(call!.prompt).toContain("값을 2로 바꾼다.");
    expect(call!.prompt).toContain("+2");
    expect(call!.prompt).toContain("같은 종류의 결함은 하나로 모은다");
    expect(call!.prompt).toContain("재현 하나의 시간 한도: 10분");
    expect(existsSync(call!.cwd)).toBe(false);
    expect(f.reviewWorktrees()).toEqual([]);
  });

  it("asks once more in the same session when the answer does not read, then gives no verdict, which does not count as a run", async () => {
    const head = valueTwo();
    f.writePlan({ codex: [{ text: "문제 없어 보인다" }, { reply: { findings: [] } }, { text: "{}" }, { text: "아직도" }, { reply: { findings: [] } }] });
    expect(record(await review(f.request(head, [], { dir: join(f.root, "reviews", "once") }))).verdict).toBe("pass");
    const [first, again] = f.calls();
    expect(again!.argv.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(again!.argv).toContain(`thread-${first!.startedAt}`);
    expect(again!.prompt).toContain("읽을 수 없었다");

    const request = f.request(head, [], { dir: join(f.root, "reviews", "twice") });
    const twice = await review(request);
    expect(twice).toEqual({ done: false, why: expect.stringContaining("no usable answer twice") });
    const afterwards = record(await review(request));
    expect(afterwards).toMatchObject({ verdict: "pass", ranReviewer: true });
    expect(f.calls()).toHaveLength(5);
  });

  it("gives no verdict when the CLI crashes, is killed or runs out of time, and runs again afterwards", async () => {
    process.env["ACP_REVIEW_CLI_MINUTES"] = "0.02";
    const head = valueTwo();
    f.writePlan({ codex: [{ crash: 3 }, { killSelf: true }, { hang: true }, { reply: { findings: [] } }] });
    const request = f.request(head);
    expect(await review(request)).toEqual({ done: false, why: expect.stringMatching(/codex reviewer crashed \(exit 3\): .*panic/) });
    expect(await review(request)).toEqual({ done: false, why: "the codex reviewer was killed (SIGKILL)" });
    expect(await review(request)).toEqual({ done: false, why: "the codex reviewer timed out after 0.02 minutes" });
    expect(record(await review(request))).toMatchObject({ verdict: "pass", ranReviewer: true });
    expect(f.calls()).toHaveLength(4);
    expect(f.reviewWorktrees()).toEqual([]);
  });

  it("gives no verdict, with the reason, when the project's setup fails", async () => {
    workSettings(f, "setup: echo the registry is down >&2; exit 3\n");
    const head = valueTwo();
    f.writePlan({ codex: [{ reply: { findings: [] } }] });
    const outcome = await review(f.request(head));
    expect(outcome).toEqual({ done: false, why: expect.stringContaining("ended with exit 3 in the reviewer's worktree: the registry is down") });
    expect(f.calls()).toHaveLength(0);
    expect(f.reviewWorktrees()).toEqual([]);
  });
});

describe("a reproduction", () => {
  it("runs one after the other, and one that fails on the merge base too stays failed with a note", async () => {
    const head = valueTwo();
    const log = join(f.root, "runs.log");
    const timed = (name: string) => defect(name, `echo ${name}-start >> ${log}; sleep 0.3; echo ${name}-end >> ${log}; exit 1`);
    f.writePlan({ codex: [{ reply: { findings: [valueCheck("3"), timed("a"), timed("b")] } }] });
    const done = record(await review(f.request(head)));
    expect(done.verdict).toBe("fail");
    expect(done.findings.map((finding) => finding.failed)).toEqual([true, true, true]);
    expect(done.findings[0]!.detail).toContain(`merge base ${f.main.slice(0, 12)}에서도 같은 코드(1)로 실패한다`);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    // Each one at the head, then on the merge base, never two at once.
    expect(lines).toEqual(["a-start", "a-end", "a-start", "a-end", "b-start", "b-end", "b-start", "b-end"]);
  });
});

describe("the same change", () => {
  it("is not reviewed twice: a pull request whose own diff kept its patch id after a sync passes with no run", async () => {
    const head1 = valueTwo();
    f.writePlan({ codex: [{ reply: { findings: [] } }, { reply: { findings: [] } }] });
    const first = record(await review(f.request(head1)));
    expect(first.verdict).toBe("pass");

    f.git("checkout", "--quiet", "main");
    f.commit({ "elsewhere.txt": "main moved\n" }, "main moves");
    f.pushMain();
    f.git("checkout", "--quiet", "feature");
    f.git("merge", "--quiet", "--no-edit", "main");
    const synced = record(await review(f.request(f.pushPr(), [first])));
    expect(synced).toMatchObject({ verdict: "pass", ranReviewer: false, patchId: first.patchId, findings: [] });
    expect(f.calls()).toHaveLength(1);

    f.commit({ "value.txt": "4\n" }, "another change");
    const changed = record(await review(f.request(f.pushPr(), [first, synced])));
    expect(changed.patchId).not.toBe(first.patchId);
    expect(changed.ranReviewer).toBe(true);
    expect(f.calls()).toHaveLength(2);
  });
});
