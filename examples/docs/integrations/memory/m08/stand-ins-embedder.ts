// Test plumbing for the M08 retrieval-leg examples, never shown on a page: a deterministic embedder
// that maps words onto three concepts, so "who must sign the big bills" lands on the invoice rule
// although the two share no content word. It proves the embedding leg runs from vectors the
// backend stores; it says nothing about how well a real embedder understands text.
import type { MemoryEmbedder } from "@omega/memory";

const CONCEPTS = [
  ["invoice", "invoices", "bill", "bills"],
  ["sign", "signature", "signs"],
  ["big", "large", "above"]
];

export function conceptEmbedder(id = "concept-v1"): MemoryEmbedder {
  return {
    id,
    embed(text: string) {
      const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
      return CONCEPTS.map((synonyms) => words.filter((word) => synonyms.includes(word)).length);
    }
  };
}
