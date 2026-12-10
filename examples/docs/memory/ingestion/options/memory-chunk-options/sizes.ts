// MemoryChunkOptions: `targetTokens` (the size a chunk is filled to), `maxTokens` (the size no
// chunk may pass) and `overlapTokens` (text repeated from the end of one chunk at the start of the next).
import { chunkMemoryDocument, type MemoryDocument } from "@omega/memory";

const sentences = Array.from({ length: 12 }, (_, i) => `Clause ${i + 1} sets one payment rule.`);
const terms: MemoryDocument = {
  id: "terms",
  text: sentences.join("\n\n"), // twelve short paragraphs, no headings
  binding: { scope: "workspace", workspaceId: "acme" },
  provenance: { sourceUri: "file:///terms.txt", channel: "upload", actor: "legal" }
};

export async function main() {
  const defaults = chunkMemoryDocument(terms); // (1)
  const small = chunkMemoryDocument(terms, { targetTokens: 20, maxTokens: 40, overlapTokens: 0 });
  const overlapping = chunkMemoryDocument(terms, {
    targetTokens: 20,
    maxTokens: 40,
    overlapTokens: 8
  });
  return {
    defaults: defaults.length,
    small: small.map((chunk) => chunk.text.split("\n\n").length), // (2)
    overlapStart: overlapping[1]?.text.split("\n\n")[0] // (3)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
