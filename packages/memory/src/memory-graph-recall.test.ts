import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import { DEFAULT_GRAPH_WEIGHT } from "./memory-graph-recall.js";
import type { MemoryQuery, MemoryScope } from "./types.js";

/**
 * The associative-recall component on the runtime `MemoryStore`.
 *
 * The property under test throughout is the one lexical and semantic retrieval cannot have: a record
 * that answers the query ONLY in combination with another record is reachable. Every governance test
 * below asserts the complement — that reachability stops exactly where the store's own admission
 * rules stop.
 */

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-memgraph-"));
  dirs.push(dir);
  return dir;
}

/**
 * `workspace` scope FAILS CLOSED: a record matches only a query carrying the SAME `workspaceId`
 * (`matchesScopedIdentity`). Both helpers therefore carry a tenant id, and the isolation test below
 * uses a SECOND tenant rather than a different scope name — a same-scope, different-tenant record is
 * the sharper case, and the one a real deployment actually has.
 */
const TENANT = "ws-alpha";

function put(content: string, workspaceId: string = TENANT) {
  return {
    scope: "workspace" as MemoryScope,
    kind: "semantic" as const,
    content,
    tags: [] as string[],
    importance: 0.5,
    workspaceId
  };
}

function query(text: string, workspaceId: string = TENANT): MemoryQuery {
  return { text, scopes: ["workspace"] as MemoryScope[], limit: 10, workspaceId };
}

describe("associative recall reaches what similarity cannot", () => {
  it("returns a two-hop record that shares NO token with the query", async () => {
    const store = new InMemoryMemoryStore({ graph: true });
    await store.put(put("Vega Cluster runs the nightly ETL job."));
    await store.put(put("The nightly ETL job feeds the Pricing Model."));
    await store.put(put("Barometric pressure readings are logged hourly."));

    const hits = await store.search(query("what depends on Vega Cluster?"));
    const contents = hits.map((hit) => hit.record.content);

    // The direct mention, and the record reached only THROUGH it.
    expect(contents).toContain("Vega Cluster runs the nightly ETL job.");
    expect(contents).toContain("The nightly ETL job feeds the Pricing Model.");
    // The unrelated record must not be dragged in.
    expect(contents).not.toContain("Barometric pressure readings are logged hourly.");
  });

  it("finds nothing extra without the graph — the control that proves the graph did the work", async () => {
    const store = new InMemoryMemoryStore();
    await store.put(put("Vega Cluster runs the nightly ETL job."));
    await store.put(put("The nightly ETL job feeds the Pricing Model."));

    const contents = (await store.search(query("what depends on Vega Cluster?"))).map((h) => h.record.content);
    expect(contents).toContain("Vega Cluster runs the nightly ETL job.");
    expect(contents).not.toContain("The nightly ETL job feeds the Pricing Model.");
  });

  it("explains every associative hit with hops and the entity it came through", async () => {
    const store = new InMemoryMemoryStore({ graph: true });
    await store.put(put("Vega Cluster runs the nightly ETL job."));
    await store.put(put("The nightly ETL job feeds the Pricing Model."));

    const hits = await store.search(query("what depends on Vega Cluster?"));
    const twoHop = hits.find((hit) => hit.record.content.includes("Pricing Model"));
    expect(twoHop).toBeDefined();
    expect(twoHop!.signals?.graphHops).toBeGreaterThan(0);
    expect(typeof twoHop!.signals?.graphViaEntity).toBe("string");
    expect(twoHop!.signals?.graphWeight).toBe(DEFAULT_GRAPH_WEIGHT);
    expect(twoHop!.reason).toMatch(/hop/i);
  });

  it("ranks a directly-mentioning record above a merely-associated one", async () => {
    const store = new InMemoryMemoryStore({ graph: true });
    await store.put(put("The nightly ETL job feeds the Pricing Model."));
    await store.put(put("Vega Cluster runs the nightly ETL job."));

    const hits = await store.search(query("Vega Cluster"));
    expect(hits[0]!.record.content).toBe("Vega Cluster runs the nightly ETL job.");
  });
});

