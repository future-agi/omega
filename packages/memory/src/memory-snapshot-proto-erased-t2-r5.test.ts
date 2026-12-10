import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exportPortableMemoryBundle, verifyPortableMemoryBundle } from "./memory-portability.js";
import { importPortableMemoryBundle } from "./memory-portability-transfer.js";
import { createMemorySnapshotBundle, FileMemoryStore, InMemoryMemoryStore, memorySnapshotBundleFingerprint, memorySnapshotBundleToJson } from "./stores/memory.js";

// r5 T-2 (fi-security condition (1), own keys only): createMemorySnapshotBundle, the bundle fingerprint and JSON form, the file store's
// export, and the portable verify/import path read erasedIds as an own field. A polluted Object.prototype.erasedIds seals nothing and lists
// nothing. The ids are synthetic.

const VICTIM = "victim";

async function withPollutedErasedIds<T>(run: () => Promise<T>): Promise<T> {
  Object.defineProperty(Object.prototype, "erasedIds", { value: [VICTIM], configurable: true, writable: true, enumerable: false });
  try {
    return await run();
  } finally {
    delete (Object.prototype as { erasedIds?: unknown }).erasedIds;
  }
}
const ownErased = (bundle: object): unknown => (Object.hasOwn(bundle, "erasedIds") ? (bundle as { erasedIds?: unknown }).erasedIds : undefined);

describe("the snapshot bundle reads erasedIds as an own field (r5 T-2)", () => {
  it("createMemorySnapshotBundle seals no id that only a polluted Object.prototype names, and the bundle verifies", async () => {
    const source = new InMemoryMemoryStore();
    await source.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "Bo keeps a plain note", tags: [], importance: 0.5 });
    const snapshot = await source.snapshot();
    const records = await source.list();
    const { bundle, json, fingerprintWhilePolluted } = await withPollutedErasedIds(async () => {
      const made = createMemorySnapshotBundle({ snapshot, records, blocks: [] });
      return { bundle: made, json: JSON.stringify(memorySnapshotBundleToJson(made)), fingerprintWhilePolluted: memorySnapshotBundleFingerprint(made) };
    });
    expect(ownErased(bundle) ?? []).not.toContain(VICTIM);
    expect(json).not.toContain(VICTIM);
    expect(memorySnapshotBundleFingerprint(bundle)).toBe(bundle.fingerprint);
    expect(fingerprintWhilePolluted).toBe(bundle.fingerprint);
  });

  it("an own erasedIds input is still sealed", async () => {
    const source = new InMemoryMemoryStore();
    const bundle = createMemorySnapshotBundle({ snapshot: await source.snapshot(), records: [], blocks: [], erasedIds: ["mem-gone"] });
    expect(ownErased(bundle)).toEqual(["mem-gone"]);
    expect(memorySnapshotBundleFingerprint(bundle)).toBe(bundle.fingerprint);
  });

  it("FileMemoryStore.exportSnapshot with nothing erased carries no 'victim', and restores while polluted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-file-export-proto-t2-"));
    try {
      const a = new FileMemoryStore(join(dir, "a.json"));
      const b = new FileMemoryStore(join(dir, "b.json"));
      await a.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "Bo keeps a plain note", tags: [], importance: 0.5 });
      const bundle = await withPollutedErasedIds(() => a.exportSnapshot());
      expect(ownErased(bundle) ?? []).not.toContain(VICTIM);
      expect(memorySnapshotBundleFingerprint(bundle)).toBe(bundle.fingerprint);
      await withPollutedErasedIds(() => b.restoreSnapshot(JSON.parse(JSON.stringify(bundle))));
      expect(await b.erasedIds()).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a portable bundle with no erased ids verifies and imports while polluted, listing no 'victim'", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-portable-proto-t2-"));
    try {
      const store = new FileMemoryStore(join(dir, "b.json"));
      const outcome = await withPollutedErasedIds(async () => {
        const portable = exportPortableMemoryBundle([], { exporterId: "t2-r5" });
        const verification = verifyPortableMemoryBundle(JSON.parse(JSON.stringify(portable)));
        const imported = await importPortableMemoryBundle(JSON.parse(JSON.stringify(portable)), store);
        return { verification, imported };
      });
      expect(outcome.verification.ok).toBe(true);
      expect(outcome.imported.refused).toBe(false);
      expect(await store.erasedIds()).not.toContain(VICTIM);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
