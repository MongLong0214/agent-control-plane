import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

it("takes the README's first item from the queued assignment to a confirmed merge", () => {
  const output = execFileSync("bash", ["docs/first-item.sh"], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    encoding: "utf8",
    timeout: 120_000,
  });

  expect(output).toContain("w1 open at triage, open step w1.1");
  expect(output).toContain("[work step w1.1] Fix login loop\nproject widget (widget) · flow code · node triage");
  expect(output).toContain("w1 open at build, open step w1.2");
  expect(output.split("\n").filter((line) => line.startsWith("widget "))).toEqual([
    expect.stringMatching(/진행 1 .* 완료 0/u),
    expect.stringMatching(/진행 0 .* 완료 1/u),
  ]);
  expect(output).toContain("done at end · waiting - · pr 7 · due -\nevidence pr:7");
  // The first three columns stay the same across runs. The two timestamps change.
  const steps = output.split("\n").filter((line) => /^w1\.\d+\s/u.test(line));
  expect(steps.map((line) => line.split(/\s+/u, 3))).toEqual([
    ["w1.1", "triage", "one"],
    ["w1.2", "build", "ok"],
    ["w1.3", "ci", "pass"],
    ["w1.4", "merge", "merged"],
  ]);
}, 150_000);
