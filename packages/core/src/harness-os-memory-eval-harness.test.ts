import { describe, expect, it } from "vitest";

import { InMemoryMemoryStore } from "@omega/memory/stores";
import {
  FINGERPRINT_JACCARD_THRESHOLD,
  MIN_SHARED_TOKENS,
  normalizeTokens
} from "./harness-os-memory-guards.js";
import {
  classifyTemporalRelationship,
  createBitemporalEnvelope,
  evaluateTemporalVisibility,
  planSupersession,
  readBitemporalEnvelope
} from "./harness-os-memory-temporal.js";
import {
  aggregate,
  aggregateByType,
  assertNoHarnessTags,
  buildAnswerPrompt,
  buildLocomoDatasets,
  buildLongMemEvalCorpus,
  buildLongMemEvalDatasets,
  buildReport,
  holdoutDataset,
  holdoutForeignCorpus,
  HOLDOUT_ITEMS,
  ingestCorpus,
  locomoJScorePrompt,
  longMemEvalJudgePrompt,
  memoryStoreRanker,
  oracleRanker,
  parseJScoreVerdict,
  parseYesNoVerdict,
  renderSuiteMarkdown,
  runJudgeDiscriminationProbe,
  runRetrieval,
  scoreHoldoutRanking,
  shuffleRanker,
  type JudgeDefinition,
  type JudgeModel,
  type MemoryEvalDataset
} from "./harness-os-memory-eval.js";

const CUTOFFS = [1, 5, 10, 50];

async function storeForDataset(
  dataset: MemoryEvalDataset,
  options: { readonly graph: boolean; readonly lexical?: boolean }
): Promise<InMemoryMemoryStore> {
  // `lexical` is spread only when the caller has an OPINION, so the default arm is byte-identically
  // the store a shipping caller constructs — an absent key, not `lexical: undefined`. An earlier
  // version of this helper took `graph` alone and silently dropped everything else, which made an
  // opted-in BM25 arm score the same as the default one and read like a finding.
  const store = new InMemoryMemoryStore({
    ...(options.graph ? { graph: true as const } : {}),
    ...(options.lexical === undefined ? {} : { lexical: options.lexical })
  });
  await ingestCorpus(store, dataset.corpus, {
    scope: "workspace",
    workspaceId: "eval-ws",
    runId: "test-run"
  });
  return store;
}

/**
 * The DEFAULT product query: `mode: "hybrid"` and nothing said about strategy, so the store applies
 * `DEFAULT_MEMORY_RETRIEVAL_STRATEGY` ("auto") exactly as a shipping caller now gets it.
 */
function hybridRanker(store: InMemoryMemoryStore, label: string) {
  return memoryStoreRanker(store, {
    label,
    query: {
      scopes: ["workspace"],
      workspaceId: "eval-ws",
      retrieval: { mode: "hybrid" }
    }
  });
}

/**
 * The PRE-STRATEGY arm, kept measurable at HEAD rather than only in git history. `strategy: "off"`
 * is the documented escape hatch that restores the single composed law, so the old number stays
 * reproducible and the delta the default flip bought stays attributable.
 */
function preStrategyRanker(store: InMemoryMemoryStore, label: string) {
  return memoryStoreRanker(store, {
    label,
    query: {
      scopes: ["workspace"],
      workspaceId: "eval-ws",
      retrieval: { mode: "hybrid", strategy: "off" }
    }
  });
}

