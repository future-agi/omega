import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, searchMemoryRecords } from "./stores/memory.js";
import { DEFAULT_MEMORY_RETRIEVAL_STRATEGY } from "./strategy/index.js";
import { DEFAULT_EMBEDDING_WEIGHT } from "./embedding.js";
import type { MemoryLexicalSearchOptions } from "./memory-lexical-recall.js";
import type { MemoryQuery, MemoryRecord, MemoryScope } from "./types.js";

/**
 * THE RE-ADMISSION HANDICAP, across all three additive legs, and its interaction with the default law.
 *
 * `scoreHybridMemoryRecord` and `scoreKeywordMemoryRecord` compute `importance` and `recency` for
 * every candidate and then DISCARD them, returning a flat 0, when no token, entity, tag or phrase
 * matched. Correct for the lexical leg. But it silently penalises every record an ADDITIVE leg
 * re-admits: that record starts from 0 while every lexically-matched candidate it is ranked against
 * starts from `importance × w + recency × w`. The graph leg shed that handicap on 2026-07-28; the
 * embedding and BM25 legs shed it here, by the same rule — restore the intrinsic terms when and only
 * when the legs before scored zero.
 *
 * This file exists because three separate lanes built the three legs plus the classified retrieval
 * law, and NOTHING pinned how they compose. In particular:
 *
 *  - the legs run in sequence (embedding → graph → BM25) and each restores only on a zero running
 *    score, so a record every leg re-admits must be credited exactly ONCE. Nothing asserted that;
 *  - the restoration reads the policy the SCORER reads, which under the now-default classified law is
 *    the LAW's policy, not the caller's raw one. Two of the five laws move `recencyWeight` and one
 *    moves `importanceWeight`, so "restore the intrinsic terms" is a different quantity per law and
 *    must equal what a lexically-matched record earns UNDER THAT LAW or the comparability argument is
 *    false exactly where the product now runs;
 *  - the graph's specificity selection and the classified law are different mechanisms owned by
 *    different modules, and were only ever measured together.
 */

const TENANT = "ws-readmission";

function put(content: string, extra: Partial<MemoryRecord> = {}) {
  return {
    scope: "workspace" as MemoryScope,
    kind: "semantic" as const,
    content,
    tags: [] as string[],
    importance: 0.5,
    workspaceId: TENANT,
    ...extra
  };
}

/**
 * `mode: "hybrid"` is the default here on purpose: it is what the eval harness and every product
 * caller run, and it is the only mode in which the lexical leg emits its diagnostics bag. Under the
 * bare `keyword` default a matched record carries NO signals unless `includeDiagnostics` is set, and
 * a test reading `signals.mode` would silently be reading the additive leg's fallback label instead
 * of the lexical leg's own — which is exactly the confusion that made the first draft of this file
 * assert the wrong thing.
 */
function query(text: string, retrieval?: MemoryQuery["retrieval"]): MemoryQuery {
  return {
    text,
    scopes: ["workspace"] as MemoryScope[],
    limit: 20,
    workspaceId: TENANT,
    retrieval: { mode: "hybrid", ...(retrieval ?? {}) }
  };
}

/**
 * A deterministic offline embedder with a property no trained model has: it is CONTROLLED. Vectors
 * come from a table keyed by an exact marker in the text, so a test can decide precisely which record
 * the embedding leg re-admits instead of hoping a hashing scheme cooperates.
 */
function markerEmbedder(table: Readonly<Record<string, number[]>>) {
  return {
    id: "test-marker-embedder",
    embed(text: string): number[] {
      for (const [marker, vector] of Object.entries(table)) {
        if (text.includes(marker)) {
          return vector;
        }
      }
      return [0, 0, 0];
    }
  };
}

/** The usage-decay term (ki7) of a fresh operational record at the default decayWeight: 0.25 x 0.4. */
const USAGE_DECAY_FRESH = 0.25 * 0.4;

