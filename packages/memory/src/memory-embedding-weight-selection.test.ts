import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import { DEFAULT_EMBEDDING_WEIGHT, memoryEmbeddingComponent } from "./embedding.js";
import type { MemoryQuery, MemoryRecord, MemoryScope } from "./types.js";

/**
 * THE SELECTION PROTOCOL FOR `DEFAULT_EMBEDDING_WEIGHT`, made executable.
 *
 * The value used to be a number chosen by argmax over a five-point grid, on all 1527 LoCoMo
 * questions, reported on the same 1527, at a sha that predated join completion. Nothing in the
 * repository could tell a later reader that, and nothing stopped the next person from moving it the
 * same way.
 *
 * **RE-SELECTED 2026-08-03 ON THE REPAIRED COSINE LEG.** 60 was chosen twice against an embedding
 * space that had no `task_type`, so every stored record was embedded in QUERY space. Same 13-point
 * grid, same fold (the CONVERSATION), same criterion (MRR@50), pre-registered and committed BEFORE the
 * run — `WEIGHT-RESWEEP-2026-08-03.md` §0 at `84f09c2c`, measured at `c2b3c485`. **Nine folds of ten
 * chose 120**, `conv-48` chose the adjacent runner-up 180, held-out MRR@50 0.5752, optimism +0.0021.
 * The control arm — identical probe, sha and corpora, `task_type` removed — puts the argmax back at
 * **60, all ten folds**, which is what makes the move attributable to that one field.
 *
 * This file exists so the protocol is a TEST rather than a paragraph. It pins four things:
 *
 *  1. the shipped value is the one the recorded selection produced, so moving it requires re-running
 *     the selection rather than editing a literal;
 *  2. the recorded selection is INTERNALLY CONSISTENT — a leave-one-out optimism of exactly zero is a
 *     claim about fold unanimity, and this asserts the biconditional in both directions. The previous
 *     record satisfied it on the unanimous branch; this one exercises the other branch, which is the
 *     first time that assertion has been load-bearing;
 *  3. the constant is what the primitive actually applies, and the per-store override actually
 *     overrides it — otherwise the escape hatch the doc comment offers a caller would be decorative;
 *  4. the override changes the ORDER and not merely the score, ACROSS THE MOVE THIS SELECTION MADE
 *     (60 → 120). An additive law over legs is a function of the legs' magnitudes; if this inversion
 *     ever stops happening then the weight has stopped being the thing that decides these rankings,
 *     and the constant needs re-deriving rather than re-documenting.
 *
 * The pre-registered rule also had a way for the constant NOT to ship, and `DERIVED` records that it
 * fired and lost: had the range-equalising value been within noise of the swept one it would have
 * shipped INSTEAD, on the principle that an unfittable mechanism at equal score beats a fitted
 * constant. It was not within noise — it lost at all four cutoffs, resolved, to BOTH 120 and 60.
 */

const TENANT = "ws-weight-selection";

/** The selection that produced the shipped value. Changing the constant must change this table too. */
const SELECTION = {
  benchmark: "LoCoMo, 1527 scorable questions, 10 conversations",
  protocol: "leave-one-conversation-out over {6,12,19,24,30,45,60,90,120,180,240,360,720}",
  criterion: "MRR@50 (cutoff-free)",
  embedder: "text-embedding-004 WITH task_type (RETRIEVAL_DOCUMENT / RETRIEVAL_QUERY)",
  folds: 10,
  foldsAgreeing: 9,
  dissentingFold: { conversation: "conv-48", weight: 180 },
  selected: 120,
  heldOut: 0.5752,
  optimism: 0.0021,
  /** The same protocol on the IMPAIRED leg, which is why the move is attributable to `task_type`. */
  controlSelected: 60,
  controlFoldsAgreeing: 10
} as const;

/**
 * The pre-registered escape from a fitted constant, and the measurement that closed it.
 *
 * `probes/omega-leg-range.mjs` derives the weight that would put the cosine addend on the lexical
 * leg's realised scale — a MEASUREMENT of the corpus, not a point on anyone's grid, and asserted
 * scale-invariant (identical derived at applied w=6 and w=60). The rule fixed before the run: if it
 * were unresolved against the swept value at all four cutoffs, IT would ship. It resolved, against.
 */
const DERIVED = {
  value: 32.3312,
  shipped: false,
  /** vs the swept 120, exact two-sided McNemar, n=1527: aWins/bWins of discordant. */
  versusSelected: {
    "@1": { delta: -0.0295, discordant: "81/36", p: 3.9e-5 },
    "@5": { delta: -0.0648, discordant: "125/26", p: 1.0e-16 },
    "@10": { delta: -0.072, discordant: "133/23", p: 5.1e-20 },
    "@50": { delta: -0.0491, discordant: "82/7", p: 2.4e-17 }
  }
} as const;