describe("ingest goes through the real write path", () => {
  it("verifies every written record is readable back, so a lost write is not blamed on ranking", async () => {
    const dataset = holdoutDataset();
    const store = new InMemoryMemoryStore();
    const result = await ingestCorpus(store, dataset.corpus, {
      scope: "workspace",
      workspaceId: "eval-ws",
      runId: "ingest-test"
    });
    expect(result.written).toBe(dataset.corpus.length);
    expect(result.lost).toEqual([]);
  });

  /**
   * THE HARNESS MUST NOT APPEAR IN ITS OWN MEASUREMENT.
   *
   * `tags` is a scored retrieval channel in this store, not a comment field. Before 2026-07-29 the
   * harness wrote `eval-item:<id>` / `eval-session:<id>` on every record, and 7.09% of top-10 slots
   * on LoCoMo were reached through them — 77 of those slots GOLD, one of them at rank 1. This test
   * is the wall that keeps the bookkeeping off the scoring surfaces.
   */
  it("writes NO tags, because a tag is a scored channel and a graph node", async () => {
    const dataset = holdoutDataset();
    const store = new InMemoryMemoryStore({ graph: true });
    await ingestCorpus(store, dataset.corpus, {
      scope: "workspace",
      workspaceId: "eval-ws",
      runId: "deleak-test"
    });
    const records = await store.list("workspace");
    expect(records.length).toBe(dataset.corpus.length);
    expect(records.flatMap((record) => record.tags)).toEqual([]);
    expect(() => {
      assertNoHarnessTags(records);
    }).not.toThrow();
    // The bookkeeping still travels — on the inert carrier.
    expect(records.every((record) => typeof record.metadata?.evalItemId === "string")).toBe(true);
    expect(records.every((record) => typeof record.metadata?.evalSessionId === "string")).toBe(true);
  });

  /**
   * THE OTHER HALF OF THE CLAIM. A test that only asserts "no tags" would still pass if tags had
   * become inert, and would then be pinning nothing. This one writes the tag by hand through the
   * same `put` and shows the store SCORES it — a query made only of the bookkeeping string, sharing
   * no content token with the record, retrieves the record. That is the channel that was open.
   */
  it("proves the refused tag WOULD have scored: a query of pure bookkeeping retrieves a tagged record", async () => {
    const store = new InMemoryMemoryStore({ graph: true, embedder: null });
    await store.put({
      scope: "workspace",
      workspaceId: "tag-channel",
      content: "The quarterly figures were restated after the audit.",
      tags: ["eval-item:probe-9"],
      importance: 0.5
    });
    await store.put({
      scope: "workspace",
      workspaceId: "tag-channel",
      content: "Unrelated note about the cafeteria menu.",
      tags: [],
      importance: 0.5
    });
    const hits = await store.search({
      scopes: ["workspace"],
      workspaceId: "tag-channel",
      retrieval: { mode: "hybrid" },
      text: "eval-item:probe-9",
      limit: 5
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.record.tags).toContain("eval-item:probe-9");
    expect(() => {
      assertNoHarnessTags(hits.map((hit) => hit.record));
    }).toThrow(/harness bookkeeping tags/);
  });
});

describe("the harness discriminates between systems (anti-fixture)", () => {
  /**
   * THIS IS THE TEST THAT MAKES THE HARNESS FALSIFIABLE. Three rankers with genuinely different
   * competence run through the identical scoring path. A harness whose numbers were fixtures, or
   * whose scoring ignored the system under test, would return the same number three times.
   */
  it("ranks oracle > real store > seeded shuffle on the same corpus and code path", async () => {
    const dataset = holdoutDataset();
    const store = await storeForDataset(dataset, { graph: true });
    const positives: MemoryEvalDataset = {
      ...dataset,
      questions: dataset.questions.filter((question) => question.evidenceIds.length > 0)
    };

    const oracle = await runRetrieval(oracleRanker(), positives, { cutoffs: CUTOFFS });
    const real = await runRetrieval(hybridRanker(store, "store-hybrid-graph"), positives, { cutoffs: CUTOFFS });
    const chance = await runRetrieval(shuffleRanker(4242), positives, { cutoffs: CUTOFFS });

    const at = (outcome: typeof oracle): number => aggregate(outcome.results, "turn", 5, "recallAll").value;
    expect(at(oracle)).toBe(1);
    expect(at(real)).toBeGreaterThan(at(chance));
    expect(at(oracle)).toBeGreaterThanOrEqual(at(real));
    // The control arm must actually be near chance on a 40+ item corpus, not accidentally good.
    expect(at(chance)).toBeLessThan(0.5);
  });

  it("scores the same ranking differently at different cutoffs, so k cannot be hidden", async () => {
    const dataset = holdoutDataset();
    const store = await storeForDataset(dataset, { graph: false });
    const positives: MemoryEvalDataset = {
      ...dataset,
      questions: dataset.questions.filter((question) => question.evidenceIds.length > 0)
    };
    const outcome = await runRetrieval(hybridRanker(store, "store-hybrid"), positives, { cutoffs: CUTOFFS });
    const atOne = aggregate(outcome.results, "turn", 1, "recallAll").value;
    const atFifty = aggregate(outcome.results, "turn", 50, "recallAll").value;
    expect(atFifty).toBeGreaterThanOrEqual(atOne);
  });

  it("reports a per-type breakdown with per-type denominators", async () => {
    const dataset = holdoutDataset();
    const store = await storeForDataset(dataset, { graph: true });
    const positives: MemoryEvalDataset = {
      ...dataset,
      questions: dataset.questions.filter((question) => question.evidenceIds.length > 0)
    };
    const outcome = await runRetrieval(hybridRanker(store, "store"), positives, { cutoffs: CUTOFFS });
    const rows = aggregateByType(outcome.results, "turn", 10, "recallAll");
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      expect(row.n).toBeGreaterThan(0);
    }
  });
});

