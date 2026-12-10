// Test plumbing, not shown on any page: a deterministic embedder with one dimension per concept in a
// small synonym table, so "who must sign the big bills" lands on the invoice rule with a cosine of 1
// although the two share no content word. Its id names its vector space: concept-v1.
import type { MemoryEmbedder } from "@omega/memory";

const CONCEPTS = [
  ["invoice", "invoices", "bill", "bills"],
  ["sign", "signature", "signs", "approve", "approval", "approves"],
  ["big", "large", "above"]
];

export const conceptEmbedder: MemoryEmbedder = {
  id: "concept-v1",
  embed(text) {
    const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
    return CONCEPTS.map((synonyms) => words.filter((word) => synonyms.includes(word)).length);
  }
};
