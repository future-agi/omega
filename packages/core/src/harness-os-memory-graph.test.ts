import { describe, expect, it } from "vitest";
import {
  MEMORY_GRAPH_UNGATED,
  createMemoryGraphIndex,
  extractMemoryGraph,
  memoryEntityId,
  memoryEventGraphSources,
  normalizeEntityName,
  type MemoryGraphExtractor
} from "./harness-os-memory-graph.js";
import { createMemoryEventLog } from "./harness-os-memory-event-log.js";
import type { MemoryEvent } from "./harness-os-memory-event-log.js";
import { createMemoryScopeRef } from "./harness-os-contracts.js";

const SCOPE = createMemoryScopeRef({ id: "scope:test", scope: "agent" });

function log() {
  let tick = 0;
  return createMemoryEventLog({
    clock: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString()
  });
}

function observe(text: string, tags?: readonly string[]): Parameters<ReturnType<typeof log>["append"]>[0] {
  return {
    kind: "observe",
    scope: SCOPE,
    producer: { id: "p1", source: "runtime" },
    content: { text },
    ...(tags !== undefined ? { tags } : {})
  };
}

describe("deterministic graph extraction", () => {
  it("types entities by surface form and prefers the most specific claim on a span", () => {
    const { entities } = extractMemoryGraph(
      "See https://example.com/docs and packages/core/src/memory.ts for the Vega Cluster config."
    );
    const byName = new Map(entities.map((entity) => [entity.normalizedName, entity.kind]));
    expect(byName.get("https://example.com/docs")).toBe("url");
    expect(byName.get("packages/core/src/memory.ts")).toBe("path");
    expect(byName.get("vega cluster")).toBe("proper");
    // The URL must not ALSO be claimed as a path or identifier.
    expect(entities.filter((entity) => entity.normalizedName.includes("example.com"))).toHaveLength(1);
  });

  it("is a pure function of its input", () => {
    const text = "Orion depends on the Helios cache and uses redis_client.";
    expect(extractMemoryGraph(text)).toStrictEqual(extractMemoryGraph(text));
  });

  it("types generic English relations between adjacent mentions", () => {
    const { relations } = extractMemoryGraph("Orion requires Helios to start.");
    expect(relations).toContainEqual({ subject: "orion", predicate: "requires", object: "helios" });
  });

  it("does not type a relation across an implausible gap", () => {
    const far = `Orion ${"x".repeat(120)} requires Helios.`;
    expect(extractMemoryGraph(far).relations).toHaveLength(0);
  });

  it("admits authored tags verbatim as entities", () => {
    const { entities } = extractMemoryGraph("nothing notable here", { tags: ["deploy-runbook"] });
    expect(entities.map((entity) => entity.normalizedName)).toContain("deploy-runbook");
  });

  it("caps entities per source deterministically", () => {
    const text = Array.from({ length: 40 }, (_, index) => `Entity${index}`).join(" and ");
    const capped = extractMemoryGraph(text, { maxEntities: 5 });
    expect(capped.entities).toHaveLength(5);
    expect(capped.entities.map((entity) => entity.name)).toStrictEqual([
      "Entity0",
      "Entity1",
      "Entity2",
      "Entity3",
      "Entity4"
    ]);
  });
});

describe("entity identity", () => {
  it("derives the same id for the same thing across processes and surface forms", () => {
    expect(memoryEntityId("proper", normalizeEntityName("Vega Cluster"))).toBe(
      memoryEntityId("proper", normalizeEntityName("  vega   cluster  "))
    );
  });

  it("merges one entity across multiple memories instead of fragmenting", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([
      { id: "e1", text: "Vega Cluster runs the nightly job." },
      { id: "e2", text: "The vega cluster was drained." }
    ]);
    const entity = index.entity(memoryEntityId("proper", "vega cluster"));
    expect(entity?.sourceEventIds).toStrictEqual(["e1", "e2"]);
    expect(entity?.mentions).toBe(2);
  });

  it("is idempotent: re-ingesting the same id does not double-count", async () => {
    const index = createMemoryGraphIndex();
    const sources = [{ id: "e1", text: "Vega Cluster is a compute pool." }];
    await index.ingest(sources);
    await index.ingest(sources);
    expect(index.entity(memoryEntityId("proper", "vega cluster"))?.mentions).toBe(1);
    expect(index.summary().eventCount).toBe(1);
  });
});

