import { describe, expect, it } from "vitest";
import {
  hourlyComputeRateUsd,
  SandboxMeteringLedger,
  SEALED_SANDBOX_PRICING
} from "./warm-pool.js";

describe("hosted sandbox metering matches the published prices", () => {
  it("prices CPU and RAM independently for each tier", () => {
    expect(hourlyComputeRateUsd({ vcpu: 1, memoryGib: 0 })).toBe(0.0014);
    expect(hourlyComputeRateUsd({ vcpu: 0, memoryGib: 1 })).toBe(0.0011);
    expect(hourlyComputeRateUsd({ tier: "performance", vcpu: 1, memoryGib: 0 })).toBe(0.0045);
    expect(hourlyComputeRateUsd({ tier: "performance", vcpu: 0, memoryGib: 1 })).toBe(0.002);
    expect(SEALED_SANDBOX_PRICING.pausedComputePerHourUsd).toBe(0);
  });

  it("keeps Performance pricing on resource-only resize until explicitly switched to Standard", () => {
    const ledger = new SandboxMeteringLedger("sbx-resize", { tier: "performance", vcpu: 2, memoryGib: 4 });
    ledger.markBootSucceeded(1000);
    ledger.resize(4600, { vcpu: 4, memoryGib: 8 });
    ledger.resize(8200, { tier: "standard", vcpu: 4, memoryGib: 8 });
    ledger.terminate(11800);

    const [, resized, downgraded] = ledger.summary(11800).segments;
    expect(resized?.profile.tier).toBe("performance");
    expect(resized?.costUsd).toBeCloseTo(0.034, 8);
    expect(downgraded?.profile.tier).toBe("standard");
    expect(downgraded?.costUsd).toBeCloseTo(0.0144, 8);
  });

  it.each([
    { profile: { vcpu: 2, memoryGib: 4 }, hourly: 0.0072 },
    { profile: { tier: "standard" as const, vcpu: 4, memoryGib: 8 }, hourly: 0.0144 },
    { profile: { tier: "performance" as const, vcpu: 2, memoryGib: 4 }, hourly: 0.0170 },
    { profile: { tier: "performance" as const, vcpu: 4, memoryGib: 8 }, hourly: 0.0340 },
    { profile: { tier: "dedicated" as const, vcpu: 2, memoryGib: 4 }, hourly: 0.0170 }
  ])("bills one active hour at $hourly and one paused hour at zero for $profile", ({ profile, hourly }) => {
    expect(hourlyComputeRateUsd(profile)).toBeCloseTo(hourly, 8);
    const ledger = new SandboxMeteringLedger("sbx-reference", profile);
    ledger.markBootSucceeded(1000);
    ledger.pause(4600);
    ledger.terminate(8200); // 3600s paused = 1 hour -> $0.00

    const summary = ledger.summary(8200);
    expect(summary.activeSeconds).toBe(3600);
    expect(summary.pausedSeconds).toBe(3600);
    const [active, paused] = summary.segments;
    expect(active?.state).toBe("active");
    expect(active?.costUsd).toBeCloseTo(hourly, 6);
    expect(paused?.state).toBe("paused");
    expect(paused?.costUsd).toBe(0);
    expect(summary.computeCostUsd).toBeCloseTo(hourly, 6);
    expect(summary.totalCostUsd).toBeCloseTo(hourly, 6);
    expect(summary.overlapViolations).toBe(0);
  });
});
