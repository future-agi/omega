import { describe, expect, it } from "vitest";

import { InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "./types.js";

/**
 * Recall reproducibility. Two equivalent stores hold the same records (same content, scope, kind, tags),
 * written through the product API with fresh random ids, written at different instants and in a different
 * insertion order. A score tie was ordered by the store's insertion order, so the two stores served the
 * same tied block in two different orders, and a limit cut through that block kept different records.
 */

const WORDS = ["team", "deploy", "friday", "release", "window", "opens"] as const;
const PEOPLE = ["Alice", "Bob", "Carol", "Dave"] as const;
const PLACES = ["Paris", "Berlin", "Tokyo"] as const;
const RECORD_COUNT = 300;

/** The n-th arrangement of the same six words: many records with the same words, so ties are real. */
function arrangement(n: number): string {
  const pool = [...WORDS];
  const out: string[] = [];
  let rest = n;
  for (let size = pool.length; size > 0; size -= 1) {
    out.push(pool.splice(rest % size, 1)[0] as string);
    rest = Math.floor(rest / size);
  }
  return out.join(" ");
}

function contentOf(index: number): string {
  return `${PEOPLE[index % PEOPLE.length]} met ${PLACES[index % PLACES.length]} Falcon ${arrangement(index)}`;
}

/** A fixed permutation of 0..n-1 that is not the identity and not a reversal. */
function shuffled(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index).sort((a, b) => ((a * 7919) % count) - ((b * 7919) % count));
}

interface StoreOptions {
  readonly graph?: boolean;
  readonly lexical?: boolean;
}

async function build(order: readonly number[], options: StoreOptions): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore(options);
  for (const index of order) {
    await store.put({
      scope: "workspace",
      workspaceId: "w",
      content: contentOf(index),
      tags: index % 7 === 0 ? ["ops"] : [],
      importance: 0.5
    });
    if (index % 50 === 0) await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return store;
}

const identityOrder = Array.from({ length: RECORD_COUNT }, (_, index) => index);

const CASES: ReadonlyArray<readonly [string, MemoryRetrievalPolicy | undefined, StoreOptions]> = [
  ["the default recall", undefined, {}],
  ["termSpecificity off", { termSpecificity: false }, {}],
  ["keyword mode", { mode: "keyword" }, {}],
  ["keyword mode, termSpecificity off", { mode: "keyword", termSpecificity: false }, {}],
  ["hybrid mode", { mode: "hybrid" }, {}],
  ["rrf fusion", { mode: "hybrid", rankFusion: "rrf" }, {}],
  ["rrf fusion, graph and bm25 on", { mode: "hybrid", rankFusion: "rrf" }, { graph: true, lexical: true }],
  ["rrf fusion ranking tied legs by position", { mode: "hybrid", rankFusion: "rrf", rankFusionTies: "position" }, { graph: true, lexical: true }],
  ["graph and bm25 on", { mode: "hybrid" }, { graph: true, lexical: true }],
  ["join completion", { mode: "hybrid", joinCompletion: true }, {}],
  ["lexical association", { mode: "hybrid", lexicalAssociation: true }, {}],
  ["leg interleave", { mode: "hybrid", legInterleave: true }, {}],
  ["reply promotion", { mode: "hybrid", replyPromotion: true }, {}],
  ["context keys", { mode: "hybrid", contextKeys: true }, {}],
  ["gist rescue", { mode: "hybrid", gistRescue: true }, {}],
  ["supersession order and demotion", { mode: "hybrid", supersessionOrder: true, supersessionDemotion: true }, {}],
  ["deterministic selection rerank", { mode: "hybrid", selectionRerank: "deterministic-v1" }, {}],
  ["bounded query variants", { mode: "hybrid", boundedQueryVariants: "quality" }, {}],
  ["aggregate expansion", { mode: "hybrid", aggregateExpansion: true }, {}],
  ["answer-time selection input", { mode: "hybrid", answerTimeSelection: true }, {}],
  ["every option together", { mode: "hybrid", joinCompletion: true, lexicalAssociation: true, legInterleave: true, replyPromotion: true, contextKeys: true, supersessionOrder: true, selectionRerank: "deterministic-v1", rankFusion: "rrf", termSpecificity: false }, { graph: true, lexical: true }]
];

const queryFor = (retrieval: MemoryRetrievalPolicy | undefined, limit: number): MemoryQuery =>
  ({
    text: "Alice deploy friday Falcon",
    scopes: ["workspace"],
    workspaceId: "w",
    limit,
    ...(retrieval === undefined ? {} : { retrieval })
  }) as MemoryQuery;

/** What two equivalent stores must share: the content of each row, in order, with its score. */
const served = (rows: readonly MemorySearchResult[]): string[] =>
  rows.map((row: { record: MemoryRecord; score: number }) => `${row.record.content} @ ${row.score}`);

describe("recall reproducibility — equivalent stores serve the same candidates in the same order", () => {
  for (const [label, retrieval, storeOptions] of CASES) {
    it(`serves one order from two equivalent stores: ${label}`, async () => {
      const first = await build(identityOrder, storeOptions);
      const second = await build(shuffled(RECORD_COUNT), storeOptions);
      for (const limit of [100, 8]) {
        const query = queryFor(retrieval, limit);
        const left = served(await first.search(query));
        const right = served(await second.search(query));
        expect(left.length).toBe(limit);
        expect(right).toEqual(left);
      }
    });
  }
});
