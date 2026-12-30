import { describe, expect, it } from "vitest";
import {
  FileRegionLeaseCoordinator,
  type RegionLeaseTelemetryEvent,
} from "./society-region-lease.js";

describe("FileRegionLeaseCoordinator telemetry", () => {
  it("emits live expired telemetry and reports accurate dashboard snapshots", () => {
    let nowMs = 1_000;
    const events: RegionLeaseTelemetryEvent[] = [];
    const coord = new FileRegionLeaseCoordinator({
      defaultTtlMs: 500,
      now: () => nowMs,
      onEvent: (ev) => events.push(ev),
    });

    const acq = coord.acquire("agent-a", [{ path: "src/app.ts", range: { startLine: 1, endLine: 20 } }]);
    expect(acq.ok).toBe(true);

    const snap1 = coord.getTelemetrySnapshot();
    expect(snap1.activeLeaseCount).toBe(1);
    expect(snap1.activeAgentCount).toBe(1);
    expect(snap1.leasesByAgent["agent-a"]).toBe(1);

    nowMs = 2_000;
    const snap2 = coord.getTelemetrySnapshot();
    expect(snap2.activeLeaseCount).toBe(0);
    expect(events.some((e) => e.type === "lease:expired" && e.agentId === "agent-a")).toBe(true);
  });

  it("increments conflictsPrevented and emits lease:acquired and lease:conflict events", () => {
    let nowMs = 5_000;
    const events: RegionLeaseTelemetryEvent[] = [];
    const coord = new FileRegionLeaseCoordinator({
      defaultTtlMs: 60_000,
      now: () => nowMs,
      onEvent: (ev) => events.push(ev),
    });

    const first = coord.acquire("agent-a", [{ path: "src/service.ts", range: { startLine: 10, endLine: 25 } }]);
    expect(first.ok).toBe(true);
    expect(events.some((e) => e.type === "lease:acquired" && e.agentId === "agent-a")).toBe(true);
    expect(coord.getTelemetrySnapshot().conflictsPrevented).toBe(0);

    const conflict = coord.acquire("agent-b", [{ path: "src/service.ts", range: { startLine: 20, endLine: 35 } }]);
    expect(conflict.ok).toBe(false);
    expect(coord.getTelemetrySnapshot().conflictsPrevented).toBe(1);
    expect(
      events.some(
        (e) =>
          e.type === "lease:conflict" &&
          e.agentId === "agent-b" &&
          (e.conflicts?.length ?? 0) === 1,
      ),
    ).toBe(true);
  });
});