describe("entity resolution — the graph's own vocabulary recovers what casing hides", () => {
  /**
   * A surface-form extractor reads capitalization, punctuation and structure. Ordinary prose supplies
   * none of those on a second mention, so without resolution the two memories below are about the same
   * thing and share NOTHING. This is the single biggest recall loss a model-free extractor takes, and
   * the reason cognee reaches for an LLM here.
   */
  it("recognizes a known entity in a later memory that names it only in lowercase", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([{ id: "m1", text: "Vega Cluster runs the nightly job." }]);
    await index.ingest([{ id: "m2", text: "the vega cluster was drained without warning" }]);
    expect(index.entity(memoryEntityId("proper", "vega cluster"))?.sourceEventIds).toStrictEqual(["m1", "m2"]);
  });

  /**
   * The half that makes ingest order irrelevant. Here the lowercase memory is recorded FIRST, so at the
   * moment it arrives the vocabulary is empty and forward-only matching would drop it forever.
   */
  it("finds a newly-named entity in memories recorded before the name existed", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([{ id: "m1", text: "the vega cluster was drained without warning" }]);
    expect(index.entity(memoryEntityId("proper", "vega cluster"))).toBeUndefined();
    await index.ingest([{ id: "m2", text: "Vega Cluster runs the nightly job." }]);
    expect(index.entity(memoryEntityId("proper", "vega cluster"))?.sourceEventIds).toStrictEqual(["m2", "m1"]);
  });

  it("builds the same graph under every ingest order and batching", async () => {
    const memories = [
      { id: "m1", text: "the vega cluster was drained without warning" },
      { id: "m2", text: "Vega Cluster runs the nightly job." },
      { id: "m3", text: "Nothing here relates to anything else." }
    ];
    const shape = async (batches: readonly (readonly { id: string; text: string }[])[]) => {
      const index = createMemoryGraphIndex();
      for (const batch of batches) {
        await index.ingest(batch);
      }
      return {
        vega: [...(index.entity(memoryEntityId("proper", "vega cluster"))?.sourceEventIds ?? [])].sort(),
        summary: index.summary()
      };
    };
    const oneBatch = await shape([memories]);
    const reversed = await shape([[...memories].reverse()]);
    const perMemory = await shape(memories.map((memory) => [memory]));
    const perMemoryReversed = await shape([...memories].reverse().map((memory) => [memory]));

    expect(oneBatch.vega).toStrictEqual(["m1", "m2"]);
    expect(reversed).toStrictEqual(oneBatch);
    expect(perMemory).toStrictEqual(oneBatch);
    expect(perMemoryReversed).toStrictEqual(oneBatch);
  });

  it("does not back-resolve a name too short to be distinctive", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([{ id: "m1", text: "Ox is the build host." }]);
    await index.ingest([{ id: "m2", text: "the ox in the field is unrelated to anything technical" }]);
    // `ox` is a real extracted entity, but two characters occur incidentally in prose, so the inferred
    // direction (which has no capitalization evidence to lean on) must not claim m2.
    expect(index.entity(memoryEntityId("proper", "ox"))?.sourceEventIds).toStrictEqual(["m1"]);
  });

  it("keeps resolved mentions under the same authority as extracted ones", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([
      { id: "m1", text: "Vega Cluster runs the nightly job." },
      { id: "m2", text: "the vega cluster holds the customer keys" }
    ]);
    const expansion = await index.expand("Vega Cluster", {
      visibility: { isVisible: (eventId) => eventId !== "m2" }
    });
    // m2 is reachable ONLY through a resolved mention; the gate must suppress it exactly as it would
    // an extracted one, or resolution becomes a way around redaction.
    expect(expansion.events.map((event) => event.eventId)).toStrictEqual(["m1"]);
  });
});

