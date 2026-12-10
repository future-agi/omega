import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import type { MemoryQuery, MemorySearchResult } from "./types.js";
import type { MemorySelectionRequest, MemorySelector } from "./memory-selection.js";

// The optional structural argument also compiles on RED, where stores ignore it.
const search = (store: MemoryStore, query: MemoryQuery, selector?: MemorySelector) =>
  (store.search as (query: MemoryQuery, options?: { selector: MemorySelector }) => Promise<MemorySearchResult[]>)(
    query, selector === undefined ? undefined : { selector }
  );
const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

function scripted(reply: string) {
  return { id: "fixture-selector", select: vi.fn(async (_request: MemorySelectionRequest) => ({ text: reply })) };
}
async function seeded(kind: "memory" | "file", selector?: MemorySelector | null) {
  const options = { embedder: null, lexical: false as const, ...(selector === undefined ? {} : { selector }) };
  let store: MemoryStore;
  if (kind === "memory") store = new InMemoryMemoryStore(options);
  else {
    const directory = await mkdtemp(join(tmpdir(), "selection-per-search-")); directories.push(directory);
    store = new FileMemoryStore(join(directory, "memory.json"), options);
  }
  for (let index = 0; index < 6; index += 1) await store.put({
    scope: "workspace", workspaceId: "w", orgId: "o", content: `orbit ledger note ${index}`,
    tags: [], importance: 0.5
  });
  return store;
}
const query: MemoryQuery = { text: "orbit ledger", scopes: ["workspace"], workspaceId: "w", orgId: "o", limit: 2 };
const enabled = { ...query, retrieval: { answerTimeSelection: true } };

describe.each(["memory", "file"] as const)("per-search selector: %s local store", (kind) => {
  it("declares an own literal-true host capability, also through nested tenant views", async () => {
    const store = await seeded(kind);
    const view = createTenantScopedMemoryStore(store, { workspaceId: "w", orgId: "o" });
    const nested = createTenantScopedMemoryStore(view, { workspaceId: "w", orgId: "o" });
    for (const target of [store, view, nested]) {
      const descriptor = Object.getOwnPropertyDescriptor(target, "perSearchSelector");
      expect(descriptor).toBeDefined(); expect(descriptor).toHaveProperty("value", true);
      expect(descriptor).not.toHaveProperty("get");
    }
    const run = scripted("[m6] [m1]");
    const ranked = await nested.search({ ...query, limit: 6 });
    const selected = await search(nested, enabled, run);
    expect(selected[0]!.record.id).toBe(ranked[5]!.record.id);
    expect(run.select).toHaveBeenCalledTimes(1); run.select.mockClear();
    const installed = await seeded(kind, null);
    expect(Object.getOwnPropertyDescriptor(installed, "perSearchSelector")?.value).toBe(true);
    await search(installed, enabled, run);
    expect(run.select).not.toHaveBeenCalled(); // Capability promises support, never overrides selector:null.
  });

  it("uses the run selector once without changing later direct searches or a constructor selector", async () => {
    const installed = scripted("[m5] [m1]");
    const run = scripted("[m6] [m1]");
    const store = await seeded(kind, installed);
    const baseline = await store.search(query);
    const ranked = await store.search({ ...query, limit: 6 });
    const selected = await search(store, enabled, run);
    expect(run.select).toHaveBeenCalledTimes(1);
    expect(installed.select).not.toHaveBeenCalled();
    expect(selected.map((row) => row.record.id)).toEqual([ranked[5]!.record.id, ranked[0]!.record.id]);
    expect(JSON.stringify(await store.search(query))).toBe(JSON.stringify(baseline));
    expect((await store.search(enabled))[0]!.record.id).toBe(ranked[4]!.record.id);
    expect(installed.select).toHaveBeenCalledTimes(1);
    expect(run.select).toHaveBeenCalledTimes(1);
  });

  it("forwards the host-only argument through a tenant view and admits no foreign candidate", async () => {
    const store = await seeded(kind);
    await store.put({ scope: "workspace", workspaceId: "w", orgId: "other", content: "orbit ledger foreign", tags: [], importance: 1 });
    const view = createTenantScopedMemoryStore(store, { workspaceId: "w", orgId: "o" });
    const run = scripted("[m6] [m1]");
    const ranked = await view.search({ ...query, limit: 6 });
    const selected = await search(view, enabled, run);
    expect(run.select).toHaveBeenCalledTimes(1);
    const candidates = run.select.mock.calls[0]![0].candidates;
    expect(candidates).toHaveLength(6);
    expect(JSON.stringify(candidates)).not.toContain("foreign");
    expect(selected.map((row) => row.record.id)).toEqual([ranked[5]!.record.id, ranked[0]!.record.id]);
  });

  it("honors explicit null, query false, and the short-pool no-call rule", async () => {
    const run = scripted("[m6] [m1]");
    const disabled = await seeded(kind, null);
    const baseline = await disabled.search(query);
    expect(JSON.stringify(await search(disabled, enabled, run))).toBe(JSON.stringify(baseline));
    const store = await seeded(kind);
    const ordinary = await store.search(query);
    expect(JSON.stringify(await search(store, { ...query, retrieval: { answerTimeSelection: false } }, run))).toBe(JSON.stringify(ordinary));
    await search(store, { ...enabled, limit: 100 }, run);
    expect(run.select).not.toHaveBeenCalled();
  });

  it("keeps concurrent selectors local to their own request", async () => {
    const store = await seeded(kind);
    const ranked = await store.search({ ...query, limit: 6 });
    const first = scripted("[m6] [m1]"); const second = scripted("[m5] [m1]");
    const [a, b, direct] = await Promise.all([search(store, enabled, first), search(store, enabled, second), store.search(query)]);
    expect(a[0]!.record.id).toBe(ranked[5]!.record.id);
    expect(b[0]!.record.id).toBe(ranked[4]!.record.id);
    expect(JSON.stringify(direct)).toBe(JSON.stringify(ranked.slice(0, 2)));
    expect(first.select).toHaveBeenCalledTimes(1); expect(second.select).toHaveBeenCalledTimes(1);
  });

  it("still excludes a record deleted during a run selector's reply", async () => {
    const store = await seeded(kind);
    const ranked = await store.search({ ...query, limit: 6 });
    const removed = ranked[5]!.record.id;
    const run: MemorySelector = { async select() { await store.delete(removed); return { text: "[m6] [m1]" }; } };
    const selected = await search(store, enabled, run);
    expect(selected).toHaveLength(2);
    expect(selected.map((row) => row.record.id)).not.toContain(removed);
    expect(selected[0]!.selection?.removed).toBeGreaterThan(0);
  });
});