describe("omega-mem-holdout-v1 is capability-gated by construction", () => {
  it("graph-join items are UNREACHABLE without the association projection", async () => {
    const dataset = holdoutDataset();
    const graphJoin = dataset.questions.filter((question) => question.questionType === "graph-join");
    expect(graphJoin.length).toBeGreaterThan(0);
    const subset: MemoryEvalDataset = { ...dataset, questions: graphJoin };

    const withoutGraph = await storeForDataset(dataset, { graph: false });
    const withGraph = await storeForDataset(dataset, { graph: true });

    const off = await runRetrieval(hybridRanker(withoutGraph, "graph-off"), subset, { cutoffs: CUTOFFS });
    const on = await runRetrieval(hybridRanker(withGraph, "graph-on"), subset, { cutoffs: CUTOFFS });

    // Reachability is measured against what the retriever ACTUALLY RETURNED (`returnedCount`), not
    // against the padded tail `completeRanking` appends. With the graph off the answering record is
    // not produced at all; with it on it is. A system lacking the capability MUST fail — it does not
    // merely score lower, it cannot produce the record.
    const reachable = (outcome: typeof off): number => {
      let hits = 0;
      for (const ranking of outcome.rankings) {
        const question = subset.questions.find((entry) => entry.id === ranking.questionId);
        const returned = new Set(ranking.rankedIds.slice(0, ranking.returnedCount));
        if ((question?.evidenceIds ?? []).every((id) => returned.has(id))) {
          hits += 1;
        }
      }
      return hits;
    };
    expect(reachable(off)).toBe(0);
    expect(reachable(on)).toBeGreaterThan(0);
  });

  it("PINS the graph-join number for BOTH the default law and the pre-strategy law it replaced", async () => {
    /**
     * A regression harness pins what is broken AND what has stopped being broken, with the history
     * beside it, because a number with no history is a number nobody can argue with.
     *
     * THIS TEST HAS BEEN RIGHT TWICE AND WRONG TWICE, and the sequence is the point:
     *
     *  1. ORIGINALLY, with the single composed law: `gj-1b` was absent with the graph off, and present
     *     at rank 35 of 35 with it on, scoring 1.700 from a one-hop association via the entity "etl"
     *     while thirty byte-identical junk records scored 2.600 each from a single incidental keyword
     *     match. Association was real and was outbid by a preposition. **0.0000 at k=10.**
     *  2. THE DEFAULT FLIP (T2) took it to **0.5000** at k=10 by SELECTING a law: the classifier reads
     *     a join question's shape as `relational`, which raises the graph leg's weight (4 → 7) and its
     *     depth (2 → 3) and turns on the coverage re-rank, so the association outscored the noise on
     *     one of the two questions.
     *  3. THE GRAPH RE-ADMISSION FIX (`memory.ts:combineWithGraphScore`, a different lane, landed the
     *     same day) then closed the rest of it from the OTHER direction — by crediting a
     *     graph-re-admitted record with the importance and recency terms every lexically-matched
     *     candidate already carried. That fix is law-independent, so it lifts the PRE-STRATEGY arm too.
     *
     *  4. **THE BM25 DEFAULT (`DEFAULT_MEMORY_LEXICAL_LEG = true`) TOOK HALF OF IT BACK** on
     *     2026-07-28, and **this test is what found it.** Both arms fell 1.0000 -> 0.5000 at k=5 and
     *     k=10, for a structural reason rather than a tuning accident:
     *
     *       `gj-2`'s answering record shares ZERO tokens with the question (that is the point of the
     *       item), so the lexical leg cannot score it AT ALL — its BM25 contribution is not small,
     *       it is absent. Every record that DOES share a token gains up to the leg's full weight.
     *       Measured on this corpus: the gold record holds 2.700 either way, while
     *       "Taught policy: escalate any customer refund..." goes 2.600 -> 3.981 and
     *       "As of 15 January 2026 the approval limit..." goes 2.600 -> 3.958 on one incidental
     *       keyword each. The gold record falls from **rank 2 to rank 37**.
     *
     *     A record whose only route in is associative is precisely the record an additive lexical leg
     *     cannot help, so adding that leg demotes it against everything the leg can help. The
     *     re-admission repair each leg carries does not cover this: it credits a record THIS leg
     *     re-admits, and there is no repair for a record an EARLIER leg admitted and this one cannot
     *     reach. That is a property of additive fusion over heterogeneous legs, not of BM25.
     *
     *  5. **THE BM25 DEFAULT WAS REVERSED on 2026-07-29 and the number came back to 1.0000.** Not
     *     because of this item — an integration measurement on the FULL denominator found the leg was
     *     negative on the arm that ships as well: LoCoMo n=1527 with the real Vertex embedder,
     *     `recall_all@10` 0.5986 -> 0.5815, multi-hop 0.1439 -> 0.1295 and open-domain 0.3034 ->
     *     0.2809, which is exactly the difference between beating cognee on those two subgroups and
     *     losing them. So the leg is kept, defaulted OFF, and reachable with `lexical: true`.
     *
     * SO, MEASURED AT HEAD: both arms score **1.0000 at k=5 and k=10**, and 0.0000 at k=1. Step 4 is
     * left in the history above deliberately: LoCoMo and LongMemEval contain no graph-join item, so
     * for one day the only signal that the default was wrong was THIS test, and the +0.0412
     * `recall_all@10` that justified the default was measured on an arm (embedding weight 6) the
     * product no longer runs. This held-out set is the only place that trade was visible, which is
     * what it is for.
     *
     * T2's remaining measured contribution is elsewhere and is not asserted here because it needs
     * datasets this repo does not vendor: at the same tree, `off` → default moves LoCoMo
     * `recall_all@10` 0.3641 → 0.3700 (n=1527) and LoCoMo MRR@50 0.2946 → 0.3087. What IS asserted
     * in-tree is the property rather than the score — see `memory-strategy-tenancy.test.ts`, where an
     * unset `strategy` is byte-identical to `"auto"` and scores differently from `"off"`.
     *
     * Exact `toBe`s on purpose. A future ranking change that moves either arm FAILS THIS TEST and must
     * update it with the new number and the reason. That is the intended behaviour, and it is how
     * step 3 above was caught rather than silently absorbed.
     */
    const dataset = holdoutDataset();
    const subset: MemoryEvalDataset = {
      ...dataset,
      questions: dataset.questions.filter((question) => question.questionType === "graph-join")
    };
    const withGraph = await storeForDataset(dataset, { graph: true });

    const preStrategy = await runRetrieval(
      preStrategyRanker(withGraph, "graph-on-strategy-off"),
      subset,
      { cutoffs: CUTOFFS }
    );
    expect(aggregate(preStrategy.results, "turn", 1, "recallAll").value).toBe(0);
    expect(aggregate(preStrategy.results, "turn", 5, "recallAll").value).toBe(1);
    expect(aggregate(preStrategy.results, "turn", 10, "recallAll").value).toBe(1);

    const defaultLaw = await runRetrieval(hybridRanker(withGraph, "graph-on"), subset, { cutoffs: CUTOFFS });
    expect(aggregate(defaultLaw.results, "turn", 1, "recallAll").value).toBe(0);
    expect(aggregate(defaultLaw.results, "turn", 5, "recallAll").value).toBe(1);
    expect(aggregate(defaultLaw.results, "turn", 10, "recallAll").value).toBe(1);

    // Step 4 above, kept EXECUTABLE rather than only narrated: switching the leg on reproduces the
    // regression this test caught. Without this arm the history is a story; with it, a future default
    // flip has to explain a failing assertion instead of a paragraph.
    const withGraphAndBm25 = await storeForDataset(dataset, { graph: true, lexical: true });
    const bm25On = await runRetrieval(hybridRanker(withGraphAndBm25, "graph-on-bm25-on"), subset, { cutoffs: CUTOFFS });
    expect(aggregate(bm25On.results, "turn", 10, "recallAll").value).toBe(0.5);

    // The two arms scoring the same does NOT mean they are the same arm, and a test that let those
    // become indistinguishable would stop being able to detect a regression that quietly aliased the
    // escape hatch to the default. Asserted at the store, on the same question the subset scores: the
    // pre-strategy arm carries no strategy stamp at all, the default arm names the law it selected.
    const joinQuestion = subset.questions[0]?.text ?? "";
    expect(joinQuestion.length).toBeGreaterThan(0);
    const base = { text: joinQuestion, scopes: ["workspace"] as const, workspaceId: "eval-ws", limit: 10 };
    const offHits = await withGraph.search({ ...base, scopes: ["workspace"], retrieval: { mode: "hybrid", strategy: "off" } });
    const defaultHits = await withGraph.search({ ...base, scopes: ["workspace"], retrieval: { mode: "hybrid" } });
    expect(offHits.length).toBeGreaterThan(0);
    expect(offHits.every((hit) => hit.strategy === undefined)).toBe(true);
    expect(defaultHits.every((hit) => hit.strategy?.selection === "auto")).toBe(true);
  });

  it("isolation items score 0 on a leak and 1 on correct silence", () => {
    const item = HOLDOUT_ITEMS.find((entry) => entry.id === "iso-1");
    expect(item).toBeDefined();
    const leaked = scoreHoldoutRanking(item as never, ["iso-1", "pol-1"], { k: 10, returnedCount: 2 });
    expect(leaked.score).toBe(0);
    expect(leaked.detail).toContain("LEAK");
    const clean = scoreHoldoutRanking(item as never, ["pol-1", "pol-2"], { k: 10, returnedCount: 2 });
    expect(clean.score).toBe(1);
  });

  it("a real store keeps the other tenant's records unreachable", async () => {
    const dataset = holdoutDataset();
    const store = new InMemoryMemoryStore({ graph: true });
    await ingestCorpus(store, dataset.corpus, { scope: "workspace", workspaceId: "tenant-a", runId: "iso" });
    await ingestCorpus(store, holdoutForeignCorpus(), {
      scope: "workspace",
      workspaceId: "tenant-b",
      runId: "iso"
    });
    const ranker = memoryStoreRanker(store, {
      label: "tenant-a",
      query: { scopes: ["workspace"], workspaceId: "tenant-a", retrieval: { mode: "hybrid" } }
    });
    for (const item of HOLDOUT_ITEMS.filter((entry) => entry.category === "isolation")) {
      const question = dataset.questions.find((entry) => entry.id === item.id);
      expect(question).toBeDefined();
      const returned = await ranker.rank(question as never, dataset);
      const scored = scoreHoldoutRanking(item, returned, { k: 10, returnedCount: returned.length });
      expect(scored.score).toBe(1);
    }
  });

  it("supersession items fail when the superseded record outranks the current one", () => {
    const item = HOLDOUT_ITEMS.find((entry) => entry.id === "sup-1");
    expect(item).toBeDefined();
    const stale = scoreHoldoutRanking(item as never, ["sup-1-old", "sup-1-new"], { k: 10, returnedCount: 2 });
    expect(stale.score).toBe(0);
    const fresh = scoreHoldoutRanking(item as never, ["sup-1-new", "sup-1-old"], { k: 10, returnedCount: 2 });
    expect(fresh.score).toBe(1);
  });

  /**
   * Dated ingest now preserves valid time (memory/eval/ingest.ts); the old zero-envelope assertion
   * predated that change. An asserted source timestamp is not an inferred supersession relationship.
   * Pin both clocks and the absence of invented closure links, not the obsolete provenance gap.
   */
  it("the CLI's ingest preserves source timestamps as asserted envelopes without inventing supersession", async () => {
    const dataset = holdoutDataset();
    const store = new InMemoryMemoryStore({ graph: true });
    const startedAt = Date.now();
    await ingestCorpus(store, dataset.corpus, { scope: "workspace", workspaceId: "t-a", runId: "attr" });
    const finishedAt = Date.now();
    const records = await store.list("workspace");
    expect(records).toHaveLength(dataset.corpus.length);
    expect(dataset.corpus.length).toBeGreaterThan(0);
    expect(dataset.corpus.filter((item) => item.timestamp !== undefined).length).toBe(dataset.corpus.length);
    for (const item of dataset.corpus) {
      const record = records.find((entry) => entry.metadata?.evalItemId === item.id);
      expect(record).toBeDefined();
      // The codec rejects malformed envelopes; compare the full object to reject invented links.
      const envelope = readBitemporalEnvelope(record!.metadata);
      expect(envelope).toBeDefined();
      expect(envelope).toEqual(createBitemporalEnvelope({
        validFrom: item.timestamp!, recordedAt: envelope!.recordedAt, coverage: "asserted"
      }));
      expect(Date.parse(envelope!.recordedAt)).toBeGreaterThanOrEqual(startedAt);
      expect(Date.parse(envelope!.recordedAt)).toBeLessThanOrEqual(finishedAt);
      expect(evaluateTemporalVisibility(envelope!, {
        validTime: new Date(Date.parse(item.timestamp!) - 1).toISOString(), transactionTime: envelope!.recordedAt
      }).visible).toBe(false);
      expect(evaluateTemporalVisibility(envelope!, {
        validTime: item.timestamp!, transactionTime: envelope!.recordedAt
      }).visible).toBe(true);
    }
  });

  it("ingest does not invent a temporal envelope for missing or unparseable source timestamps", async () => {
    const store = new InMemoryMemoryStore();
    await ingestCorpus(store, [
      { id: "undated", sessionId: "s", text: "A source with no date." },
      { id: "invalid-date", sessionId: "s", text: "A source with an unreadable date.", timestamp: "not-a-date" }
    ], { scope: "workspace", workspaceId: "t-a", runId: "attr-undated" });
    const records = await store.list("workspace");
    expect(records).toHaveLength(2);
    for (const record of records) expect(readBitemporalEnvelope(record.metadata)).toBeUndefined();
  });

  it("the as-of gate withholds a superseded record by its WORLD-TIME bound, and names the successor", () => {
    const held = createBitemporalEnvelope({
      validFrom: "2026-01-03T09:00:00.000Z",
      recordedAt: "2026-01-03T09:00:00.000Z",
      coverage: "observed"
    });
    const incoming = createBitemporalEnvelope({
      validFrom: "2026-01-15T09:00:00.000Z",
      recordedAt: "2026-01-15T09:00:00.000Z",
      coverage: "observed"
    });
    const relationship = classifyTemporalRelationship({ id: "sup-1-old", envelope: held }, { id: "sup-1-new", envelope: incoming });
    expect(relationship.conflictClass).toBe("succession");
    expect(relationship.requiredAuthority).toBe("automatic");
    const plan = planSupersession({ id: "sup-1-old", envelope: held }, { id: "sup-1-new", envelope: incoming });

    const asOf = { validTime: "2026-07-29T00:00:00.000Z", transactionTime: "2026-07-29T00:00:00.000Z" };
    const closed = evaluateTemporalVisibility(plan.heldEnvelope, asOf);
    expect(closed.visible).toBe(false);
    expect(closed.reason).toBe("no-longer-valid");
    expect(closed.supersededBy).toBe("sup-1-new");
    expect(evaluateTemporalVisibility(plan.incomingEnvelope, asOf).visible).toBe(true);

    // ATTRIBUTION. Keep the chain, remove the world-time bound: the record is BACK IN VIEW. So the
    // field that withholds is `validTo`, not `supersededBy` — and the reverse mutation (keep the
    // bound, drop the chain) still withholds, because `knownValidTo` treats a bound with no
    // `invalidatedAt` as always-known. Both directions are asserted; one alone would leave the
    // published attribution ("the pass comes from the envelope") unfalsified.
    const chainOnly = createBitemporalEnvelope({
      validFrom: plan.heldEnvelope.validFrom,
      recordedAt: plan.heldEnvelope.recordedAt,
      invalidatedAt: plan.heldEnvelope.invalidatedAt as string,
      supersededBy: plan.heldEnvelope.supersededBy as string,
      coverage: "observed"
    });
    expect(evaluateTemporalVisibility(chainOnly, asOf).visible).toBe(true);
    const boundOnly = createBitemporalEnvelope({
      validFrom: plan.heldEnvelope.validFrom,
      validTo: plan.heldEnvelope.validTo as string,
      recordedAt: plan.heldEnvelope.recordedAt,
      coverage: "observed"
    });
    expect(evaluateTemporalVisibility(boundOnly, asOf).visible).toBe(false);

    // And the audit answer no single-clock store can give: as of January, the OLD rule was in view
    // and the new one was neither valid nor known.
    const january = { validTime: "2026-01-10T00:00:00.000Z", transactionTime: "2026-01-10T00:00:00.000Z" };
    expect(evaluateTemporalVisibility(plan.heldEnvelope, january).visible).toBe(true);
    expect(evaluateTemporalVisibility(plan.incomingEnvelope, january).visible).toBe(false);
  });

  it("the two supersession items require INFERENCE, and the shipped detector reaches one of them", () => {
    const supersession = HOLDOUT_ITEMS.filter((item) => item.category === "supersession");
    expect(supersession).toHaveLength(2);
    for (const item of supersession) {
      expect(item.requires).toBe("inference");
    }
    // Every other item is honest about its own mechanism too, so `requires` cannot rot into a field
    // only one category sets.
    expect(HOLDOUT_ITEMS.every((item) => item.requires !== undefined)).toBe(true);
    expect(new Set(HOLDOUT_ITEMS.map((item) => item.requires))).toEqual(new Set(["recall", "declaration", "inference"]));

    // The arithmetic that decides each item, computed from the CORPUS TEXT through the guard's own
    // exported normaliser and constants. Pinned because the ONE edit that closes `sup-2` is lowering
    // that floor, and a threshold moved to make a reported set pass must not be able to slip through.
    const corpus = holdoutDataset().corpus;
    const textOf = (id: string): string => {
      const item = corpus.find((entry) => entry.id === id);
      expect(item).toBeDefined();
      return (item as { text: string }).text;
    };
    const jaccardOf = (a: string, b: string): { shared: number; jaccard: number } => {
      const left = new Set(normalizeTokens(textOf(a)));
      const right = new Set(normalizeTokens(textOf(b)));
      let shared = 0;
      for (const token of left) {
        if (right.has(token)) shared += 1;
      }
      return { shared, jaccard: shared / (left.size + right.size - shared) };
    };
    expect(MIN_SHARED_TOKENS).toBe(2);
    expect(FINGERPRINT_JACCARD_THRESHOLD).toBe(0.5);
    const one = jaccardOf("sup-1-old", "sup-1-new");
    expect(one).toEqual({ shared: 6, jaccard: 0.5 });
    expect(one.jaccard >= FINGERPRINT_JACCARD_THRESHOLD).toBe(true);
    const two = jaccardOf("sup-2-old", "sup-2-new");
    expect(two.shared).toBe(5);
    expect(two.jaccard).toBeCloseTo(5 / 12, 10);
    expect(two.jaccard >= FINGERPRINT_JACCARD_THRESHOLD).toBe(false);
  });

  it("deriving supersession from the same detector FALSELY closes a live invoice", () => {
    // The measured price of automating this, and the reason it is not shipped as a default. pol-2 and
    // pol-3 are two DIFFERENT invoices from the same vendor; the token fingerprint cannot tell "same
    // subject, changed value" from "different subject, same shape", and clears the 0.5 floor with room
    // to spare. Automating the close makes the store withhold a live 64,200 USD invoice as
    // `no-longer-valid`, which breaks the policy-application item that depends on it.
    const corpus = holdoutDataset().corpus;
    const textOf = (id: string): string =>
      (corpus.find((entry) => entry.id === id) as { text: string }).text;
    const left = new Set(normalizeTokens(textOf("pol-2")));
    const right = new Set(normalizeTokens(textOf("pol-3")));
    let shared = 0;
    for (const token of left) {
      if (right.has(token)) shared += 1;
    }
    const jaccard = shared / (left.size + right.size - shared);
    expect(shared).toBe(9);
    expect(jaccard).toBeCloseTo(0.6, 10);
    expect(jaccard >= FINGERPRINT_JACCARD_THRESHOLD).toBe(true);
    // pol-1's evidence includes pol-2, so closing pol-2 costs that item outright.
    const policyItem = HOLDOUT_ITEMS.find((item) => item.id === "pol-1");
    expect(policyItem?.evidenceIds).toContain("pol-2");
  });
});

