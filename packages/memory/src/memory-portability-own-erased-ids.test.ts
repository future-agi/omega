import { describe, expect, it } from "vitest";
import { exportPortableMemoryBundle, exportPortableMemoryBundleFromStore, verifyPortableMemoryBundle } from "./memory-portability.js";
import { InMemoryMemoryStore } from "./stores/memory.js";

// Erased-list review r2 (ii): the export reads its erasedIds option as the caller's own field. A prototype that carries one (a polluted
// Object.prototype) does not put ids on the erased list a bundle seals, and a bundle does not list ids the caller never named.

async function withPollutedErasedIds<T>(run: () => Promise<T>): Promise<T> {
  Object.defineProperty(Object.prototype, "erasedIds", { value: ["mem-planted"], configurable: true, writable: true, enumerable: false });
  try {
    return await run();
  } finally {
    delete (Object.prototype as { erasedIds?: unknown }).erasedIds;
  }
}

describe("a portable export reads erasedIds as an own option (erased-list r2, ii)", () => {
  it("exportPortableMemoryBundle seals no id that only a polluted Object.prototype names", async () => {
    const bundle = await withPollutedErasedIds(async () => exportPortableMemoryBundle([], { exporterId: "own-erased-ids" }));
    expect(Object.hasOwn(bundle, "erasedIds")).toBe(false);
    expect(verifyPortableMemoryBundle(JSON.parse(JSON.stringify(bundle))).ok).toBe(true);
  });

  it("exportPortableMemoryBundleFromStore seals no id that only a polluted Object.prototype names", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "Bo keeps a plain note", tags: [], importance: 0.5 });
    const bundle = await withPollutedErasedIds(() => exportPortableMemoryBundleFromStore(store, { exporterId: "own-erased-ids" }));
    expect(Object.hasOwn(bundle, "erasedIds")).toBe(false);
  });

  it("an own erasedIds option is still sealed into the bundle", async () => {
    const bundle = exportPortableMemoryBundle([], { exporterId: "own-erased-ids", erasedIds: ["mem-gone"] });
    expect(bundle.erasedIds).toEqual(["mem-gone"]);
  });
});
