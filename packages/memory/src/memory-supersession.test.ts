import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import { MEMORY_SUPERSEDES_METADATA_KEY } from "./memory-supersession.js";

const base = { scope: "user" as const, ownerId: "ada", tags: [], importance: 0.8 };
const query = { text: "which seat do I prefer on flights", scopes: ["user" as const], ownerId: "ada" };

describe("supersession by link", () => {
  it("withholds a replaced record while the record that replaced it is in view", async () => {
    const store = new InMemoryMemoryStore();
    const old = await store.put({ ...base, content: "I prefer aisle seats on flights, seat preference aisle seat flights" });
    await store.put({
      ...base,
      content: "I prefer window seats on flights",
      metadata: { [MEMORY_SUPERSEDES_METADATA_KEY]: [old.id] }
    });
    const hits = await store.search(query);
    expect(hits.map((hit) => hit.record.content)).toEqual(["I prefer window seats on flights"]);
    // The old record is still in the store.
    expect((await store.list("user")).map((record) => record.id)).toContain(old.id);
  });

  it("keeps the replaced record in an as-of replay", async () => {
    const store = new InMemoryMemoryStore();
    const old = await store.put({ ...base, content: "I prefer aisle seats on flights" });
    await store.put({ ...base, content: "I prefer window seats on flights", metadata: { [MEMORY_SUPERSEDES_METADATA_KEY]: old.id } });
    const hits = await store.search({ ...query, asOf: { validTime: new Date().toISOString() } } as never);
    expect(hits).toHaveLength(2);
  });

  it("never lets one owner's record hide another owner's", async () => {
    const store = new InMemoryMemoryStore();
    const ada = await store.put({ ...base, content: "I prefer aisle seats on flights" });
    await store.put({ ...base, ownerId: "bob", content: "I prefer window seats on flights", metadata: { [MEMORY_SUPERSEDES_METADATA_KEY]: [ada.id] } });
    const hits = await store.search(query);
    expect(hits.map((hit) => hit.record.content)).toEqual(["I prefer aisle seats on flights"]);
  });

  it("puts the record written on a later day first when scores are equal, and keeps store order within a day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const store = new InMemoryMemoryStore();
      vi.setSystemTime(new Date("2026-10-01T10:00:00.000Z"));
      await store.put({ ...base, content: "I prefer aisle seats on flights (first)" });
      vi.setSystemTime(new Date("2026-10-05T10:00:00.000Z"));
      await store.put({ ...base, content: "I prefer aisle seats on flights (later)" });
      const hits = await store.search({ ...query, text: "aisle seats flights" });
      expect(hits.map((hit) => hit.record.content.slice(-7))).toEqual(["(later)", "(first)"].map((v) => v.slice(-7)));
    } finally {
      vi.useRealTimers();
    }
  });
});