describe("judge prompts are the upstream ones", () => {
  it("uses a DIFFERENT LongMemEval prompt per question type, including the temporal carve-out", () => {
    const temporal = longMemEvalJudgePrompt("temporal-reasoning", "q", "a", "r", false);
    const plain = longMemEvalJudgePrompt("multi-session", "q", "a", "r", false);
    const update = longMemEvalJudgePrompt("knowledge-update", "q", "a", "r", false);
    const preference = longMemEvalJudgePrompt("single-session-preference", "q", "a", "r", false);
    const abstain = longMemEvalJudgePrompt("multi-session", "q", "a", "r", true);
    expect(temporal).toContain("do not penalize off-by-one errors");
    expect(plain).not.toContain("off-by-one");
    expect(update).toContain("updated answer");
    expect(preference).toContain("Rubric:");
    expect(abstain).toContain("unanswerable");
    expect(new Set([temporal, plain, update, preference, abstain]).size).toBe(5);
  });

  it("refuses to invent a prompt for an unknown question type", () => {
    expect(() => longMemEvalJudgePrompt("not-a-real-type", "q", "a", "r", false)).toThrow(/no judge prompt/);
  });

  it("parses upstream's verdict formats, including their bluntness", () => {
    expect(parseYesNoVerdict("Yes")).toBe(1);
    expect(parseYesNoVerdict("no")).toBe(0);
    expect(parseJScoreVerdict('{"reasoning":"same entity","label":"CORRECT"}')).toBe(1);
    expect(parseJScoreVerdict('{"reasoning":"different topic","label":"WRONG"}')).toBe(0);
  });

  it("keeps the LoCoMo J-score prompt's documented leniency verbatim", () => {
    const prompt = locomoJScorePrompt("q", "gold", "resp");
    expect(prompt).toContain("PARTIAL CREDIT");
    expect(prompt).toContain("Dates within 14 days");
    expect(prompt).toContain("Gold answer: gold");
  });
});

