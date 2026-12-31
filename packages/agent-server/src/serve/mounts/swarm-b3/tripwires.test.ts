import { describe, expect, it } from "vitest";
import {
  SwarmTripwireManager,
  TripwireResumeError,
  type SwarmTripwireThresholdMap,
  type SwarmTripwireWorker,
} from "./tripwires.js";

const worker = (swarmId = "swarm-a", workerId = "worker-a"): SwarmTripwireWorker => ({
  orgId: "org-a",
  swarmId,
  squadId: "squad-a",
  workerId,
  role: "worker",
  tenantId: "org-a",
  sessionId: `${workerId}-session`,
  epoch: 7,
});

const thresholds: SwarmTripwireThresholdMap = {
  "swarm-a": {
    spend_overrun: 100,
    message_spike: { threshold: 2, windowMs: 1_000 },
    repeated_denials: { threshold: 2, windowMs: 1_000 },
    stalled_lease: 500,
  },
  "swarm-b": { spendOverrun: 1_000, messageSpike: 10, repeatedDenials: 10, stalledLease: 5_000 },
};

describe("SwarmTripwireManager", () => {
  it("pauses on spend overrun with a complete needs-you card and leaves epoch unchanged", () => {
    let now = 1_700_000_000_000;
    const manager = new SwarmTripwireManager({ thresholds, now: () => now });
    const result = manager.observeSpend(worker(), 101);
    expect(result.triggered).toBe(true);
    expect(result.card).toMatchObject({
      type: "needs-you",
      kind: "spend_overrun",
      triggerKind: "spend_overrun",
      measuredValue: 101,
      threshold: 100,
      at: now,
      orgId: "org-a",
      swarmId: "swarm-a",
      workerId: "worker-a",
      paused: true,
    });
    expect(manager.state(worker()).epoch).toBe(7);
    now += 1;
    expect(manager.observeSpend(worker(), 500).triggered).toBe(false);
  });

  it("counts messages in a sliding window and isolates thresholds by swarm", () => {
    let now = 1_000;
    const manager = new SwarmTripwireManager({ thresholds, now: () => now });
    expect(manager.observeMessage(worker()).triggered).toBe(false);
    now += 100;
    expect(manager.observeMessage(worker()).triggered).toBe(false);
    now += 100;
    expect(manager.observeMessage(worker()).triggered).toBe(true);
    expect(manager.observeMessage(worker("swarm-b", "worker-b")).triggered).toBe(false);
    now += 1_001;
    expect(manager.observeMessage(worker()).triggered).toBe(false);
  });

  it("counts only denied channel decisions in a sliding window", () => {
    let now = 1_000;
    const manager = new SwarmTripwireManager({ thresholds, now: () => now });
    expect(manager.observeDenial(worker(), { allowed: true, metrics: {} }).triggered).toBe(false);
    expect(
      manager.observeDenial(worker(), { allowed: false, reason: "authorization_denied" }).triggered,
    ).toBe(false);
    now += 1;
    expect(
      manager.observeDenial(worker(), { allowed: false, reason: "edge_not_allowed" }).triggered,
    ).toBe(false);
    now += 1;
    expect(
      manager.observeDenial(worker(), { allowed: false, reason: "channel_not_declared" }).triggered,
    ).toBe(true);
  });

  it("pauses a worker whose lease has stalled", () => {
    const now = 10_000;
    const manager = new SwarmTripwireManager({ thresholds, now: () => now });
    const result = manager.observeLease(worker(), 9_499);
    expect(result.triggered).toBe(true);
    expect(result.card?.kind).toBe("stalled_lease");
    expect(result.measuredValue).toBe(501);
  });

  it("requires a human for one-key resume and resets all baselines", () => {
    const now = 5_000;
    const manager = new SwarmTripwireManager({ thresholds, now: () => now });
    const placed = worker();
    manager.observeSpend(placed, 101);
    expect(() => manager.resumeWorker(placed, { kind: "worker", id: "worker-a" })).toThrow(
      TripwireResumeError,
    );
    expect(manager.isPaused(placed)).toBe(true);
    const receipt = manager.resumeWorker(placed, { kind: "human", id: "operator-1" });
    expect(receipt).toMatchObject({ action: "resume", actor: "operator-1", actorType: "human" });
    expect(manager.isPaused(placed)).toBe(false);
    expect(manager.observeSpend(placed, 100).triggered).toBe(false);
    expect(manager.state(placed).messageTimestamps).toEqual([]);
    expect(manager.state(placed).denialTimestamps).toEqual([]);
  });

  it("does not trip normal traffic", () => {
    const now = 20_000;
    const manager = new SwarmTripwireManager({ thresholds, now: () => now });
    const placed = worker();
    expect(manager.observeSpend(placed, 10).triggered).toBe(false);
    expect(manager.observeMessage(placed).triggered).toBe(false);
    expect(manager.observeDenial(placed, { allowed: true }).triggered).toBe(false);
    expect(manager.observeLease(placed, now).triggered).toBe(false);
    expect(manager.isPaused(placed)).toBe(false);
  });

  it("keeps exact boundaries safe and records pause plus resume receipts", () => {
    const now = 30_000;
    const manager = new SwarmTripwireManager({ thresholds, now: () => now });
    const placed = worker();
    expect(manager.observeSpend(placed, 100).triggered).toBe(false);
    expect(manager.observeLease(placed, now - 500).triggered).toBe(false);
    expect(manager.observeMessage(placed).triggered).toBe(false);
    expect(manager.observeMessage(placed).triggered).toBe(false);
    expect(manager.observeDenial(placed, { allowed: false }).triggered).toBe(false);
    expect(manager.observeDenial(placed, { allowed: false }).triggered).toBe(false);
    expect(manager.observeDenial(placed, { allowed: false }).triggered).toBe(true);
    expect(manager.receipts(placed)).toHaveLength(1);
    expect(() => manager.resumeWorker(placed, undefined)).toThrow(TripwireResumeError);
    manager.resumeWorker(placed, { type: "human", actorId: "operator-2" });
    expect(manager.receipts(placed)).toHaveLength(2);
  });
});