describe("the embedding leg sheds the same handicap the graph leg shed", () => {
  /** importance 0.5, written now ⇒ recency 1 (age quantized to whole days). */
  const INTRINSIC_AT_DEFAULTS = 0.5 * 1 + 1 * 0.5 + USAGE_DECAY_FRESH;

  const readmitted = async (retrieval?: MemoryQuery["retrieval"]) => {
    const store = new InMemoryMemoryStore({
      // No graph and no BM25: the embedding leg is the ONLY thing that can re-admit here, so a delta
      // cannot be another leg's doing.
      embedder: markerEmbedder({ "[PARAPHRASE]": [1, 0, 0], "gyroscopic calibration": [1, 0, 0] })
    });
    await store.put(put("[PARAPHRASE] Spinning-sensor alignment is redone every quarter."));
    const hits = await store.search(query("gyroscopic calibration", retrieval));
    const hit = hits.find((entry) => entry.record.content.includes("[PARAPHRASE]"));
    expect(hit).toBeDefined();
    return hit!;
  };

  it("credits a record with ZERO lexical signal with exactly its own intrinsic terms", async () => {
    const hit = await readmitted();
    // Zero token overlap: "gyroscopic calibration" appears nowhere in the record.
    expect(hit.signals?.mode).toBe("embedding");
    expect(hit.signals?.embeddingReadmissionDecay).toBeCloseTo(INTRINSIC_AT_DEFAULTS, 6);
    // And the restoration is IN the score, not only in the diagnostics bag. Cosine is exactly 1 here,
    // so the embedding addend is exactly the DEFAULT WEIGHT — read from the constant rather than
    // spelled as a second copy of it, because this test is about the re-admission credit and a
    // duplicated weight makes a weight change read as a re-admission regression. The assertion is
    // unchanged in strength: still an exact equality to six decimals.
    expect(hit.score).toBeCloseTo(1 * DEFAULT_EMBEDDING_WEIGHT + INTRINSIC_AT_DEFAULTS, 6);
  });

  it("restores the POLICY quantity, not a constant that happens to match at the defaults", async () => {
    const hit = await readmitted({ importanceWeight: 2, recencyWeight: 3 });
    expect(hit.signals?.embeddingReadmissionDecay).toBeCloseTo(0.5 * 2 + 1 * 3 + USAGE_DECAY_FRESH, 6);
  });

  it("does NOT credit a record the lexical leg already scored — it closes a gap, it does not open one", async () => {
    const store = new InMemoryMemoryStore({
      embedder: markerEmbedder({ "gyroscopic calibration": [1, 0, 0] })
    });
    await store.put(put("Quarterly gyroscopic calibration is owned by the metrology team."));
    const hits = await store.search(query("gyroscopic calibration"));
    expect(hits[0]?.signals?.mode).toBe("hybrid");
    expect(hits[0]?.signals?.embeddingReadmissionDecay).toBeUndefined();
  });

  it("leaves a record with no embedding hit untouched", async () => {
    const store = new InMemoryMemoryStore({
      embedder: markerEmbedder({ "gyroscopic calibration": [1, 0, 0], "[ORTHOGONAL]": [0, 1, 0] })
    });
    await store.put(put("[ORTHOGONAL] Barometric pressure readings are logged hourly."));
    await store.put(put("Quarterly gyroscopic calibration is owned by metrology."));
    for (const hit of await store.search(query("gyroscopic calibration"))) {
      if (hit.signals?.embeddingScore === undefined) {
        expect(hit.signals?.embeddingReadmissionDecay).toBeUndefined();
      }
    }
  });
});

