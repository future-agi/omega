# Memory representation: ingestion, ontology, staged extraction, hybrid retrieval

This is the layer that decides **what a memory is about** and **how a query finds it**. It sits
between the governed record store (`packages/core/src/memory.ts`) and the read path, and it is the
axis on which a competent competitor — cognee — was genuinely ahead of us as of the 2026-07-27 audit:
no ingestion pipeline, no chunking, no ontology, regex-only entity extraction, one ranking law with
no lexical rarity term.

Everything below is implemented, tested, and in the case of the model stage, proven against a live
model. Where something is a limitation, it is stated as a limitation.

---

## The five modules and the one seam

| Module | Concern | Entry point |
|---|---|---|
| `harness-os/memory-ontology/` | A typed schema, as data: entity types, relation types, domain/range | `compileMemoryOntology`, `defaultMemoryOntology` |
| `harness-os/memory-extract/` | The staged cascade S1→S4, plus deterministic entity resolution | `extractMemoryCascade` |
| `harness-os/memory-ingest/` | Document → chunks → governed records, with a declared tenant | `chunkMemoryDocument`, `ingestMemoryDocument` |
| `harness-os/memory-lexical/` | Okapi BM25 with admitted-set corpus statistics | `createBm25Index` |
| `harness-os/memory-rank/` | RRF and normalised-linear fusion over ranked legs | `fuseRankedLegs` |
| `memory-lexical-recall.ts` | The store seam, shaped like the embedding and graph seams | `resolveMemoryLexicalSearchOptions` |

Each module is one concern and under the 400-line bar. The re-export shims
(`harness-os-memory-*.ts`) follow the existing convention so `@omega/core` consumers see one name per
capability.

---

## 1. The ontology is DATA, not code

`MemoryOntologySpec` is a plain JSON-shaped value. Pattern bodies are `string`, not `RegExp`.

That is deliberate. An ontology that is data can be persisted, versioned, diffed, shipped inside a
receipt, and attached to a stored fact so an audit six months later can answer *under which schema
was this typed?* A `RegExp` in a code constant can do none of those, and a tenant cannot supply one
without shipping code into the process.

The price is that patterns must be compiled and validated. `compileMemoryOntology` does that once and
**fails closed on every schema defect**:

| Rejection | The silent failure it prevents |
|---|---|
| duplicate type / relation id | a later declaration shadows an earlier one; two different schemas type identically and the audit trail is a lie |
| unknown parent | `isA()` returns false through a branch the author believed was a subtype; every domain/range check through it quietly narrows |
| parent cycle | `isA()` does not terminate |
| unknown domain / range / inverse | a constraint naming a non-existent type admits **nothing**; the relation looks constrained and is in fact dead |
| pattern that does not compile | the type is never assigned, forever, invisibly |
| type with no description | a type nobody can apply consistently |

All six are the same defect class — a schema error that degrades recall without ever raising. This
project has been bitten by exactly that shape before (`OMEGA_AGENT_LOOP_ORGANS`, a knob that read
`undefined`), which is why compilation is loud rather than tolerant.

### Typing is ranked evidence, and it says what matched

`typeMention` keeps the strongest evidence found, never the sum:

```
pattern (0.9)  the mention's own text matches a declared pattern    — intrinsic
cue     (0.6)  a declared literal word sits within 64 chars of it   — adjacent
surface (0.35) the mention's surface form is compatible             — weakest
```

Ranked rather than summed, because three weak cues must not outvote one strong intrinsic match. Ties
break on declaration order, so the ontology author controls precedence — never a `Map`'s iteration
order, which would make typing depend on insertion history.

A type that declares evidence and matched none of it is **not** assigned on surface compatibility
alone. The honest answer for an unmatched mention is "untyped", not "probably a service".

### Domain/range conformance DEMOTES, it does not delete

