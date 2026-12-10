import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SqliteAgentReleaseOnlineEvalWorkerRunStore,
  SqliteAppProofBundleDriftWorkerRunStore,
  SqliteModelRoutePolicyDriftWorkerRunStore,
  type AgentReleaseOnlineEvalWorkerRunRecord,
  type AppProofBundleDriftWorkerRunRecord,
  type ModelRoutePolicyDriftWorkerRunRecord
} from "./index.js";

async function tempDbPath(name: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), name));
  return path.join(dir, "worker-runs.sqlite");
}

function onlineEvalRun(
  id: string,
  overrides: Partial<AgentReleaseOnlineEvalWorkerRunRecord> = {}
): AgentReleaseOnlineEvalWorkerRunRecord {
  return {
    id,
    scheduleId: "online-prod",
    status: "completed",
    startedAt: `2026-01-01T00:00:0${id.endsWith("2") ? "2" : "1"}.000Z`,
    completedAt: `2026-01-01T00:00:0${id.endsWith("2") ? "3" : "2"}.000Z`,
    durationMs: 1000,
    attempt: 1,
    nextRunAt: "2026-01-01T00:05:00.000Z",
    due: {
      scheduleId: "online-prod",
      due: true,
      reason: "first_run",
      now: "2026-01-01T00:00:00.000Z",
      nextAttempt: 1,
      summary: "due"
    },
    windows: [],
    promotionDecisions: [],
    fingerprint: `online-${id}`,
    summary: { status: "completed" },
    ...overrides
  };
}

function appProofRun(
  id: string,
  overrides: Partial<AppProofBundleDriftWorkerRunRecord> = {}
): AppProofBundleDriftWorkerRunRecord {
  return {
    id,
    scheduleId: "app-proof-prod",
    status: "completed",
    startedAt: `2026-01-01T00:02:0${id.endsWith("2") ? "2" : "1"}.000Z`,
    completedAt: `2026-01-01T00:02:0${id.endsWith("2") ? "3" : "2"}.000Z`,
    durationMs: 1000,
    attempt: 1,
    nextRunAt: "2026-01-01T00:07:00.000Z",
    due: {
      scheduleId: "app-proof-prod",
      due: true,
      reason: "first_run",
      now: "2026-01-01T00:02:00.000Z",
      nextAttempt: 1,
      summary: "due"
    },
    fingerprint: `app-proof-${id}`,
    summary: { status: "completed" },
    ...overrides
  };
}

function modelRouteRun(
  id: string,
  overrides: Partial<ModelRoutePolicyDriftWorkerRunRecord> = {}
): ModelRoutePolicyDriftWorkerRunRecord {
  return {
    id,
    scheduleId: "model-route-prod",
    status: "completed",
    startedAt: `2026-01-01T00:03:0${id.endsWith("2") ? "2" : "1"}.000Z`,
    completedAt: `2026-01-01T00:03:0${id.endsWith("2") ? "3" : "2"}.000Z`,
    durationMs: 1000,
    attempt: 1,
    nextRunAt: "2026-01-01T00:08:00.000Z",
    due: {
      scheduleId: "model-route-prod",
      due: true,
      reason: "first_run",
      now: "2026-01-01T00:03:00.000Z",
      nextAttempt: 1,
      summary: "due"
    },
    comparisons: [],
    fingerprint: `model-route-${id}`,
    summary: { status: "completed" },
    ...overrides
  };
}