describe("tenant views propagate host capability, not caller data", () => {
  it.each(["absent", "inherited", "accessor", "truthy", "throwing-descriptor"] as const)("does not advertise or forward selectors for a %s capability", async (shape) => {
    const installed = scripted("[m5] [m1]"); const run = scripted("[m6] [m1]");
    const backing = await seeded("memory", installed);
    const innerSearch = vi.fn((given: MemoryQuery) => backing.search(given));
    const inner: MemoryStore = { put: backing.put.bind(backing), search: innerSearch,
      list: backing.list.bind(backing), delete: backing.delete.bind(backing) };
    const getter = vi.fn(() => true);
    if (shape === "inherited") Object.setPrototypeOf(inner, { perSearchSelector: true });
    if (shape === "accessor") Object.defineProperty(inner, "perSearchSelector", { get: getter });
    if (shape === "truthy") Object.defineProperty(inner, "perSearchSelector", { value: "true" });
    const identity = { workspaceId: "w", orgId: "o", perSearchSelector: true };
    const options = { tenancy: "single-org" as const, perSearchSelector: true };
    const target = shape === "throwing-descriptor" ? new Proxy(inner, { getOwnPropertyDescriptor(object, key) {
      if (key === "perSearchSelector") throw new Error("synthetic capability probe failure");
      return Reflect.getOwnPropertyDescriptor(object, key);
    } }) : inner;
    const view = createTenantScopedMemoryStore(target, identity, options);
    const nested = createTenantScopedMemoryStore(view, identity, options);
    const forgedQuery = { ...query, perSearchSelector: true };
    const baseline = await nested.search(forgedQuery);
    const original = innerSearch.mock.calls[0]!;
    innerSearch.mockClear();
    expect(Object.getOwnPropertyDescriptor(view, "perSearchSelector")).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(nested, "perSearchSelector")).toBeUndefined();
    expect(JSON.stringify(await search(nested, forgedQuery, run))).toBe(JSON.stringify(baseline));
    expect(innerSearch.mock.calls).toEqual([original]);
    expect(innerSearch.mock.calls[0]).toHaveLength(1);
    expect(getter).not.toHaveBeenCalled();
    expect(run.select).not.toHaveBeenCalled(); expect(installed.select).not.toHaveBeenCalled();
    const failure = new Error("synthetic ordinary search failure");
    innerSearch.mockRejectedValueOnce(failure);
    await expect(search(nested, forgedQuery, run)).rejects.toBe(failure);
    expect(innerSearch.mock.calls.at(-1)).toHaveLength(1);
  });
});
