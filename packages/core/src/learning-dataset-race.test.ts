import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  FileWeakTaskDatasetStore,
  weakTaskDatasetRowFromLearningExperience,
  type OmegaWeakTaskDatasetRow
} from "./learning-dataset.js";

const fsHook = vi.hoisted(() => ({
  afterMkdir: undefined as ((directory: unknown) => Promise<void>) | undefined
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      const result = await actual.mkdir(...args);
      await fsHook.afterMkdir?.(args[0]);
      return result;
    }
  };
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function row(index: number): OmegaWeakTaskDatasetRow {
  const result = weakTaskDatasetRowFromLearningExperience({
    kind: "evaluation",
    summary: `task ${index}`,
    outcome: "failed",
    correction: `correction ${index}`,
    evidenceRefs: [],
    metadata: {
      suiteId: "poll-race",
      sourceEvalRunId: "poll-race-run",
      caseId: `case-${index}`,
      failedJudges: [{ kind: "correctness", reason: "wrong" }]
    }
  }, { createdAt: "2026-10-31T00:00:00.000Z" });
  if (result === undefined) throw new Error("Expected a valid weak-task row");
  return result;
}

describe("FileWeakTaskDatasetStore read/write isolation", () => {
  it("retains every acknowledged row while four same-instance readers poll", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "omega-weak-task-race-"));
    const filePath = path.join(directory, "dataset.json");
    const store = new FileWeakTaskDatasetStore(filePath);
    const rounds = Array.from({ length: 30 }, () => ({
      started: deferred(),
      finished: deferred(),
      reads: 0
    }));
    const readErrors: unknown[] = [];
    const acknowledged: OmegaWeakTaskDatasetRow[] = [];
    let pollers: Promise<void>[] = [];
    let stopped = false;

    try {
      const seed = await store.save(row(-1));
      const readMethods = [
        () => store.get(seed.fingerprint),
        () => store.get(seed.fingerprint),
        () => store.list({ capability: "poll-race" }),
        () => store.list({ capability: "poll-race" })
      ];
      pollers = readMethods.map(async (read) => {
        for (const round of rounds) {
          await round.started.promise;
          if (stopped) return;
          try {
            await read();
          } catch (error) {
            readErrors.push(error);
          } finally {
            round.reads += 1;
            if (round.reads === readMethods.length) round.finished.resolve();
          }
        }
      });

      for (const [index, round] of rounds.entries()) {
        let parentMkdirs = 0;
        fsHook.afterMkdir = async (target) => {
          if (target !== directory || ++parentMkdirs !== 2) return;
          // The first parent mkdir prepares the real lock; the second is flush,
          // after save has inserted the row and before it snapshots the payload.
          // Do not gate the lock-directory mkdir. All four public readers finish
          // reading the old file before flush is allowed to serialize its rows.
          round.started.resolve();
          await round.finished.promise;
        };
        acknowledged.push(await store.save(row(index)));
        expect(round.reads).toBe(4);
      }
      await Promise.all(pollers);
      fsHook.afterMkdir = undefined;

      expect(readErrors).toEqual([]);
      expect(acknowledged).toHaveLength(30);
      expect(new Set(acknowledged.map((saved) => saved.fingerprint)).size).toBe(30);
      const persisted = await new FileWeakTaskDatasetStore(filePath).list();
      for (const saved of [seed, ...acknowledged]) {
        expect(persisted.find((entry) => entry.fingerprint === saved.fingerprint))
          .toMatchObject({ fingerprint: saved.fingerprint, rowId: saved.rowId });
      }
      expect(persisted).toHaveLength(31);
    } finally {
      stopped = true;
      fsHook.afterMkdir = undefined;
      for (const round of rounds) {
        round.started.resolve();
        round.finished.resolve();
      }
      await Promise.allSettled(pollers);
      vi.doUnmock("node:fs/promises");
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