`admitsRelation(subjectType, predicate, objectType)` checks membership through the subtype hierarchy
and fails closed on an untyped endpoint. When it refuses, `extractMemoryCascade` rewrites the edge to
`co_occurs_with` and keeps `claimedPredicate` and `demotedReason` on it.

This is the property that makes an ontology a strict improvement rather than a new way to lose
recall: **reachability was never granted by the ontology in the first place** — it comes from the
bipartite mention graph ("these two things were named in one memory"), which is genuinely evidenced.
Only the *claim* is withheld, and the record says exactly what was withheld and why.

The default ontology's canonical catch: a `document` cannot `own` anything, because `owns` has
domain `[person, organization]`. `Invoice Ledger has Acme Holdings` types as `owns`, fails the domain
check, and lands as `co_occurs_with`.

### The default table is generic on purpose

No benchmark, dataset, customer or product is named anywhere in `default-ontology.ts`, and a test
asserts it. Per-corpus tuning is legitimate benchmark practice and illegitimate as a shipped default.
A tenant that wants domain types supplies its own spec — which is exactly what "the ontology is data"
buys.

---

## 2. The staged extraction cascade

```
S1 surface     the existing deterministic extractor (memory-graph/extract.ts), reused not duplicated
S2 ontology    types every mention; checks every relation claim against domain and range
S3 resolution  merges surface forms that are the same thing
S4 model       OPTIONAL. proposes; S2/S3 plus a grounding check dispose.
```

With S4 absent the cascade is **pure, free and offline** — the same text and options give byte-identical
output in every process. With S4 present, two invariants hold:

1. **A model may only ADD.** It cannot delete, re-type or down-weight anything the deterministic
   stages produced. A model stage that could would be able to silently unlearn an institutional fact,
   which is the asset this layer exists to protect.
2. **A model may only add text that is already there.** Every proposed entity's `name` must occur
   verbatim (case-insensitively) in the source, or it is refused and counted in
   `stats.modelRejectedUngrounded`. A proposed relation whose endpoints were not admitted is dropped —
   the model does not get to create nodes through the relation door after failing the entity door.

Model-derived facts are capped at confidence 0.5 regardless of what the model reports, because a
self-reported confidence is not evidence. `stage` and `confidence` ride on every entity and relation,
so an audit can ask *"was this edge asserted by a model?"* for **one** edge, months later, without
re-running anything. A per-run flag cannot answer that, because a mixed run is the normal case.

### S3: deterministic entity resolution

A ladder, cheapest and most certain first, and only the last rung can be wrong:

1. exact normalized equality (already handled by the shared id law)
2. **acronym** — `acme payments group` ↔ `apg`
3. **whole-token containment** — `vega cluster` ↔ `the vega cluster production`
4. **MinHash + LSH + Jaccard ≥ 0.9** over character 3-gram shingles

Rung 4 is gated by a **Shannon-entropy floor (1.5 bits/char) and a minimum length (6 chars)**. Fuzzy
matching on a low-information name is how a resolver destroys a graph: `api`, `job`, `v2` overlap
heavily with each other and with everything else, and one bad merge collapses two unrelated subgraphs
permanently and invisibly. A name below the gate can still be matched exactly or by acronym; it
simply cannot be matched by resemblance. (This is a deliberate import of Graphiti's
`dedup_helpers.py` — the cheapest large win available on this axis.)

LSH changes only *which pairs are compared*, never the verdict for a compared pair: the exact Jaccard
is always computed on candidates. Resolution is order-independent — the input is sorted internally,
so whether two memories join does not depend on which one the log recorded first.

---

## 3. Ingestion

`ingestMemoryDocument(document, { store, ontology?, chunking?, modelStage? })`.

### Tenancy is declared, never inferred

`MemoryDocumentBinding` has **no default scope and no fallback tenant**. A document with no binding is
refused. A `workspace`-scoped document with no `workspaceId` is refused *at the door*, because it
would be written and then be unrecallable by anybody — silent data loss under a success receipt.
`global` is admitted only when asked for explicitly, in writing.

