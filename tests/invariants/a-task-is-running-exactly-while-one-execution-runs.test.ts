/**
 * Invariant: a task is RUNNING exactly while one of its executions is RUNNING (that execution being its latest
 * attempt), and an execution leaves RUNNING only in the transaction that moves its task out of RUNNING.
 *
 * Proof: exhaustive over every sequence, up to the depth below, of the operations that move either side — an execution
 * starting, finishing SUCCEEDED or FAILED, the doctor's `abandon_dead_executions` repair, a replacement owner abandoning
 * stale executions, and the run's task graph being cancelled — against the real control plane, with the task and
 * execution lifecycle tables enforced by trigger. Every execution names a worker process that is gone, so the repair
 * applies to each one.
 *
 * Counterexample (fixed here): `abandon_dead_executions` ended the execution ABANDONED and left its task RUNNING. No
 * start takes a RUNNING task (READY or FAILED only) and no finish takes an execution that is not RUNNING, so the task
 * stayed RUNNING with nothing running it until its run ended — the opposite of the repair's stated effect, "the task
 * becomes retryable". The daemon's restart sweep, which abandons the same receipts through `finishExecution`, already
 * moved the task to FAILED.
 */
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TASK_EXECUTION_LIFECYCLE, TASK_LIFECYCLE } from "../../src/domain/lifecycles.ts";
import { ExecutionMode, TaskState } from "../../src/domain/types.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { type Harness, bindCeo, bindWorker, makeHarness, registerFixtureProject } from "../helpers/harness.ts";
import { explore } from "./explore.ts";
import { enforceLifecycles } from "./lifecycle-triggers.ts";

afterAll(cleanupTempDirs);

/** A pid no process can hold (Linux's PID_MAX_LIMIT, above macOS's 99999), so its start time never reads. */
const GONE_PID = 4_194_304;

let h: Harness;
let projectId: string;
let repositoryId: string;

beforeAll(async () => {
  h = makeHarness();
  ({ projectId, repositoryId } = await registerFixtureProject(h, "invariant-project"));
  bindCeo(h);
  enforceLifecycles(join(h.root, "state.sqlite"), [TASK_LIFECYCLE, TASK_EXECUTION_LIFECYCLE]);
});

interface World {
  runId: string;
  taskId: string;
  ownerGeneration: number;
  workerSessionId: string;
}

/** A fresh run with one READY task and its worker bound. */
const fresh = async (): Promise<World> => {
  const created = h.cp.runs.create({
    projectId,
    executionMode: ExecutionMode.STANDARD,
    contract: {
      goal: "invariant", why: "invariant", scope: ["src/app.js"], nonGoals: [], acceptance: ["verify.js exits 0"],
      priority: "NORMAL", humanGate: [], references: [],
    },
    repositories: [{ repositoryId, repositoryRole: "primary", baseBranch: "dev" }],
  });
  if (!created.allowed) throw new Error(created.message);
  const dispatched = await h.cp.runs.dispatch(created.value.runId);
  if (!dispatched.allowed) throw new Error(dispatched.message);
  const submitted = h.cp.tasks.submit(dispatched.value.runId, [{ key: "only", title: "only task", category: "implementation" }]);
  if (!submitted.allowed) throw new Error(submitted.message);
  const task = h.cp.tasks.ready(dispatched.value.runId)[0]!;
  return {
    runId: dispatched.value.runId,
    taskId: task.taskId,
    ownerGeneration: dispatched.value.ownerBindingGeneration!,
    workerSessionId: bindWorker(h, task.taskId),
  };
};

const running = (world: World) => h.cp.tasks.executions(world.runId).filter((execution) => execution.status === "RUNNING");

const apply = async (world: World, op: string): Promise<void> => {
  const current = running(world)[0];
  switch (op) {
    case "start":
      h.cp.tasks.startExecution({
        runId: world.runId, taskId: world.taskId, ownerBindingGeneration: world.ownerGeneration,
        workerSessionId: world.workerSessionId, workerProcessId: GONE_PID, provider: "scripted", model: "scripted-worker",
        repositoryId,
      });
      break;
    case "succeed":
      if (current) h.cp.tasks.finishExecution(current.executionId, { status: "SUCCEEDED", resultDigest: `sha256:${"a".repeat(64)}` });
      break;
    case "fail":
      if (current) h.cp.tasks.finishExecution(current.executionId, { status: "FAILED", failureClass: "transient" });
      break;
    case "repair":
      await h.cp.repair.execute({ operationId: "abandon_dead_executions", parameters: {}, authorizedBy: "HERMES", dryRun: false });
      break;
    case "takeover":
      h.cp.tasks.abandonStaleExecutions(world.runId, world.ownerGeneration + 1, "a replacement owner took the run");
      break;
    case "cancel":
      h.cp.tasks.cancelAll(world.runId, "the run ended");
      break;
    default:
      throw new Error(`unknown op ${op}`);
  }
};

const key = (world: World): string => JSON.stringify({
  task: h.cp.tasks.require(world.taskId).state,
  executions: h.cp.tasks.executions(world.runId).map((execution) => execution.status),
});

const check = (world: World, trace: readonly string[]): void => {
  const task = h.cp.tasks.require(world.taskId);
  const open = running(world);
  const where = `${trace.join(" → ") || "(initial)"}: task ${task.state}, executions ${key(world)}`;
  expect(open.length, where).toBeLessThanOrEqual(1);
  expect(task.state === TaskState.RUNNING, where).toBe(open.length === 1);
  if (open.length === 1) expect(open[0]!.attempt, where).toBe(task.attemptCount);
};

describe("a task is RUNNING exactly while one of its executions is RUNNING", () => {
  it("holds over every sequence of start, finish, repair, takeover and cancel up to depth 5", async () => {
    const reached = new Set<string>();
    const explored = await explore<World>({
      ops: ["start", "succeed", "fail", "repair", "takeover", "cancel"],
      depth: 5,
      fresh,
      apply,
      key: (world) => {
        reached.add(h.cp.tasks.require(world.taskId).state);
        return key(world);
      },
      check,
      // A finished world's dead execution must not be one a later world's repair abandons.
      dispose: (world) => h.cp.tasks.cancelAll(world.runId, "replay finished"),
    });
    expect([...reached].sort()).toEqual([...Object.values(TaskState)].filter((state) => state !== TaskState.PENDING).sort());
    expect(explored.states).toBeGreaterThan(5);
    expect(() => h.cp.db.run(`UPDATE tasks SET state = 'READY' WHERE state = 'SUCCEEDED'`)).toThrow(/INVARIANT_LIFECYCLE_EDGE/);
  });

  it("leaves a task whose worker process is gone retryable after abandon_dead_executions", async () => {
    const world = await fresh();
    await apply(world, "start");
    const repaired = await h.cp.repair.execute({ operationId: "abandon_dead_executions", parameters: {}, authorizedBy: "HERMES", dryRun: false });
    expect(repaired.allowed).toBe(true);
    expect(h.cp.tasks.executions(world.runId).map((execution) => execution.status)).toEqual(["ABANDONED"]);
    expect(h.cp.tasks.require(world.taskId).state).toBe(TaskState.FAILED);
    await apply(world, "start");
    expect(running(world)).toHaveLength(1);
    expect(h.cp.tasks.require(world.taskId).state).toBe(TaskState.RUNNING);
  });
});