describe("SQLite worker run stores", () => {
  const opened: Array<{ close(): void }> = [];
  const track = <T extends { close(): void }>(store: T): T => {
    opened.push(store);
    return store;
  };

  afterEach(() => {
    while (opened.length > 0) {
      try {
        opened.pop()?.close();
      } catch {
        // already closed by the test
      }
    }
  });

  async function assertWriteOrder<T extends { id: string; startedAt: string }>(
    store: { recordRun(record: T): Promise<T>; listRuns(filter?: { limit?: number }): Promise<T[]> },
    makeRun: (id: string) => T
  ): Promise<void> {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-10-05T12:00:00.000Z");
    try {
      const startedAt = new Date().toISOString();
      const first = await store.recordRun({ ...makeRun("z-first"), startedAt });
      const second = await store.recordRun({ ...makeRun("a-second"), startedAt });
      expect([first.startedAt, second.startedAt]).toEqual([startedAt, startedAt]);
      expect((await store.listRuns()).map((record) => record.id)).toEqual([first.id, second.id]);
      expect((await store.listRuns({ limit: 1 })).map((record) => record.id)).toEqual([second.id]);
      await store.recordRun(first);
      expect((await store.listRuns()).map((record) => record.id)).toEqual([first.id, second.id]);
    } finally {
      vi.useRealTimers();
    }
  }

  it("omega_worker_runs: online-eval ties preserve original write order", async () => {
    await assertWriteOrder(track(await SqliteAgentReleaseOnlineEvalWorkerRunStore.open(":memory:")), onlineEvalRun);
  });

  it("omega_worker_runs: app-proof drift ties preserve original write order", async () => {
    await assertWriteOrder(track(await SqliteAppProofBundleDriftWorkerRunStore.open(":memory:")), appProofRun);
  });

  it("omega_worker_runs: model-route drift ties preserve original write order", async () => {
    await assertWriteOrder(track(await SqliteModelRoutePolicyDriftWorkerRunStore.open(":memory:")), modelRouteRun);
  });

  it("persists release online-eval worker runs across reopen with filters", async () => {
    const dbPath = await tempDbPath("omega-sqlite-online-worker-runs-");
    const writer = track(await SqliteAgentReleaseOnlineEvalWorkerRunStore.open(dbPath));
    await writer.recordRun(onlineEvalRun("online-1"));
    await writer.recordRun(onlineEvalRun("online-2", { status: "promotion_blocked" }));
    writer.close();
    opened.pop();

    const reader = track(await SqliteAgentReleaseOnlineEvalWorkerRunStore.open(dbPath));
    await expect(reader.getRun("online-1")).resolves.toMatchObject({ id: "online-1", scheduleId: "online-prod" });
    await expect(reader.listRuns({ status: "promotion_blocked" })).resolves.toMatchObject([{ id: "online-2" }]);
    await expect(reader.listRuns({ scheduleId: "online-prod", limit: 1 })).resolves.toMatchObject([{ id: "online-2" }]);
  });

  it("persists app-proof drift worker runs across reopen with filters", async () => {
    const dbPath = await tempDbPath("omega-sqlite-app-proof-worker-runs-");
    const writer = track(await SqliteAppProofBundleDriftWorkerRunStore.open(dbPath));
    await writer.recordRun(appProofRun("app-proof-1"));
    await writer.recordRun(appProofRun("app-proof-2", { status: "attention_required" }));
    writer.close();
    opened.pop();

    const reader = track(await SqliteAppProofBundleDriftWorkerRunStore.open(dbPath));
    await expect(reader.getRun("app-proof-1")).resolves.toMatchObject({ id: "app-proof-1", scheduleId: "app-proof-prod" });
    await expect(reader.listRuns({ status: "attention_required" })).resolves.toMatchObject([{ id: "app-proof-2" }]);
    await expect(reader.listRuns({ scheduleId: "app-proof-prod", limit: 1 })).resolves.toMatchObject([{ id: "app-proof-2" }]);
  });

  it("persists model-route drift worker runs across reopen with filters", async () => {
    const dbPath = await tempDbPath("omega-sqlite-model-route-worker-runs-");
    const writer = track(await SqliteModelRoutePolicyDriftWorkerRunStore.open(dbPath));
    await writer.recordRun(modelRouteRun("model-route-1"));
    await writer.recordRun(modelRouteRun("model-route-2", { status: "failed", nextRetryAt: "2026-01-01T00:04:00.000Z" }));
    writer.close();
    opened.pop();

    const reader = track(await SqliteModelRoutePolicyDriftWorkerRunStore.open(dbPath));
    await expect(reader.getRun("model-route-1")).resolves.toMatchObject({ id: "model-route-1", scheduleId: "model-route-prod" });
    await expect(reader.listRuns({ status: "failed" })).resolves.toMatchObject([{ id: "model-route-2" }]);
    await expect(reader.listRuns({ scheduleId: "model-route-prod", limit: 1 })).resolves.toMatchObject([{ id: "model-route-2" }]);
  });

  it("keeps worker run families isolated in the shared table", async () => {
    const dbPath = await tempDbPath("omega-sqlite-worker-run-family-isolation-");
    const online = track(await SqliteAgentReleaseOnlineEvalWorkerRunStore.open(dbPath));
    await online.recordRun(onlineEvalRun("shared-id"));
    online.close();
    opened.pop();

    const appProof = track(await SqliteAppProofBundleDriftWorkerRunStore.open(dbPath));
    await appProof.recordRun(appProofRun("shared-id", { status: "attention_required" }));
    appProof.close();
    opened.pop();

    const onlineReader = track(await SqliteAgentReleaseOnlineEvalWorkerRunStore.open(dbPath));
    const appProofReader = track(await SqliteAppProofBundleDriftWorkerRunStore.open(dbPath));
    await expect(onlineReader.getRun("shared-id")).resolves.toMatchObject({ id: "shared-id", status: "completed" });
    await expect(appProofReader.getRun("shared-id")).resolves.toMatchObject({ id: "shared-id", status: "attention_required" });
  });
});