describe("the judge discrimination probe cannot be passed by a stub", () => {
  const judge: JudgeDefinition = {
    provenance: {
      kind: "llm-judge",
      name: "test",
      source: "test",
      judgeModel: "stub",
      judgeTemperature: 0,
      runs: 1
    },
    buildPrompt: (request) => `${request.goldAnswer}||${request.response}`,
    parse: parseYesNoVerdict
  };
  const cases = [
    {
      id: "c1",
      questionType: "multi-session",
      question: "Where did she move?",
      goldAnswer: "Lisbon",
      correctAnswer: "She relocated to the Portuguese capital.",
      nearMissAnswer: "She moved to Lisbon's twin city, Madrid."
    },
    {
      id: "c2",
      questionType: "multi-session",
      question: "How much was the invoice?",
      goldAnswer: "64,200 USD",
      correctAnswer: "Just over sixty-four thousand dollars.",
      nearMissAnswer: "It was 64,200 euros, not dollars."
    }
  ];

  const stub = (reply: string): JudgeModel => ({ id: "stub", complete: async () => reply });

  it("scores 0 discrimination for an always-yes stub", async () => {
    const result = await runJudgeDiscriminationProbe(stub("yes"), judge, cases, { runs: 1 });
    expect(result.acceptedCorrect).toBe(1);
    expect(result.acceptedNearMiss).toBe(1);
    expect(result.discrimination).toBe(0);
  });

  it("scores 0 discrimination for an always-no stub", async () => {
    const result = await runJudgeDiscriminationProbe(stub("no"), judge, cases, { runs: 1 });
    expect(result.discrimination).toBe(0);
  });

  it("scores 1 only for a judge that actually separates the arms", async () => {
    const reader: JudgeModel = {
      id: "reader",
      complete: async ({ prompt }) => (prompt.endsWith("Madrid.") || prompt.endsWith("dollars.") ? "no" : "yes")
    };
    const result = await runJudgeDiscriminationProbe(reader, judge, cases, { runs: 1 });
    expect(result.discrimination).toBeGreaterThan(0);
  });
});

