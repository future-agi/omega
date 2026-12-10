/**
 * THE PROXY SEED, pinned.
 *
 * BACKGROUND — the C3 multi-hop diagnosis, 2026-07-28. The specificity rule stands the walk down
 * from an entity too common to be an association. It withheld `ent:proper:john` and `ent:proper:evan`
 * on nearly every LoCoMo question (a query entity was withheld on 276 of 278 scored multi-hop
 * questions). The walk then RE-ENTERED through the same subject by a side door: `sharesWholeToken`
 * seeds any index entity that contains a whole query token, so `john` seeded `ent:proper:hey john`,
 * `ent:proper:wow john` and `ent:proper:thanks john` at partial strength — spans the model-free
 * extractor minted because a greeting is capitalized and adjacent to a name.
 *
 * Those are not weaker versions of the withheld association. They select "other memories containing
 * the string Hey John", which has no content. MEASURED on the expansions the store actually used
 * (`index.expand` wrapped during a real `store.search`): 1,689 seeds over 278 multi-hop questions,
 * mean 6.08 per question, the most frequent being `ent:proper:hey john` (45 questions),
 * `ent:proper:wow john` (31) and `ent:quoted:s impressive, evan. it` (25).
 *
 * The rule refuses ONLY the partial match, and only when the query entity is itself in the index and
 * was withheld — the exact configuration in which the longer entity stands in for the shorter one.
 * The three tests below pin that it is narrow: an exact match, a partial match against an unknown
 * query entity, and a partial match against an ADMITTED query entity are all untouched.
 *
 * Every test in the first block FAILS at 431853f2.
 */

import { describe, expect, it } from "vitest";

import { MEMORY_GRAPH_UNGATED, createMemoryGraphIndex } from "./harness-os-memory-graph.js";
import { memoryEntityId } from "./harness-os-memory-graph.js";
import type { MemoryGraphSource } from "./harness-os-memory-graph.js";

/**
 * A corpus in the shape that produced the defect: one name so common the ceiling withholds it, and
 * greeting compounds of that name rare enough to pass it.
 */
function greetingCorpus(): MemoryGraphSource[] {
  const sources: MemoryGraphSource[] = [];
  // 30 memories mention Kestrel — over any small maxShare, so the ceiling withholds it.
  for (let i = 0; i < 30; i += 1) {
    sources.push({ id: `chat-${i}`, text: `Kestrel replied about topic ${i}.` });
  }
  // 3 of them are greetings, so `Hey Kestrel` is a rare span that passes the ceiling.
  sources.push({ id: "greet-0", text: "Hey Kestrel, good to see you." });
  sources.push({ id: "greet-1", text: "Hey Kestrel, long time." });
  sources.push({ id: "greet-2", text: "Hey Kestrel, welcome back." });
  return sources;
}

const SPECIFICITY = { maxShare: 0.2, minSupport: 2 } as const;

describe("a withheld query entity may not be seeded through a proxy that contains it", () => {
  it("does not seed a longer entity that merely contains the withheld query entity", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest(greetingCorpus());

    const expansion = await index.expand("What did Kestrel say?", { visibility: MEMORY_GRAPH_UNGATED, specificity: SPECIFICITY });

    // The subject is withheld, which is the rule doing its job and is not what changed.
    expect(expansion.withheldEntityIds).toContain(memoryEntityId("proper", "kestrel"));
    // The greeting compound must NOT stand in for it.
    expect(expansion.seedEntityIds).not.toContain(memoryEntityId("proper", "hey kestrel"));
  });

  it("stands the whole expansion down rather than re-routing through the greeting", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest(greetingCorpus());

    const expansion = await index.expand("What did Kestrel say?", { visibility: MEMORY_GRAPH_UNGATED, specificity: SPECIFICITY });

    // With the only query entity withheld and no proxy admitted, there is nothing to seed — which is
    // the documented stand-down, and is what restores the lexical ranking byte for byte.
    expect(expansion.seedEntityIds).toEqual([]);
    expect(expansion.events).toEqual([]);
  });

  it("promotes no memory whose only claim is that it contains the greeting", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest(greetingCorpus());

    const expansion = await index.expand("What did Kestrel say?", { visibility: MEMORY_GRAPH_UNGATED, specificity: SPECIFICITY });
    const reached = new Set(expansion.events.map((event) => event.eventId));
    for (const id of ["greet-0", "greet-1", "greet-2"]) {
      expect(reached.has(id), `${id} is a greeting, not an answer`).toBe(false);
    }
  });
});

describe("the rule is narrow: it refuses a proxy, never a match", () => {
  it("leaves an EXACT match untouched even when the entity is common", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest(greetingCorpus());

    // Specificity off: nothing is withheld, so nothing is a proxy, and the exact match still seeds.
    const expansion = await index.expand("What did Kestrel say?", { visibility: MEMORY_GRAPH_UNGATED, specificity: false });
    expect(expansion.seedEntityIds).toContain(memoryEntityId("proper", "kestrel"));
  });

  it("leaves a partial match untouched when the query entity is ADMITTED", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([
      { id: "m-0", text: "The Pricing Model V2 replaced the old sheet." },
      { id: "m-1", text: "Nothing here mentions the subject at all." },
      { id: "m-2", text: "Another unrelated memory about the weather." }
    ]);

    // `pricing model` is rare, so it passes the ceiling — and the longer stored name must still be
    // reachable through it. This is the case `sharesWholeToken` exists for.
    const expansion = await index.expand("What is the Pricing Model?", { visibility: MEMORY_GRAPH_UNGATED, specificity: SPECIFICITY });
    expect(expansion.seedEntityIds).toContain(memoryEntityId("proper", "pricing model v2"));
  });

  it("leaves a partial match untouched when the query entity is not in the index at all", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([
      { id: "m-0", text: "The Helios Cache was resized on Tuesday." },
      { id: "m-1", text: "Unrelated note about the kitchen." }
    ]);

    // The index holds `helios cache` but no bare `helios`, so there is no withheld entity to proxy
    // for and the partial seed is the only way in.
    const expansion = await index.expand("What happened to Helios?", { visibility: MEMORY_GRAPH_UNGATED, specificity: SPECIFICITY });
    expect(expansion.seedEntityIds).toContain(memoryEntityId("proper", "helios cache"));
  });
});

describe("the rule cannot widen what a reader may see", () => {
  it("never returns a memory the visibility gate withheld", async () => {
    const index = createMemoryGraphIndex();
    await index.ingest([
      { id: "mine-0", text: "The Helios Cache was resized on Tuesday." },
      { id: "theirs-0", text: "The Helios Cache belongs to another tenant." },
      { id: "mine-1", text: "Unrelated note about the kitchen." }
    ]);

    const expansion = await index.expand("What happened to the Helios Cache?", {
      specificity: SPECIFICITY,
      visibility: { isVisible: (id) => id.startsWith("mine-") }
    });
    for (const event of expansion.events) {
      expect(event.eventId.startsWith("mine-"), `${event.eventId} is outside the gate`).toBe(true);
    }
  });
});
