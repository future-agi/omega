/**
 * Okapi BM25 — the LEXICAL leg of hybrid retrieval, with tenant-safe corpus statistics.
 *
 * ## Why BM25 when there is already a keyword score
 *
 * The existing hybrid law scores keyword overlap as `matchedTokens.length * 1.6`: every matched token
 * is worth the same, and a longer record is never penalised. Both are wrong in the same direction.
 *
 *  - **Term rarity is ignored.** A query for "net-45 payment terms" matches "payment" in fifty
 *    records and "net-45" in one. Raw overlap ranks a record matching {payment, terms} above the one
 *    record matching {net-45}, which is the record that answers the question. BM25's IDF term is
 *    exactly the correction: a term appearing in few documents is worth more.
 *  - **Length is ignored.** A 2,000-word record accumulates matches by being long. BM25's `b`
 *    parameter normalises term frequency by document length relative to the corpus average.
 *  - **Term frequency saturates.** Ten occurrences of a term is not ten times the evidence of one.
 *    BM25's `k1` saturation says so; raw counting does not.
 *
 * This is the leg the audit named as missing (`no BM25 leg`), and it is the leg cognee ships
 * (`bm25_retriever.py`) and Letta's cloud path fuses with vectors under RRF.
 *
 * ## The governance property: corpus statistics are computed over the ADMITTED set
 *
 * This is the part that is not in anyone else's implementation, and it is not decoration.
 *
 * BM25 is not a per-document function. `idf(term)` depends on `N` (corpus size) and `df(term)`
 * (how many documents contain the term); `avgdl` depends on every document's length. If those are
 * taken over the WHOLE store, then one tenant's scores are a function of another tenant's data. Two
 * consequences, both real:
 *
 *  1. **A statistical side channel.** A tenant who can observe scores can infer whether a term is
 *     common in the store as a whole — i.e. learn something about a corpus they cannot read.
 *  2. **Cross-tenant re-ranking.** Tenant B ingesting ten thousand documents about "invoices" would
 *     silently deflate the IDF of "invoice" for tenant A, changing A's result ORDER without any
 *     cross-tenant read ever occurring. An influence leak with no data leak is still a leak, and it
 *     is invisible to every access-control test ever written.
 *
 * So `score` takes the admitted id set as a REQUIRED argument and derives `N`, `df` and `avgdl` from
 * it alone. The index stores postings globally (one index, one ingest, no per-tenant partition — the
 * architecture cognee gave up to get isolation), and the tenant boundary is applied at scoring time,
 * exactly like the graph's visibility gate. The test that proves it: identical query, identical
 * tenant-A corpus, wildly different tenant-B corpus, byte-identical scores.
 *
 * ## Why the scorer reports STATISTICS and not only a ranking
 *
 * A ranking is not enough for a caller that has to decide how loudly to speak. Two facts about the
 * query are needed and cannot be recovered from the hits afterwards, so {@link Bm25Scoring} carries
 * them out of the one loop that computes the statistics:
 *
 *  - **the rarity mass that was available** (`ceiling`), without which a consumer normalising the
 *    scores can only divide by the best score it received — a property of the RESULT rather than of
 *    the QUERY, under which the top hit is 1.0 on every query ever asked; and
 *  - **whether this corpus assigned the query's terms more than one rarity at all**
 *    (`distinctRarities`), without which a consumer cannot tell that the rarity weighting it is about
 *    to pay for factored out of every score.
 */
import { porterStem } from "../eval/porter-stemmer.js";
import { lexicalTokens } from "./tokenize.js";

/** Term-frequency saturation. 1.2 is the standard Okapi value. */
export const BM25_K1 = 1.2;
/** Length normalisation strength in [0, 1]. 0.75 is the standard Okapi value. */
export const BM25_B = 0.75;

/** One scored document. */
export interface Bm25Hit {
  readonly id: string;
  readonly score: number;
  /** Query terms this document actually matched — the explainable part. */
  readonly matchedTerms: readonly string[];
}

/** Tuning for one index. */
export interface Bm25Options {
  /** Term-frequency saturation: how much a repeated term keeps adding (`BM25_K1`). */
  readonly k1?: number;
  /** Length normalisation, from 0 (none) to 1 (full) (`BM25_B`). */
  readonly b?: number;
  /**
   * Reduce each term to its Porter stem (NLTK's variant) on both documents and queries, so `seat`
   * matches `seats`. Applies to ASCII words only. Off by default, which keeps scores and order as they
   * were; turning it on changes them.
   *
   * @default false
   */
  readonly stem?: boolean;
}