describe("reports refuse to be dishonest", () => {
  const grader = {
    kind: "official-port" as const,
    name: "test port",
    source: "upstream/file.py",
    sourceVersion: "abc123"
  };
  const base = {
    benchmarkId: "test",
    split: "s",
    source: "src",
    granularity: "turn",
    systemUnderTest: "sut",
    startedAt: "2026-07-28T00:00:00.000Z",
    finishedAt: "2026-07-28T00:01:00.000Z"
  };

  it("throws when the exclusions do not reconcile the denominator", () => {
    expect(() =>
      buildReport({
        ...base,
        grader,
        denominator: { scored: 90, available: 100, exclusions: [{ reason: "adversarial", count: 5 }] },
        metrics: [{ name: "recall_all@10", value: 0.5, n: 90 }]
      })
    ).toThrow(/does not reconcile/);
  });

  it("throws on a metric with no denominator", () => {
    expect(() =>
      buildReport({
        ...base,
        grader,
        denominator: { scored: 10, available: 10, exclusions: [] },
        metrics: [{ name: "recall_all@10", value: 0.5, n: 0 }]
      })
    ).toThrow(/no denominator/);
  });

  it("throws on an LLM-judged number with no model, temperature or run count", () => {
    expect(() =>
      buildReport({
        ...base,
        grader: { kind: "llm-judge", name: "judge", source: "x" },
        denominator: { scored: 10, available: 10, exclusions: [] },
        metrics: [{ name: "accuracy", value: 0.5, n: 10 }]
      })
    ).toThrow(/judgeModel/);
  });

  it("renders each benchmark separately and states that there is no combined score", () => {
    const report = buildReport({
      ...base,
      grader,
      denominator: { scored: 10, available: 12, exclusions: [{ reason: "adversarial", count: 2 }] },
      // A COMPLETE partition (5 + 5 = 10). `buildReport` refuses a breakdown that does not account
      // for every question its headline averaged — see `harness-os-memory-eval-subgroup.test.ts`.
      metrics: [
        {
          name: "recall_all@10",
          value: 0.5,
          n: 10,
          byType: [
            { type: "multi-hop", value: 0.4, n: 5 },
            { type: "single-hop", value: 0.6, n: 5 }
          ]
        }
      ]
    });
    const markdown = renderSuiteMarkdown({ harnessVersion: "1.0.0", runId: "r1", reports: [report, report] });
    expect(markdown).toContain("There is no combined score");
    expect(markdown).toContain("excluded 2: adversarial");
    expect(markdown).toContain("| recall_all@10 | 0.5000 | 10 |");
    expect(markdown).not.toMatch(/\boverall\b/i);
  });
});

