import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as yieldToIo } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  FileOmegaDelegatedWorkerAdapterStore,
  type OmegaDelegatedWorkerAdapterRecord
} from "./delegated-worker-adapter-store.js";
import { createOmegaDelegatedWorkerAdapterManifest } from "./delegated-worker-adapters.js";

const manifest = createOmegaDelegatedWorkerAdapterManifest({
  adapterId: "worker-adapter:race",
  createdAt: "2026-06-01T12:05:00.000Z",
  name: "File Store Race Worker",
  command: "agent-cli",
  roles: ["implementer"],
  capabilityRefs: ["code_edit", "shell"]
});

function saveConcurrently(stores: readonly FileOmegaDelegatedWorkerAdapterStore[], ids: readonly string[]) {
  // Settle every writer before assertions or cleanup, including failures at the regression base.
  return Promise.all(ids.map(async (id, index): Promise<PromiseSettledResult<OmegaDelegatedWorkerAdapterRecord>> => {
    try {
      const value = await stores[index % stores.length]!.save({
        id,
        manifest,
        source: "race",
        tags: [id],
        createdAt: "2026-06-01T12:06:00.000Z"
      });
      return { status: "fulfilled", value };
    } catch (reason) {
      return { status: "rejected", reason };
    }
  }));
}

async function expectPersistedIds(storePath: string, ids: readonly string[]) {
  const raw = await readFile(storePath, "utf8");
  expect(() => JSON.parse(raw)).not.toThrow();
  const fresh = new FileOmegaDelegatedWorkerAdapterStore(storePath);
  await expect(fresh.list().then((records) => records.map((record) => record.id).sort()))
    .resolves.toEqual([...ids].sort());
}

describe("delegated worker adapter file store races", () => {
  it("keeps 30 acknowledged saves while four first-load readers poll the same instance", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-worker-adapter-read-race-"));
    let done = false;
    let readers: Promise<void>[] = [];
    const readerErrors: unknown[] = [];
    try {
      const storePath = path.join(dir, "adapters.json");
      await new FileOmegaDelegatedWorkerAdapterStore(storePath).save({ id: "odwa-seed", manifest });
      const store = new FileOmegaDelegatedWorkerAdapterStore(storePath);
      const ids = Array.from({ length: 30 }, (_, index) => `odwa-race-${index}`);
      readers = Array.from({ length: 4 }, (_, index) => (async () => {
        while (!done) {
          if (index < 2) {
            await store.list();
          } else {
            await store.get("odwa-seed");
          }
          await yieldToIo();
        }
      })().catch((error: unknown) => { readerErrors.push(error); }));

      const results = await saveConcurrently([store], ids);
      done = true;
      await Promise.all(readers);
      expect(results.map((result) => result.status)).toEqual(ids.map(() => "fulfilled"));
      expect(readerErrors).toEqual([]);
      const acknowledgedIds = results.flatMap((result) => result.status === "fulfilled" ? [result.value.id] : []);
      expect(acknowledgedIds.sort()).toEqual([...ids].sort());
      await expectPersistedIds(storePath, ["odwa-seed", ...acknowledgedIds]);
      for (const id of acknowledgedIds) {
        await expect(store.get(id)).resolves.toMatchObject({ id });
      }
    } finally {
      done = true;
      await Promise.all(readers);
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("preserves acknowledged writes from two instances with already-loaded empty snapshots", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-worker-adapter-stale-race-"));
    try {
      const storePath = path.join(dir, "adapters.json");
      const a = new FileOmegaDelegatedWorkerAdapterStore(storePath);
      const b = new FileOmegaDelegatedWorkerAdapterStore(storePath);
      await a.list();
      await b.list();
      const first = await a.save({ id: "odwa-a", manifest });
      const second = await b.save({ id: "odwa-b", manifest });

      await expectPersistedIds(storePath, [first.id, second.id]);
      await expect(a.get(second.id)).resolves.toMatchObject({ id: second.id });
      await expect(b.list()).resolves.toEqual(expect.arrayContaining([
        expect.objectContaining({ id: first.id }),
        expect.objectContaining({ id: second.id })
      ]));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it.each([1, 2])("preserves 30 concurrent writes across %i warmed instance(s)", async (instanceCount) => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-worker-adapter-write-race-"));
    try {
      const storePath = path.join(dir, "adapters.json");
      const stores = Array.from({ length: instanceCount }, () => new FileOmegaDelegatedWorkerAdapterStore(storePath));
      await Promise.all(stores.map((store) => store.list()));
      const ids = Array.from({ length: 30 }, (_, index) => `odwa-write-${index}`);
      const results = await saveConcurrently(stores, ids);

      expect(results.map((result) => result.status)).toEqual(ids.map(() => "fulfilled"));
      const acknowledgedIds = results.flatMap((result) => result.status === "fulfilled" ? [result.value.id] : []);
      expect(acknowledgedIds.sort()).toEqual([...ids].sort());
      await expectPersistedIds(storePath, acknowledgedIds);
      for (const store of stores) {
        for (const id of acknowledgedIds) {
          await expect(store.get(id)).resolves.toMatchObject({ id });
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
