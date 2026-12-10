import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  FilePersonalAgentProcessStore,
  InMemoryPersonalAgentProcessStore,
  PersonalAgentProcessController,
  type PersonalAgentProcessRecord,
  type PersonalAgentProcessStore
} from "./personal-process.js";
import type { AgentSpec } from "./types.js";

const io = vi.hoisted(() => ({
  read: undefined as ((file: unknown) => Promise<void>) | undefined,
  mkdir: undefined as ((directory: unknown) => Promise<void>) | undefined
}));

// Schedule filesystem completion, never reach into a store's private state.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const contents = await actual.readFile(...args);
      await io.read?.(args[0]);
      return contents;
    },
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      await io.mkdir?.(args[0]);
      return actual.mkdir(...args);
    }
  };
});

const agent: AgentSpec = {
  id: "personal_race",
  name: "Personal Race",
  instructions: "Deterministic process-state fixture.",
  model: "fixture",
  sandbox: { mode: "local", root: ".omega/workspaces/personal_race" }
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function withState(run: (file: string, dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-personal-process-race-"));
  try {
    await run(path.join(dir, "processes.json"), dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function persistedIds(file: string) {
  // Surface a corrupt/missing result as an assertion rather than an uncaught I/O error.
  const [result] = await Promise.allSettled([new FilePersonalAgentProcessStore(file).list()]);
  expect(result!.status).toBe("fulfilled");
  return result!.status === "fulfilled" ? result!.value.map((record) => record.id).sort() : [];
}

describe("personal process file-store races", () => {
  it("does not let an earlier reader replace a writer's pending snapshot", async () => {
    await withState(async (file, dir) => {
      const store = new FilePersonalAgentProcessStore(file);
      const seed = await store.create({ agent });
      const readerLoaded = deferred();
      const releaseReader = deferred();
      const writerFlushing = deferred();
      const releaseWriter = deferred();
      let reads = 0;
      let writerLoaded = false;
      let reading: Promise<PersonalAgentProcessRecord[]> | undefined;
      let writing: Promise<PersonalAgentProcessRecord> | undefined;
      io.read = async (target) => {
        if (target !== file) return;
        if (++reads === 1) {
          readerLoaded.resolve();
          await releaseReader.promise;
        } else {
          writerLoaded = true;
        }
      };
      io.mkdir = async (target) => {
        if (target === dir && writerLoaded) {
          writerFlushing.resolve();
          await releaseWriter.promise;
        }
      };
      try {
        reading = store.list();
        await readerLoaded.promise;
        writing = store.create({ agent });
        await writerFlushing.promise;
        releaseReader.resolve();
        await reading;
        releaseWriter.resolve();
        const acknowledged = await writing;
        expect(await persistedIds(file)).toEqual([seed.id, acknowledged.id].sort());
      } finally {
        releaseReader.resolve();
        releaseWriter.resolve();
        await Promise.allSettled([reading, writing]);
        io.read = undefined;
        io.mkdir = undefined;
      }
    });
  }, 30_000);

  it("retains 30 acknowledged writes while four readers poll one instance", async () => {
    await withState(async (file) => {
      const store = new FilePersonalAgentProcessStore(file);
      const acknowledged: string[] = [];
      let done = false;
      const readers = Array.from({ length: 4 }, (_, index) => (async () => {
        while (!done) {
          if (index % 2 === 0) await store.list();
          else await store.get(acknowledged.at(-1) ?? "not-created");
        }
      })());
      try {
        for (let i = 0; i < 30; i += 1) {
          acknowledged.push((await store.create({ agent })).id);
        }
      } finally {
        done = true;
        await Promise.all(readers);
      }
      expect(acknowledged).toHaveLength(30);
      expect(await persistedIds(file)).toEqual(acknowledged.sort());
    });
  }, 30_000);

  it.each([1, 2])("retains concurrent creates from %i instance(s)", async (count) => {
    await withState(async (file) => {
      const stores = Array.from({ length: count }, () => new FilePersonalAgentProcessStore(file));
      const outcomes = await Promise.all(Array.from({ length: 30 }, (_, i) =>
        stores[i % count]!.create({ agent }).then(
          (record) => ({ record, error: undefined }),
          (error: unknown) => ({ record: undefined, error })
        )
      ));
      const acknowledged = outcomes.flatMap(({ record }) => record ? [record.id] : []);
      expect(await persistedIds(file)).toEqual(acknowledged.sort());
      expect(outcomes.filter(({ record }) => !record)).toEqual([]);
      expect(acknowledged).toHaveLength(30);
    });
  }, 30_000);

  it("preserves updates to distinct existing records across two instances", async () => {
    await withState(async (file) => {
      const first = new FilePersonalAgentProcessStore(file);
      const second = new FilePersonalAgentProcessStore(file);
      const records: PersonalAgentProcessRecord[] = [];
      for (let i = 0; i < 30; i += 1) records.push(await first.create({ agent }));
      const outcomes = await Promise.allSettled(records.map((record, index) =>
        (index % 2 === 0 ? first : second).update(record.id, { stopReason: `reason-${index}` })
      ));
      expect(outcomes.map((result) => result.status)).toEqual(Array(30).fill("fulfilled"));
      const fresh = new FilePersonalAgentProcessStore(file);
      for (const [index, record] of records.entries()) {
        expect((await fresh.get(record.id))?.stopReason).toBe(`reason-${index}`);
      }
    });
  }, 30_000);

  it.each([1, 2])("retains both concurrent requestStop events with %i store(s)", async (count) => {
    await withState(async (file) => {
      const stores = Array.from({ length: count }, () => new FilePersonalAgentProcessStore(file));
      const seed = await stores[0]!.create({ agent });
      const bothRead = deferred();
      let reads = 0;
      // RC1 reads before updating: force both old snapshots to be observed. The
      // atomic implementation bypasses get, so it does not wait at this barrier.
      const spies = stores.map((store) => {
        const get = store.get.bind(store);
        return vi.spyOn(store, "get").mockImplementation(async (id) => {
          const record = await get(id);
          if (++reads === 2) bothRead.resolve();
          await bothRead.promise;
          return record;
        });
      });
      try {
        const outcomes = await Promise.allSettled(["first stop", "second stop"].map((reason, i) =>
          new PersonalAgentProcessController(stores[i % count]!).requestStop(seed.id, reason)
        ));
        expect(outcomes.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
        const record = await new FilePersonalAgentProcessStore(file).get(seed.id);
        const stops = record!.events.filter((event) => event.kind === "process.stop_requested");
        expect(stops.map((event) => event.message).sort()).toEqual(["first stop", "second stop"]);
        expect(new Set(stops.map((event) => event.id)).size).toBe(2);
        expect(record!.events[0]).toEqual(seed.events[0]);
        expect(record!.status).toBe("stopping");
      } finally {
        bothRead.resolve();
        for (const spy of spies) spy.mockRestore();
      }
    });
  }, 30_000);

  it("keeps terminal stop semantics, replacement patches, and recovery after an error", async () => {
    await withState(async (file) => {
      const store = new FilePersonalAgentProcessStore(file);
      expect(await store.list()).toEqual([]);
      expect(await store.get("missing")).toBeUndefined();
      await expect(store.update("missing", {})).rejects.toThrow("Personal agent process not found: missing");
      const seed = await store.create({ agent, metadata: { retained: true } });
      await store.update(seed.id, { events: [], metadata: { added: true } });
      const controller = new PersonalAgentProcessController(store);
      for (const status of ["stopped", "failed"] as const) {
        await store.update(seed.id, { status, stopReason: "original" });
        const stopped = await controller.requestStop(seed.id, "replacement");
        expect(stopped.status).toBe(status);
        expect(stopped.stopReason).toBe("original");
        expect(stopped.events).toEqual([]);
        expect(stopped.metadata).toEqual({ retained: true, added: true });
      }
      expect((await new FilePersonalAgentProcessStore(file).get(seed.id))?.events).toEqual([]);
    });
  }, 30_000);

  it("still supports custom stores implementing only the original interface", async () => {
    const memory = new InMemoryPersonalAgentProcessStore();
    const legacy: PersonalAgentProcessStore = {
      create: memory.create.bind(memory),
      get: memory.get.bind(memory),
      list: memory.list.bind(memory),
      update: memory.update.bind(memory)
    };
    const controller = new PersonalAgentProcessController(legacy);
    const seed = await controller.start({ agent });
    const stopped = await controller.requestStop(seed.id, "legacy stop");
    expect(stopped.status).toBe("stopping");
    expect(stopped.events.at(-1)?.message).toBe("legacy stop");
  }, 30_000);
});