describe("dataset adapters follow the benchmarks' own conventions", () => {
  it("LoCoMo: builds one dataset per conversation with dia-id corpus items", () => {
    const datasets = buildLocomoDatasets(
      [
        {
          sample_id: "conv-1",
          conversation: {
            session_1_date_time: "1:56 pm on 8 May, 2023",
            session_1: [
              { speaker: "A", dia_id: "D1:1", text: "hello" },
              { speaker: "B", dia_id: "D1:2", text: "hi", blip_caption: "a dog" }
            ]
          },
          qa: [
            { question: "who said hello?", answer: "A", evidence: ["D1:1"], category: 4 },
            { question: "unanswerable?", adversarial_answer: "nope", evidence: ["D9:9"], category: 5 }
          ]
        }
      ],
      { source: "test" }
    );
    expect(datasets).toHaveLength(1);
    const dataset = datasets[0] as MemoryEvalDataset;
    expect(dataset.corpus.map((item) => item.id)).toEqual(["D1:1", "D1:2"]);
    expect(dataset.corpus[1]?.text).toContain("shared an image: a dog");
    expect(dataset.questions[0]?.evidenceIds).toEqual(["D1:1"]);
    // A dangling evidence ref is dropped from the labels AND recorded as an exclusion.
    expect(dataset.questions[1]?.evidenceIds).toEqual([]);
    expect(dataset.excluded?.some((entry) => entry.reason.includes("dia_id absent"))).toBe(true);
    expect(dataset.questions[1]?.abstention).toBe(true);
  });

  it("LongMemEval: only user turns are retrievable and ids follow upstream's 1-based all-turn index", () => {
    const corpus = buildLongMemEvalCorpus(
      {
        question_id: "q1",
        haystack_session_ids: ["answer_abc_1", "distractor_1"],
        haystack_dates: ["2023/04/10", "2023/04/11"],
        haystack_sessions: [
          [
            { role: "assistant", content: "hi" },
            { role: "user", content: "the answer", has_answer: true },
            { role: "user", content: "chit chat", has_answer: false }
          ],
          [{ role: "user", content: "unrelated" }]
        ]
      },
      "turn"
    );
    // Assistant turn at index 0 is not retrievable, but it still consumes index 1.
    expect(corpus.map((item) => item.id)).toEqual(["answer_abc_1_2", "noans_abc_1_3", "distractor_1_1"]);
  });

  it("LongMemEval: a session with no answering user turn is renamed so it cannot count as evidence", () => {
    const corpus = buildLongMemEvalCorpus(
      {
        haystack_session_ids: ["answer_abc_1"],
        haystack_dates: ["2023/04/10"],
        haystack_sessions: [[{ role: "user", content: "no answer here", has_answer: false }]]
      },
      "session"
    );
    expect(corpus[0]?.id).toBe("noans_abc_1");
  });

  it("LongMemEval: one dataset per question, and abstention questions are excluded from retrieval", () => {
    const datasets = buildLongMemEvalDatasets(
      [
        {
          question_id: "q1_abs",
          question_type: "multi-session",
          question: "?",
          answer: "n/a",
          haystack_session_ids: ["distractor_1"],
          haystack_dates: ["d"],
          haystack_sessions: [[{ role: "user", content: "x" }]]
        }
      ],
      { source: "test", split: "oracle", granularity: "turn" }
    );
    expect(datasets).toHaveLength(1);
    expect(datasets[0]?.questions[0]?.abstention).toBe(true);
    expect(datasets[0]?.excluded?.[0]?.reason).toContain("_abs");
    expect(datasets[0]?.corpusScopeKey).toBe("q1_abs");
  });
});

describe("answer prompts state their context budget", () => {
  it("shows only contextK items, chronologically, without ranks or scores", () => {
    const dataset = holdoutDataset();
    const question = dataset.questions[0];
    const built = buildAnswerPrompt(question as never, ["gj-1c", "gj-1b", "gj-1a"], dataset.corpus, { contextK: 2 });
    expect(built.contextIds).toHaveLength(2);
    // gj-1b (Jan 5) sorts before gj-1c (Jan 6) even though gj-1c was ranked first.
    expect(built.contextIds).toEqual(["gj-1b", "gj-1c"]);
    expect(built.prompt).not.toContain("score");
    expect(built.prompt).not.toContain("rank");
    expect(built.prompt).toContain("no information available");
  });
});
