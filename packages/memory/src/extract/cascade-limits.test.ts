import { describe, expect, it } from "vitest";
import { extractMemoryCascade } from "./cascade.js";
import type { CandidatePass } from "./passes.js";

const TEXT = "The steering board approved the Vega Cluster migration and the Pricing Model rollout.";
const candidates = (propose: CandidatePass["propose"]): CandidatePass => ({ id: "test-model", propose });

describe("extraction cascade at its limits", () => {
  it("refuses a non-string input with a typed error, and an empty text yields an empty result", async () => {
    await expect(extractMemoryCascade(42 as never)).rejects.toMatchObject({ code: "MEMEXT_INVALID_INPUT" });
    const empty = await extractMemoryCascade("");
    expect(empty.entities).toEqual([]);
    expect(empty.relations).toEqual([]);
  });

  it("maxEntities caps the surface stage", async () => {
    const text = Array.from({ length: 40 }, (_, i) => `Project Zorblax${i}`).join(", ");
    const capped = await extractMemoryCascade(text, { maxEntities: 5 });
    expect(capped.entities.length).toBeLessThanOrEqual(5);
    expect((await extractMemoryCascade(text)).entities.length).toBeGreaterThan(5);
  });

  it("a model proposing names that are not in the text, or object-prototype names, adds nothing and is counted", async () => {
    const result = await extractMemoryCascade(TEXT, {
      passes: { candidates: candidates(async () => [{ name: "Phantom Corp" }, { name: "__proto__" }, { name: "constructor" }, { name: "toString" }] as never) }
    });
    for (const e of result.entities) expect(TEXT.toLowerCase()).toContain(e.name.toLowerCase());
    expect(result.stats.modelRejectedUngrounded).toBeGreaterThanOrEqual(4);
    expect(result.stats.modelAcceptedEntities).toBe(0);
    expect(Object.keys(result.entities)).not.toContain("__proto__");
  });

  it("proposals of the wrong shape (null, numbers, missing name) are dropped without throwing", async () => {
    const result = await extractMemoryCascade(TEXT, { passes: { candidates: candidates(async () => [null, 7, {}, { name: 5 }, { name: "" }] as never) } });
    expect(result.stats.modelAcceptedEntities).toBe(0);
  });

  it("the deterministic result is identical with a pass that returns garbage", async () => {
    const plain = await extractMemoryCascade(TEXT);
    const garbled = await extractMemoryCascade(TEXT, { passes: { candidates: candidates(async () => "not an array" as never) } });
    expect(JSON.stringify({ ...garbled, stats: { ...garbled.stats, passFallbacks: 0 } })).toContain(plain.entities[0]!.name);
    expect(garbled.entities.map((e) => e.name)).toEqual(plain.entities.map((e) => e.name));
    expect(garbled.stats.passFallbacks).toEqual(["candidates"]);
  });

  it("a pass that never answers is abandoned at passTimeoutMs and the run degrades to the deterministic result", async () => {
    const plain = await extractMemoryCascade(TEXT);
    const started = Date.now();
    const result = await extractMemoryCascade(TEXT, { passTimeoutMs: 50, passes: { candidates: candidates(() => new Promise(() => undefined)) } });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.entities.map((e) => e.name)).toEqual(plain.entities.map((e) => e.name));
    expect(result.stats.passFallbacks).toEqual(["candidates"]);
  });

  it("an aborted signal stops the extraction with MEMEXT_ABORTED, before and during a pass", async () => {
    const before = new AbortController();
    before.abort();
    await expect(extractMemoryCascade(TEXT, { signal: before.signal })).rejects.toMatchObject({ code: "MEMEXT_ABORTED" });
    const during = new AbortController();
    const pending = extractMemoryCascade(TEXT, { signal: during.signal, passes: { candidates: candidates(() => new Promise(() => undefined)) } });
    setTimeout(() => during.abort(), 20);
    await expect(pending).rejects.toMatchObject({ code: "MEMEXT_ABORTED" });
  });

  it("rejects a non-positive passTimeoutMs", async () => {
    await expect(extractMemoryCascade(TEXT, { passTimeoutMs: 0 })).rejects.toMatchObject({ code: "MEMEXT_INVALID_INPUT" });
    await expect(extractMemoryCascade(TEXT, { passTimeoutMs: Number.NaN })).rejects.toMatchObject({ code: "MEMEXT_INVALID_INPUT" });
  });

  it("is deterministic over repeated runs (property loop over varied texts)", async () => {
    for (let i = 0; i < 25; i += 1) {
      const text = `Team ${i} owns Service Alpha${i % 4} and the Billing Gateway ${i % 3}. Contact ops${i}@example.com.`;
      const a = await extractMemoryCascade(text);
      const b = await extractMemoryCascade(text);
      expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    }
  });
});
