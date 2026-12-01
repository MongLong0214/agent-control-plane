import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

import { prepareVitestRpcTrace, VITEST_RPC_TRACE_ENV } from "./tests/helpers/vitest-rpc-trace.ts";
import { DurationSequencer } from "./tests/helpers/duration-sequencer.ts";

const rpcTrace = prepareVitestRpcTrace(process.env[VITEST_RPC_TRACE_ENV], process.cwd());
const serialProcessWitnesses = [
  // Stops and kills real process groups while proving restart recovery.
  "tests/unit/a-task-claim-is-handed-over-at-its-execution-end.test.ts",
  // The first Python proxy missed its 3s START deadline under three-fork load (run 46623958068).
  // Keep the real startup/CONNECT/seatbelt assertions and production deadline intact, but give
  // this file the runner alone, as with the process-group witness above.
  "tests/unit/reviewer-egress.test.ts",
];
const sourceAlias = { "@": fileURLToPath(new URL("./src", import.meta.url)) };
// #1093: HOME is private before any test file loads. Both projects must use the same setup so moving
// a file between them cannot weaken the live-state boundary or the optional RPC trace.
const setupFiles = [
  fileURLToPath(new URL("./tests/helpers/isolated-home.ts", import.meta.url)),
  ...(rpcTrace ? [fileURLToPath(new URL("./tests/helpers/vitest-rpc-trace-worker.ts", import.meta.url))] : []),
];

export default defineConfig({
  resolve: {
    alias: sourceAlias,
  },
  test: {
    sequence: { sequencer: DurationSequencer },
    // These real-process witnesses need the runner alone. Finish all parallel files first,
    // then run the serial group one file at a time; no test is skipped or retried.
    projects: [
      {
        resolve: { alias: sourceAlias },
        test: {
          name: "parallel",
          include: ["tests/**/*.test.ts"],
          exclude: serialProcessWitnesses,
          testTimeout: 60_000,
          hookTimeout: 60_000,
          // Forks isolate native addons and real sandbox children. Hosted arm64 runners have
          // three cores; keep one fork per core and retain the serial project below.
          pool: "forks",
          maxWorkers: process.env.CI ? 3 : 2,
          setupFiles,
          sequence: { groupOrder: 0 },
        },
      },
      {
        resolve: { alias: sourceAlias },
        test: {
          name: "serial-process-witnesses",
          include: serialProcessWitnesses,
          testTimeout: 60_000,
          hookTimeout: 60_000,
          pool: "forks",
          fileParallelism: false,
          setupFiles,
          sequence: { groupOrder: 1 },
        },
      },
    ],
    // The JSON reporter is declared here rather than passed on the command line: `pnpm test --`
    // forwards `--` to vitest, which then has to guess whether the rest are flags or filters.
    // The gate reads the JSON report rather than the exit status, so it needs that report even
    // when CI is unset — a local `pnpm test` judged from a stale or absent file is not judged.
    reporters: [
      ...(process.env.CI || process.env.ACP_VITEST_GATE
        ? (["default", "junit", "json"] as const)
        : (["default"] as const)),
      ...(rpcTrace ? [rpcTrace.reporter] : []),
    ],
    outputFile: {
      junit: "evidence/junit.xml",
      json: "evidence/local/ci-vitest-results.json",
    },
  },
});
