import { describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";

describe("tombstoneRetentionMs is validated at construction", () => {
  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, "7"] as unknown[])("rejects %s before any record is parked", (value) => {
    expect(() => new InMemoryMemoryStore({ tombstoneRetentionMs: value as number })).toThrow(TypeError);
    expect(() => new FileMemoryStore("/tmp/omega-never-written.json", { tombstoneRetentionMs: value as number })).toThrow(TypeError);
  });
  it("accepts 0 and a day", () => {
    expect(() => new InMemoryMemoryStore({ tombstoneRetentionMs: 0 })).not.toThrow();
    expect(() => new InMemoryMemoryStore({ tombstoneRetentionMs: 86_400_000 })).not.toThrow();
  });
});
