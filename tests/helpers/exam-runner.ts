import { readFileSync } from "node:fs";

import { modelChoice } from "../../src/exam/model.ts";
import { ExamRun } from "../../src/exam/run.ts";

/** Runs one exam from a JSON file of options, in a process of its own, so that a test can kill it in the middle. */
const config = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as {
  stateDir: string; casesDir: string; flowsDir: string; repo: string; fake: string; times: number; parallel: number;
};
await new ExamRun({
  stateDir: config.stateDir, casesDir: config.casesDir, flowsDir: config.flowsDir, candidate: null, caseIds: null,
  times: config.times, parallel: config.parallel, choice: modelChoice(undefined, undefined, { ACP_EXAM_CLAUDE_COMMAND: config.fake }),
  minutes: 2, attempts: 3, checkout: () => config.repo, out: (line) => void process.stdout.write(`${line}\n`), log: null, checkSandbox: false,
}).run();
