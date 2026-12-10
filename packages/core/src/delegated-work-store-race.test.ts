import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FileOmegaDelegatedWorkArtifactStore,
  createAgentEndpoint,
  createOmegaWorktreeLease
} from "./index.js";

const io = vi.hoisted(() => ({
  afterMkdir: undefined as ((directory: string) => Promise<void>) | undefined
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    mkdir: async (...args: Parameters<typeof fs.mkdir>) => {
      const result = await fs.mkdir(...args);
      await io.afterMkdir?.(String(args[0]));
      return result;
    }
  };
});

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function pauseNextFlush(directory: string) {
  const reached = signal();
  const released = signal();
  let parentMkdirs = 0;
  io.afterMkdir = async (candidate) => {
    if (candidate !== directory) return;
    parentMkdirs += 1;
    // The lock creates the parent first; flush creates it again after inserting the record.
    // Pause that real filesystem await, before the writer captures its JSON payload.
    if (parentMkdirs === 2) {
      reached.resolve();
      await released.promise;
    }
  };
  return { reached: reached.promise, release: released.resolve };
}

async function waitForPause(pause: ReturnType<typeof pauseNextFlush>, saving: Promise<unknown>) {
  await Promise.race([
    pause.reached,
    saving.then(() => { throw new Error("Save completed without reaching the flush pause."); })
  ]);
}

function recordInput(id: string) {
  return {
    id,
    createdAt: "2026-10-31T10:00:00.000Z",
    artifact: createOmegaWorktreeLease({
      leaseId: `lease-${id}`,
      createdAt: "2026-10-31T10:00:00.000Z",
      owner: createAgentEndpoint({ id: "agent:artifact-writer", kind: "agent", agentId: "artifact-writer" }),
      paths: [`src/${id}.ts`],
      conflictPolicy: "block"
    })
  };
}

const directories: string[] = [];
afterEach(async () => {
  io.afterMkdir = undefined;
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("file delegated-work artifact store read/write isolation", () => {
  it.each(["get", "list"] as const)("preserves both instances' acknowledged saves when %s overlaps each flush", async (method) => {
    const directory = await mkdtemp(path.join(tmpdir(), "omega-artifact-store-race-"));
    directories.push(directory);
    const filePath = path.join(directory, "artifacts.json");
    const first = new FileOmegaDelegatedWorkArtifactStore(filePath);
    const second = new FileOmegaDelegatedWorkArtifactStore(filePath);
    const seed = await first.save(recordInput("seed"));
    const readBoth = async () => {
      await Promise.all([first, second].map(async (store) => {
        if (method === "get") {
          expect(await store.get(seed.id)).toMatchObject({ id: seed.id });
        } else {
          expect(await store.list()).toContainEqual(expect.objectContaining({ id: seed.id }));
        }
      }));
    };

    const firstPause = pauseNextFlush(directory);
    let secondPause: ReturnType<typeof pauseNextFlush> | undefined;
    // Both saves are outstanding; the second must reload after the first publishes.
    const firstSave = first.save(recordInput("first"));
    const secondSave = second.save(recordInput("second"));
    try {
      await waitForPause(firstPause, firstSave);
      // Both readers see the pre-save file while the first writer has inserted its record.
      await readBoth();
      secondPause = pauseNextFlush(directory);
      firstPause.release();
      await firstSave;
      await waitForPause(secondPause, secondSave);
      // Interleave again on the other instance, after the first save has reported success.
      await readBoth();
    } finally {
      io.afterMkdir = undefined;
      firstPause.release();
      secondPause?.release();
      await Promise.allSettled([firstSave, secondSave]);
    }

    const acknowledged = [seed, ...await Promise.all([firstSave, secondSave])];
    const reopened = new FileOmegaDelegatedWorkArtifactStore(filePath);
    for (const store of [first, second, reopened]) {
      for (const record of acknowledged) {
        expect(await store.get(record.id)).toEqual(record);
      }
      expect((await store.list()).map((record) => record.id).sort())
        .toEqual(acknowledged.map((record) => record.id).sort());
    }
  });
});
