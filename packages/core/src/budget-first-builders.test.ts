import { describe, expect, it, vi } from "vitest";
import { buildContextPack, createContextPackVersion, renderContextPack } from "@omega/memory/stores";
import type { MemorySearchResult } from "./types.js";

const stamp = "2025-01-02T03:04:05.000Z";
function hit(id: string, content: string): MemorySearchResult {
  return { record: { id, scope: "global", content, importance: 1, tags: [], createdAt: stamp, updatedAt: stamp }, score: 1 };
}

for (const answerFromRecalledEvidence of [false, true]) {
  describe(answerFromRecalledEvidence ? "direct evidence builder" : "direct legacy builder", () => {
    it("ONLY_AN_OWN_DATA_BUDGET_ACTIVATES_PACKING", () => {
      const rows = [hit("first", "x".repeat(1024))];
      const flags = { answerFromRecalledEvidence, budgetFirstRecall: true };
      const getBudget = vi.fn(() => 1);
      const inherited = Object.assign(Object.create({ tokenBudget: 1 }), flags);
      const accessor = Object.defineProperty({ ...flags }, "tokenBudget", { get: getBudget });
      for (const options of [inherited, accessor]) {
        const pack = buildContextPack(rows, options);
        expect(pack.entries.map(e => e.citation)).toEqual(["mem:first"]); // baseline first-unit overflow
        expect(pack.tokenBudget).toBe(1);
      }
      // Inactive paths keep the exact baseline reads; activation itself may not call the getter.
      expect(getBudget).toHaveBeenCalledTimes(answerFromRecalledEvidence ? 3 : 1);
    });

    it("ACTIVE_PACK_ENFORCES_THE_CAPTURED_FINITE_BUDGET", () => {
      const rows = [hit("fits", "Small fact"), hit("oversized", "z".repeat(2048)), hit("tail", "Small tail")];
      const budget = 200;
      const options = { answerFromRecalledEvidence, budgetFirstRecall: true, tokenBudget: budget };
      const readBudget = vi.fn(() => Infinity);
      // A get trap disagrees with the own data declaration. No later ordinary property
      // read may swap in its value for admission, the pack receipt or the version.
      const pack = buildContextPack(rows, new Proxy(options, { get(target, key, receiver) {
        return key === "tokenBudget" ? readBudget() : Reflect.get(target, key, receiver);
      } }));
      expect(pack.entries.map(e => e.citation)).toEqual(["mem:fits"]);
      expect(pack.omitted).toBe(2);
      expect(pack.tokenBudget).toBe(budget);
      expect(pack.version.tokenBudget).toBe(budget);
      expect(Math.ceil(renderContextPack(pack).length / 4)).toBeLessThanOrEqual(budget);
      expect(readBudget).not.toHaveBeenCalled();
    });
  });
}

it("ACTIVE_LEGACY_NEVER_ADMITS_ACCESSOR_BACKED_RECORDS", () => {
  const getter = vi.fn(() => { throw new Error("record data getter invoked"); });
  for (const row of [hit("content", "unused"), hit("metadata", "unused")]) {
    if (row.record.id === "content") Object.defineProperty(row.record, "content", { get: getter });
    else Object.defineProperty(row.record, "metadata", { value: { nested: Object.defineProperty({}, "detail", { get: getter, enumerable: true }) } });
    const pack = buildContextPack([hit("valid", "Small fact"), row, hit("tail", "Small tail")], { budgetFirstRecall: true, tokenBudget: 200 });
    expect(pack.entries.map(e => e.citation)).toEqual(["mem:valid"]);
    expect(pack.omitted).toBe(2);
    expect(Math.ceil(renderContextPack(pack).length / 4)).toBe(pack.totalEstimatedTokens);
    expect(getter).not.toHaveBeenCalled();
  }
  // Gating must not change a compatibility caller's live content reads.
  const ordinary = hit("live", "unused");
  const live = vi.fn(() => "live content");
  Object.defineProperty(ordinary.record, "content", { get: live });
  expect(renderContextPack(buildContextPack([ordinary], { budgetFirstRecall: false, tokenBudget: 1 }))).toContain("live content");
  expect(live).toHaveBeenCalledTimes(3); // admission, fingerprint, final render
});

it("ACTIVE_EVIDENCE_REJECTS_LIVE_INPUT_BEFORE_MEASURING_ANSWER_POLICY", () => {
  const row = hit("live", "original");
  const read = vi.fn(() => "a changing answer");
  Object.defineProperty(row.record, "content", { get: read });
  expect(() => buildContextPack([row], { answerFromRecalledEvidence: true, budgetFirstRecall: true, tokenBudget: 200 }))
    .toThrow(/requires evidence results supplied as plain data/);
  expect(read).not.toHaveBeenCalled();
});

it("ACTIVE_LEGACY_RENDERS_AND_FINGERPRINTS_THE_ADMITTED_SNAPSHOT", () => {
  const row = hit("snap", "original fact");
  const pack = buildContextPack([row], { budgetFirstRecall: true, tokenBudget: 200 });
  expect(pack.entries).toHaveLength(1);
  const prompt = renderContextPack(pack);
  expect(prompt).toContain("original fact");
  Object.defineProperty(row.record, "content", { value: "x".repeat(4096) });
  row.record.tags.push("changed");
  expect(renderContextPack(pack)).toBe(prompt);
  expect(createContextPackVersion(pack)).toEqual(pack.version);
  expect(pack.totalEstimatedTokens).toBe(Math.ceil(prompt.length / 4));
});
