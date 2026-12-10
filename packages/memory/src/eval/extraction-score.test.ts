/** Extraction scorer: precision/recall/F1 by hand on a 2-item gold set, then the real extractors against the shipped gold. */
import { describe, expect, it } from "vitest";
import type { ExtractionGoldItem } from "./extraction-gold.js";
import { EXTRACTION_SYSTEMS, relationKey, renderExtractionReport, scoreExtraction } from "./extraction-score.js";
import type { MemoryGraphExtraction } from "../graph/types.js";

const items: ExtractionGoldItem[] = [
  { id: "i1", text: "t1", entities: ["Alice", "Bob"], relations: [{ subject: "Alice", predicate: "works_at" as never, object: "Bob" }], probes: "p" },
  { id: "i2", text: "t2", entities: ["Carol"], relations: [], probes: "p" }
];
const ent = (name: string) => ({ kind: "capitalized" as never, name, normalizedName: name.toLowerCase(), at: 0 });
const outputs: Record<string, MemoryGraphExtraction> = {
  t1: { entities: [ent("Alice"), ent("Zed")], relations: [{ subject: "alice", predicate: "works_at" as never, object: "bob" }, { subject: "alice", predicate: "co_occurs_with" as never, object: "zed" }] },
  t2: { entities: [ent("Carol"), ent("Dave"), ent("Erin")], relations: [{ subject: "carol", predicate: "knows" as never, object: "dave" }] }
};

describe("scoreExtraction (hand-computed)", () => {
  it("entities: TP 2 (alice, carol), FP 3 (zed, dave, erin), FN 1 (bob) -> P 0.4, R 2/3, F1 0.5", async () => {
    const r = await scoreExtraction((t) => outputs[t]!, { extractorId: "x", items });
    expect(r.entities).toMatchObject({ truePositives: 2, falsePositives: 3, falseNegatives: 1 });
    expect(r.entities.precision).toBeCloseTo(0.4, 12);
    expect(r.entities.recall).toBeCloseTo(2 / 3, 12);
    expect(r.entities.f1).toBeCloseTo(0.5, 12);
  });
  it("relations: co_occurs_with is never counted; (alice,works_at,bob) is TP, (carol,knows,dave) is FP -> P 0.5 R 1 F1 2/3", async () => {
    const r = await scoreExtraction((t) => outputs[t]!, { extractorId: "x", items });
    expect(r.relations).toMatchObject({ truePositives: 1, falsePositives: 1, falseNegatives: 0 });
    expect(r.relations.f1).toBeCloseTo(2 / 3, 12);
    expect(r.perItem[0]).toMatchObject({ entitiesMissed: ["bob"], entitiesSpurious: ["zed"], relationsFound: [relationKey("Alice", "works_at", "Bob")] });
  });
  it("an extractor that finds nothing scores 0 everywhere, not NaN", async () => {
    const r = await scoreExtraction(() => ({ entities: [], relations: [] }), { extractorId: "empty", items });
    expect(r.entities).toMatchObject({ precision: 0, recall: 0, f1: 0, falseNegatives: 3 });
    expect(r.relations).toMatchObject({ precision: 0, recall: 0, f1: 0 });
  });
  it("renders a markdown table with the per-item misses", async () => {
    const md = renderExtractionReport(await scoreExtraction((t) => outputs[t]!, { extractorId: "x", items }));
    expect(md).toContain("| entities | 0.4000 | 0.6667 | 0.5000 | 2 | 3 | 1 |");
    expect(md).toContain("| i1 | bob | zed |");
  });
});

describe("shipped systems against the shipped gold", () => {
  it("surface is deterministic and both systems find real gold entities", async () => {
    const surface = await scoreExtraction(EXTRACTION_SYSTEMS.surface.extract, { extractorId: EXTRACTION_SYSTEMS.surface.id });
    const again = await scoreExtraction(EXTRACTION_SYSTEMS.surface.extract, { extractorId: EXTRACTION_SYSTEMS.surface.id });
    expect(again).toEqual(surface);
    expect(surface.entities.truePositives).toBeGreaterThan(0);
    const cascade = await scoreExtraction(EXTRACTION_SYSTEMS.cascade.extract, { extractorId: EXTRACTION_SYSTEMS.cascade.id });
    expect(cascade.entities.truePositives).toBeGreaterThan(0);
    expect(cascade.items).toBe(surface.items);
  });
});