describe("surface-form identity", () => {
  it("gives a thing one id whether or not a determiner was capitalized in front of it", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([
      { id: "m1", text: "The Helios cache holds session keys." },
      { id: "m2", text: "Reads go through the Helios cache." }
    ]);
    // Before edge-trimming these were `the helios` and `helios`: two nodes, never joined.
    expect(index.entity(memoryEntityId("proper", "the helios"))).toBeUndefined();
    expect(index.entity(memoryEntityId("proper", "helios"))?.sourceEventIds).toStrictEqual(["m1", "m2"]);
  });
});

describe("associative expansion", () => {
  /**
   * The shape no embedder can recover: the query names A, the answer is in memory 3 which never
   * mentions A, and the only thing joining them is memory 2.
   */
  async function chainIndex() {
    const index = createMemoryGraphIndex();
    await index.ingest([
      { id: "m1", text: "Project Vega is the customer-facing launch." },
      { id: "m2", text: "Project Vega uses the Helios cache for all reads." },
      { id: "m3", text: "The Helios cache must be drained before any deploy." }
    ]);
    return index;
  }

  it("reaches a memory that shares no wording with the query, and explains how", async () => {
    const index = await chainIndex();
    const expansion = await index.expand("what do I need to know about Project Vega", { visibility: MEMORY_GRAPH_UNGATED });
    const hit = expansion.events.find((event) => event.eventId === "m3");
    expect(hit).toBeDefined();
    expect(hit?.hops).toBe(1);
    expect(hit?.viaEntityId).toBe(memoryEntityId("proper", "helios"));
    // Directly-mentioning memories still outrank the two-hop one.
    expect(expansion.events[0]?.eventId).toBe("m1");
    expect((hit?.score ?? 1) < (expansion.events[0]?.score ?? 0)).toBe(true);
  });

  it("returns nothing when the query names nothing the index knows", async () => {
    const index = await chainIndex();
    const expansion = await index.expand("completely unrelated wording", { visibility: MEMORY_GRAPH_UNGATED });
    expect(expansion.seedEntityIds).toStrictEqual([]);
    expect(expansion.events).toStrictEqual([]);
  });

  it("honors depth: depth 0 reaches only directly-mentioning memories", async () => {
    const index = await chainIndex();
    const expansion = await index.expand("Project Vega", { visibility: MEMORY_GRAPH_UNGATED, depth: 0 });
    expect(expansion.events.map((event) => event.eventId).sort()).toStrictEqual(["m1", "m2"]);
  });

  it("terminates on a cyclic graph", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([
      { id: "c1", text: "Alpha Node and Beta Node." },
      { id: "c2", text: "Beta Node and Gamma Node." },
      { id: "c3", text: "Gamma Node and Alpha Node." }
    ]);
    const expansion = await index.expand("Alpha Node", { visibility: MEMORY_GRAPH_UNGATED, depth: 12 });
    expect(expansion.events.map((event) => event.eventId).sort()).toStrictEqual(["c1", "c2", "c3"]);
  });

  it("is deterministic across repeated expansions", async () => {
    const index = await chainIndex();
    const first = await index.expand("Project Vega", { visibility: MEMORY_GRAPH_UNGATED });
    const second = await index.expand("Project Vega", { visibility: MEMORY_GRAPH_UNGATED });
    expect(first).toStrictEqual(second);
  });
});