This is defect D1's lesson restated as a type: the cross-tenant leak happened because tenancy was
*inferred* from an agent's own account when no caller supplied one.

### Every chunk is self-sufficient for a visibility decision

Scope, `ownerId`, `orgId`, `workspaceId`, `agentId`, `sessionId` and the full provenance are **copied
onto every chunk**, never left as a pointer to the document. Consequence: the store's existing
`matchesScopedIdentity` predicate is sufficient, and **no new tenancy logic exists anywhere in this
lane**. No read path has to remember to join a chunk back to its document before deciding visibility,
and a path that forgets cannot exist.

### Chunking

Structure before size: headings (`#`..`######`, with a breadcrumb) → blank-line paragraphs →
sentences → a hard character cut as a last resort for a blob with no sentence boundary. Heading
breadcrumbs are promoted into the chunk's tags, because they are the author's own topic labels — the
authored signal the tag leg of the ranking law is for.

Chunk ids are `<documentId>#<index>`, so **re-ingest REPLACES rather than accumulating**. Accumulate-
on-re-sync is how a memory store silently doubles every night, and it is the most common operational
defect in this class of system. `contentHash` tells a caller whether the text behind a stable id
actually changed.

`estimateTokens` is an *estimate* and is named as one. No tokenizer is bundled: a tokenizer is
model-specific, and a chunk boundary that moved when the model changed would break chunk-id
stability, which is the property this module exists to provide.

Extraction output rides in `metadata.extraction` — a projection of the record, derivable again from
`content`, so deleting the record deletes it and no second store must be kept consistent.
`metadata.entities` is written in the shape the existing hybrid ranking law already reads, so
ontology-typed entities strengthen the entity leg with **no change to the scorer**.

---

## 4. Hybrid retrieval

The store now has four legs. All are additive, all opt-in, all byte-identical when off, and all three
non-lexical ones are bypassed for `retrieval.mode === "exact"`.

| Leg | Signal | Weight | Where |
|---|---|---|---|
| hybrid keyword | flat token / entity / tag overlap | 1.6 / 2.4 / 1.2 per match | `memory.ts` |
| embedding | cosine similarity, bounded | 6 | `memory-embedding.ts` |
| graph | association proximity, bounded | 4 | `memory-graph-recall.ts` |
| **BM25** | **term rarity + length normalisation, bounded** | **4** | `memory-lexical-recall.ts` |

### Why BM25 when there is already a keyword score

The existing law scores every matched token equally and never penalises length. Both are wrong in the
same direction. A query for `net45 payment terms` matches `payment` in fifty records and `net45` in
one; flat overlap ranks two common tokens above one decisive rare one, every time, and no amount of
embedding or association repairs a lexical scorer that thinks all words are equally informative.

The default weight is **4**, matching the graph leg and sitting below the embedding leg's 6: the three
additive legs are all normalised into `[0, 1]`, so they should be comparable by construction —
similarity stays primary, association and rarity are correctives of equal standing. The **floor** on
that choice is empirical: the hybrid law pays 1.6 per matched keyword token, so a record matching one
decisive rare token starts 1.6 behind a record matching two common ones. A bounded corrective
weighted below ~2 could not express *"this rare term settles it"* no matter how extreme the IDF — it
would be a leg that exists and cannot act.

### The governance property no other BM25 in this field has

BM25 is **not a per-document function**. `idf(term)` depends on `N` and `df(term)`; the length
normaliser depends on `avgdl`. If those are taken over the whole store, one tenant's scores become a
function of another tenant's data:

1. **A statistical side channel** — a tenant observing scores can infer whether a term is common in a
   corpus they cannot read.
2. **Cross-tenant re-ranking** — a neighbour ingesting ten thousand documents about *invoices*
   deflates your IDF for `invoice` and changes your result ORDER, with no cross-tenant read anywhere.
   An influence leak with no data leak is still a leak, and **every access-control test ever written
   would pass it**.

