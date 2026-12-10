/** The chunking lane over a real in-memory store: format-aware chunking must beat the prose baseline on structure, never leak a tenant. */
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { chunkingCategories, chunkingIsolationRate, chunkingRecallRate, chunkingRepresentableRate, chunkingRecordFormat, runChunkingLane } from "./chunking-lane.js";

const opts = { cutoffs: [1, 5], retrievalMode: "keyword" as const };
// The corpus's synthetic actor e-mail addresses are labelled answers, so the store keeps content as written.
const fresh = () => new InMemoryMemoryStore({ lexical: true, writeGate: false });

describe("chunking lane", () => {
  it("format-aware makes more questions representable than prose-only, and neither arm leaks the foreign tenant", async () => {
    const aware = await runChunkingLane(fresh(), { ...opts, formatAware: true });
    const prose = await runChunkingLane(fresh(), { ...opts, formatAware: false });
    expect(aware.arm).toBe("format-aware");
    expect(prose.arm).toBe("prose-only (baseline)");
    expect(aware.leaks).toEqual([]);
    expect(prose.leaks).toEqual([]);
    expect(chunkingIsolationRate(aware.results).value).toBe(1);
    expect(chunkingRepresentableRate(aware.results).n).toBe(chunkingRepresentableRate(prose.results).n);
    // the format-aware arm finds the labelled span FIRST more often than the prose baseline
    expect(chunkingRecallRate(aware.results, 1).value).toBeGreaterThan(chunkingRecallRate(prose.results, 1).value);
    // retrievable at k can never exceed representable
    expect(chunkingRecallRate(aware.results, 5).value).toBeLessThanOrEqual(chunkingRepresentableRate(aware.results).value);
    // the arms really chunked differently
    expect(aware.chunkCount).not.toBe(prose.chunkCount);
    expect(aware.documentChunkCounts.size).toBeGreaterThan(3);
  });
  it("every category in the question set is reported, and recall beats a seeded shuffle of the same corpus", async () => {
    const aware = await runChunkingLane(fresh(), { ...opts, formatAware: true });
    expect(chunkingCategories(aware.results).length).toBeGreaterThanOrEqual(3);
    const real = chunkingRecallRate(aware.results, 5, "recallAt").value;
    const chance = chunkingRecallRate(aware.results, 5, "shuffleAt").value;
    expect(real).toBeGreaterThan(chance);
  });
  it("record format is read back from the chunk metadata", async () => {
    const store = fresh();
    await runChunkingLane(store, { ...opts, formatAware: true });
    const formats = new Set((await store.list("workspace")).map(chunkingRecordFormat));
    expect(formats.size).toBeGreaterThan(2);
    expect(formats).toContain("code");
  });
});