describe("governance is inherited, not reimplemented", () => {
  it("suppresses a memory the visibility gate denies", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([
      { id: "m1", text: "Project Vega is the launch." },
      { id: "m2", text: "Project Vega uses the Helios cache." }
    ]);
    const expansion = await index.expand("Project Vega", {
      visibility: { isVisible: (eventId) => eventId !== "m2" }
    });
    expect(expansion.events.map((event) => event.eventId)).toStrictEqual(["m1"]);
  });

  it("cannot traverse THROUGH a suppressed memory: the association it created dies with it", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([
      { id: "m1", text: "Project Vega is the launch." },
      { id: "m2", text: "Project Vega uses the Helios cache." },
      { id: "m3", text: "The Helios cache must be drained before any deploy." }
    ]);
    // m2 is the ONLY memory joining Vega to Helios. Redact it and m3 must become unreachable —
    // otherwise a redacted memory keeps leaking the link it established.
    const expansion = await index.expand("Project Vega", {
      visibility: { isVisible: (eventId) => eventId !== "m2" }
    });
    expect(expansion.events.map((event) => event.eventId)).toStrictEqual(["m1"]);
  });

  it("hides an entity whose entire support is suppressed", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([{ id: "m1", text: "Helios cache holds the session keys." }]);
    const expansion = await index.expand("Helios cache", { visibility: { isVisible: () => false } });
    expect(expansion.seedEntityIds).toStrictEqual([]);
    expect(expansion.entities).toStrictEqual([]);
  });
});

describe("the extractor is a port", () => {
  it("accepts an injected extractor in place of the deterministic default", async () => {
    const extractor: MemoryGraphExtractor = {
      id: "test-extractor",
      extract: (text) => ({
        entities: text
          .split(/\s+/)
          .filter((token) => token.length > 0)
          .map((token, at) => ({ kind: "identifier" as const, name: token, normalizedName: token, at })),
        relations: []
      })
    };
    const index = createMemoryGraphIndex({ extractor });
    await index.ingest([{ id: "m1", text: "zzz qqq" }]);
    expect(index.summary().extractorId).toBe("test-extractor");
    expect((await index.expand("zzz", { visibility: MEMORY_GRAPH_UNGATED })).events.map((event) => event.eventId)).toStrictEqual(["m1"]);
  });

  it("rejects a malformed extractor fail-closed", () => {
    expect(() => createMemoryGraphIndex({ extractor: {} as MemoryGraphExtractor })).toThrow(
      /extractor needs an `id` and an `extract` function/
    );
  });

  it("rejects a source without an id", async () => {
    const index = createMemoryGraphIndex();
    await expect(index.ingest([{ id: "", text: "x" }])).rejects.toThrow(/non-empty string id/);
  });
});

describe("event log adapter", () => {
  it("indexes governed events by their event id and skips content-less ones", async () => {
    const events = log();
    const first = events.append(observe("Project Vega uses the Helios cache.", ["infra"]));
    events.append({
      kind: "delete",
      scope: SCOPE,
      producer: { id: "p1", source: "runtime" },
      targetEventId: first.id,
      reason: "test"
    });
    const sources = memoryEventGraphSources(events.list() as readonly MemoryEvent[]);
    expect(sources.map((source) => source.id)).toStrictEqual([first.id]);
    expect(sources[0]?.tags).toStrictEqual(["infra"]);

    const index = createMemoryGraphIndex();
    await index.ingest(sources);
    expect(index.summary().eventCount).toBe(1);
  });
});

/**
 * THE SELECTION RULE — the reason associative recall stopped costing recall.
 *
 * Applied to every query, association was measured to COST 5.5 points of LongMemEval
 * `recall_all@10` (0.5346 on, 0.5895 off, n=419). The cause was never the traversal: it was that a
 * model-free extractor cannot tell a proper noun from a capitalized sentence-initial function word,
 * so a chat corpus projects "entities" like `proper:how` that a third of the memories mention. The
 * graph term is ADDED to the lexical score, so an entity in a third of the corpus does not re-rank
 * the corpus — it lifts a third of it onto a pedestal and lets a three-valued step function decide
 * the top-k.
 *
 * Every test below is about ONE property: the expansion contributes when it has found an
 * association and stands down when it has found a coincidence. Each has its control, because
 * "returns nothing" is also what a broken index returns.
 */
