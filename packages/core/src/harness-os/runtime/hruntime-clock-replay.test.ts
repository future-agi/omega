import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHarnessOs } from "../../harness-os-runtime.js";
import { loadProcessKernel } from "./durable-process-kernel.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function scratch() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-hruntime-clock-"));
  dirs.push(dir);
  return dir;
}

describe("HRUNTIME accounting under clock rollback", () => {
  it.each([false, true])("HR-F4: accounted wall time never decreases after clock rollback (restart=%s)", (restart) => {
    const snapshotPath = path.join(scratch(), "kernel.json");
    let now = 1_000;
    const boot = () => loadProcessKernel({ snapshotPath, now: () => now });
    let kernel = boot();
    kernel.spawn({ id: "job", identity: { role: "worker" }, budget: { maxWallMs: 500 }, policy: { killOnBudgetExceeded: true } });
    kernel.start("job");
    now = 1_400;
    expect(kernel.recordSpend("job", { tokens: 1 }).spend.wallMs).toBe(400);
    now = 900;
    if (restart) kernel = boot();
    expect(kernel.recordSpend("job", { tokens: 1 }).spend.wallMs).toBe(400);
    expect(boot().getProcess("job")?.spend.wallMs).toBe(400);
  });

  it("a forward clock breach is persisted with budget category and survives restart", () => {
    const snapshotPath = path.join(scratch(), "kernel.json");
    let now = 1_000;
    const boot = () => loadProcessKernel({ snapshotPath, now: () => now });
    const kernel = boot();
    kernel.spawn({ id: "job", identity: { role: "worker" }, budget: { maxWallMs: 100 }, policy: { killOnBudgetExceeded: true } });
    kernel.start("job");
    now += 101;
    kernel.recordSpend("job", { tokens: 1 });
    expect(boot().getProcess("job")).toMatchObject({ status: "killed", endReasonCategory: "budget", spend: { wallMs: 101 } });
  });

  it("a backward clock does not falsely mark a recently heartbeating process stale", () => {
    const snapshotPath = path.join(scratch(), "kernel.json");
    let now = 1_000;
    const kernel = loadProcessKernel({ snapshotPath, now: () => now });
    kernel.spawn({ id: "job", identity: { role: "worker" } });
    kernel.start("job");
    kernel.heartbeat("job");
    now = 500;
    expect(kernel.markStale(100)).toEqual([]);
    now = 1_101;
    expect(kernel.markStale(100).map((p) => p.ref.id)).toEqual(["job"]);
  });
});

describe("HRUNTIME composed root ownership and work replay", () => {
  it("refuses a second runtime through a symlink alias and leaves the first snapshot intact", () => {
    const rootDir = scratch();
    const alias = path.join(scratch(), "alias");
    symlinkSync(rootDir, alias, "dir");
    const first = createHarnessOs({ rootDir });
    try {
      first.processes.spawn({ id: "owner", identity: { role: "worker" } });
      expect(() => createHarnessOs({ rootDir: alias })).toThrow(/locked/);
      expect(first.processes.listProcesses().map((p) => p.ref.id)).toEqual(["owner"]);
    } finally { first.close(); }
    const reopened = createHarnessOs({ rootDir: alias });
    try { expect(reopened.processes.getProcess("owner")?.status).toBe("starting"); }
    finally { reopened.close(); }
  });

  it("replays file queue enqueue, lease, defer and complete through fresh runtime boots", () => {
    const rootDir = scratch();
    let os = createHarnessOs({ rootDir });
    try {
      const item = os.workQueue.enqueue({ idempotencyKey: "fixture-work", kind: "fixture", tenantId: "fixture-tenant", payload: { work: "fixture" } }, { now: 1_000 }).item;
      const lease = os.workQueue.lease("worker", { now: 1_001, kind: "fixture", tenantId: "fixture-tenant" })!;
      expect(lease).toBeDefined();
      os.close();
      os = createHarnessOs({ rootDir });
      expect(os.workQueue.get(item.id)?.state).toBe("leased");
      os.workQueue.defer(lease.leaseId, "fixture pause", { now: 1_002, retryInMs: 500 });
      os.close();
      os = createHarnessOs({ rootDir });
      expect(os.workQueue.get(item.id)?.state).toBe("queued");
      expect(os.workQueue.lease("worker", { now: 1_200, kind: "fixture", tenantId: "fixture-tenant" })).toBeUndefined();
      const resumed = os.workQueue.lease("worker", { now: 1_502, kind: "fixture", tenantId: "fixture-tenant" })!;
      os.workQueue.complete(resumed.leaseId, { now: 1_503 });
      os.close();
      os = createHarnessOs({ rootDir });
      expect(os.workQueue.get(item.id)?.state).toBe("done");
      expect(os.workQueue.listEvents()).toHaveLength(5);
      expect(os.workQueue.enqueue({ idempotencyKey: "fixture-work", kind: "fixture", tenantId: "fixture-tenant", payload: { work: "fixture" } }, { now: 2_000 }).item.id).toBe(item.id);
    } finally { os.close(); }
  });
});
