import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import * as core from "./index.js";

// Local structural types keep the file collectible at a base that has no durable store.
type Item = { namespace: string[]; key: string; value: core.JsonObject; createdAt: string; updatedAt: string };
interface Store {
  put(namespace: readonly string[], key: string, value: core.JsonObject, options?: { ttlSeconds?: number | null }): Promise<void>;
  get(namespace: readonly string[], key: string): Promise<Item | undefined>;
  delete(namespace: readonly string[], key: string): Promise<void>;
  search(prefix: readonly string[], options?: { filter?: core.JsonObject; limit?: number; offset?: number }): Promise<Item[]>;
  listNamespaces(options?: { prefix?: readonly string[]; suffix?: readonly string[]; maxDepth?: number; limit?: number }): Promise<string[][]>;
  sweep?(): Promise<number>;
  close?(): void;
}
interface Options { path?: string; defaultTtlSeconds?: number; now?: () => number }
const { InMemoryWorkflowStore, SqliteWorkflowStore } = core as unknown as {
  InMemoryWorkflowStore: new (options?: Options) => Store;
  SqliteWorkflowStore: new (options: Options & { path: string }) => Store;
};

const dir = mkdtempSync(join(tmpdir(), "omega-workflow-store-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
const makers: [string, (options?: Options) => Store][] = [
  ["InMemoryWorkflowStore", (options) => new InMemoryWorkflowStore(options)],
  ["SqliteWorkflowStore", (options) => new SqliteWorkflowStore({ path: join(dir, `store-${files++}.db`), ...options })]
];

for (const [name, make] of makers) {
  describe(`${name} conformance`, () => {
    it("puts, gets, upserts and deletes, keeping createdAt on upsert", async () => {
      const store = make();
      await store.put(["a"], "k", { n: 1 });
      const first = await store.get(["a"], "k");
      expect(first).toMatchObject({ namespace: ["a"], key: "k", value: { n: 1 } });
      await store.put(["a"], "k", { n: 2 });
      const second = await store.get(["a"], "k");
      expect(second!.value).toEqual({ n: 2 });
      expect(second!.createdAt).toBe(first!.createdAt);
      await store.delete(["a"], "k");
      expect(await store.get(["a"], "k")).toBeUndefined();
      store.close?.();
    });

    it("searches by prefix and exact filter, newest update first, with paging", async () => {
      const store = make();
      await store.put(["t", "1"], "x", { kind: "a" });
      await store.put(["t", "2"], "y", { kind: "b" });
      await store.put(["t", "2"], "z", { kind: "a" });
      await store.put(["other"], "w", { kind: "a" });
      expect((await store.search(["t"])).map((item) => item.key)).toEqual(["z", "y", "x"]);
      expect((await store.search(["t"], { filter: { kind: "a" } })).map((item) => item.key)).toEqual(["z", "x"]);
      expect((await store.search(["t"], { limit: 1, offset: 1 })).map((item) => item.key)).toEqual(["y"]);
      store.close?.();
    });

    it("lists namespaces lexicographically, with prefix, suffix and depth", async () => {
      const store = make();
      await store.put(["b", "x"], "k", {});
      await store.put(["a", "y"], "k", {});
      await store.put(["a", "x"], "k", {});
      expect(await store.listNamespaces()).toEqual([["a", "x"], ["a", "y"], ["b", "x"]]);
      expect(await store.listNamespaces({ prefix: ["a"] })).toEqual([["a", "x"], ["a", "y"]]);
      expect(await store.listNamespaces({ suffix: ["x"] })).toEqual([["a", "x"], ["b", "x"]]);
      expect(await store.listNamespaces({ maxDepth: 1 })).toEqual([["a"], ["b"]]);
      store.close?.();
    });

    it("returns detached copies and rejects a value that is not a JSON object", async () => {
      const store = make();
      await store.put(["a"], "k", { nested: { n: 1 } });
      const read = await store.get(["a"], "k");
      (read!.value as { nested: { n: number } }).nested.n = 9;
      expect((await store.get(["a"], "k"))!.value).toEqual({ nested: { n: 1 } });
      await expect(store.put(["a"], "k", [] as unknown as core.JsonObject)).rejects.toThrow(TypeError);
      store.close?.();
    });

    it("(control) keeps an item with no ttl however far the clock moves", async () => {
      let now = 1_000_000;
      const store = make({ now: () => now });
      await store.put(["a"], "k", { n: 1 });
      now += 10 * 365 * 24 * 3600 * 1000;
      expect(await store.get(["a"], "k")).toBeDefined();
      expect(await store.sweep?.()).toBe(0);
      expect(await store.search(["a"])).toHaveLength(1);
      store.close?.();
    });

    it("never returns an expired item from get, search or listNamespaces", async () => {
      let now = 1_000_000;
      const store = make({ now: () => now });
      await store.put(["a"], "short", { n: 1 }, { ttlSeconds: 10 });
      await store.put(["b"], "long", { n: 2 }, { ttlSeconds: 100 });
      now += 9_999;
      expect(await store.get(["a"], "short")).toBeDefined();
      now += 1;
      expect(await store.get(["a"], "short")).toBeUndefined();
      expect((await store.search([])).map((item) => item.key)).toEqual(["long"]);
      expect(await store.listNamespaces()).toEqual([["b"]]);
      store.close?.();
    });

    it("uses the store default ttl, lets a put override it, and lets ttlSeconds null mean no expiry", async () => {
      let now = 0;
      const store = make({ now: () => now, defaultTtlSeconds: 5 });
      await store.put(["a"], "default", {});
      await store.put(["a"], "longer", {}, { ttlSeconds: 50 });
      await store.put(["a"], "forever", {}, { ttlSeconds: null });
      now = 6_000;
      expect((await store.search(["a"])).map((item) => item.key).sort()).toEqual(["forever", "longer"]);
      now = 60_000;
      expect((await store.search(["a"])).map((item) => item.key)).toEqual(["forever"]);
      store.close?.();
    });

    it("restarts the ttl when an item is written again", async () => {
      let now = 0;
      const store = make({ now: () => now });
      await store.put(["a"], "k", { n: 1 }, { ttlSeconds: 10 });
      now = 8_000;
      await store.put(["a"], "k", { n: 2 }, { ttlSeconds: 10 });
      now = 15_000;
      expect((await store.get(["a"], "k"))!.value).toEqual({ n: 2 });
      store.close?.();
    });

    it("rejects a ttl that is not a positive finite number of seconds", async () => {
      const store = make();
      for (const ttlSeconds of [0, -1, Number.NaN, Infinity, "5" as unknown as number]) {
        await expect(store.put(["a"], "k", {}, { ttlSeconds })).rejects.toThrow(RangeError);
      }
      store.close?.();
    });

    it("sweep deletes the expired items and reports how many", async () => {
      let now = 0;
      const store = make({ now: () => now });
      await store.put(["a"], "one", {}, { ttlSeconds: 1 });
      await store.put(["a"], "two", {}, { ttlSeconds: 1 });
      await store.put(["a"], "keep", {}, { ttlSeconds: 100 });
      now = 2_000;
      expect(await store.sweep!()).toBe(2);
      expect(await store.sweep!()).toBe(0);
      expect((await store.search(["a"])).map((item) => item.key)).toEqual(["keep"]);
      store.close?.();
    });
  });
}

describe("SqliteWorkflowStore durability", () => {
  it("keeps items, their timestamps and their ttl across a reopen", async () => {
    const path = join(dir, "reopen.db");
    let now = 1_000;
    const first = new SqliteWorkflowStore({ path, now: () => now });
    await first.put(["a", "b"], "k", { n: 1 });
    await first.put(["a"], "short", { n: 2 }, { ttlSeconds: 5 });
    const written = await first.get(["a", "b"], "k");
    first.close!();
    const second = new SqliteWorkflowStore({ path, now: () => now });
    expect(await second.get(["a", "b"], "k")).toEqual(written);
    expect(await second.get(["a"], "short")).toBeDefined();
    now += 5_000;
    expect(await second.get(["a"], "short")).toBeUndefined();
    second.close!();
  });

  it("orders updates made after a reopen after the ones made before it", async () => {
    const path = join(dir, "order.db");
    const first = new SqliteWorkflowStore({ path, now: () => 5_000 });
    await first.put(["a"], "old", {});
    first.close!();
    const second = new SqliteWorkflowStore({ path, now: () => 1_000 });
    await second.put(["a"], "new", {});
    expect((await second.search(["a"])).map((item) => item.key)).toEqual(["new", "old"]);
    second.close!();
  });

  it("really deletes: a deleted or swept item leaves no row and no bytes in the file", async () => {
    const path = join(dir, "erase.db");
    let now = 0;
    const store = new SqliteWorkflowStore({ path, now: () => now });
    await store.put(["a"], "gone", { secret: "erasure-marker-delete" });
    await store.put(["a"], "expired", { secret: "erasure-marker-sweep" }, { ttlSeconds: 1 });
    await store.put(["a"], "kept", { secret: "kept-marker" });
    await store.delete(["a"], "gone");
    now = 2_000;
    await store.sweep();
    store.close!();
    const db = new DatabaseSync(path);
    expect((db.prepare("SELECT COUNT(*) AS n FROM workflow_store_items").get() as { n: number }).n).toBe(1);
    db.close();
    const { readFileSync } = await import("node:fs");
    const bytes = readFileSync(path).toString("latin1");
    expect(bytes).not.toContain("erasure-marker-delete");
    expect(bytes).not.toContain("erasure-marker-sweep");
    expect(bytes).toContain("kept-marker");
  });

  it("passes a ttl through the run-bound view of a store", async () => {
    let now = 0;
    const store = new InMemoryWorkflowStore({ now: () => now });
    const bound = core.bindWorkflowStore(store as unknown as core.WorkflowStore, { orgId: "o", workspaceId: "w" }) as unknown as Store;
    await bound.put(["a"], "k", {}, { ttlSeconds: 1 });
    expect(await bound.get(["a"], "k")).toBeDefined();
    now = 2_000;
    expect(await bound.get(["a"], "k")).toBeUndefined();
  });
});