describe("governance is inherited, never reimplemented", () => {
  it("cannot return another tenant's record", async () => {
    const store = new InMemoryMemoryStore({ graph: true });
    await store.put(put("Vega Cluster runs the nightly ETL job."));
    await store.put(put("The nightly ETL job feeds the Pricing Model.", "ws-beta"));

    const contents = (await store.search(query("Vega Cluster"))).map((h) => h.record.content);
    expect(contents).not.toContain("The nightly ETL job feeds the Pricing Model.");
  });

  it("cannot TRAVERSE THROUGH another tenant's record to reach one of its own", async () => {
    // The leak this test exists for: A and C share no entity. Only B joins them, and B belongs to a
    // DIFFERENT tenant. If B were traversable, another tenant's memory would silently re-rank this
    // tenant's recall — an influence leak with no read leak, which an ACL check alone would miss.
    const store = new InMemoryMemoryStore({ graph: true });
    await store.put(put("Vega Cluster hosts the Helios Index.")); // A
    await store.put(put("The Helios Index is derived from the Orion Feed.", "ws-beta")); // B (bridge)
    await store.put(put("The Orion Feed is refreshed every midnight.")); // C

    const contents = (await store.search(query("Vega Cluster"))).map((h) => h.record.content);
    expect(contents).toContain("Vega Cluster hosts the Helios Index.");
    expect(contents).not.toContain("The Orion Feed is refreshed every midnight.");
  });

  it("DOES traverse the same bridge once it belongs to the querying tenant (the control)", async () => {
    // Same three records, same query — only the bridge's tenant changes. This is what proves the
    // test above measured tenancy and not merely a graph that cannot reach three hops.
    const store = new InMemoryMemoryStore({ graph: true });
    await store.put(put("Vega Cluster hosts the Helios Index."));
    await store.put(put("The Helios Index is derived from the Orion Feed."));
    await store.put(put("The Orion Feed is refreshed every midnight."));

    const contents = (await store.search(query("Vega Cluster"))).map((h) => h.record.content);
    expect(contents).toContain("The Orion Feed is refreshed every midnight.");
  });

  it("stops contributing the moment a record is deleted", async () => {
    const store = new InMemoryMemoryStore({ graph: true });
    const bridge = await store.put(put("Vega Cluster runs the nightly ETL job."));
    await store.put(put("The nightly ETL job feeds the Pricing Model."));

    const before = (await store.search(query("Vega Cluster"))).map((h) => h.record.content);
    expect(before).toContain("The nightly ETL job feeds the Pricing Model.");

    expect(await store.delete(bridge.id)).toBe(true);

    const after = (await store.search(query("Vega Cluster"))).map((h) => h.record.content);
    expect(after).not.toContain("The nightly ETL job feeds the Pricing Model.");
    expect(after).not.toContain("Vega Cluster runs the nightly ETL job.");
  });

  it("is bypassed for exact-mode lookup", async () => {
    const store = new InMemoryMemoryStore({ graph: true });
    await store.put(put("Vega Cluster runs the nightly ETL job."));
    await store.put(put("The nightly ETL job feeds the Pricing Model."));

    const hits = await store.search({
      ...query("Vega Cluster"),
      retrieval: { mode: "exact" }
    });
    expect(hits.every((hit) => hit.signals?.graphScore === undefined)).toBe(true);
  });
});

describe("additivity: absent a graph, nothing changes", () => {
  it("leaves ranking untouched for a query the graph knows nothing about", async () => {
    const build = async (graph: boolean) => {
      const store = new InMemoryMemoryStore(graph ? { graph: true } : {});
      await store.put(put("Deployment uses the Vega Cluster."));
      await store.put(put("Completely unrelated grocery list."));
      return await store.search(query("grocery"));
    };
    const withGraph = await build(true);
    const without = await build(false);

    // NOTE: `scoreKeywordMemoryRecord` adds a wall-clock recency term (memory.ts:8946), so the two
    // runs' absolute scores differ by a sub-nanosecond epsilon no matter what this feature does.
    // Asserting raw equality would be testing the clock. The invariants that actually belong to this
    // feature are: same records, same order, no graph contribution.
    expect(withGraph.map((h) => h.record.content)).toEqual(without.map((h) => h.record.content));
    expect(withGraph.map((h) => h.reason)).toEqual(without.map((h) => h.reason));
    for (const hit of withGraph) {
      expect(hit.signals?.graphScore).toBeUndefined();
      expect(hit.signals?.graphHops).toBeUndefined();
    }
    withGraph.forEach((hit, i) => expect(hit.score).toBeCloseTo(without[i]!.score, 6));
  });
});

/**
 * THE STAND-DOWN, at the store seam.
 *
 * `harness-os-memory-graph.test.ts` pins the specificity rule inside the traversal. This pins what
 * the STORE does with an expansion that found only coincidences: it must contribute nothing at all,
 * and the ranking the lexical leg produced must come back unchanged — not "mostly unchanged".
 */
