import { describe, expect, it, vi } from "vitest";

import * as memory from "../index.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import type { Mem0Memory } from "./mem0.js";

function facade(store: InMemoryMemoryStore) {
  const Constructor = Reflect.get(memory, "Mem0Memory") as typeof Mem0Memory;
  expect(Constructor, "the public Mem0Memory export is required").toBeTypeOf("function");
  return new Constructor(store);
}

describe("Mem0Memory.search retrieval: undefined", () => {
  it("RED4 an own retrieval: undefined is absent and sends the default recall profile", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const search = vi.spyOn(store, "search");
    const cfg: { retrieval?: Record<string, unknown> } = {};
    await expect(client.search("tea", { user_id: "alice", retrieval: cfg.retrieval } as never)).resolves.toEqual([]);
    await client.search("tea", { user_id: "alice" });
    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls[0]![0].retrieval).toEqual(search.mock.calls[1]![0].retrieval);
    expect(search.mock.calls[0]![0].retrieval).toMatchObject({ mode: "hybrid", factSourceFusion: true });
  });

  it("RED4 an own retrieval: undefined sends a fresh copy of the default, like an absent one", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const search = vi.spyOn(store, "search");
    await client.search("tea", { user_id: "alice", retrieval: undefined } as never);
    await client.search("tea", { user_id: "alice", retrieval: undefined } as never);
    expect(search.mock.calls[0]![0].retrieval).not.toBe(search.mock.calls[1]![0].retrieval);
  });

  it("RED4 null, an array and other non-objects still throw", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const client = facade(store);
    const search = vi.spyOn(store, "search");
    for (const retrieval of [null, ["hybrid"], "hybrid", 7, false]) {
      await expect(client.search("tea", { user_id: "alice", retrieval } as never)).rejects.toThrow(/retrieval must be/);
    }
    expect(search).not.toHaveBeenCalled();
  });
});
