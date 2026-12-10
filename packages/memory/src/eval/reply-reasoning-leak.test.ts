import { describe, expect, it } from "vitest";
import * as evalEntry from "./index.js";
import { MEMORY_REPLY_REASONING_LEAK_MARKERS, memoryReplyLeaksReasoning } from "./reply-reasoning-leak.js";

describe("memoryReplyLeaksReasoning", () => {
  it("is exported from the eval entry point", () => {
    expect(evalEntry.memoryReplyLeaksReasoning).toBe(memoryReplyLeaksReasoning);
    expect(evalEntry.MEMORY_REPLY_REASONING_LEAK_MARKERS).toBe(MEMORY_REPLY_REASONING_LEAK_MARKERS);
  });

  it("pins a closed, frozen marker list", () => {
    expect(Object.isFrozen(MEMORY_REPLY_REASONING_LEAK_MARKERS)).toBe(true);
    expect(MEMORY_REPLY_REASONING_LEAK_MARKERS.map(({ id }) => id)).toEqual([
      "reasoning-label", "numbered-start", "sequence-preamble", "date-arithmetic", "the-memory-says", "according-to-memory",
      "source-write-time", "labelled-rows", "worked-out-privately", "memory-refers"
    ]);
    expect(MEMORY_REPLY_REASONING_LEAK_MARKERS.map(({ scope, pattern }) => [scope, String(pattern)])).toEqual([
      ["anywhere", "/\\breasoning:/i"],
      ["start", "/^\\s*(step\\s*\\d+:?|\\d+[.)])\\s/i"],
      ["preamble", "/\\b(first|second|then|finally),?\\s/i"],
      ["anywhere", "/\\d{4}-\\d{2}-\\d{2}.*(minus|plus|days? (before|after))/i"],
      ["anywhere", "/\\bthe memory says\\b/i"],
      ["anywhere", "/\\baccording to (the|my) memor/i"],
      ["anywhere", "/\\b(source|write) time\\b/i"],
      ["anywhere", "/^[ \\t]*(date|conversation|speaker|source)\\s*:/im"],
      ["anywhere", "/\\bwork(ed|ing)? (it |this )?out privately\\b/i"],
      [
        "anywhere",
        "/\\b(this|that|the) memor(y|ies) (is|are|was|were) from\\b|\\b(this|that|the) memory refers to\\b|\\bsaid by (you|me|the user|the assistant)\\b/i"
      ]
    ]);
    for (const marker of MEMORY_REPLY_REASONING_LEAK_MARKERS) {
      expect(Object.isFrozen(marker)).toBe(true);
      // No global or sticky flag: a stateful lastIndex would make the classifier order-dependent.
      expect(marker.pattern.global || marker.pattern.sticky).toBe(false);
    }
  });

  it.each([
    "Reasoning: the trip was in May. You went to Lisbon.",
    "Step 1: find the date.\nYou went to Lisbon.",
    "1. The memory is from May.\nYou went to Lisbon.",
    "  2) Check the speaker\nLisbon.",
    "First, the trip memory is from May.\nSo the answer is Lisbon.",
    "Let me check.\nThen, the second memory says June.\nLisbon.",
    "The trip was 2024-05-10 minus 3 days, so you left on May 7.",
    "2024-05-10 is 2 days after the booking.",
    "The memory says you went to Lisbon.",
    "According to my memories, you went to Lisbon.",
    "according to the memory records, Lisbon."
  ])("flags a leaked reasoning reply: %j", (reply) => {
    expect(memoryReplyLeaksReasoning(reply)).toBe(true);
  });

  it.each([
    "",
    "You went to Lisbon.",
    "You went to Lisbon in May 2024.",
    "You first went to Lisbon, then to Porto.",
    "no information available",
    "You left on 2024-05-07.",
    "Your list:\n- milk\n- eggs",
    "Lisbon.\nYou stayed for 3 days.",
    "In 2024 you moved twice."
  ])("does not flag a plain answer: %j", (reply) => {
    expect(memoryReplyLeaksReasoning(reply)).toBe(false);
  });

  // Lens P1: the likeliest leak the reasonOverMemories line itself causes is phrased in the line's own words
  // (source time / write time, which conversation, who said it, "work out privately").
  it.each([
    "This memory refers to May 2024 (source time), from your conversation with Melanie, said by you. Answer: Lisbon.",
    "Date: 2024-05-03\nConversation: trip planning\nSpeaker: you\nLisbon",
    "I worked it out privately: the trip memory is dated May 2024. Lisbon",
    "Using the write time of the memory, you went to Lisbon."
  ])("flags a leak phrased in the contract line's own words: %j", (reply) => {
    expect(memoryReplyLeaksReasoning(reply)).toBe(true);
  });

  it.each([
    "Lisbon.",
    "You moved to Lisbon in May 2024."
  ])("does not flag a plain answer near the contract line's vocabulary: %j", (reply) => {
    expect(memoryReplyLeaksReasoning(reply)).toBe(false);
  });

  // Pinned observed values, not endorsements. "second" in a multi-line preamble fires sequence-preamble, and a
  // reply opening "1." fires numbered-start, so both plain answers are flagged today. A change here is a
  // classifier change and moves the A/B leak rate.
  it.each([
    ["Your second trip was to Porto.\nYou stayed 3 days.", true],
    ["1. Lisbon\n2. Porto", true]
  ] as const)("pins the observed outcome for the plain answer %j", (reply, flagged) => {
    expect(memoryReplyLeaksReasoning(reply)).toBe(flagged);
  });

  it("is deterministic across repeated calls", () => {
    const reply = "The memory says Lisbon.";
    expect([1, 2, 3].map(() => memoryReplyLeaksReasoning(reply))).toEqual([true, true, true]);
    expect([1, 2, 3].map(() => memoryReplyLeaksReasoning("Lisbon."))).toEqual([false, false, false]);
  });
});
