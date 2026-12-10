import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  FileLearningArtifactReviewStore,
  FileLearningReleaseChecklistStore,
  FileLearningRunbookStore,
  FileLearningSkillStore,
  type LearningArtifactReviewRecordCreateInput
} from "./learning.js";

// Use real files, locks, validation and atomic renames. Only suspend completed filesystem
// calls to choose the interleaving; no sleeps, private store access or mocked persistence.
const schedule = vi.hoisted(() => ({
  afterRead: undefined as ((file: unknown) => Promise<void>) | undefined,
  afterMkdir: undefined as ((directory: unknown) => Promise<void>) | undefined
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      const contents = await fs.readFile(...args);
      await schedule.afterRead?.(args[0]);
      return contents;
    },
    mkdir: async (...args: Parameters<typeof fs.mkdir>) => {
      const created = await fs.mkdir(...args);
      await schedule.afterMkdir?.(args[0]);
      return created;
    }
  };
});

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { release = resolve; });
  return { reached, release };
}

/** Complete a stale read after the mutation but before flush builds its payload. */
async function overlapStaleRead<T>(
  file: string,
  read: () => Promise<unknown>,
  write: () => Promise<T>
): Promise<T> {
  const captured = barrier();
  const resumeReader = barrier();
  const flushing = barrier();
  const resumeWriter = barrier();
  let reading: Promise<unknown> | undefined;
  let writing: Promise<T> | undefined;
  schedule.afterRead = async (target) => {
    if (target !== file) return;
    schedule.afterRead = undefined;
    captured.release();
    await resumeReader.reached;
  };
  try {
    reading = read();
    await Promise.race([
      captured.reached,
      reading.then(() => { throw new Error("Reader did not reach the controlled readFile pause"); })
    ]);
    let mkdirCalls = 0;
    schedule.afterMkdir = async (target) => {
      if (target !== path.dirname(file)) return;
      // locked() creates the directory first; flush() creates it a second time.
      mkdirCalls += 1;
      if (mkdirCalls !== 2) return;
      schedule.afterMkdir = undefined;
      flushing.release();
      await resumeWriter.reached;
    };
    writing = write();
    await Promise.race([
      flushing.reached,
      writing.then(() => { throw new Error("Writer did not reach the controlled flush pause"); })
    ]);
    resumeReader.release();
    await reading;
    resumeWriter.release();
    return await writing;
  } finally {
    schedule.afterRead = undefined;
    schedule.afterMkdir = undefined;
    resumeReader.release();
    resumeWriter.release();
    await Promise.allSettled([reading, writing]);
  }
}

const reviewInput = (n: number): LearningArtifactReviewRecordCreateInput => ({
  sourceMaterializationId: `materialization-${n}`,
  planId: "plan-race",
  agentId: "agent-race",
  learningItemId: "learning-race",
  itemId: `item-${n}`,
  planItemKind: "skill_candidate",
  artifactKind: "skill_candidate",
  risk: "low",
  gates: [],
  requiredBeforePromotion: false,
  payload: { lesson: n }
});

const common = (n: number) => ({
  sourceReviewId: `review-${n}`,
  agentId: "agent-race",
  learningItemId: "learning-race"
});

type RecordId = { readonly id: string };
interface StoreCase {
  readonly name: string;
  readonly open: (file: string) => {
    readonly save: (n: number) => Promise<RecordId>;
    readonly get: (id: string) => Promise<RecordId | undefined>;
    readonly list: () => Promise<RecordId[]>;
  };
}

const stores: StoreCase[] = [
  {
    name: "review enqueue",
    open: (file) => {
      const store = new FileLearningArtifactReviewStore(file);
      return {
        save: (n) => store.enqueue(reviewInput(n)),
        get: (id) => store.get(id),
        list: () => store.list()
      };
    }
  },
  {
    name: "runbook save",
    open: (file) => {
      const store = new FileLearningRunbookStore(file);
      return {
        save: (n) => store.save({ ...common(n), heading: `Heading ${n}`, body: `Procedure ${n}` }),
        get: (id) => store.get(id),
        list: () => store.list()
      };
    }
  },
  {
    name: "checklist save",
    open: (file) => {
      const store = new FileLearningReleaseChecklistStore(file);
      return {
        save: (n) => store.save({
          ...common(n), gate: `gate-${n}`, prompt: `Check ${n}`, risk: "low", requiredBeforePromotion: true
        }),
        get: (id) => store.get(id),
        list: () => store.list()
      };
    }
  },
  {
    name: "skill save",
    open: (file) => {
      const store = new FileLearningSkillStore(file);
      return {
        save: (n) => store.save({
          ...common(n),
          manifest: { name: `learned-${n}`, version: "1.0.0", description: `Lesson ${n}`, instructions: "Inspect the synthetic fixture." }
        }),
        get: (id) => store.get(id),
        list: () => store.list()
      };
    }
  }
];

describe("W4-A08-1 file-backed learning writes survive concurrent readers", () => {
  describe.each(stores)("$name", ({ open }) => {
    it.each(["get", "list"] as const)("a successful write survives a stale %s on the same instance", async (reader) => {
      const directory = await mkdtemp(path.join(tmpdir(), "learning-read-write-race-"));
      try {
        const file = path.join(directory, "artifacts.json");
        const store = open(file);
        const first = await store.save(1);
        const saved = await overlapStaleRead(
          file,
          () => reader === "get" ? store.get(first.id) : store.list(),
          () => store.save(2)
        );
        expect(saved.id).not.toBe(first.id);
        const restarted = open(file);
        expect(await restarted.get(saved.id)).toEqual(saved);
        expect(await restarted.get(first.id)).toEqual(first);
        expect(await restarted.list()).toHaveLength(2);
        expect(await store.get(saved.id)).toEqual(saved);
        // Distinct source ids add records; retrying the same source remains idempotent.
        expect((await store.save(2)).id).toBe(saved.id);
        expect(await restarted.list()).toHaveLength(2);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  });

  it.each(["get", "list"] as const)("an acknowledged review decision survives a stale %s on the same instance", async (reader) => {
    const directory = await mkdtemp(path.join(tmpdir(), "learning-review-read-race-"));
    try {
      const file = path.join(directory, "reviews.json");
      const store = new FileLearningArtifactReviewStore(file);
      const pending = await store.enqueue(reviewInput(1));
      const reviewed = await overlapStaleRead(
        file,
        () => reader === "get" ? store.get(pending.id) : store.list(),
        () => store.review(pending.id, { status: "approved", reviewerId: "reviewer-race", reviewNotes: "Checked synthetic evidence." })
      );
      expect(reviewed.status).toBe("approved");
      const restarted = new FileLearningArtifactReviewStore(file);
      expect(await restarted.get(pending.id)).toEqual(reviewed);
      expect(await restarted.list({ status: "approved" })).toEqual([reviewed]);
      expect(await restarted.list({ status: "pending" })).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