describe("selection: association stands down when it has only coincidences to offer", () => {
  /**
   * A corpus in which every record names `Helios`, so `proper:helios` is mentioned by 100% of it.
   *
   * This used to make every record begin "How" and query "How did it end?", relying on the extractor
   * minting `proper:how` from a sentence-initial capital. It no longer does — the interrogative
   * pro-forms are a closed class the extractor now refuses, because a question word seeding the walk
   * was measured costing LoCoMo multi-hop recall (`graph/extract.ts`). The rewrite
   * makes the ubiquity GENUINE — one real entity that really is in every record — which is the case
   * the specificity rule exists for, rather than an artefact of an extraction defect that is fixed.
   * Every assertion below is unchanged.
   */
  const ubiquitous = async (graph: boolean | { readonly specificity: false }) => {
    const store = new InMemoryMemoryStore(graph === false ? {} : { graph });
    for (let i = 0; i < 40; i += 1) {
      await store.put(put(`Helios closed the retrospective on day ${i + 1}.`));
    }
    return await store.search(query("Helios retrospective outcome"));
  };

  it("contributes nothing when the query's only entity is mentioned by most of the corpus", async () => {
    const withGraph = await ubiquitous(true);
    const without = await ubiquitous(false);

    expect(withGraph.map((hit) => hit.record.content)).toEqual(without.map((hit) => hit.record.content));
    expect(withGraph.map((hit) => hit.reason)).toEqual(without.map((hit) => hit.reason));
    for (const hit of withGraph) {
      expect(hit.signals?.graphScore).toBeUndefined();
      expect(hit.signals?.graphHops).toBeUndefined();
    }
  });

  it("DOES contribute to that same corpus with the rule switched off — the control", async () => {
    // Without this arm the test above would pass on a graph that simply never ran. This is the
    // measured defect itself: an entity in 100% of the corpus lifting 100% of the corpus.
    const unfiltered = await ubiquitous({ specificity: false });
    expect(unfiltered.some((hit) => hit.signals?.graphScore !== undefined)).toBe(true);
  });
});

/**
 * The RE-ADMISSION HANDICAP — the second half of what made association cost recall, and the half a
 * selection rule alone cannot reach.
 *
 * `scoreHybridMemoryRecord` computes a record's intrinsic terms (importance, recency) and then
 * returns a flat 0 when nothing lexical matched. Correct for the lexical leg; a structural penalty
 * for any leg that RE-ADMITS. A record the graph reached and lexical missed started from 0, while
 * every record that shared so much as a stopword with the query started from `importance × w +
 * recency × w`. The bridge had to out-score a preposition by more than the terms it was denied.
 *
 * These tests pin the fix as a COMPARABILITY rule, not a boost: the re-admitted record is credited
 * with the same two quantities at the same two policy weights that its rivals already carry, and
 * nothing more.
 */
