// The repair run store has three implementations (in-memory, JSON file, SQLite). They must behave
// identically for the same calls, because the CLI and the repair controller pick one by config.
// Includes the concurrency case the file store must survive: many saves in flight at once.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FileTerminalBenchRepairCheckpointStore, FileTerminalBenchWorkspaceSnapshotStore, FileTerminalBenchRepairRunStore, InMemoryTerminalBenchRepairRunStore, SqliteTerminalBenchRepairRunStore } from "./index.js";
import type { TerminalBenchRepairRunResult, TerminalBenchRepairRunStore } from "./types.js";

let dir: string;
beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-repair-store-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

function result(id: string, taskId: string, status: "passed" | "failed", branchId?: string): TerminalBenchRepairRunResult {
  return {
    id, taskId, status, ...(branchId !== undefined ? { branchId } : {}), inheritedSteps: 0,
    startedAt: "2026-06-04T00:00:00.000Z", endedAt: "2026-06-04T00:00:01.000Z", durationMs: 1000, iterationsCompleted: 1,
    steps: [{ iteration: 0, stepId: "s", phase: "inspect", title: "t", status: "completed", durationMs: 1, runId: `run-${id}`, traceId: `trace-${id}`, outputPreview: "o", toolResults: [] }],
    finalValidation: { taskId, passed: status === "passed", durationMs: 1, command: "test", pristineGraded: true, result: { exitCode: status === "passed" ? 0 : 1, stdout: "", stderr: status === "passed" ? "" : "error TS2304: cannot find name", timedOut: false } }
  } as unknown as TerminalBenchRepairRunResult;
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 3));

const implementations: ReadonlyArray<readonly [string, () => Promise<{ store: TerminalBenchRepairRunStore; reopen?: () => Promise<TerminalBenchRepairRunStore> }>]> = [
  ["in-memory", async () => ({ store: new InMemoryTerminalBenchRepairRunStore() })],
  ["json file", async () => {
    const file = path.join(dir, `runs-${Math.random().toString(36).slice(2)}.json`);
    return { store: new FileTerminalBenchRepairRunStore(file), reopen: async () => new FileTerminalBenchRepairRunStore(file) };
  }],
  ["sqlite", async () => {
    const file = path.join(dir, `runs-${Math.random().toString(36).slice(2)}.sqlite`);
    return { store: await SqliteTerminalBenchRepairRunStore.open(file), reopen: async () => SqliteTerminalBenchRepairRunStore.open(file) };
  }]
];

