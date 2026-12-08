import { relative } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

import timings from "./ci-test-durations.json";

const durations: Record<string, number> = timings.milliseconds;

/** Longest-first scheduling; timings affect placement only, never test discovery. */
export class DurationSequencer extends BaseSequencer {
  private duration(file: TestSpecification): number {
    const path = relative(this.ctx.config.root, file.moduleId).replaceAll("\\", "/");
    // New files always run, with a conservative weight until the timings are refreshed.
    return durations[path] ?? 10_000;
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard!;
    const shards: TestSpecification[][] = Array.from({ length: count }, () => []);
    const loads = Array<number>(count).fill(0);
    for (const file of [...files].sort((a, b) => this.weight(b) - this.weight(a) || a.moduleId.localeCompare(b.moduleId))) {
      const least = loads.indexOf(Math.min(...loads));
      shards[least]!.push(file);
      loads[least]! += this.weight(file);
    }
    return shards[index - 1]!;
  }

  private weight(file: TestSpecification): number {
    // The isolated process witness occupies its runner alone after the parallel project.
    return this.duration(file) * (file.project.config.sequence.groupOrder === 0 ? 1 : 3);
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return [...files].sort((a, b) =>
      a.project.config.sequence.groupOrder - b.project.config.sequence.groupOrder
      || a.project.name.localeCompare(b.project.name)
      || this.duration(b) - this.duration(a)
      || a.moduleId.localeCompare(b.moduleId));
  }
}
