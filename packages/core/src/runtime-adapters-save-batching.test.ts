// FileOmegaRuntimeAdapterRegistry: saves that race on one registry instance share its file lock.
//
// The lock serialises writers across processes, and its waiters poll it on a timer. If every save on one
// instance took that lock on its own, N saves would queue N times for it, each handoff waiting for a poll
// timer, and a busy process could keep one of its own saves waiting past the lock's timeout. This file
// counts the lock calls instead of timing them, so it does not depend on how loaded the machine is.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileLockOptions } from "./file-lock.js";
import { FileOmegaRuntimeAdapterRegistry, createOmegaRuntimeAdapterInvocation } from "./runtime-adapters.js";

const locks = vi.hoisted(() => ({ calls: [] as string[], inFlight: 0, maxInFlight: 0, afterOperation: undefined as ((lockPath: string) => Promise<void>) | undefined }));

// The registry's lock calls go through this counter (and `afterOperation`, run with the lock still held); the lock itself is the real one.
vi.mock("./file-lock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./file-lock.js")>();
  async function countedWithFileLock<T>(lockPath: string, operation: () => Promise<T>, options?: FileLockOptions): Promise<T> {
    locks.calls.push(lockPath);
    locks.inFlight += 1;
    locks.maxInFlight = Math.max(locks.maxInFlight, locks.inFlight);
    try {
      return await actual.withFileLock(lockPath, async () => { const result = await operation(); await locks.afterOperation?.(lockPath); return result; }, options);
    } finally {
      locks.inFlight -= 1;
    }
  }
  return { ...actual, withFileLock: countedWithFileLock };
});

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const SAVES = 20;
const invocation = (n: number) =>
  createOmegaRuntimeAdapterInvocation({
    id: `inv-${n}`,
    adapterId: "peer",
    operation: "workflow_run",
    objective: "Run the job.",
    status: "succeeded",
    startedAt: "2026-05-01T00:00:00.000Z",
    completedAt: "2026-05-01T00:00:01.000Z"
  });

describe("saves racing on one file registry instance", () => {
  it("take the registry's file lock once per batch, not once per save, and every record still reaches the disk", async () => {
    locks.calls.length = 0;
    locks.inFlight = 0;
    locks.maxInFlight = 0;
    const dir = await mkdtemp(path.join(tmpdir(), "omega-ra-batch-"));
    dirs.push(dir);
    const file = path.join(dir, "ra.json");
    const lockPath = `${file}.lock`;

    // Another holder keeps the lock, as another process would, until every save below has been made.
    // It uses the real lock directly, so it is not counted.
    const { withFileLock: holdLock } = await vi.importActual<typeof import("./file-lock.js")>("./file-lock.js");
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let markHeld!: () => void;
    const held = new Promise<void>((resolve) => { markHeld = resolve; });
    const other = holdLock(lockPath, async () => { markHeld(); await released; });
    await held;

    const registry = new FileOmegaRuntimeAdapterRegistry(file);
    const saves = Promise.allSettled(Array.from({ length: SAVES }, (_, n) => registry.saveInvocation({ invocation: invocation(n), source: "test" })));
    let settled = false;
    void saves.then(() => { settled = true; });
    // Wait for the real condition, not a sleep: each pass reads the registry file once, until this instance
    // holds every saved record (each save hands its record to the write path in the same step).
    while (!settled && (await registry.listInvocations()).length < SAVES) { /* next read */ }
    release();
    await other;

    const outcomes = await saves;
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toEqual([]);
    const registryLockCalls = locks.calls.filter((called) => called === lockPath).length;
    // One write may already be waiting for the lock; every later save joins one next write.
    expect(registryLockCalls).toBeLessThanOrEqual(2);
    expect(locks.maxInFlight).toBe(1);
    const reloaded = await new FileOmegaRuntimeAdapterRegistry(file).listInvocations({ adapterId: "peer" });
    expect(reloaded.map((record) => record.invocation.id).sort()).toEqual(Array.from({ length: SAVES }, (_, n) => `inv-${n}`).sort());
    JSON.parse(await readFile(file, "utf8")); // never half-written
  });

  it("put a save made after a write has started into a later write, and resolve it only once that write is on disk", async () => {
    locks.calls.length = 0;
    locks.inFlight = 0;
    locks.maxInFlight = 0;
    const dir = await mkdtemp(path.join(tmpdir(), "omega-ra-batch-"));
    dirs.push(dir);
    const file = path.join(dir, "ra.json");
    const lockPath = `${file}.lock`;
    const registryLockCalls = () => locks.calls.filter((called) => called === lockPath).length;
    const registry = new FileOmegaRuntimeAdapterRegistry(file);
    const lateId = `inv-${SAVES}`;

    let late: Promise<void> | undefined;
    let lateSettled = false;
    let lockCallsWhenLateResolved: number | undefined;
    // Runs once, inside the first write, after it has renamed the file into place and before it releases the
    // lock. That write has started, so the save made here is not in it and must be written by a later one.
    locks.afterOperation = async (calledPath) => {
      if (calledPath !== lockPath || late !== undefined) return;
      late = registry.saveInvocation({ invocation: invocation(SAVES), source: "test" }).then(() => {
        lockCallsWhenLateResolved = registryLockCalls();
      });
      void late.then(() => { lateSettled = true; }, () => { lateSettled = true; });
      // Wait for the real condition, not a sleep: each pass reads the registry file once, until this instance
      // holds the late record (the save hands it to the write path in the same step).
      while (!lateSettled && !(await registry.listInvocations()).some((record) => record.invocation.id === lateId)) { /* next read */ }
    };
    try {
      await registry.saveInvocation({ invocation: invocation(0), source: "test" });
      expect(late).toBeDefined();
      await late;
    } finally {
      locks.afterOperation = undefined;
    }

    // The late save resolved only after a second registry write had taken the lock, and its record is on disk.
    expect(lockCallsWhenLateResolved).toBe(2);
    const reloaded = await new FileOmegaRuntimeAdapterRegistry(file).listInvocations({ adapterId: "peer" });
    expect(reloaded.map((record) => record.invocation.id).sort()).toEqual(["inv-0", lateId].sort());
  });
});
