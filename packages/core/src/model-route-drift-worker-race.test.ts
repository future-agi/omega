import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileModelRoutePolicyDriftWorkerRunStore,
  runModelRoutePolicyDriftWorkerCycle
} from "./model-route-drift-worker.js";

function runRecord(index: number) {
  return runModelRoutePolicyDriftWorkerCycle({
    schedule: { id: `store-race-${index}`, intervalMs: 60_000 },
    policies: [],
    events: [],
    now: new Date(Date.UTC(2026, 9, 31, 0, 0, index)).toISOString()
  });
}

describe("FileModelRoutePolicyDriftWorkerRunStore writer isolation", () => {
  it("merges acknowledged writes from two previously loaded instances", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-model-route-drift-worker-race-"));
    try {
      const filePath = path.join(dir, "runs.json");
      const first = new FileModelRoutePolicyDriftWorkerRunStore(filePath);
      const second = new FileModelRoutePolicyDriftWorkerRunStore(filePath);
      await Promise.all([first.listRuns(), second.listRuns()]);
      const records = await Promise.all([runRecord(0), runRecord(1)]);
      for (const [index, store] of [first, second].entries()) {
        await store.recordRun(records[index]!);
      }
      // Both writes returned successfully, but RC1's second cached map drops the first.
      await expect(new FileModelRoutePolicyDriftWorkerRunStore(filePath).listRuns())
        .resolves.toEqual(records);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it.each([1, 2])("preserves 30 concurrent writes across %i instance(s)", async (instanceCount) => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-model-route-drift-worker-race-"));
    try {
      const filePath = path.join(dir, "runs.json");
      const stores = Array.from({ length: instanceCount }, () => new FileModelRoutePolicyDriftWorkerRunStore(filePath));
      await Promise.all(stores.map((store) => store.listRuns()));
      const records = await Promise.all(Array.from({ length: 30 }, (_, index) => runRecord(index)));
      // Await every write even on RC1's shared-temp-file failures, before cleanup or assertions.
      const outcomes = await Promise.all(records.map((record, index) =>
        stores[index % instanceCount]!.recordRun(record).then(
          (saved) => ({ id: saved.id }),
          (error: unknown) => ({ error: String(error) })
        )
      ));
      const fresh = new FileModelRoutePolicyDriftWorkerRunStore(filePath);
      const acknowledged = outcomes.flatMap((outcome) => "id" in outcome ? [outcome.id] : []);
      await expect(fresh.listRuns().then((runs) => runs.map((run) => run.id)))
        .resolves.toEqual(expect.arrayContaining(acknowledged));
      expect(outcomes).toEqual(records.map((record) => ({ id: record.id })));
      await expect(fresh.listRuns()).resolves.toEqual(records);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("refreshes unlocked readers after another instance commits", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-model-route-drift-worker-race-"));
    try {
      const filePath = path.join(dir, "runs.json");
      const reader = new FileModelRoutePolicyDriftWorkerRunStore(filePath);
      const writer = new FileModelRoutePolicyDriftWorkerRunStore(filePath);
      const record = await runRecord(0);
      await expect(reader.getRun(record.id)).resolves.toBeUndefined();
      await expect(reader.listRuns()).resolves.toEqual([]);
      await writer.recordRun(record);
      await expect(reader.getRun(record.id)).resolves.toEqual(record);
      await expect(reader.listRuns({ scheduleId: record.scheduleId, limit: 1 })).resolves.toEqual([record]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