for (const [name, make] of implementations) {
  describe(`repair run store: ${name}`, () => {
    it("round-trips a record, derives trace/run ids and a failure analysis for a failed run", async () => {
      const { store } = await make();
      const saved = await store.save({ providerId: "p", sandboxMode: "local", result: result("r1", "task-a", "failed") });
      expect(saved).toMatchObject({ id: "r1", taskId: "task-a", status: "failed", providerId: "p", sandboxMode: "local", steps: 1, traceIds: ["trace-r1"], runIds: ["run-r1"], finalValidationPassed: false });
      expect(saved.failureAnalysis?.primaryCategory).toBeDefined();
      expect(await store.get("r1")).toEqual(saved);
      expect(await store.get("missing")).toBeUndefined();
      const passed = await store.save({ providerId: "p", sandboxMode: "local", result: result("r2", "task-a", "passed") });
      expect(passed.failureAnalysis).toBeUndefined();
    });

    it("saving the same id again keeps createdAt and moves updatedAt (an upsert, not a duplicate)", async () => {
      const { store } = await make();
      const first = await store.save({ providerId: "p", sandboxMode: "local", result: result("r1", "task-a", "failed") });
      await tick();
      const second = await store.save({ providerId: "p2", sandboxMode: "local", result: result("r1", "task-a", "passed") });
      expect(second.createdAt).toBe(first.createdAt);
      expect(second.updatedAt >= first.updatedAt).toBe(true);
      expect(second.status).toBe("passed");
      expect((await store.list()).length).toBe(1);
    });

    it("list filters by task, branch, status and failure category; limit keeps the NEWEST n; latest is the newest match", async () => {
      const { store } = await make();
      for (const [id, task, status, branch] of [["a", "t1", "failed", "main"], ["b", "t1", "passed", "main"], ["c", "t2", "failed", "alt"], ["d", "t1", "failed", "alt"]] as const) {
        await store.save({ providerId: "p", sandboxMode: "local", result: result(id, task, status, branch) });
        await tick();
      }
      expect((await store.list()).map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
      expect((await store.list({ taskId: "t1" })).map((r) => r.id)).toEqual(["a", "b", "d"]);
      expect((await store.list({ branchId: "alt" })).map((r) => r.id)).toEqual(["c", "d"]);
      expect((await store.list({ status: "failed" })).map((r) => r.id)).toEqual(["a", "c", "d"]);
      expect((await store.list({ status: "failed", taskId: "t1", branchId: "alt" })).map((r) => r.id)).toEqual(["d"]);
      expect((await store.list({ limit: 2 })).map((r) => r.id)).toEqual(["c", "d"]);
      expect((await store.latest({ taskId: "t1" }))?.id).toBe("d");
      expect(await store.latest({ taskId: "nope" })).toBeUndefined();
      const category = (await store.get("a"))!.failureAnalysis!.primaryCategory;
      expect((await store.list({ failureCategory: category })).map((r) => r.id)).toEqual(["a", "c", "d"]);
      expect(await store.list({ failureCategory: category === "timeout" ? "permission" : "timeout" })).toEqual([]);
    });
  });
}

describe("repair run stores that persist", () => {
  for (const [name, make] of implementations.slice(1)) {
    it(`${name}: a reopened store sees every saved record`, async () => {
      const { store, reopen } = await make();
      await store.save({ providerId: "p", sandboxMode: "local", result: result("r1", "t", "failed") });
      await tick();
      await store.save({ providerId: "p", sandboxMode: "local", result: result("r2", "t", "passed") });
      if ("close" in store) (store as { close(): void }).close();
      const again = await reopen!();
      expect((await again.list()).map((r) => r.id)).toEqual(["r1", "r2"]);
      expect((await again.get("r1"))?.status).toBe("failed");
      if ("close" in again) (again as { close(): void }).close();
    });
  }

  it("json file: 25 saves in flight at once all land (no lost update, no torn file)", async () => {
    const file = path.join(dir, "concurrent.json");
    const store = new FileTerminalBenchRepairRunStore(file);
    await Promise.all(Array.from({ length: 25 }, (_, i) => store.save({ providerId: "p", sandboxMode: "local", result: result(`c${i}`, "t", i % 2 === 0 ? "failed" : "passed") })));
    const onDisk = JSON.parse(await readFile(file, "utf8")) as { records: { id: string }[] };
    expect(onDisk.records.map((r) => r.id).sort()).toEqual(Array.from({ length: 25 }, (_, i) => `c${i}`).sort());
    expect((await new FileTerminalBenchRepairRunStore(file).list()).length).toBe(25);
  });

  it("json file: a corrupt store file is an error, never silently treated as empty", async () => {
    const file = path.join(dir, "corrupt.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(file, "{not json");
    await expect(new FileTerminalBenchRepairRunStore(file).list()).rejects.toThrow();
    await writeFile(file, JSON.stringify({ version: 1, records: [{ id: "x", notARecord: true }, null, 5] }));
    expect(await new FileTerminalBenchRepairRunStore(file).list()).toEqual([]);
  });
});

describe("the sibling file stores survive the same concurrent saves", () => {
  it("checkpoint store: 20 saves in flight all land", async () => {
    const file = path.join(dir, "cp-concurrent.json");
    const store = new FileTerminalBenchRepairCheckpointStore(file);
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.save({
      runId: "run", taskId: "t", status: "phase_completed", sequence: i, iteration: 0, inheritedSteps: 0, iterationsCompleted: 1, stepId: `s${i}`, phase: "inspect",
      steps: [{ iteration: 0, stepId: `s${i}`, phase: "inspect", title: "t", status: "completed", durationMs: 1, toolResults: [] }]
    } as never)));
    expect((await new FileTerminalBenchRepairCheckpointStore(file).list()).length).toBe(20);
  });

  it("workspace snapshot store: 20 saves in flight all land", async () => {
    const file = path.join(dir, "snap-concurrent.json");
    const store = new FileTerminalBenchWorkspaceSnapshotStore(file);
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.save({
      id: `snap-${i}`, taskId: "t", sandboxMode: "local", createdAt: "2026-06-04T00:00:00.000Z", files: [], skipped: [], fileCount: 0, skippedCount: 0,
      totalBytes: 0, fingerprint: String(i).padStart(64, "0"), forbiddenPaths: [], maxFiles: 10, maxFileBytes: 10, benchmarkPrivate: true
    } as never)));
    expect((await new FileTerminalBenchWorkspaceSnapshotStore(file).list()).length).toBe(20);
  });
});