describe("the BM25 leg sheds the same handicap — and cannot currently reach it", () => {
  /**
   * THE REACHABILITY PROOF, stated as a test rather than as a comment.
   *
   * `bm25Tokenize` is character-for-character the same law as `stores/memory.ts`'s `tokenize`, deliberately
   * ("two different tokenisers in one ranking stack means the keyword leg and the BM25 leg disagree
   * about what a term IS"). A consequence nobody had written down: a BM25 hit implies a shared token
   * implies a NON-ZERO keyword/hybrid score, so `combineWithLexicalScore` can never observe a zero
   * running score, and its re-admission branch is unreachable through `MemoryStore.search`.
   *
   * Measured, not argued: over LongMemEval `s` and LoCoMo — 1,316,633 scored (question, record) pairs
   * through this exact path — the BM25 re-admission fired 0 times. The repair is shipped anyway
   * because the coupling is one edit deep: the day BM25 gains stemming or a stopword list (this repo
   * already carries a Porter stemmer for the eval harness), the branch goes live, and it must go live
   * ALREADY REPAIRED rather than silently re-opening the handicap on a leg nobody is watching.
   *
   * This test therefore pins BOTH halves: the branch is unreachable today, and it is correct when
   * reached. The second half is exercised through `searchMemoryRecords`, whose lexical options bag is
   * a public parameter — the same seam the store fills — with a hit on a record that shares no token.
   */
  it("never fires through the store, because the two tokenisers are the same law", async () => {
    const store = new InMemoryMemoryStore({ graph: true, lexical: true });
    await store.put(put("Invoices from Northwind are settled on net-45 payment terms."));
    await store.put(put("The nightly ETL job feeds the tiered pricing model."));
    await store.put(put("Barometric pressure readings are logged hourly."));

    for (const text of ["net-45 payment terms", "what feeds the pricing model", "pressure readings"]) {
      for (const hit of await store.search(query(text))) {
        expect(hit.signals?.bm25ReadmissionDecay).toBeUndefined();
      }
    }
  });

  it("is correct when reached: a hit with no lexical signal is credited its intrinsic terms", async () => {
    const store = new InMemoryMemoryStore();
    await store.put(put("Northwind settles on net-45 terms."));
    const records = await store.list();
    const target = records[0]!;

    // The seam the store fills, filled by hand with a hit the shipped tokeniser would never produce —
    // a stemmed or stopword-filtered index WOULD.
    const lexical: MemoryLexicalSearchOptions = {
      hits: new Map([[target.id, { id: target.id, score: 3.5, matchedTerms: ["settlement"] }]]),
      maxScore: 3.5,
      // `ceiling` is the query's total rarity mass; it is REPORTED on the signals and is not the
      // divisor (see `MemoryLexicalSearchOptions.maxScore`). Set equal to the hit so this fixture
      // describes a record that captured everything there was, which is what the assertions below
      // already assumed. Nothing about the re-admission arithmetic under test depends on it.
      ceiling: 3.5,
      corpusSize: 1
    };
    const [hit] = searchMemoryRecords(records, query("settlement schedule"), undefined, undefined, lexical);

    expect(hit).toBeDefined();
    expect(hit!.signals?.mode).toBe("bm25");
    expect(hit!.signals?.bm25ReadmissionDecay).toBeCloseTo(0.5 * 1 + 1 * 0.5 + USAGE_DECAY_FRESH, 6);
    // weighted BM25 (normalised 1.0 × default weight 4) + the restored intrinsic terms.
    expect(hit!.score).toBeCloseTo(4 + 0.5 * 1 + 1 * 0.5 + USAGE_DECAY_FRESH, 6);
  });

  it("does not double-credit a record the keyword leg already scored", async () => {
    const store = new InMemoryMemoryStore();
    await store.put(put("Northwind settles on net-45 terms."));
    const records = await store.list();
    const target = records[0]!;
    const lexical: MemoryLexicalSearchOptions = {
      hits: new Map([[target.id, { id: target.id, score: 3.5, matchedTerms: ["northwind"] }]]),
      maxScore: 3.5,
      ceiling: 3.5,
      corpusSize: 1
    };
    const [hit] = searchMemoryRecords(records, query("Northwind"), undefined, undefined, lexical);
    expect(hit!.signals?.mode).toBe("hybrid");
    expect(hit!.signals?.bm25ReadmissionDecay).toBeUndefined();
  });
});

describe("the three legs credit the intrinsic terms AT MOST ONCE", () => {
  /**
   * The invariant the sequencing rests on. Embedding runs first, then graph, then BM25, and each
   * restores only while the running score is still zero — so a record that all three re-admit is
   * credited once. Without this, the same record would collect the decay terms three times and the
   * "comparability, not a boost" claim on all three legs would be false.
   */
  it("credits one decay term, and one signal, to a record every leg re-admits", async () => {
    const store = new InMemoryMemoryStore({
      graph: true,
      lexical: true,
      embedder: markerEmbedder({ "[BRIDGE]": [1, 0, 0], "Vega Cluster": [1, 0, 0] })
    });
    await store.put(put("Vega Cluster runs the nightly ETL job."));
    await store.put(put("[BRIDGE] The nightly ETL job feeds the tiered pricing model."));

    const hits = await store.search(query("Vega Cluster"));
    const bridge = hits.find((hit) => hit.record.content.includes("[BRIDGE]"));
    expect(bridge).toBeDefined();

    // The embedding leg got there first, so IT holds the restoration and the others hold none.
    expect(bridge!.signals?.embeddingReadmissionDecay).toBeCloseTo(0.5 * 1 + 1 * 0.5 + USAGE_DECAY_FRESH, 6);
    expect(bridge!.signals?.graphReadmissionDecay).toBeUndefined();
    expect(bridge!.signals?.bm25ReadmissionDecay).toBeUndefined();

    const decaySignals = Object.keys(bridge!.signals ?? {}).filter((key) => key.endsWith("ReadmissionDecay"));
    expect(decaySignals).toHaveLength(1);
  });
});

