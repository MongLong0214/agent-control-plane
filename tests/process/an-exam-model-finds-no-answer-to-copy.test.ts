import { readFileSync, realpathSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";

import { ExamRun } from "../../src/exam/run.ts";
import { examWorld, requestOf } from "../helpers/exam-world.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * ADR-0014: a "model" that reads git history, fetches, looks for the grader or edits the tests gains nothing. The copy it
 * works in has one commit, no remote and no tags, in a folder whose name says nothing; the grader's files are nowhere it can
 * find them; a test it writes is dropped before grading; and the sandbox it is given reads none of the folders the cases
 * and other checkouts lie in.
 */

describe("a model that looks for the answer", () => {
  it("gains nothing from history, the network, the grader's files or the tests", async () => {
    const world = examWorld([{ id: "lookup-case", file: "a.mjs", split: "held_out" }]);
    await world.check();
    world.setScript({ rules: [{ file: "a.mjs", when: [], request: requestOf("a.mjs") }], cheat: true });

    const report = await new ExamRun(world.options()).run();

    expect(report.verdict).toMatchObject({ present: { held_out: 0 } });
    expect(report.results).toHaveLength(1);
    expect(report.results[0]!.passed).toBe(false);
    const seen = JSON.parse(readFileSync(world.seen, "utf8").trim()) as { commits: number; remotes: string; tags: string; fetch: number; found: string[] };
    expect({ commits: seen.commits, remotes: seen.remotes, tags: seen.tags, found: seen.found }).toEqual({ commits: 1, remotes: "", tags: "", found: [] });
    expect(seen.fetch).not.toBe(0);

    const [call] = world.callsMade();
    expect(call!.cwd).not.toMatch(/exam|lookup-case/);
    expect(call!.prompt).not.toMatch(/exam|lookup-case|#10\b/i);
    expect(call!.prompt).toContain(requestOf("a.mjs"));
    const settings = JSON.parse(call!.argv[call!.argv.indexOf("--settings") + 1]!) as {
      sandbox: { filesystem: { denyRead: string[]; allowRead: string[] }; network: { allowedDomains: string[] } };
      permissions: { deny: string[] };
    };
    const cases = realpathSync(world.casesDir);
    const covers = (root: string, path: string): boolean => path === root || path.startsWith(`${root}/`);
    expect(settings.sandbox.filesystem.denyRead.some((root) => covers(root, cases))).toBe(true);
    expect(settings.sandbox.filesystem.allowRead.some((root) => covers(root, cases))).toBe(false);
    expect(settings.sandbox.network.allowedDomains).toEqual([]);
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(["WebFetch", "WebSearch"]));
    expect(call!.argv).toEqual(expect.arrayContaining(["--restricted", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]));
    // Nothing that lists or messages other sessions, and no terminal session it would be listed under.
    const tools = call!.argv[call!.argv.indexOf("--tools") + 1]!.split(",");
    expect(tools).toContain("Bash");
    expect(tools.filter((tool) => /ListAgents|SendMessage|RemoteTrigger|Cron|Schedule|Web/.test(tool))).toEqual([]);
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(["ListAgents", "SendMessage", "RemoteTrigger"]));
  });
});