describe("re-admission comparability: association is not outbid by a stopword", () => {
  /** The held-out `gj-1` shape, in miniature: the junk shares exactly one token — "on". */
  const JUNK = "AVOID: file_list failed with permission denied on the workspace root";

  /**
   * `mode: "hybrid"` is stated rather than defaulted: it is the mode the eval harness and the managed
   * runtime both run, and it is the mode the held-out number was measured in. A test that silently
   * took the other mode would be pinning a path the product does not take.
   */
  const ranked = async (text: string) => {
    const store = new InMemoryMemoryStore({ graph: true });
    await store.put(put("Vega Cluster runs the nightly ETL job for the finance warehouse."));
    await store.put(put("The nightly ETL job feeds the tiered pricing model used by revenue ops."));
    // Numbered rather than byte-identical so each is a distinct record with its own id; the point is
    // the SCORE each junk record earns from the single shared token, and that is identical either way.
    for (let i = 0; i < 30; i += 1) {
      await store.put(put(`${JUNK} (${i + 1}).`));
    }
    const hits = await store.search({ ...query(text), limit: 20, retrieval: { mode: "hybrid" } });
    return {
      bridge: hits.findIndex((hit) => hit.record.content.includes("tiered pricing model")),
      firstJunk: hits.findIndex((hit) => hit.record.content.startsWith("AVOID:"))
    };
  };

  it("keeps the graph-only bridge above junk that shares only a stopword with the query", async () => {
    // The held-out `gj-1` question verbatim. "depends ON" is the single token the junk also carries.
    const { bridge, firstJunk } = await ranked("Which downstream system depends on Vega Cluster?");

    // The bridge must be reachable at all...
    expect(bridge).toBeGreaterThanOrEqual(0);
    // ...and must outrank every record whose only claim is the preposition "on".
    expect(firstJunk === -1 || bridge < firstJunk).toBe(true);
  });

  it("credits the re-admitted record with exactly its own intrinsic terms, at the caller's weights", async () => {
    // importance 0.5, written now ⇒ recency 1 (age quantized to whole days). So the restored term is
    // `0.5 × importanceWeight + 1 × recencyWeight` — pinned at the defaults and at overrides, which is
    // what proves it is the POLICY quantity and not a constant that happens to match.
    const restored = async (retrieval?: MemoryQuery["retrieval"]) => {
      const store = new InMemoryMemoryStore({ graph: true });
      await store.put(put("Vega Cluster runs the nightly ETL job."));
      await store.put(put("The nightly ETL job feeds the Pricing Model."));
      const hits = await store.search({
        ...query("Vega Cluster"),
        ...(retrieval !== undefined ? { retrieval } : {})
      });
      const twoHop = hits.find((hit) => hit.record.content.includes("Pricing Model"));
      expect(twoHop).toBeDefined();
      return twoHop!.signals?.graphReadmissionDecay;
    };

    expect(await restored()).toBeCloseTo(0.5 * 1 + 1 * 0.5 + 0.25 * 0.4, 6); // + the usage-decay term of a fresh operational record (ki7)
    expect(await restored({ importanceWeight: 2, recencyWeight: 3 })).toBeCloseTo(0.5 * 2 + 1 * 3 + 0.25 * 0.4, 6);
  });

  it("does NOT credit a record the lexical leg already scored — it closes a gap, it does not open one", async () => {
    const store = new InMemoryMemoryStore({ graph: true });
    // This record BOTH mentions the query's entity and is reached by the graph, so it already carries
    // its intrinsic terms. Restoring them again would be a double count and a genuine boost.
    await store.put(put("Vega Cluster runs the nightly ETL job."));
    await store.put(put("The nightly ETL job feeds the Pricing Model."));

    const hits = await store.search(query("Vega Cluster"));
    const direct = hits.find((hit) => hit.record.content.includes("Vega Cluster"));
    expect(direct).toBeDefined();
    expect(direct!.signals?.graphScore).toBeDefined();
    expect(direct!.signals?.graphReadmissionDecay).toBeUndefined();
  });

  it("leaves a record with no graph hit untouched", async () => {
    const store = new InMemoryMemoryStore({ graph: true });
    await store.put(put("Vega Cluster runs the nightly ETL job."));
    await store.put(put("Barometric pressure readings are logged hourly."));

    const hits = await store.search(query("Vega Cluster pressure"));
    for (const hit of hits) {
      if (hit.signals?.graphScore === undefined) {
        expect(hit.signals?.graphReadmissionDecay).toBeUndefined();
      }
    }
  });
});

describe("cross-session durability through FileMemoryStore", () => {
  it("associates records written by SEPARATE store instances over the same file", async () => {
    const file = path.join(await tempDir(), "chat-memory.json");

    // "Session 1" — a fresh store object, closed after writing.
    const first = new FileMemoryStore(file, { graph: true });
    await first.put(put("Vega Cluster runs the nightly ETL job."));

    // "Session 2" — another fresh store object over the same file.
    const second = new FileMemoryStore(file, { graph: true });
    await second.put(put("The nightly ETL job feeds the Pricing Model."));

    // "Session 3" — a THIRD store that wrote nothing and only reads.
    const third = new FileMemoryStore(file, { graph: true });
    const contents = (await third.search(query("what depends on Vega Cluster?"))).map((h) => h.record.content);

    expect(contents).toContain("Vega Cluster runs the nightly ETL job.");
    expect(contents).toContain("The nightly ETL job feeds the Pricing Model.");
  });

  it("keeps the on-disk file identical whether or not association is enabled", async () => {
    const readFileJson = async (graph: boolean) => {
      const file = path.join(await tempDir(), "chat-memory.json");
      const store = new FileMemoryStore(file, graph ? { graph: true } : {});
      await store.put(put("Vega Cluster runs the nightly ETL job."));
      await store.search(query("Vega Cluster"));
      const raw = await (await import("node:fs/promises")).readFile(file, "utf8");
      // Ids and timestamps differ per run; the SHAPE and the absence of any graph payload is the claim.
      return JSON.parse(raw) as Record<string, unknown>;
    };
    const withGraph = await readFileJson(true);
    const without = await readFileJson(false);
    expect(Object.keys(withGraph).sort()).toEqual(Object.keys(without).sort());
    expect(JSON.stringify(withGraph)).not.toMatch(/graph|entit/i);
  });
});