describe("INTERACTION: graph specificity selection and the now-default classified law", () => {
  /**
   * Two mechanisms, two lanes, never pinned together. The law is a RANKING policy resolved from the
   * query text; specificity is a SELECTION rule inside the graph expansion that withholds an entity
   * named by too large a share of the corpus. The product now runs both by default, and the failure
   * that would be invisible is either one silently disabling the other.
   */

  /**
   * A corpus where one named entity is SPECIFIC (`Vega Cluster`, 1 record) and one is named by nearly
   * every record (`Acme Corp`, 30 of 32 — far above the 0.05 share ceiling).
   *
   * The query below has to name BOTH, and that is a property of the diagnostics rather than of the
   * rule: `graphWithheldEntities` is merged into a result's signals only when the graph leg actually
   * contributed to that result, so a query whose every seed is withheld expands nothing, scores
   * nothing, and reports the withholding NOWHERE. A test built on the withheld entity alone therefore
   * cannot tell "the rule fired" from "the rule was skipped", which is how it would pass against a
   * build with specificity switched off.
   */
  async function corpus() {
    const store = new InMemoryMemoryStore({ graph: true });
    await store.put(put("Vega Cluster runs the nightly ETL job."));
    await store.put(put("The nightly ETL job feeds the tiered pricing model."));
    for (let i = 0; i < 30; i += 1) {
      await store.put(put(`Standing note ${i + 1}: the nightly ETL job is monitored by Acme Corp.`));
    }
    return store;
  }

  const MIXED = "Which system depends on Vega Cluster and on Acme Corp?";

  const LAWS = ["focused", "entity", "relational", "temporal", "aggregate"] as const;

  it("routes EVERY law through the specificity rule — no law is a bypass", async () => {
    const store = await corpus();
    for (const strategy of [...LAWS, "auto" as const]) {
      const hits = await store.search(query(MIXED, { strategy }));
      const withheld = hits.map((hit) => hit.signals?.graphWithheldEntities).find((value) => value !== undefined);
      // "Acme Corp" is named by 30 of 32 records — far above the 0.05 share ceiling — so under every
      // law the seed is withheld rather than expanded. A law that skipped the rule would show none.
      expect(withheld, `law ${strategy} bypassed the specificity rule`).toBeGreaterThanOrEqual(1);
    }
  });

  it("withholds the SAME entities under every law — selection is not a function of the law", async () => {
    const store = await corpus();
    const counts = new Set<unknown>();
    for (const strategy of [...LAWS, "auto" as const, "off" as const]) {
      const hits = await store.search(query(MIXED, { strategy }));
      counts.add(hits.map((hit) => hit.signals?.graphWithheldEntities).find((value) => value !== undefined));
    }
    // One distinct value across seven laws INCLUDING the escape hatch: the law re-ranks what the graph
    // selected, it does not change what the graph is allowed to select.
    expect(counts.size).toBe(1);
  });

  it("still lets the `relational` law reach FURTHER than the default — the law is not inert either", async () => {
    // The complement of the test above, and the reason both must exist: proving the law cannot change
    // SELECTION is only reassuring if the law can still change TRAVERSAL. `relational` raises graph
    // depth and weight, and those knobs are resolved in `search()` — a separate call site from the
    // scorer's — so a regression there would be invisible to every strategy unit test.
    const store = new InMemoryMemoryStore({ graph: true });
    await store.put(put("Vega Cluster runs the nightly ETL job."));
    await store.put(put("The nightly ETL job feeds the tiered pricing model."));
    await store.put(put("The tiered pricing model is consumed by the billing reconciler."));

    const reach = async (strategy: "focused" | "relational") => {
      const hits = await store.search(query("What does Vega Cluster affect?", { strategy }));
      const third = hits.find((hit) => hit.record.content.includes("billing reconciler"));
      return third?.signals?.graphScore as number | undefined;
    };

    const relational = await reach("relational");
    expect(relational, "relational must reach the third hop").toBeDefined();
    const focused = await reach("focused");
    // Reached under both, or reached further/stronger under `relational`. Either way `relational`
    // must never score the deep record BELOW what the default law scores it.
    expect(relational!).toBeGreaterThanOrEqual(focused ?? 0);
  });

  it("restores the re-admission decay at the LAW's weights, matching what a lexical match earns", async () => {
    /**
     * The sharpest interaction, and the one the comparability argument actually rests on. The scorer
     * reads `plan.policy` — the LAW's policy — so the restored quantity moves with the law:
     * `aggregate` sets `importanceWeight: 0.2, recencyWeight: 0.1`, `temporal` sets
     * `recencyWeight: 2`, `entity` and `relational` set `recencyWeight: 0.25`. If the restoration
     * read the caller's raw policy instead, a re-admitted record would be credited terms no
     * lexically-matched record receives under the same law — a boost, which is exactly what the
     * repair claims not to be.
     */
    const expected: Record<string, number> = {
      // importance 0.5 × importanceWeight + recency 1 × recencyWeight, per law.
      focused: 0.5 * 1 + 1 * 0.5 + USAGE_DECAY_FRESH,
      entity: 0.5 * 1 + 1 * 0.25 + USAGE_DECAY_FRESH,
      relational: 0.5 * 1 + 1 * 0.25 + USAGE_DECAY_FRESH,
      temporal: 0.5 * 1 + 1 * 2 + USAGE_DECAY_FRESH,
      aggregate: 0.5 * 0.2 + 1 * 0.1 + USAGE_DECAY_FRESH
    };

    for (const strategy of LAWS) {
      const store = new InMemoryMemoryStore({ graph: true });
      await store.put(put("Vega Cluster runs the nightly ETL job."));
      await store.put(put("The nightly ETL job feeds the tiered pricing model."));
      const hits = await store.search(query("Vega Cluster", { strategy }));
      const bridge = hits.find((hit) => hit.record.content.includes("tiered pricing model"));
      expect(bridge, `law ${strategy} lost the bridge`).toBeDefined();
      expect(bridge!.signals?.graphReadmissionDecay, `law ${strategy}`).toBeCloseTo(expected[strategy]!, 6);

      // ...and it is the SAME quantity a lexically-matched record earns under that law: the direct
      // record's own `importance` and `recency` signals, at the law's weights.
      const direct = hits.find((hit) => hit.record.content.startsWith("Vega Cluster runs"));
      expect(direct).toBeDefined();
      const weights = (direct!.signals as { weights?: Record<string, number> } | undefined)?.weights;
      expect(weights).toBeDefined();
      const usageDecay = (direct!.signals as { usageDecay?: number } | undefined)?.usageDecay ?? 0;
      const lexicalIntrinsic = 0.5 * weights!.importance! + 1 * weights!.recency! + weights!.usageDecay! * usageDecay;
      expect(lexicalIntrinsic).toBeCloseTo(expected[strategy]!, 6);
    }
  });

  it("holds on the DEFAULT path — no `strategy` key at all, which is what a shipping caller sends", async () => {
    // The arm the product runs. `DEFAULT_MEMORY_RETRIEVAL_STRATEGY` is read rather than spelled, so a
    // change to the default cannot leave this test asserting a law nothing uses.
    const store = new InMemoryMemoryStore({ graph: true });
    await store.put(put("Vega Cluster runs the nightly ETL job."));
    await store.put(put("The nightly ETL job feeds the tiered pricing model."));

    const hits = await store.search(query("Vega Cluster"));
    const bridge = hits.find((hit) => hit.record.content.includes("tiered pricing model"));
    expect(bridge).toBeDefined();
    expect(bridge!.strategy?.strategy).toBeDefined();
    expect(bridge!.signals?.graphReadmissionDecay).toBeGreaterThan(0);

    const pinned = await store.search(query("Vega Cluster", { strategy: DEFAULT_MEMORY_RETRIEVAL_STRATEGY }));
    const pinnedBridge = pinned.find((hit) => hit.record.content.includes("tiered pricing model"));
    expect(pinnedBridge!.signals?.graphReadmissionDecay).toBe(bridge!.signals?.graphReadmissionDecay);
  });

  it("keeps the tenant boundary while every law runs — a re-ranking change must never widen a scope", async () => {
    const store = new InMemoryMemoryStore({ graph: true, lexical: true, embedder: markerEmbedder({ "": [1, 0, 0] }) });
    await store.put(put("Vega Cluster runs the nightly ETL job."));
    await store.put(put("Northwind's net-45 terms are confidential.", { workspaceId: "ws-other" }));

    for (const strategy of [...LAWS, "auto" as const, "off" as const]) {
      const hits = await store.search(query("net-45 terms Northwind", { strategy }));
      for (const hit of hits) {
        expect(hit.record.workspaceId, `law ${strategy} leaked`).toBe(TENANT);
      }
    }
  });
});