/**
 * One scored query: the hits, the SCALE those raw scores are a fraction of, and whether this corpus
 * could tell the query's terms apart by rarity at all.
 *
 * ## Why these two facts have to travel with the scores
 *
 * A raw BM25 score is not on any bounded scale — it grows with the number of query terms and with
 * their rarity — so a consumer that adds it to a bounded signal must divide by something first. The
 * obvious something is the best score in the returned set, and it is a property of the RESULT rather
 * than of the QUERY: under it the top hit scores exactly 1.0 on every query ever asked, so a query
 * whose best document matched one ubiquitous word is indistinguishable from one whose best document
 * matched every rare term at once. The leg can express which document is best and cannot express
 * whether ANY of them is good — it reports a rank while its caller spends it as a magnitude.
 * {@link ceiling} is the query-side quantity that fixes that, and a consumer that wants it can only
 * get it from here, because it is a function of the admitted corpus's `idf` and nothing else.
 *
 * {@link distinctRarities} answers a different question that no amount of dividing can: whether the
 * scores mean anything. If the corpus gave every earnable term one and the same `df`, the rarity
 * weighting factors out and the ranking is a restatement of matched-term count — the very quantity
 * BM25 is here to improve on. That has to be visible to the consumer, because the consumer is the
 * layer that knows another leg has already been paid for matched-term count.
 */
export interface Bm25Scoring {
  readonly hits: Bm25Hit[];
  /**
   * `Σ idf(t)` over the query terms present in the ADMITTED corpus: the score a document of AVERAGE
   * length that mentions every earnable term ONCE would receive.
   *
   * ## Why the reference is "once, at average length" and not the supremum
   *
   * Each term contributes `idf(t) · tf·(k1+1)/(tf + k1(1−b+b·dl/avgdl))`. That factor is increasing in
   * `tf` with supremum `k1+1`, so `(k1+1)·Σ idf(t)` is a strict upper bound — and a useless one. Real
   * records mention a term once or twice; at `tf = 1` and `dl = avgdl` the factor is exactly `1`, so
   * every realistic document scores under ~45% of that bound and dividing by it would deflate the
   * whole leg by a factor of `k1+1` for no reason but tidiness of the inequality.
   *
   * Taking the factor at `tf = 1, dl = avgdl` makes it exactly `1` and the reference exactly
   * `Σ idf(t)` — the ordinary total rarity mass of the query. A document reads as the FRACTION OF THE
   * QUERY'S RARITY MASS it captured, which is the quantity the leg exists to report. A short record,
   * or one that repeats a term, can exceed the reference; consumers clamp, and a clamped value
   * honestly means "captured at least all of the evidence there was".
   *
   * The runtime leg REPORTS this and does not yet divide by it — see
   * `memory-lexical-recall.ts`'s `MemoryLexicalSearchOptions.maxScore` for the measurement that keeps
   * the two apart, and the recall it costs to close the gap at the current weight.
   *
   * Terms nobody holds contribute nothing: a document cannot be marked down for failing to match a
   * word that is not in the corpus.
   *
   * `0` when nothing was scorable, which is exactly when `hits` is empty.
   */
  readonly ceiling: number;
  /** Query terms present in at least one admitted document — the terms a document could earn on. */
  readonly earnableTerms: number;
  /**
   * How many DISTINCT document frequencies those earnable terms took over the admitted set.
   *
   * Reported because it is the exact measure of whether this corpus can tell the query's terms apart
   * by rarity, which is the leg's entire premise. `df` determines `idf` monotonically, so counting
   * distinct `df` is counting distinct rarities — as integers, with no float comparison.
   *
   * `1` means every earnable term was assigned the SAME rarity. Then `idf` is a constant `c` and
   * `score_d = c · Σ_t f(tf, dl)`: the rarity weighting factors straight out and what remains is
   * dominated by how many of the query's terms the document matched — which is `keywordOverlap`, the
   * quantity the hybrid law has already priced at `keywordWeight` each. The leg is not adding a view
   * the other legs lack there; it is re-pricing theirs. What the consumer does about that is the
   * consumer's rule, stated in `memory-lexical-recall.ts` — this module reports the fact.
   */
  readonly distinctRarities: number;
}

