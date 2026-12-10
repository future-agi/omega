// The fairness window keeps only the lease instants inside it (review of "Work-queue fairness counts
// every lease since the log began"): memory and the per-lease count stay bounded by one window, and
// the counts match counting every instant ever recorded.

import { describe, expect, it } from "vitest";

import { createWorkQueue } from "./harness-os-process-queue.js";
import { createTenantLeaseWindow } from "./harness-os/process-queue/lease-window.js";

describe("tenant lease window", () => {
  it("keeps only the instants inside the window", () => {
    const window = createTenantLeaseWindow(1_000);
    for (let at = 0; at < 100_000; at += 10) window.add("acme", at);
    expect(window.retained("acme")).toBeLessThanOrEqual(101);
    expect(window.count("acme", 99_990)).toBe(100); // (98_990, 99_990]
    expect(window.retained("globex")).toBe(0);
    expect(window.count("globex", 99_990)).toBe(0);
  });

  it("counts like a scan of every instant ever recorded, on a monotonic clock", () => {
    const windowMs = 250;
    const window = createTenantLeaseWindow(windowMs);
    const all = new Map<string, number[]>();
    let at = 0;
    let seed = 7;
    const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648);
    for (let step = 0; step < 5_000; step += 1) {
      at += next() % 40; // repeats allowed: several leases at one instant
      const tenant = ["a", "b", "c"][next() % 3] as string;
      window.add(tenant, at);
      all.set(tenant, [...(all.get(tenant) ?? []), at]);
      for (const name of ["a", "b", "c"]) {
        const naive = (all.get(name) ?? []).filter((time) => time > at - windowMs && time <= at).length;
        expect(window.count(name, at)).toBe(naive);
      }
    }
  });

  it("an out-of-order instant is placed in order", () => {
    const window = createTenantLeaseWindow(100);
    window.add("acme", 50);
    window.add("acme", 10);
    window.add("acme", 30);
    expect(window.count("acme", 50)).toBe(3);
    expect(window.count("acme", 20)).toBe(1);
  });

  it("a queue with a window still serves by the windowed counts after many leases", () => {
    let now = 0;
    const queue = createWorkQueue({ now: () => now, fairnessWindowMs: 1_000 });
    for (let n = 0; n < 2_000; n += 1) {
      queue.enqueue({ idempotencyKey: `acme-${n}`, kind: "k", payload: {}, tenantId: "acme" });
      queue.complete(queue.lease("w")!.leaseId);
      now += 5;
    }
    now += 2_000; // every acme lease is now outside the window
    queue.enqueue({ idempotencyKey: "globex-0", kind: "k", payload: {}, tenantId: "globex" });
    queue.complete(queue.lease("w")!.leaseId);
    now += 1;
    queue.enqueue({ idempotencyKey: "globex-1", kind: "k", payload: {}, tenantId: "globex" });
    queue.enqueue({ idempotencyKey: "acme-late", kind: "k", payload: {}, tenantId: "acme" });
    // Inside the window acme has 0 leases and globex 1; over the whole log acme would have 2,000.
    expect(queue.lease("w")!.item.tenantId).toBe("acme");
  });
});
