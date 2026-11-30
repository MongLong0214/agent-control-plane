import { isWithin } from "../guard/workspace-probe.ts";
import type { TaskWriteTarget } from "../run/task-write-target.ts";
import type { ReviewFinding } from "./blind-review.ts";

/** #1455 — one task a finding is about: the findings on paths its write target holds, and that target. */
export interface FindingUnit {
  taskId: string;
  findings: ReviewFinding[];
  scope: TaskWriteTarget;
}

/** #1455 — a review's findings returned as units: every finding is in `units` or `unmapped`, and `keep` is every other task. */
export interface FindingUnits {
  units: FindingUnit[];
  unmapped: ReviewFinding[];
  keep: string[];
}

/**
 * #1455 — maps each finding to every task whose write target is in the finding's repository and holds its path, the
 * file itself or a directory containing it. A finding with no path, or on a path no task wrote, is unmapped; a task
 * with no recorded write target maps nothing. A directory shared by tasks maps a finding to each: this over-includes
 * and never drops one. Ordered by task id, then by finding order. Nothing here weighs what a finding says.
 */
export const mapFindingsToUnits = (
  findings: readonly ReviewFinding[],
  tasks: ReadonlyArray<{ taskId: string; writeTarget: TaskWriteTarget | null }>,
): FindingUnits => {
  const ordered = [...tasks].sort((left, right) => (left.taskId < right.taskId ? -1 : left.taskId > right.taskId ? 1 : 0));
  const holds = (scope: TaskWriteTarget, { repository, path }: ReviewFinding): boolean =>
    path !== null && scope.repositoryIdentity === repository && scope.paths.some((written) => isWithin(written, path));
  const units: FindingUnit[] = [];
  const keep: string[] = [];
  for (const { taskId, writeTarget } of ordered) {
    const mapped = writeTarget === null ? [] : findings.filter((finding) => holds(writeTarget, finding));
    if (writeTarget === null || mapped.length === 0) keep.push(taskId);
    else units.push({ taskId, findings: mapped, scope: writeTarget });
  }
  const unmapped = findings.filter((finding) => !units.some((unit) => unit.findings.includes(finding)));
  return { units, unmapped, keep };
};
