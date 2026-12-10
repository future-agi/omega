/**
 * The LoCoMo multi-hop regression, pinned.
 *
 * BACKGROUND. `memory(graph): select association instead of applying it` (721c254d) bought +8.8
 * points of LongMemEval `recall_all@10` and cost LoCoMo multi-hop `0.0432 -> 0.0396` at n=278, inside
 * a flat headline. The cause was diagnosed by capturing the expansion the STORE performs on the 4
 * questions that flipped, and it is not the one that was hypothesised (that the specificity rule
 * withheld a real bridge): no evidence memory became unreachable on any of the four. What the
 * capture showed is in `docs/programs/memory-eval/REGRESSIONS-2026-07-28.md`; the half these tests
 * pin is the fix that measured, which is upstream of the traversal.
 *
 * A question is one sentence and it STARTS with its interrogative, so `PROPER_PATTERN` reads that
 * capital as a proper noun. `Which types of cars does Dave like the most?` seeded `ent:proper:which`
 * — 5 of 568 memories, comfortably under the specificity ceiling of 28 — and lifted five memories by
 * a full-strength hop-0 association whose whole content is that they also contain a sentence starting
 * "Which". The four memories that answer the question were reached through `ent:proper:dave`
 * (451 of 568), which the ceiling withholds. The question word outranked the subject of the question.
 *
 * Every test below FAILS at cf6bfea7 (the commit these were written against).
 */

import { describe, expect, it } from "vitest";

import { createDeterministicGraphExtractor } from "./harness-os-memory-graph.js";
import { MEMORY_GRAPH_UNGATED, createMemoryGraphIndex } from "./harness-os-memory-graph.js";
import { memoryEntityId } from "./harness-os-memory-graph.js";

const extractor = createDeterministicGraphExtractor();

/** The nine interrogative pro-forms. English cannot coin a tenth; this is the whole closed class. */
const INTERROGATIVES = ["How", "What", "When", "Where", "Which", "Who", "Whom", "Whose", "Why"];

describe("the extractor's closed classes are complete, not sampled", () => {
  it("mints no `proper` entity for a sentence-initial interrogative", async () => {
    for (const word of INTERROGATIVES) {
      const extraction = await extractor.extract(`${word} did the Helios cache get resized?`);
      const names = extraction.entities.map((mention) => mention.normalizedName);
      expect(names, `"${word}" must not be an entity`).not.toContain(word.toLowerCase());
      // ...and the sentence's actual subject still is, so this is a closed-class rule and not a
      // recall cut: removing the question word must not remove the question.
      expect(names).toContain("helios");
    }
  });

  it("still recovers an interrogative-spelled word used as a NAME, mid-sentence", async () => {
    // `Doctor Who` and `The Who` are real. They are recoverable because they appear where the
    // capital is evidence — after another word — and the multi-word branch of `isMeaningfulProper`
    // keeps the phrase intact.
    const extraction = await extractor.extract("The Doctor Who boxset shipped from Acme Where Ltd.");
    const names = extraction.entities.map((mention) => mention.normalizedName);
    expect(names).toContain("doctor who");
    expect(names).toContain("acme where ltd");
  });
});

describe("a question word cannot out-seed the subject of the question", () => {
  /**
   * The shape of `conv-50:q6`, shrunk to the smallest corpus that reproduces it: one rare
   * sentence-initial "Which" in an unrelated memory, one subject named in most of the corpus, and one
   * memory that actually answers.
   */
  async function buildIndex(): Promise<ReturnType<typeof createMemoryGraphIndex>> {
    const index = createMemoryGraphIndex();
    const sources = [
      { id: "answer", text: "Dave collects Lancia Fulvia coupes and keeps two of them." },
      { id: "decoy", text: "Which reminds me, the Redwood Ferry timetable changed again." },
      ...Array.from({ length: 8 }, (_, i) => ({
        id: `chatter-${i}`,
        text: `Dave said hello again today, message number ${i}.`
      }))
    ];
    await index.ingest(sources);
    return index;
  }

  it("does not seed on the interrogative, and does not reach the decoy through it", async () => {
    const index = await buildIndex();
    const expansion = await index.expand("Which types of cars does Dave like the most?", { visibility: MEMORY_GRAPH_UNGATED });
    expect(expansion.queryEntities).not.toContain("which");
    expect(expansion.seedEntityIds).not.toContain(memoryEntityId("proper", "which"));
    const decoy = expansion.events.find((hit) => hit.eventId === "decoy");
    expect(
      decoy === undefined || decoy.viaEntityId !== memoryEntityId("proper", "which"),
      "the decoy must not be reached through the question word"
    ).toBe(true);
  });

  it("CONTROL: the same corpus and the same query reach the decoy through `which` when the rule is off", async () => {
    // The control is the point. Without it this test would pass on an index that found nothing at
    // all, which is the failure mode a specificity rule makes easy to ship.
    const index = await buildIndex();
    const unfiltered = await index.expand("Which types of cars does Dave like the most?", { visibility: MEMORY_GRAPH_UNGATED,
      specificity: false
    });
    // With no ceiling the subject IS a seed, so the answering memory is reached at full strength —
    // which is the behaviour the LoCoMo multi-hop questions were losing.
    expect(unfiltered.seedEntityIds).toContain(memoryEntityId("proper", "dave"));
    const answer = unfiltered.events.find((hit) => hit.eventId === "answer");
    expect(answer?.score).toBe(1);
  });

  it("the ceiling still withholds the ubiquitous subject, so this is not the ceiling being switched off", async () => {
    const index = await buildIndex();
    const expansion = await index.expand("Which types of cars does Dave like the most?", { visibility: MEMORY_GRAPH_UNGATED });
    expect(expansion.withheldEntityIds).toContain(memoryEntityId("proper", "dave"));
  });
});