/** The lexical index. Incremental: `add` and `remove` are O(terms in the document). */
export interface Bm25Index {
  /** Add or replace a document. Replacing is exact: the previous postings are removed first. */
  add(id: string, text: string): void;
  remove(id: string): boolean;
  has(id: string): boolean;
  /** Every indexed id. Present so a caller can evict documents the store no longer holds. */
  ids(): string[];
  /** Documents currently indexed. */
  readonly size: number;
  /**
   * Score a query over the ADMITTED documents only.
   *
   * @param query    raw query text; tokenised with the same law as documents.
   * @param admitted the ids the caller's scope/expiry filter already allowed. Corpus statistics are
   *                 computed over exactly this set — see the module header for why that is required
   *                 rather than merely tidy.
   * @param limit    keep only the best `limit` hits.
   * @param tieBreak orders two ids whose scores are equal, before the ids are compared as text. Give it a
   *                 comparison of what the documents ARE, so which of a tied block survives `limit` does
   *                 not follow a per-write id.
   */
  score(query: string, admitted: ReadonlySet<string>, limit?: number, tieBreak?: Bm25TieBreak): Bm25Hit[];
  /**
   * {@link score}, plus the ceiling those scores are a fraction of. See {@link Bm25Scoring}.
   *
   * `score` delegates here and returns `hits`, so there is ONE implementation of the statistics and
   * the two entry points cannot drift into disagreeing about a document's score.
   */
  scoreWithStatistics(query: string, admitted: ReadonlySet<string>, limit?: number, tieBreak?: Bm25TieBreak): Bm25Scoring;
}

/** Orders two document ids whose BM25 scores are equal; 0 leaves them to the text order of the ids. */
export type Bm25TieBreak = (left: string, right: string) => number;

/**
 * Tokenisation law, shared by documents and queries.
 *
 * Identical to `stores/memory.ts`'s `tokenize` on purpose (both are `lexicalTokens`): two different
 * tokenisers in one ranking stack means the keyword leg and the BM25 leg disagree about what a term
 * IS, and every comparison between their scores becomes meaningless. Unicode-aware; ASCII text
 * tokenizes as it always did.
 */
export function bm25Tokenize(value: string): string[] {
  return lexicalTokens(value);
}

const ASCII_WORD = /^[a-z0-9_]+$/u;

/** The BM25 leg's stemmed alphabet, shared with the store keyword leg (`keywordStem`): one stemmer, two consumers. */
export function stemLexicalToken(token: string): string {
  return ASCII_WORD.test(token) ? porterStem(token) : token;
}

function stemmedTokens(value: string): string[] {
  return lexicalTokens(value).map(stemLexicalToken);
}

interface DocumentEntry {
  readonly length: number;
  readonly terms: ReadonlyMap<string, number>;
}

/**
 * Creates a mutable in-memory BM25 index with query statistics restricted to admitted ids.
 * Uses default k1/b constants and no stemming unless stem is true; adding an existing id replaces it.
 */