So `Bm25Index.score(query, admitted)` takes the admitted id set as a required argument and derives
`N`, `df` and `avgdl` from it alone. The index stays global — one index, one ingest, no per-tenant
partition — and the boundary is applied at scoring time, exactly like the graph's visibility gate.

This is the concrete form of the architectural bet against cognee: cognee buys isolation with a
**physical DB partition per dataset**, which is why it cannot graph-join across datasets at all
(`modules/search/methods/search.py` loops per dataset, swapping DB context, and merges result lists).
We keep one index and gate at read time, which preserves cross-scope reasoning under ACL. That
advantage is worth nothing if a statistic crosses the boundary — hence this rule.

### Fusion

`fuseRankedLegs` ships **RRF** (default, `k = 60`) and **normalised linear**. RRF ignores score
magnitude and fuses ranks, so it is scale-free and cannot be destabilised by one miscalibrated leg;
linear preserves margin and is fragile exactly where RRF is robust. RRF is the default because an
uncalibrated stack is the normal state of the world.

A document **missing** from a leg is missing — not rank-last, not score-zero. The graph leg returns
nothing at all when the query names no known entity, and treating that as "everything scored zero on
graph" would let an absent leg drag the ranking toward its own emptiness.

Every fused hit carries its per-leg rank, raw score and contribution. That is the substrate a ranking
evaluation needs, and the reason fusion is a module rather than three lines inside the scorer.

---

## 5. What is proven, and how

### Deterministic suites

```
src/harness-os-memory-ontology.test.ts   22
src/harness-os-memory-extract.test.ts    27
src/harness-os-memory-ingest.test.ts     25
src/harness-os-memory-lexical.test.ts    15
src/harness-os-memory-rank.test.ts       13
src/memory-lexical-recall.test.ts        11
src/memory-representation-tenancy.test.ts 9
```

### The negative test

`src/memory-representation-tenancy.test.ts` runs **every leg at once** over a corpus constructed so a
leak would be easy: both tenants' documents mention the same bridging entity, the secret is a
high-entropy token, and the query names the bridge but not the secret — so only a genuine cross-tenant
join could surface it. It asserts, in order:

- the corpus really does share a bridging entity (otherwise the test proves nothing);
- naming the shared entity does not reach the other tenant's chunk;
- naming the secret directly does not either;
- the other tenant's chunk cannot be **traversed through** as a hidden bridge — a shared store and an
  isolated store return identical scores *and* identical `graphViaEntity` explanations;
- the other tenant's corpus cannot move BM25 scores — identical `bm25Score` to the last bit;
- a query with no tenant id recalls nothing (fail closed, not fail open);
- each tenant *does* recall its own chunk — isolation is not achieved by returning nothing;
- deleting a chunk removes it from every representation, including as a graph bridge.

### Live proof

`src/memory-representation.live.test.ts`, gated on `OMEGA_LIVE_PROOF=1`, against **gpt-5.6-terra over
Codex OAuth**. Each proof is designed so a system lacking the capability must fail it. See the file
header for the design and the report for the measured outputs.

---

## 6. Honest limits

- **The surface stage cannot see a lowercase multiword entity.** `PROPER_PATTERN` anchors on a
  capital letter. This is not a bug to be patched with a bigger regex — a regex admitting arbitrary
  lowercase phrases admits every phrase — it is precisely the gap the optional model stage closes, and
  it is asserted as a test rather than hidden.
- **Cue-based typing produces false positives.** A sentence-initial ordinary word can be typed from a
  neighbouring cue (measured: `Above` typed `organization` because `vendor` was in its 64-character
  window). Cue evidence is scored at 0.6 for exactly this reason, and demotion limits the damage, but
  the false positive is real.
- **`estimateTokens` is an estimate**, roughly ±15% of a BPE count on ordinary prose.
- **No retrieval-quality metric lives here.** nDCG, MRR and recall@k belong to the evaluation lane.
  Every claim in this document is a mechanism claim or a single measured A/B, never a benchmark score.
