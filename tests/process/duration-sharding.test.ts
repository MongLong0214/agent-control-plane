import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { TestSpecification } from "vitest/node";

import { DurationSequencer } from "../helpers/duration-sequencer.ts";

const file = (path: string, groupOrder = 0): TestSpecification => ({
  moduleId: resolve(path),
  project: { name: groupOrder ? "serial" : "parallel", config: { sequence: { groupOrder }, fileParallelism: !groupOrder } },
} as unknown as TestSpecification);

const sequencer = (index: number, count: number) => new DurationSequencer({
  config: { root: process.cwd(), shard: { index, count } },
} as ConstructorParameters<typeof DurationSequencer>[0]);

describe("duration-based test placement", () => {
  it("partitions the discovered files exactly once, including new and hidden files", async () => {
    const files = Array.from({ length: 11 }, (_, i) => file(`tests/${i === 0 ? ".hidden/" : ""}new-${i}.test.ts`));
    const shards = await Promise.all([1, 2, 3, 4].map(i => sequencer(i, 4).shard(files)));
    expect(shards.flat().map(f => f.moduleId).sort()).toEqual(files.map(f => f.moduleId).sort());
    expect(shards.map(s => s.length).sort()).toEqual([2, 3, 3, 3]);
    // Discovery order cannot change assignment.
    expect(await sequencer(1, 4).shard([...files].reverse())).toEqual(shards[0]);
  });

  it("puts measured long files on separate runners", async () => {
    const files = [file("tests/process/host-project-provisioner.test.ts"), file("tests/unit/deploy-launchd.test.ts"),
      ...Array.from({ length: 8 }, (_, i) => file(`tests/new-${i}.test.ts`))];
    const shards = await Promise.all([1, 2].map(i => sequencer(i, 2).shard(files)));
    expect(shards.some(s => s.includes(files[0]!) && s.includes(files[1]!))).toBe(false);
    expect(shards.flat()).toHaveLength(files.length);
    // A runner-absolute path in the timing table would make every lookup fall back to 10s.
    // The known long file must outrank an unknown file even when lexical order disagrees.
    expect(await sequencer(1, 1).sort([files[2]!, files[0]!])).toEqual([files[0], files[2]]);
  });

  it("keeps the process witness after all parallel files even when it is longer", async () => {
    const serial = file("tests/process/host-project-provisioner.test.ts", 1);
    const parallel = file("tests/new.test.ts");
    expect(await sequencer(1, 1).sort([serial, parallel])).toEqual([parallel, serial]);
  });
});