function record(content: string, extra: Partial<MemoryRecord> = {}) {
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

function query(text: string): MemoryQuery {
  return {
    text,
    scopes: ["workspace"] as MemoryScope[],
    limit: 50,
    workspaceId: TENANT,
    retrieval: { mode: "hybrid" }
  };
}

/** Vectors come from an exact marker, so the semantic leg's ordering is decided here and not by luck. */
function markerEmbedder(table: Readonly<Record<string, number[]>>) {
  return {
    id: "marker-weight-selection",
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

describe("DEFAULT_EMBEDDING_WEIGHT carries its selection protocol", () => {
  it("ships the value the recorded leave-one-conversation-out selection chose", () => {
    // Not a tautology: the literal below is the number in the RESWEEP record, and the constant is the
    // number the product runs. A future edit that moves one without the other fails here, which is the
    // only place in the tree that can notice.
    expect(DEFAULT_EMBEDDING_WEIGHT).toBe(SELECTION.selected);
    // The modal weight ships when the folds disagree — that rule was fixed before the run — so what a
    // reader needs is the MAJORITY and the dissenter, not a claim of unanimity.
    expect(SELECTION.foldsAgreeing).toBeGreaterThan(SELECTION.folds / 2);
    expect(SELECTION.foldsAgreeing).toBeLessThanOrEqual(SELECTION.folds);
    expect(SELECTION.dissentingFold.weight).not.toBe(SELECTION.selected);
    // An optimism of exactly 0 is a claim ABOUT unanimity, not an independent fact: held-out can only
    // equal in-sample when no fold picked anything else. Assert the biconditional in both directions,
    // so neither "0.0000 from folds that disagreed" nor "unanimous, yet somehow optimistic" can be
    // recorded here. The 2026-07-29 table satisfied the left branch; this one exercises the right.
    expect(SELECTION.optimism === 0).toBe(SELECTION.foldsAgreeing === SELECTION.folds);
    expect(SELECTION.optimism).toBeGreaterThan(0);
  });

  it("did not ship the DERIVED weight, and records the resolved margin that refused it", () => {
    // The pre-registered rule could have taken the constant out of the tree entirely. It is pinned
    // here so that a future editor who wants to ship a derived value has to show the same four cells
    // UNRESOLVED, rather than re-litigating whether deriving is nicer than choosing.
    expect(DERIVED.shipped).toBe(false);
    expect(DEFAULT_EMBEDDING_WEIGHT).not.toBe(DERIVED.value);
    for (const [cutoff, cell] of Object.entries(DERIVED.versusSelected)) {
      expect(cell.delta, `${cutoff}: the derived weight must be recorded as LOSING`).toBeLessThan(0);
      expect(cell.p, `${cutoff}: an unresolved cell would have shipped the derived value`).toBeLessThan(0.05);
    }
  });

  it("is the weight the primitive applies, and the per-call override replaces it", () => {
    const options = {
      queryEmbedding: [1, 0, 0],
      recordEmbeddings: new Map([["r", [1, 0, 0]]])
    };
    expect(memoryEmbeddingComponent("r", options).weighted).toBeCloseTo(DEFAULT_EMBEDDING_WEIGHT, 9);
    expect(memoryEmbeddingComponent("r", { ...options, weight: 180 }).weighted).toBeCloseTo(180, 9);
    // A record with no vector contributes nothing at ANY weight — the leg is additive, never a floor.
    expect(memoryEmbeddingComponent("missing", { ...options, weight: 180 }).weighted).toBe(0);
  });
});

describe("the store-level knob is live, and the move it just made is observable", () => {
  /**
   * `[SEM]` is the better semantic match and carries no query token; `[LEX]` carries all the lexical
   * mass and is semantically further away. Which one wins is therefore decided ENTIRELY by the
   * relative scale of the two legs — the defect the constant patches, in two records.
   */
  const build = async (embeddingWeight?: number) => {
    const store = new InMemoryMemoryStore({
      ...(embeddingWeight === undefined ? {} : { embeddingWeight }),
      // Cosines 0.93 and 0.90. The 0.03 gap is deliberately small: it is worth 1.8 points at the OLD
      // default of 60 and 3.6 at the new one, straddling `[LEX]`'s lexical advantage, so the inversion
      // lands strictly INSIDE the move this selection made rather than anywhere in the range.
      embedder: markerEmbedder({ "[SEM]": [0.93, 0.36756, 0], "[LEX]": [0.9, 0.43589, 0], drift: [1, 0, 0] })
    });
    await store.put(record("[SEM] the quarterly alignment notes"));
    await store.put(record("[LEX] drift drift drift drift drift log"));
    return store;
  };

  const orderAt = async (embeddingWeight?: number): Promise<string[]> =>
    (await (await build(embeddingWeight)).search(query("drift"))).map((hit) => hit.record.content.slice(0, 5));

  it("the shipped constant does not rank the way the constant it replaced did", async () => {
    // The load-bearing assertion of the whole re-sweep: 60 -> 120 is not a documentation change. If
    // this ever passes trivially (both orders equal) the weight has stopped deciding these rankings
    // and the doc comment's entire mechanism story is stale.
    expect(await orderAt(60)).not.toEqual(await orderAt(DEFAULT_EMBEDDING_WEIGHT));
  });

  it("the override still reaches past the shipped constant in both directions", async () => {
    expect(await orderAt(6)).toEqual(await orderAt(60));
    expect(await orderAt(180)).toEqual(await orderAt(DEFAULT_EMBEDDING_WEIGHT));
    expect(await orderAt(180)).not.toEqual(await orderAt(6));
  });

  it("an omitted weight is the shipped constant, not a third behaviour", async () => {
    expect(await orderAt(undefined)).toEqual(await orderAt(DEFAULT_EMBEDDING_WEIGHT));
  });
});
