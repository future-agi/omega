import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  exportPortableMemoryBundleFromStore,
  importPortableMemoryBundle,
  memorySnapshotBundleFingerprint,
  memorySnapshotBundleToJson,
  verifiablyDeleteMemory,
  verifyPortableMemoryBundle,
  type MemorySnapshotBundle
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// r5 T-2 (fi-security condition (1), own keys only): an administrator's SqliteMemoryStore.exportSnapshot seals only the erased ids the store
// lists. A polluted Object.prototype.erasedIds is not read through the prototype into the bundle, its fingerprint, its JSON form, or a restore
// or import of it. The ids are synthetic.

const VICTIM = "victim";

async function withPollutedErasedIds<T>(run: () => Promise<T>): Promise<T> {
  Object.defineProperty(Object.prototype, "erasedIds", { value: [VICTIM], configurable: true, writable: true, enumerable: false });
  try {
    return await run();
  } finally {
    delete (Object.prototype as { erasedIds?: unknown }).erasedIds;
  }
}
async function scratch<T>(run: (a: string, b: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-export-proto-t2-"));
  try {
    return await run(join(dir, "a.db"), join(dir, "b.db"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const put = (store: SqliteMemoryStore, content: string) => store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags: [], importance: 0.5 });
const ownErased = (bundle: object): unknown => (Object.hasOwn(bundle, "erasedIds") ? (bundle as { erasedIds?: unknown }).erasedIds : undefined);

describe("SqliteMemoryStore.exportSnapshot seals no erased id a polluted prototype names (r5 T-2)", () => {
  it("an administrator export of a store with nothing erased carries no 'victim', and the sealed bundle verifies and restores", { timeout: 60_000 }, async () => {
    await scratch(async (aPath, bPath) => {
      const a = await SqliteMemoryStore.open(aPath);
      const b = await SqliteMemoryStore.open(bPath);
      try {
        await put(a, "Bo keeps a plain note");
        const { bundle, json, fingerprintWhilePolluted } = await withPollutedErasedIds(async () => {
          const exported = await a.exportSnapshot();
          return { bundle: exported, json: JSON.stringify(memorySnapshotBundleToJson(exported)), fingerprintWhilePolluted: memorySnapshotBundleFingerprint(exported) };
        });
        expect(ownErased(bundle) ?? []).not.toContain(VICTIM);
        expect(JSON.stringify(bundle)).not.toContain(VICTIM);
        expect(json).not.toContain(VICTIM);
        expect(memorySnapshotBundleFingerprint(bundle)).toBe(bundle.fingerprint); // the seal covers what the bundle holds as its own
        expect(fingerprintWhilePolluted).toBe(bundle.fingerprint);
        const copy: MemorySnapshotBundle = JSON.parse(JSON.stringify(bundle));
        await withPollutedErasedIds(() => b.restoreSnapshot(copy)); // the fingerprint check reads the bundle's own list
        expect(await b.erasedIds()).toEqual([]);
        expect((await b.list()).map((record) => record.content)).toEqual(["Bo keeps a plain note"]);
      } finally {
        a.close();
        b.close();
      }
    });
  });

  it("an administrator export after an erase carries exactly the store's listed ids", { timeout: 60_000 }, async () => {
    await scratch(async (aPath) => {
      const a = await SqliteMemoryStore.open(aPath);
      try {
        await put(a, "Bo keeps a plain note");
        const ana = await put(a, "Ana keeps a note");
        expect((await verifiablyDeleteMemory(a, ana.id)).verified).toBe(true);
        const bundle = await withPollutedErasedIds(() => a.exportSnapshot());
        expect(ownErased(bundle)).toEqual([ana.id]);
        expect(memorySnapshotBundleFingerprint(bundle)).toBe(bundle.fingerprint);
      } finally {
        a.close();
      }
    });
  });

  it("a portable export of the store verifies and imports without listing 'victim'", { timeout: 60_000 }, async () => {
    await scratch(async (aPath, bPath) => {
      const a = await SqliteMemoryStore.open(aPath);
      const b = await SqliteMemoryStore.open(bPath);
      try {
        await put(a, "Bo keeps a plain note");
        const outcome = await withPollutedErasedIds(async () => {
          const portable = await exportPortableMemoryBundleFromStore(a, { exporterId: "t2-r5" });
          const verification = verifyPortableMemoryBundle(JSON.parse(JSON.stringify(portable)));
          const imported = await importPortableMemoryBundle(JSON.parse(JSON.stringify(portable)), b);
          return { portable, verification, imported };
        });
        expect(ownErased(outcome.portable) ?? []).not.toContain(VICTIM);
        expect(outcome.verification.ok).toBe(true);
        expect(outcome.imported.refused).toBe(false);
        expect(await b.erasedIds()).not.toContain(VICTIM);
      } finally {
        a.close();
        b.close();
      }
    });
  });
});
