import { describe, expect, it, vi } from "vitest";

import * as memory from "../index.js";
import { InMemoryMemoryStore, type MemoryStore } from "../stores/memory.js";
import type { Mem0Filters, Mem0Memory } from "./mem0.js";

// Resolve the barrel inside each case so the base fails by name, not at collection.
function facade(store: MemoryStore = new InMemoryMemoryStore({ embedder: null })) {
  const Constructor = Reflect.get(memory, "Mem0Memory") as typeof Mem0Memory;
  expect(Constructor, "the public Mem0Memory export is required").toBeTypeOf("function");
  return new Constructor(store);
}

const alice = { user_id: "alice" };
const bob = { user_id: "bob" };

describe("Mem0 compatibility facade", () => {
  it("add stores verbatim text with detached metadata and Mem0 result fields", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const metadata = { nested: { source: "manual" } };
    const [saved] = await client.add("I prefer tea", { ...alice, metadata, infer: false });
    expect(saved).toEqual({ id: expect.any(String), memory: "I prefer tea", score: null,
      metadata, created_at: expect.any(String), updated_at: expect.any(String) });
    expect(JSON.parse(JSON.stringify(saved))).toEqual(saved);
    metadata.nested.source = "changed";
    saved!.metadata["nested"] = { source: "also changed" };
    expect((await client.get(saved!.id))?.metadata).toEqual({ nested: { source: "manual" } });
    expect(await store.list()).toMatchObject([{ scope: "user", ownerId: "alice", tags: [], importance: 0.5 }]);
  });

  it("add renders message roles and contents as one transcript without inference", async () => {
    const client = facade();
    const saved = await client.add([{ role: "user", content: "I prefer tea" },
      { role: "assistant", content: "Noted" }], alice);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.memory).toBe("user: I prefer tea\nassistant: Noted");
  });

  it("add maps user agent and run ids to the most specific Omega scope", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    await client.add("user", alice);
    await client.add("agent", { agent_id: "helper" });
    await client.add("run", { run_id: "run-only" });
    await client.add("all", { ...alice, agent_id: "helper", run_id: "run-all" });
    expect(await store.list()).toMatchObject([
      { scope: "user", ownerId: "alice" }, { scope: "agent", agentId: "helper" },
      { scope: "session", sessionId: "run-only" },
      { scope: "session", ownerId: "alice", agentId: "helper", sessionId: "run-all" }
    ]);
    expect((await client.get_all({ agent_id: "helper" })).map((row) => row.memory)).toEqual(["agent"]);
    expect((await client.get_all({ run_id: "run-only" })).map((row) => row.memory)).toEqual(["run"]);
    expect(await client.get_all({ run_id: "run-all" })).toEqual([]);
    expect((await client.get_all({ ...alice, agent_id: "helper", run_id: "run-all" })).map((row) => row.memory)).toEqual(["all"]);
  });

  it("search forwards the limit and returns the native order and scores", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    await client.add("tea with lemon", alice);
    await client.add("tea with milk", alice);
    const search = vi.spyOn(store, "search");
    const results = await client.search("tea", { ...alice, limit: 1 });
    expect(search).toHaveBeenCalledWith({ text: "tea", scopes: ["user"], ownerId: "alice", limit: 1,
      retrieval: expect.objectContaining({ mode: "hybrid", rankFusion: "rrf" }) });
    const native = await search.mock.results[0]!.value;
    expect(results.map((row) => [row.id, row.score])).toEqual(native.map((hit: memory.MemorySearchResult) => [hit.record.id, hit.score]));
    expect(results).toHaveLength(1);
  });

  it("get returns a Mem0 record or null for a missing id", async () => {
    const client = facade();
    const [saved] = await client.add("tea", alice);
    expect(await client.get(saved!.id)).toEqual(saved);
    expect(await client.get("missing")).toBeNull();
  });

  it("get_all lists only exact matching ids in the selected scope", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    await client.add("mine", alice);
    await client.add("unowned agent", { agent_id: "helper" });
    await store.put({ scope: "user", ownerId: "alice", content: "other agent", agentId: "elsewhere", tags: [], importance: 0.5 });
    expect((await client.get_all(alice)).map((row) => row.memory)).toEqual(["mine", "other agent"]);
    // Omega visibility alone admits an owner-less agent row; the explicit user filter must not.
    expect(await client.get_all({ ...alice, agent_id: "helper" })).toEqual([]);
  });

  it("update keeps the id and preserves scope metadata and native record fields", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const original = await store.put({ scope: "user", ownerId: "alice", kind: "preference", content: "tea",
      tags: ["drink"], importance: 0.7, metadata: { source: "manual" } });
    const updated = await client.update(original.id, "coffee");
    expect(updated.id).toBe(original.id);
    expect(updated.memory).toBe("coffee");
    expect(updated.replaced_id).toBeNull();
    expect(await client.get(original.id)).toMatchObject({ id: original.id, memory: "coffee", created_at: updated.created_at });
    expect(await store.list()).toMatchObject([{ id: original.id, scope: "user", ownerId: "alice", kind: "preference",
      content: "coffee", tags: ["drink"], importance: 0.7, metadata: { source: "manual" } }]);
  });

  it("delete removes one id and reports an already missing id as false", async () => {
    const client = facade();
    const [saved] = await client.add("tea", alice);
    expect(await client.delete(saved!.id)).toBe(true);
    expect(await client.get(saved!.id)).toBeNull();
    expect(await client.delete(saved!.id)).toBe(false);
  });

  it("delete_all deletes the full filtered set and reports its count", async () => {
    const client = facade();
    for (let index = 0; index < 10; index += 1) await client.add(`tea ${index}`, alice);
    await client.add("coffee", bob);
    expect(await client.delete_all(alice)).toBe(10);
    expect(await client.get_all(alice)).toEqual([]);
    expect((await client.get_all(bob)).map((row) => row.memory)).toEqual(["coffee"]);
    expect(await client.delete_all(alice)).toBe(0);
  });

  it("scope isolation keeps two users apart even when agent and run ids are reused", async () => {
    const client = facade();
    const first = { ...alice, agent_id: "helper", run_id: "same-run" };
    const second = { ...bob, agent_id: "helper", run_id: "same-run" };
    const [a] = await client.add("tea alice", first);
    const [b] = await client.add("tea bob", second);
    expect((await client.search("tea", first)).map((row) => row.id)).toEqual([a!.id]);
    expect((await client.search("tea", second)).map((row) => row.id)).toEqual([b!.id]);
    expect((await client.get_all(first)).map((row) => row.id)).toEqual([a!.id]);
    expect(await client.delete_all(first)).toBe(1);
    expect((await client.get_all(second)).map((row) => row.id)).toEqual([b!.id]);
  });

  it("history after an update reports ADD then UPDATE on the kept id", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const [saved] = await client.add("tea", alice);
    const updated = await client.update(saved!.id, "coffee");
    const reopened = facade(store);
    const operations = await store.listOperations({ memoryId: saved!.id });
    expect(updated.id).toBe(saved!.id);
    expect(await reopened.history(saved!.id)).toEqual([
      { id: operations[0]!.id, memory_id: saved!.id, event: "ADD", old_memory: null, new_memory: "tea", created_at: operations[0]!.createdAt },
      { id: operations[1]!.id, memory_id: saved!.id, event: "UPDATE", old_memory: "tea", new_memory: "coffee", created_at: operations[1]!.createdAt }
    ]);
    expect(await reopened.history("missing")).toEqual([]);
  });

  it("history refuses a MemoryStore without operation listing rather than inventing history", async () => {
    const inner = new InMemoryMemoryStore({ embedder: null });
    const client = facade({ put: inner.put.bind(inner), list: inner.list.bind(inner),
      search: inner.search.bind(inner), delete: inner.delete.bind(inner) });
    await expect(client.history("missing")).rejects.toThrow(/history requires listOperations/);
  });

  it("empty and invalid scope filters are refused before writes or bulk deletion", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const [saved] = await client.add("tea", alice);
    for (const filters of [{}, { user_id: "" }, { user_id: 7 }, { run_id: null }]) {
      await expect(client.add("invalid", filters as Mem0Filters)).rejects.toThrow();
      await expect(client.search("tea", filters as Mem0Filters)).rejects.toThrow();
      await expect(client.get_all(filters as Mem0Filters)).rejects.toThrow();
      await expect(client.delete_all(filters as Mem0Filters)).rejects.toThrow();
    }
    expect((await store.list()).map((row) => row.id)).toEqual([saved!.id]);
  });

  it("unsupported filters inference and invalid limits fail explicitly", async () => {
    const client = facade();
    await expect(client.add("tea", { ...alice, infer: true } as never)).rejects.toThrow(/inference/);
    await expect(client.delete_all({ ...alice, metadata: { source: "manual" } } as never)).rejects.toThrow(/Unsupported/);
    for (const limit of [0, -1, 1.5, NaN, Infinity]) {
      await expect(client.search("tea", { ...alice, limit })).rejects.toThrow(/limit/);
    }
  });

  it("invalid messages and empty text fail without partial writes", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    for (const input of ["", "  ", [], [{ role: "user", content: "ok" }, { role: "assistant", content: 7 }]]) {
      await expect(client.add(input as never, alice)).rejects.toThrow();
    }
    expect(await store.list()).toEqual([]);
  });

  it("update rejects unknown ids and invalid text without deleting the original", async () => {
    const client = facade();
    const [saved] = await client.add("tea", alice);
    await expect(client.update("missing", "coffee")).rejects.toThrow(/Unknown/);
    await expect(client.update(saved!.id, " ")).rejects.toThrow();
    expect(await client.get(saved!.id)).toEqual(saved);
  });

  // A plain object store has no update, so these keep covering the put-then-delete fallback.
  function plain(store: InMemoryMemoryStore): MemoryStore {
    return { put: (input) => store.put(input), list: (...args) => store.list(...args),
      search: (query) => store.search(query), delete: (id, ...rest) => store.delete(id, ...rest) };
  }

  it("update preserves the old record when the replacement write fails", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(plain(store));
    const [saved] = await client.add("tea", alice);
    vi.spyOn(store, "put").mockRejectedValueOnce(new Error("write refused"));
    await expect(client.update(saved!.id, "coffee")).rejects.toThrow("write refused");
    expect(await client.get(saved!.id)).toEqual(saved);
  });

  it("update reports the replacement id if deleting the old record fails", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(plain(store));
    const [saved] = await client.add("tea", alice);
    vi.spyOn(store, "delete").mockResolvedValueOnce(false);
    await expect(client.update(saved!.id, "coffee")).rejects.toThrow(/replacement mem_/);
    expect((await store.list()).map((row) => row.content)).toEqual(["tea", "coffee"]);
  });

  it("caller options and messages are read through the own-field helper", async () => {
    const client = facade();
    const options = new Proxy(alice, { get: () => "bob" });
    const message = new Proxy({ role: "user", content: "tea" }, { get: () => "forged" });
    const [saved] = await client.add([message], options);
    expect(saved?.memory).toBe("user: tea");
    expect((await client.get_all(alice)).map((row) => row.id)).toEqual([saved!.id]);
    expect(await client.get_all(bob)).toEqual([]);
  });
});
