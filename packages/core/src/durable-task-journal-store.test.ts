import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileOmegaDurableTaskJournalStore,
  InMemoryOmegaDurableTaskJournalStore,
  SqliteOmegaDurableTaskJournalStore,
  createOmegaDurableTaskJournalRecord,
  type OmegaDurableTaskJournalRecordInput
} from "./index.js";

const START = "2026-06-09T00:00:00.000Z";
const DONE = "2026-06-09T00:00:01.000Z";

function journalInput(overrides: Partial<OmegaDurableTaskJournalRecordInput> = {}): OmegaDurableTaskJournalRecordInput {
  return {
    taskId: "durable-task-a",
    epochId: "epoch-1",
    stepId: "step-load-customer",
    idempotencyKey: "durable-task-a/epoch-1/step-load-customer",
    stepKind: "activity",
    status: "started",
    input: { customerId: "cust-1" },
    createdAt: START,
    updatedAt: START,
    ...overrides
  };
}

async function tempPath(prefix: string, fileName: string): Promise<{ readonly dir: string; readonly filePath: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  return { dir, filePath: path.join(dir, fileName) };
}

describe("Omega durable-task journal store", () => {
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

  it("creates deterministic record and identity fingerprints excluding wall-clock timestamps", () => {
    const a = createOmegaDurableTaskJournalRecord(journalInput());
    const b = createOmegaDurableTaskJournalRecord(journalInput({
      createdAt: "2030-01-01T00:00:00.000Z",
      updatedAt: "2030-01-01T00:00:01.000Z"
    }));

    expect(a.recordId).toBe(b.recordId);
    expect(a.identityFingerprint).toBe(b.identityFingerprint);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.protocol).toBe("omega-durable-task-journal-record/v0");
  });

  it("updates a started journal record to succeeded and rejects unsafe replay conflicts", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const started = await store.save(journalInput());
    const duplicate = await store.save(journalInput({ updatedAt: "2030-01-01T00:00:00.000Z" }));
    const succeeded = await store.save(journalInput({
      status: "succeeded",
      result: { loaded: true, rowCount: 3 },
      updatedAt: DONE
    }));

    expect(duplicate).toEqual(started);
    expect(succeeded.status).toBe("succeeded");
    expect(succeeded.createdAt).toBe(started.createdAt);
    expect(succeeded.result).toEqual({ loaded: true, rowCount: 3 });
    await expect(store.get(started.idempotencyKey)).resolves.toEqual(succeeded);
    await expect(store.list({ status: "succeeded" })).resolves.toHaveLength(1);

    await expect(store.save(journalInput({
      input: { customerId: "different" }
    }))).rejects.toThrow("identity conflict");
    await expect(store.save(journalInput({
      status: "failed",
      error: "late failure",
      updatedAt: "2026-06-09T00:00:02.000Z"
    }))).rejects.toThrow("transition conflict");
  });

  it("persists file-backed records and keeps governed memory rollback refs", async () => {
    const { dir, filePath } = await tempPath("omega-durable-task-journal-", "journal.json");
    try {
      const writer = new FileOmegaDurableTaskJournalStore(filePath);
      await writer.save(journalInput({ stepKind: "memory_write" }));
      const saved = await writer.save(journalInput({
        stepKind: "memory_write",
        status: "succeeded",
        result: { memoryRecordId: "mem-1" },
        rollbackRefs: {
          rollbackBundleId: "rollback-bundle-1",
          rollbackSnapshotId: "rollback-snapshot-1",
          memoryRecordIds: ["mem-1", "mem-1", "mem-2"]
        },
        updatedAt: DONE
      }));

      const reader = new FileOmegaDurableTaskJournalStore(filePath);
      await expect(reader.get(saved.idempotencyKey)).resolves.toMatchObject({
        status: "succeeded",
        rollbackRefs: {
          rollbackBundleId: "rollback-bundle-1",
          rollbackSnapshotId: "rollback-snapshot-1",
          memoryRecordIds: ["mem-1", "mem-2"]
        }
      });
      await expect(reader.list({ stepKind: "memory_write", status: "succeeded" })).resolves.toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("persists sqlite-backed journal records across reopen and supports compensation", async () => {
    const { dir, filePath } = await tempPath("omega-durable-task-journal-sqlite-", "journal.sqlite");
    try {
      const writer = track(await SqliteOmegaDurableTaskJournalStore.open(filePath));
      const succeeded = await writer.save(journalInput({
        status: "succeeded",
        result: { ok: true },
        updatedAt: DONE
      }));
      const compensated = await writer.save(journalInput({
        status: "compensated",
        result: { ok: true },
        rollbackRefs: { rollbackBundleId: "rollback-bundle-1" },
        updatedAt: "2026-06-09T00:00:02.000Z"
      }));
      writer.close();
      opened.pop();

      const reader = track(await SqliteOmegaDurableTaskJournalStore.open(filePath));
      await expect(reader.get(succeeded.idempotencyKey)).resolves.toMatchObject({
        recordId: succeeded.recordId,
        status: "compensated",
        rollbackRefs: { rollbackBundleId: "rollback-bundle-1" }
      });
      await expect(reader.list({ taskId: "durable-task-a", status: "compensated" })).resolves.toEqual([compensated]);
    } finally {
      while (opened.length > 0) {
        try {
          opened.pop()?.close();
        } catch {
          // already closed by the test
        }
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
});
