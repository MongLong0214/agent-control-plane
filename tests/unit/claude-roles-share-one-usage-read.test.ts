import { afterAll, afterEach, expect, it, vi } from "vitest";

import { SHARED_USAGE_REUSE_MS, SharedUsageRead, type UsageCollector } from "../../src/capacity/usage-collectors.ts";
import { ManualClock } from "../../src/core/clock.ts";
import { Role } from "../../src/domain/types.ts";
import type { CapacityReading } from "../../src/runtime/provider.ts";
import { cleanupTempDirs } from "../helpers/fixtures.ts";
import { makeHarness } from "../helpers/harness.ts";
import { TestProductionAdapter } from "../helpers/production-adapter.ts";

/**
 * Claude's /usage takes 6-20 s and every role's probe reads the same keychain login, so the Claude
 * adapters share one read. Off the doctor's sweep, a role-scoped provider is reported from its last
 * known role readings rather than from a provider-global unknown that raised a false ERROR.
 */

afterAll(cleanupTempDirs);
afterEach(() => vi.restoreAllMocks());

const healthy = (clock: ManualClock): CapacityReading => ({
  provider: "claude",
  sensorHealth: "HEALTHY",
  runtimeHealth: "HEALTHY",
  observedAt: clock.nowIso(),
  source: "claude-usage",
  buckets: [{ id: "week", remainingPercent: 60, resetAt: null, capabilities: ["code"] }],
});

const failed = (clock: ManualClock): CapacityReading => ({
  provider: "claude",
  sensorHealth: "ERROR",
  runtimeHealth: "UNKNOWN",
  observedAt: clock.nowIso(),
  source: "claude-usage",
  buckets: [],
  error: "usage read failed",
});

/** Counts reads; each answers when `release` is called, or at once when `immediate`. */
const countingCollector = (next: () => CapacityReading, immediate = true) => {
  let reads = 0;
  const pending: Array<() => void> = [];
  const collector: UsageCollector = {
    collect: async () => {
      reads += 1;
      if (!immediate) await new Promise<void>((resolve) => pending.push(resolve));
      return next();
    },
  };
  return { collector, reads: () => reads, release: () => pending.splice(0).forEach((resolve) => resolve()) };
};

class SharedClaude extends TestProductionAdapter {
  constructor(clock: ManualClock, private readonly usage: UsageCollector) {
    super(clock, "claude");
  }
  override async probeCapacity(): Promise<CapacityReading> {
    return this.usage.collect();
  }
}

it("three role refreshes in one pass take one usage read, and the burn history keeps one observation", async () => {
  const h = makeHarness();
  try {
    const fake = countingCollector(() => healthy(h.clock));
    const shared = new SharedUsageRead(h.clock, fake.collector);
    const cto = new SharedClaude(h.clock, shared);
    const reviewer = new SharedClaude(h.clock, shared);
    for (const role of [Role.CEO, Role.PRIMARY_CTO]) h.cp.providers.registerForRole(cto, role);
    h.cp.providers.registerForRole(reviewer, Role.BLIND_REVIEWER);

    const first = await h.cp.capacity.refreshForRole("claude", Role.CEO);
    h.clock.advance(5_000);
    const second = await h.cp.capacity.refreshForRole("claude", Role.PRIMARY_CTO);
    const third = await h.cp.capacity.refreshForRole("claude", Role.BLIND_REVIEWER);
    expect(fake.reads()).toBe(1);
    expect([second.observedAt, third.observedAt]).toEqual([first.observedAt, first.observedAt]);
    // A re-read of the same observation is not a second burn sample.
    await h.cp.capacity.refreshForRole("claude", Role.CEO);
    expect(fake.reads()).toBe(1);
    expect(h.cp.capacity.currentForRole("claude", Role.CEO)?.sensorHealth).toBe("HEALTHY");
  } finally {
    h.cp.close();
  }
});

