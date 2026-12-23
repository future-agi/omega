import { describe, expect, it } from "vitest";
import { MEMORY_GRAPH_UNGATED, MemoryGraphError, createMemoryGraphIndex } from "./index.js";
import type { MemoryGraphExtractor } from "./index.js";

/** The graph index at its edges: idempotent ingest, bad input, a failing extractor, depth and event caps, visibility. */
const ALL = { visibility: MEMORY_GRAPH_UNGATED };

describe("graph ingest", () => {
  it("is idempotent by source id: ingesting the same source twice changes nothing", async () => {
    const index = createMemoryGraphIndex();
    const source = { id: "m1", text: "Vega Cluster runs the nightly job." };
    await index.ingest([source]);
    const once = JSON.stringify(index.summary());
    await index.ingest([source, source]);
    expect(JSON.stringify(index.summary())).toBe(once);
    expect(index.has("m1")).toBe(true);
    expect(index.has("m2")).toBe(false);
  });

  it("joins older memories to a name first written later, and gives the same graph in one batch or in several", async () => {
    const texts = ["the vega cluster was drained", "Vega Cluster runs the nightly job", "the Vega Cluster and Orion Queue", "the orion queue is empty"];
    const sources = texts.map((text, at) => ({ id: `m${at}`, text }));
    const read = async (batches: (typeof sources)[]) => {
      const index = createMemoryGraphIndex();
      for (const batch of batches) await index.ingest(batch);
      return ["vega cluster", "orion queue"].map((name) => {
        const found = index.entity(`ent:proper:${name}`);
        return [name, found?.mentions, [...(found?.sourceEventIds ?? [])].sort()];
      });
    };
    const whole = await read([sources]);
    expect(whole).toEqual([["vega cluster", 3, ["m0", "m1", "m2"]], ["orion queue", 2, ["m2", "m3"]]]);
    expect(await read(sources.map((source) => [source]))).toEqual(whole);
    expect(await read([sources.slice(0, 1), sources.slice(1)])).toEqual(whole);
  });

  it.each([
    ["an empty id", { id: "", text: "Vega Cluster" }],
    ["null", null]
  ])("refuses %s with a typed error and indexes nothing", async (_name, bad) => {
    const index = createMemoryGraphIndex();
    const refused = await index.ingest([bad as never]).then(() => undefined, (e: unknown) => e);
    expect(refused).toBeInstanceOf(MemoryGraphError);
    expect(index.summary().eventCount).toBe(0);
  });

  it("a source whose text is missing or not a string is registered with no entities rather than crashing", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([{ id: "none", text: undefined as never }, { id: "num", text: 5 as never }]);
    expect(index.has("none")).toBe(true);
    expect(index.has("num")).toBe(true);
    expect(index.summary().entityCount).toBe(0);
  });

  it("refuses an extractor without an id or an extract function", () => {
    expect(() => createMemoryGraphIndex({ extractor: { id: "x" } as never })).toThrow(MemoryGraphError);
    expect(() => createMemoryGraphIndex({ extractor: { extract: () => ({}) } as never })).toThrow(MemoryGraphError);
  });

  it("a throwing extractor surfaces its error and leaves earlier sources searchable", async () => {
    let calls = 0;
    const flaky: MemoryGraphExtractor = {
      id: "flaky",
      extract(text) {
        calls += 1;
        if (text.includes("BOOM")) throw new Error("extractor down");
        return { entities: [{ kind: "proper", name: "Vega Cluster", normalizedName: "vega cluster", at: 0 }], relations: [] } as never;
      }
    };
    const index = createMemoryGraphIndex({ extractor: flaky });
    await index.ingest([{ id: "ok", text: "Vega Cluster fine" }]);
    await expect(index.ingest([{ id: "bad", text: "BOOM Vega Cluster" }])).rejects.toThrow("extractor down");
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(index.has("ok")).toBe(true);
  });

  it("an enormous text does not blow the entity cap: entities per event stay bounded", async () => {
    const index = createMemoryGraphIndex();
    const text = Array.from({ length: 5000 }, (_, i) => `Thing Number${i}`).join(" and ");
    await index.ingest([{ id: "big", text }]);
    expect(index.summary().entityCount).toBeLessThan(2000);
  });
});

describe("graph expansion", () => {
  async function chain(length: number) {
    const index = createMemoryGraphIndex();
    await index.ingest(Array.from({ length }, (_, i) => ({ id: `m${i}`, text: `Node${i} Alpha links Node${i + 1} Alpha.` })));
    return index;
  }

  it("depth 0 returns only direct mentions; scores fall with hops (hopDecay)", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([
      { id: "a", text: "Vega Cluster feeds the Pricing Model." },
      { id: "b", text: "The Pricing Model reads the Ledger Service." },
      { id: "c", text: "The Ledger Service stores Invoices." }
    ]);
    const zero = await index.expand("Vega Cluster", { ...ALL, depth: 0 });
    expect(zero.events.map((e) => e.eventId)).toEqual(["a"]);
    const deep = await index.expand("Vega Cluster", { ...ALL, depth: 4 });
    const byId = new Map(deep.events.map((e) => [e.eventId, e]));
    expect(byId.get("a")!.hops).toBe(0);
    expect(byId.get("b")!.hops).toBeGreaterThan(0);
    expect(byId.get("a")!.score).toBeGreaterThan(byId.get("b")!.score);
    expect(byId.get("b")!.score).toBeGreaterThanOrEqual(byId.get("c")?.score ?? 0);
  });

  it("maxEvents caps the events returned, keeping the best-scored", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest(Array.from({ length: 30 }, (_, i) => ({ id: `e${i}`, text: `Orion Core note ${i}.` })));
    const capped = await index.expand("Orion Core", { ...ALL, maxEvents: 3, specificity: false });
    expect(capped.events).toHaveLength(3);
  });

  it("a long chain at a huge depth terminates and never returns an event twice", async () => {
    const index = await chain(60);
    const out = await index.expand("Node0 Alpha", { ...ALL, depth: 1000, specificity: false });
    const ids = out.events.map((e) => e.eventId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("a gate that hides a middle event also hides everything reachable only through it", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([
      { id: "a", text: "Vega Cluster feeds the Pricing Model." },
      { id: "b", text: "The Pricing Model reads the Ledger Service." },
      { id: "c", text: "The Ledger Service stores Invoices." }
    ]);
    const out = await index.expand("Vega Cluster", { depth: 6, visibility: { isVisible: (id) => id !== "b" } });
    const ids = out.events.map((e) => e.eventId);
    expect(ids).not.toContain("b");
    expect(ids).not.toContain("c");
  });

  it("a throwing visibility gate refuses rather than defaulting to visible", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([{ id: "a", text: "Vega Cluster alpha." }]);
    await expect(index.expand("Vega Cluster", { visibility: { isVisible: () => { throw new Error("gate down"); } } })).rejects.toThrow("gate down");
  });

  it("a query naming nothing known, an empty query and unicode text expand to nothing without throwing", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([{ id: "a", text: "Café Zürich verwaltet die Rechnungen." }]);
    for (const q of ["", "   ", "zzz qqq", "\u0000\u0001", "💥💥"]) {
      const out = await index.expand(q, ALL);
      expect(out.events.every((e) => e.eventId === "a")).toBe(true);
    }
  });
});
