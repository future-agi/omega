import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * EVERY FIELD ON `MemoryRetrievalPolicy` MUST BE READ BY THE SEARCH PATH.
 *
 * This layer has now shipped a measured retrieval capability that no caller could reach FOUR times:
 *
 *  - the embedding leg was opt-in and nothing switched it on; defaulting it was worth +0.0835 LME@10;
 *  - the BM25 leg was opt-in and nothing switched it on, one module over;
 *  - rank fusion was "implemented, exported and never called by the store" (`cf8cc72f`);
 *  - `legInterleave` was declared here and `interleaveRankings` exported while **nothing called it** —
 *    though a probe measured the reordering it would perform at single-hop@5 +0.0310, p=0.0073. It now
 *    reorders a store search (`stores/memory.ts`), so it carries no waiver below.
 *
 * Each was found by a person happening to notice, which is not a mechanism. The type system actively
 * works against noticing: an optional field that nothing reads compiles, exports, autocompletes for
 * the caller, and silently does nothing. A caller who sets it is not warned; they are ignored.
 *
 * So the declaration is the promise, and this is the check on it. A field on the policy asserts "the
 * search path honours this". If no source file reads it, that promise is false and this test fails.
 *
 * It deliberately does NOT check that a field WORKS — only that it is reachable. Reachability is what
 * kept being false, it is cheap to verify statically, and no measurement can be trusted until it
 * holds. A test asserting behaviour belongs beside each feature; this one asserts the wiring exists at
 * all, which is the thing four separate lanes each assumed.
 */

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * A field may be declared and unread ONLY with a reason that says why the search path is entitled to
 * ignore it. "It is not wired yet" is a defect, not a reason — record it as such and keep this red, or
 * delete the field so the type stops promising something.
 */
const DECLARED_UNREAD: ReadonlyArray<{ field: string; reason: string }> = [
  { field: "reasonOverMemories", reason: "An answer-contract switch read by @omega/core context assembly; assembly strips it from every store query, so search never sees it." },
  { field: "preferenceAnswerContract", reason: "An answer-contract switch read by @omega/core context assembly (gated by memoryQuestionAsksRecommendation); assembly strips it from every store query, so search never sees it." },
  { field: "jointAnswerSupport", reason: "An answer-gate switch read by @omega/core context assembly (non-strict gate only); assembly strips it from every store query, so search never sees it." },
  { field: "preferenceProfile", reason: "An assembly switch read by @omega/core context assembly (it adds a cited preference profile to the derived notes section); assembly strips it from every store query, so search never sees it." }
];

function policyFields(): string[] {
  const source = readFileSync(join(HERE, "types.ts"), "utf8");
  const start = source.indexOf("interface MemoryRetrievalPolicy");
  expect(start, "MemoryRetrievalPolicy must exist in types.ts").toBeGreaterThan(-1);
  const end = source.indexOf("\n}", start);
  const body = source.slice(start, end);
  const fields = [...body.matchAll(/^\s*readonly\s+([A-Za-z][A-Za-z0-9]*)\??:/gm)].map((m) => m[1]!);
  // If this ever returns a handful of fields, the regex has drifted and the test would pass
  // vacuously — the failure mode every static check of this shape has.
  expect(fields.length).toBeGreaterThan(15);
  return fields;
}

/** Every consumer of the policy that could honour a field, excluding tests and this file. */
function searchPathSources(): string[] {
  const files = [
    "stores/memory.ts",
    "stores/memory-store-guards.ts",
    "memory-selection-rerank.ts",
    "memory-echo-demotion.ts", // the demotion step of the store search reads echoDemotion
    "embedding.ts",
    "memory-lexical-recall.ts",
    "memory-join-completion.ts",
    "memory-explain-arithmetic.ts",
    "memory-selection.ts",
    "rank/index.ts",
    "rank/fusion.ts",
    "rank/resolution.ts",
    "rank/interleave.ts",
    "graph/graph.ts",
    "strategy/default-law.ts",
    // The search path plans each query (stores/memory.ts -> planMemoryRetrieval), and the planner hands the policy to
    // the shape classifier, which reads episodicContext.
    "strategy/plan.ts",
    "strategy/classify.ts",
    "strategy/query-variants.ts",
    "read/recall.ts"
  ];
  return files.map((f) => readFileSync(join(HERE, f), "utf8"));
}

describe("MemoryRetrievalPolicy reachability", () => {
  it("has no field that the search path declares and never reads", () => {
    const sources = searchPathSources();
    const waived = new Set(DECLARED_UNREAD.map((entry) => entry.field));

    const unread = policyFields().filter((field) => {
      if (waived.has(field)) return false;
      // `retrieval.foo`, `{ foo }` destructuring, or `options.foo` — any read of the name at all.
      // Deliberately permissive: this test is about a field being wired to NOTHING, and a loose
      // matcher that still catches four real defects is better than a strict one nobody trusts.
      const read = new RegExp(`\\b${field}\\b`);
      return !sources.some((source) => read.test(source));
    });

    expect(
      unread,
      `These MemoryRetrievalPolicy fields are declared and read by no source on the search path, so a ` +
        `caller who sets them is silently ignored. Wire them, delete them, or add them to ` +
        `DECLARED_UNREAD with a reason that is not "not wired yet".`
    ).toEqual([]);
  });

  it("keeps the waiver list honest — every waiver names a live field and gives a reason", () => {
    const fields = new Set(policyFields());
    for (const entry of DECLARED_UNREAD) {
      expect(fields, `waiver for a field that no longer exists: ${entry.field}`).toContain(entry.field);
      expect(entry.reason.length, `waiver for ${entry.field} needs a real reason`).toBeGreaterThan(30);
      expect(
        /not wired|todo|later|yet/i.test(entry.reason),
        `"${entry.reason}" restates the defect instead of justifying it`
      ).toBe(false);
    }
  });
});
