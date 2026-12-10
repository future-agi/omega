import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FileRegressionPackStore, createRegressionSuiteFromTraceEvents, traceEvent } from "./index.js";

function packInput(packId: string) {
  const traceId = `trace_${packId}`;
  const runId = `run_${packId}`;
  return {
    kind: "agent" as const,
    packId,
    suite: createRegressionSuiteFromTraceEvents([
      traceEvent(traceId, runId, "run.started", { agentId: "agent_pack", sessionId: "session_pack" }),
      traceEvent(traceId, runId, "model.requested", { model: "echo", turn: 0 }),
      traceEvent(traceId, runId, "model.responded", { turn: 0, hasToolCalls: true, hasHandoff: false }),
      traceEvent(traceId, runId, "tool.started", { name: "lookup", callId: "call_1" }),
      traceEvent(traceId, runId, "tool.finished", { name: "lookup", callId: "call_1", ok: true }),
      traceEvent(traceId, runId, "run.finished", { toolResults: 1, learningItems: 0, memoriesWritten: 0 })
    ], { id: packId, input: "lookup omega", expectedOutputContains: ["done"] })
  };
}

async function withStoreFile(body: (filePath: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-regression-packs-race-"));
  try {
    await body(path.join(root, ".omega", "regression-packs.json"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("FileRegressionPackStore writer isolation", () => {
  it("preserves acknowledged packs when a preloaded writer saves later", async () => {
    await withStoreFile(async (filePath) => {
      const first = new FileRegressionPackStore(filePath);
      const second = new FileRegressionPackStore(filePath);
      const seed = await first.save(packInput("seed"));
      await Promise.all([first.list(), second.list()]);
      const a = await first.save(packInput("a"));
      const b = await second.save(packInput("b"));

      const reopened = new FileRegressionPackStore(filePath);
      await expect(reopened.list().then((packs) => packs.map((pack) => pack.id).sort()))
        .resolves.toEqual([seed.id, a.id, b.id].sort());
      await expect(first.get(b.id)).resolves.toMatchObject({ id: b.id });
      await expect(second.latest("a")).resolves.toMatchObject({ id: a.id });
      await expect(first.list()).resolves.toHaveLength(3);
    });
  }, 30_000);

  it.each([1, 2])("preserves 30 concurrent saves through %i instance(s)", async (instanceCount) => {
    await withStoreFile(async (filePath) => {
      const stores = Array.from({ length: instanceCount }, () => new FileRegressionPackStore(filePath));
      const seed = await stores[0]!.save(packInput("seed"));
      await Promise.all(stores.map((store) => store.list()));
      const acknowledged: string[] = [];
      const failures: unknown[] = [];
      // Settle every writer before asserting or removing the fixture, including on RC1.
      await Promise.all(Array.from({ length: 30 }, (_, index) =>
        stores[index % instanceCount]!.save(packInput(`pack-${index}`)).then(
          (record) => { acknowledged.push(record.id); },
          (error: unknown) => { failures.push(error); }
        )
      ));

      expect(failures).toEqual([]);
      expect(acknowledged).toHaveLength(30);
      await expect(new FileRegressionPackStore(filePath).list()
        .then((packs) => packs.map((pack) => pack.id).sort()))
        .resolves.toEqual([seed.id, ...acknowledged].sort());
    });
  }, 30_000);

  it("preserves a newer save during a stale review and the review during a later save", async () => {
    await withStoreFile(async (filePath) => {
      const first = new FileRegressionPackStore(filePath);
      const second = new FileRegressionPackStore(filePath);
      const seed = await first.save(packInput("seed"));
      await second.get(seed.id);
      const added = await first.save(packInput("added"));
      const reviewed = await second.review(seed.id, { status: "reviewed", reviewerId: "reviewer" });

      await expect(new FileRegressionPackStore(filePath).list()
        .then((packs) => packs.map((pack) => pack.id).sort()))
        .resolves.toEqual([seed.id, added.id].sort());
      await first.save(packInput("later"));
      await expect(new FileRegressionPackStore(filePath).get(seed.id)).resolves.toEqual(reviewed);
    });
  }, 30_000);

  it.each([1, 2])("preserves 30 concurrent reviews through %i instance(s)", async (instanceCount) => {
    await withStoreFile(async (filePath) => {
      const stores = Array.from({ length: instanceCount }, () => new FileRegressionPackStore(filePath));
      const ids: string[] = [];
      for (let index = 0; index < 30; index += 1) {
        ids.push((await stores[0]!.save(packInput(`pack-${index}`))).id);
      }
      await Promise.all(stores.map((store) => store.list()));
      const acknowledged: string[] = [];
      const failures: unknown[] = [];
      await Promise.all(ids.map((id, index) =>
        stores[index % instanceCount]!.review(id, { status: "reviewed", reviewerId: "reviewer" }).then(
          (record) => { acknowledged.push(record.id); },
          (error: unknown) => { failures.push(error); }
        )
      ));

      expect(failures).toEqual([]);
      expect(acknowledged).toHaveLength(30);
      await expect(new FileRegressionPackStore(filePath).list({ status: "reviewed" })
        .then((packs) => packs.map((pack) => pack.id).sort()))
        .resolves.toEqual(acknowledged.sort());
    });
  }, 30_000);
});