export function createBm25Index(options: Bm25Options = {}): Bm25Index {
  const k1 = options.k1 ?? BM25_K1;
  const b = options.b ?? BM25_B;
  const tokenize = options.stem === true ? stemmedTokens : bm25Tokenize;
  const documents = new Map<string, DocumentEntry>();
  /** term → (docId → term frequency). The posting list. */
  const postings = new Map<string, Map<string, number>>();

  function removeDocument(id: string): boolean {
    const entry = documents.get(id);
    if (entry === undefined) {
      return false;
    }
    for (const term of entry.terms.keys()) {
      const posting = postings.get(term);
      if (posting === undefined) {
        continue;
      }
      posting.delete(id);
      if (posting.size === 0) {
        postings.delete(term);
      }
    }
    documents.delete(id);
    return true;
  }

  /**
   * The ONE implementation of the query-time statistics; both entry points return a view of it.
   *
   * A closure rather than a method reached through `this`, so a destructured
   * `const { score } = index` behaves identically to `index.score` — and so `score` cannot come to
   * mean something different from `scoreWithStatistics` by anyone overriding one of them.
   */
  function scoreQuery(query: string, admitted: ReadonlySet<string>, limit?: number, tieBreak?: Bm25TieBreak): Bm25Scoring {
    const queryTerms = [...new Set(tokenize(typeof query === "string" ? query : ""))];
    if (queryTerms.length === 0 || admitted.size === 0) {
      return { hits: [], ceiling: 0, earnableTerms: 0, distinctRarities: 0 };
    }

    // Corpus statistics over the ADMITTED set only. This loop is the tenant boundary.
    let totalLength = 0;
    let admittedCount = 0;
    for (const id of admitted) {
      const entry = documents.get(id);
      if (entry !== undefined) {
        totalLength += entry.length;
        admittedCount += 1;
      }
    }
    if (admittedCount === 0) {
      return { hits: [], ceiling: 0, earnableTerms: 0, distinctRarities: 0 };
    }
    const avgdl = totalLength / admittedCount;

    const scores = new Map<string, { score: number; matched: string[] }>();
    // The largest score this query could yield over this admitted set — see {@link Bm25Scoring}.
    // Accumulated in the SAME loop as the scores, off the SAME `idf`, so the bound and the values it
    // bounds can never be computed from different statistics.
    let ceiling = 0;
    // The rarities this corpus actually assigned, as integer `df` — see `distinctRarities`. Collected
    // in the same loop for the same reason.
    const rarities = new Set<number>();
    let earnableTerms = 0;
    for (const term of queryTerms) {
      const posting = postings.get(term);
      if (posting === undefined) {
        continue;
      }
      // df over the admitted set. A document another tenant owns contributes nothing, so it cannot
      // move this tenant's IDF.
      let df = 0;
      for (const id of posting.keys()) {
        if (admitted.has(id)) {
          df += 1;
        }
      }
      if (df === 0) {
        continue;
      }
      // Robertson/Sparck-Jones IDF with the +1 smoothing that keeps a term present in EVERY
      // admitted document at a small positive weight rather than exactly zero — a term everyone
      // has is weak evidence, not anti-evidence.
      const idf = Math.log(1 + (admittedCount - df + 0.5) / (df + 0.5));
      ceiling += idf;
      rarities.add(df);
      earnableTerms += 1;
      for (const [id, frequency] of posting) {
        if (!admitted.has(id)) {
          continue;
        }
        const entry = documents.get(id);
        if (entry === undefined) {
          continue;
        }
        const normalized = avgdl === 0 ? 1 : entry.length / avgdl;
        const contribution = (idf * (frequency * (k1 + 1))) / (frequency + k1 * (1 - b + b * normalized));
        const existing = scores.get(id);
        if (existing === undefined) {
          scores.set(id, { score: contribution, matched: [term] });
        } else {
          existing.score += contribution;
          existing.matched.push(term);
        }
      }
    }

    const hits = [...scores.entries()]
      .map(([id, value]): Bm25Hit => ({
        id,
        score: Number(value.score.toFixed(6)),
        matchedTerms: value.matched.sort()
      }))
      .sort((a, b2) => b2.score - a.score || tieBreak?.(a.id, b2.id) || a.id.localeCompare(b2.id));
    return {
      hits: limit === undefined ? hits : hits.slice(0, limit),
      ceiling,
      earnableTerms,
      distinctRarities: rarities.size
    };
  }

  return {
    add(id, text) {
      if (typeof id !== "string" || id.length === 0) {
        return;
      }
      removeDocument(id);
      const tokens = tokenize(typeof text === "string" ? text : "");
      const terms = new Map<string, number>();
      for (const token of tokens) {
        terms.set(token, (terms.get(token) ?? 0) + 1);
      }
      documents.set(id, { length: tokens.length, terms });
      for (const [term, frequency] of terms) {
        let posting = postings.get(term);
        if (posting === undefined) {
          posting = new Map<string, number>();
          postings.set(term, posting);
        }
        posting.set(id, frequency);
      }
    },

    remove(id) {
      return removeDocument(id);
    },

    has(id) {
      return documents.has(id);
    },

    ids() {
      return [...documents.keys()];
    },

    get size() {
      return documents.size;
    },

    score(query, admitted, limit, tieBreak) {
      // The older, narrower view of {@link scoreQuery} — byte-identical for every caller that only
      // wants the ranking, which is why this stayed rather than being replaced.
      return scoreQuery(query, admitted, limit, tieBreak).hits;
    },

    scoreWithStatistics(query, admitted, limit, tieBreak) {
      return scoreQuery(query, admitted, limit, tieBreak);
    }
  };
}
