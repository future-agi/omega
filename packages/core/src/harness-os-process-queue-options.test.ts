// Work-queue options added for two known issues:
//  - "The work queue's JSONL log is not fsynced": a file-backed queue fsyncs every appended event unless `durable: false`.
//  - "Work-queue fairness counts every lease since the log began": `fairnessWindowMs` counts only
//    the leases inside a sliding window, so a tenant that was busy long ago is not starved today.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { createWorkQueue } from "./harness-os-process-queue.js";
import { runWithPersistenceSyncIoForTest } from "./harness-os/runtime/persistence.js";
import { fsyncSync } from "node:fs";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function logFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-queue-options-"));
  dirs.push(dir);
  return join(dir, "queue", "events.jsonl");
}

function countFsyncs(run: () => void): number {
  let calls = 0;
  runWithPersistenceSyncIoForTest(
    {
      fsyncSync: (fd: number) => {
        calls += 1;
        fsyncSync(fd);
      }
    },
    run
  );
  return calls;
}

describe("work queue durable option", () => {
  it("fsyncs every appended event when durable is set", () => {
    const filePath = logFile();
    const calls = countFsyncs(() => {
      const queue = createWorkQueue({ filePath, durable: true });
      queue.enqueue({ idempotencyKey: "a", kind: "report", payload: {} });
      queue.enqueue({ idempotencyKey: "b", kind: "report", payload: {} });
      const lease = queue.lease("worker");
      queue.complete(lease!.leaseId);
    });
    // Four events (two enqueues, a lease, a completion), each fsynced; the first creation also
    // fsyncs the parent directory.
    expect(calls).toBeGreaterThanOrEqual(4);
  });

  it("fsyncs every appended event by default, with no durable option", () => {
    const filePath = logFile();
    const calls = countFsyncs(() => {
      const queue = createWorkQueue({ filePath });
      queue.enqueue({ idempotencyKey: "a", kind: "report", payload: {} });
      const lease = queue.lease("worker");
      queue.complete(lease!.leaseId);
    });
    expect(calls).toBeGreaterThanOrEqual(3);
  });

  it("does not fsync when durable is false", () => {
    const filePath = logFile();
    const calls = countFsyncs(() => {
      const queue = createWorkQueue({ filePath, durable: false });
      queue.enqueue({ idempotencyKey: "a", kind: "report", payload: {} });
    });
    expect(calls).toBe(0);
  });

  it("rejects a non-boolean durable", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => createWorkQueue({ filePath: logFile(), durable: "yes" as any })).toThrow(/durable/);
  });
});

describe("work queue fairnessWindowMs", () => {
  function scenario(fairnessWindowMs?: number): string[] {
    let now = 1_000;
    const queue = createWorkQueue({ now: () => now, ...(fairnessWindowMs !== undefined ? { fairnessWindowMs } : {}) });
    const submit = (tenantId: string, n: number) =>
      queue.enqueue({ idempotencyKey: `${tenantId}-${n}`, kind: "report", payload: { n }, tenantId });
    for (let n = 1; n <= 3; n += 1) submit("acme", n);
    for (let n = 1; n <= 3; n += 1) queue.complete(queue.lease("worker")!.leaseId);
    now += 86_400_000;
    for (let n = 4; n <= 6; n += 1) submit("acme", n);
    now += 1;
    for (let n = 1; n <= 3; n += 1) submit("globex", n);
    const served: string[] = [];
    for (let n = 1; n <= 4; n += 1) {
      const lease = queue.lease("worker")!;
      served.push(lease.item.tenantId!);
      queue.complete(lease.leaseId);
    }
    return served;
  }

  it("by default only the last hour of leases counts, so yesterday's leases do not make a tenant wait", () => {
    expect(scenario()).toEqual(["globex", "acme", "acme", "globex"]);
  });

  it("fairnessWindowMs: Infinity counts every lease since the log began", () => {
    expect(scenario(Number.POSITIVE_INFINITY)).toEqual(["globex", "globex", "globex", "acme"]);
  });

  it("with a one-hour window, yesterday's leases no longer count", () => {
    // globex then acme (both at 0); then a 1-1 tie at the same instant goes to the older submission.
    expect(scenario(3_600_000)).toEqual(["globex", "acme", "acme", "globex"]);
  });

  it("the window survives a replay of the log", () => {
    const filePath = logFile();
    let now = 1_000;
    const first = createWorkQueue({ filePath, now: () => now, fairnessWindowMs: 60_000 });
    for (const key of ["a1", "a2"]) {
      first.enqueue({ idempotencyKey: key, kind: "k", payload: {}, tenantId: "acme" });
      first.complete(first.lease("w")!.leaseId);
    }
    now += 120_000;
    first.enqueue({ idempotencyKey: "g1", kind: "k", payload: {}, tenantId: "globex" });
    first.complete(first.lease("w")!.leaseId);
    now += 1;
    const second = createWorkQueue({ filePath, now: () => now, fairnessWindowMs: 60_000 });
    second.enqueue({ idempotencyKey: "a3", kind: "k", payload: {}, tenantId: "acme" });
    second.enqueue({ idempotencyKey: "g2", kind: "k", payload: {}, tenantId: "globex" });
    // Replayed: acme's two leases are outside the window (0) and globex's one is inside (1).
    expect(second.lease("w")!.item.tenantId).toBe("acme");
  });

  it("rejects a non-positive window", () => {
    expect(() => createWorkQueue({ fairnessWindowMs: 0 })).toThrow(/fairnessWindowMs/);
    expect(() => createWorkQueue({ fairnessWindowMs: Number.NEGATIVE_INFINITY })).toThrow(/fairnessWindowMs/);
    expect(() => createWorkQueue({ fairnessWindowMs: Number.NaN })).toThrow(/fairnessWindowMs/);
  });
});