describe("selection: an entity too common to be a bridge cannot carry an association", () => {
  /**
   * Twelve memories; `Helios` is named by five of them and `Zephyr Beacon` by one.
   *
   * The ceiling is `max(minSupport=3, floor(maxShare=0.05 × 12)) = 3`, so Helios (5) is over it and
   * Zephyr Beacon (1) is under it — one corpus that exercises both sides of the same rule.
   */
  async function mixedIndex() {
    const index = createMemoryGraphIndex();
    await index.ingest([
      { id: "h1", text: "Helios holds the session keys." },
      { id: "h2", text: "Helios was restarted on Tuesday." },
      { id: "h3", text: "Helios reports latency every minute." },
      { id: "h4", text: "Helios has a read replica in Frankfurt." },
      { id: "h5", text: "Zephyr Beacon writes through Helios." },
      { id: "z1", text: "Zephyr Beacon emits the nightly digest." },
      { id: "f1", text: "Barometric pressure is logged hourly." },
      { id: "f2", text: "The kitchen roster rotates on Fridays." },
      { id: "f3", text: "Invoices are archived after seven years." },
      { id: "f4", text: "The office wifi password changed." },
      { id: "f5", text: "Parking permits renew in March." },
      { id: "f6", text: "Fire drills happen twice a year." }
    ]);
    return index;
  }

  it("stands down on a query whose only entity is named by too much of the corpus", async () => {
    const expansion = await (await mixedIndex()).expand("what do I know about Helios", { visibility: MEMORY_GRAPH_UNGATED });
    expect(expansion.seedEntityIds).toStrictEqual([]);
    expect(expansion.events).toStrictEqual([]);
    // A stand-down SAYS SO. An empty expansion that reports nothing is indistinguishable from a
    // miss, and the two call for opposite repairs.
    expect(expansion.withheldEntityIds).toStrictEqual([memoryEntityId("proper", "helios")]);
  });

  it("expands through the SAME entity once the rule is switched off — the control", async () => {
    const expansion = await (await mixedIndex()).expand("what do I know about Helios", { visibility: MEMORY_GRAPH_UNGATED, specificity: false });
    expect(expansion.seedEntityIds).toStrictEqual([memoryEntityId("proper", "helios")]);
    expect(expansion.events.map((event) => event.eventId).sort()).toStrictEqual([
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "z1"
    ]);
    expect(expansion.withheldEntityIds).toStrictEqual([]);
  });

  it("still expands through a RARE entity in the same corpus, at the same settings", async () => {
    const expansion = await (await mixedIndex()).expand("Zephyr Beacon", { visibility: MEMORY_GRAPH_UNGATED });
    expect(expansion.seedEntityIds).toStrictEqual([memoryEntityId("proper", "zephyr beacon")]);
    expect(expansion.events.map((event) => event.eventId).sort()).toStrictEqual(["h5", "z1"]);
  });

  it("cannot traverse THROUGH a common entity: a rare seed does not inherit its fan-out", async () => {
    // `h5` names both Zephyr Beacon and Helios. Seeding from the rare one must not walk out through
    // the common one — otherwise the rule is a seed filter and the fan-out simply moves one hop.
    const expansion = await (await mixedIndex()).expand("Zephyr Beacon", { visibility: MEMORY_GRAPH_UNGATED });
    const reached = expansion.events.map((event) => event.eventId);
    expect(reached).not.toContain("h1");
    expect(reached).not.toContain("h2");
    expect(reached).not.toContain("h3");
    expect(reached).not.toContain("h4");
  });

  it("counts support over what THIS reader can see, not what the index holds", async () => {
    // The index is unchanged; only the gate moves. Hiding three of the five Helios memories takes
    // its visible support to 2, under the floor, and the association comes back. A shared index
    // legitimately serves many scopes, so a statistic computed over the whole index would let one
    // tenant's writes silently switch off another tenant's associative recall.
    const expansion = await (await mixedIndex()).expand("what do I know about Helios", {
      visibility: { isVisible: (eventId) => !["h1", "h2", "h3"].includes(eventId) }
    });
    expect(expansion.seedEntityIds).toStrictEqual([memoryEntityId("proper", "helios")]);
    expect(expansion.events.map((event) => event.eventId).sort()).toStrictEqual(["h4", "h5", "z1"]);
    expect(expansion.withheldEntityIds).toStrictEqual([]);
  });

  it("keeps association on a small store, where every entity is a large SHARE of it", async () => {
    // A share ceiling alone would switch the graph off exactly where a hand-built graph is most
    // obviously correct: in a three-memory store every entity is named by 33% of it. The absolute
    // floor is what makes the rule safe to default on.
    const index = createMemoryGraphIndex();
    await index.ingest([
      { id: "m1", text: "Project Vega is the customer-facing launch." },
      { id: "m2", text: "Project Vega uses the Helios cache for all reads." },
      { id: "m3", text: "The Helios cache must be drained before any deploy." }
    ]);
    const expansion = await index.expand("what do I need to know about Project Vega", { visibility: MEMORY_GRAPH_UNGATED });
    expect(expansion.events.map((event) => event.eventId).sort()).toStrictEqual(["m1", "m2", "m3"]);
    expect(expansion.withheldEntityIds).toStrictEqual([]);
  });

  it("is MONOTONE-RESTRICTIVE: every filtered expansion is a subset of the unfiltered one", async () => {
    // The governance property, stated as an inequality rather than argued in prose. A rule that can
    // only withhold cannot widen a candidate set, cross a scope, or reach a record the visibility
    // gate withheld — so nothing in it can create a leak, whatever it is tuned to.
    const index = await mixedIndex();
    const queries = [
      "Helios",
      "Zephyr Beacon",
      "what do I know about Helios",
      "Helios and Zephyr Beacon",
      "barometric pressure",
      "nothing in this index at all"
    ];
    for (const text of queries) {
      for (const policy of [undefined, { maxShare: 0.5 }, { minSupport: 1 }, { maxShare: 1, minSupport: 1 }]) {
        const filtered = await index.expand(text, { visibility: MEMORY_GRAPH_UNGATED, ...(policy === undefined ? {} : { specificity: policy }) });
        const unfiltered = await index.expand(text, { visibility: MEMORY_GRAPH_UNGATED, specificity: false });
        const open = new Set(unfiltered.events.map((event) => event.eventId));
        for (const event of filtered.events) {
          expect(open.has(event.eventId)).toBe(true);
        }
        expect(filtered.events.length).toBeLessThanOrEqual(unfiltered.events.length);
      }
    }
  });

  it("rejects a nonsensical policy fail-closed instead of clamping it", async () => {
    // A silently clamped share would make a measured retrieval number impossible to attribute: the
    // run would report the setting it was given and use a different one.
    const index = await mixedIndex();
    await expect(index.expand("Helios", { visibility: MEMORY_GRAPH_UNGATED, specificity: { maxShare: 0 } })).rejects.toThrow(/maxShare/);
    await expect(index.expand("Helios", { visibility: MEMORY_GRAPH_UNGATED, specificity: { maxShare: 2 } })).rejects.toThrow(/maxShare/);
    await expect(index.expand("Helios", { visibility: MEMORY_GRAPH_UNGATED, specificity: { minSupport: 0 } })).rejects.toThrow(/minSupport/);
    await expect(index.expand("Helios", { visibility: MEMORY_GRAPH_UNGATED, specificity: { minSupport: 1.5 } })).rejects.toThrow(/minSupport/);
  });

  it("stays deterministic and reports withheld entities in a stable order", async () => {
    const index = await mixedIndex();
    const first = await index.expand("Helios", { visibility: MEMORY_GRAPH_UNGATED });
    const second = await index.expand("Helios", { visibility: MEMORY_GRAPH_UNGATED });
    expect(first).toStrictEqual(second);
    expect([...first.withheldEntityIds]).toStrictEqual([...first.withheldEntityIds].sort());
  });
});