it("concurrent calls join the read in flight", async () => {
  const clock = new ManualClock();
  const fake = countingCollector(() => healthy(clock), false);
  const shared = new SharedUsageRead(clock, fake.collector);
  const all = Promise.all([shared.collect(), shared.collect(), shared.collect()]);
  await Promise.resolve();
  fake.release();
  const readings = await all;
  expect(fake.reads()).toBe(1);
  expect(new Set(readings.map((r) => r.observedAt)).size).toBe(1);
});

it("a reading 30 s old is read again", async () => {
  const clock = new ManualClock();
  const fake = countingCollector(() => healthy(clock));
  const shared = new SharedUsageRead(clock, fake.collector);
  const first = await shared.collect();
  clock.advance(SHARED_USAGE_REUSE_MS - 1);
  expect((await shared.collect()).observedAt).toBe(first.observedAt);
  expect(fake.reads()).toBe(1);
  clock.advance(1);
  const again = await shared.collect();
  expect(fake.reads()).toBe(2);
  expect(again.observedAt).not.toBe(first.observedAt);
});

it("a failed or thrown read is never reused", async () => {
  const clock = new ManualClock();
  const fake = countingCollector(() => failed(clock));
  const shared = new SharedUsageRead(clock, fake.collector);
  await shared.collect();
  await shared.collect();
  expect(fake.reads()).toBe(2);

  let throws = 0;
  const throwing = new SharedUsageRead(clock, {
    collect: async () => {
      throws += 1;
      throw new Error("spawn failed");
    },
  });
  await expect(throwing.collect()).rejects.toThrow("spawn failed");
  await expect(throwing.collect()).rejects.toThrow("spawn failed");
  expect(throws).toBe(2);
});

const sweepNotReached = async (reading: (clock: ManualClock) => CapacityReading) => {
  const h = makeHarness();
  const adapter = new SharedClaude(h.clock, { collect: async () => reading(h.clock) });
  h.cp.providers.registerForRole(adapter, Role.PRIMARY_CTO);
  h.cp.providers.registerForRole(new SharedClaude(h.clock, { collect: async () => healthy(h.clock) }), Role.CEO);
  await h.cp.capacity.refreshForRole("claude", Role.PRIMARY_CTO);
  h.clock.advance(10_000);
  // Spend the budget without waiting 45 s for it.
  vi.spyOn(h.cp.doctor as unknown as { withinCapacityBudget: () => Promise<string> }, "withinCapacityBudget")
    .mockResolvedValue("BUDGET_SPENT");
  const report = await h.cp.doctor.run(undefined, undefined, [], { probeHost: false });
  return { h, findings: report.findings };
};

it("budget spent with known role readings raises no provider:claude ERROR and lists their observedAt", async () => {
  const { h, findings } = await sweepNotReached(healthy);
  try {
    expect(findings.filter((f) => f.code === "CAPACITY_SENSOR_FAILED" && String(f.scope).startsWith("provider:claude")))
      .toEqual([]);
    const sweep = findings.find((f) => f.code === "CAPACITY_SWEEP_NOT_REACHED");
    expect(sweep?.observedEvidence["lastKnownRoleReadings"]).toEqual([
      { scope: "provider:claude:PRIMARY_CTO", observedAt: "2026-08-12T00:00:00.000Z", ageMs: 10_000 },
    ]);
  } finally {
    h.cp.close();
  }
});

it("budget spent with a last known ERROR reading still raises the finding, marked last known", async () => {
  const { h, findings } = await sweepNotReached(failed);
  try {
    const sensor = findings.filter((f) => f.code === "CAPACITY_SENSOR_FAILED");
    expect(sensor.map((f) => f.scope)).toEqual(["provider:claude:PRIMARY_CTO"]);
    expect(sensor[0]?.observedEvidence).toMatchObject({ lastKnown: true, observedAt: "2026-08-12T00:00:00.000Z" });
  } finally {
    h.cp.close();
  }
});
