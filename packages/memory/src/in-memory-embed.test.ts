import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";

describe("InMemoryMemoryStore eagerEmbed & warmEmbeddings", () => {
  it("invokes embedMany on warmEmbeddings and eagerEmbed put()", async () => {
    const embedMany = vi.fn(async (texts: readonly string[]) => texts.map((_, i) => [1, i + 1]));
    const embed = vi.fn(async () => [1, 0]);

    const store = new InMemoryMemoryStore({
      embedder: { embed, embedMany },
      eagerEmbed: true,
    });

    const rec = await store.put({
      content: "Deployment runbook step one",
      kind: "fact",
      scope: "user",
      ownerId: "u1",
      tags: [],
      importance: 0.5,
    });

    expect(embedMany).toHaveBeenCalledTimes(1);
    expect(embedMany).toHaveBeenCalledWith(["Deployment runbook step one"]);

    // Subsequent warmEmbeddings should be a no-op for already indexed records
    const newlyIndexed = await store.warmEmbeddings([rec.id]);
    expect(newlyIndexed).toBe(0);
    expect(embedMany).toHaveBeenCalledTimes(1);
  });

  it("batches unindexed records via embedMany when warmEmbeddings() is called on lazy store", async () => {
    const embedMany = vi.fn(async (texts: readonly string[]) => texts.map(() => [0.5, 0.5]));
    const embed = vi.fn(async () => [0.5, 0.5]);

    const store = new InMemoryMemoryStore({
      embedder: { embed, embedMany },
    });

    await store.put({ content: "Fact A", kind: "fact", scope: "user", ownerId: "u1", tags: [], importance: 0.5 });
    await store.put({ content: "Fact B", kind: "fact", scope: "user", ownerId: "u1", tags: [], importance: 0.5 });
    expect(embedMany).not.toHaveBeenCalled();

    const count = await store.warmEmbeddings();
    expect(count).toBe(2);
    expect(embedMany).toHaveBeenCalledTimes(1);
    expect(embedMany).toHaveBeenCalledWith(["Fact A", "Fact B"]);
  });
});
