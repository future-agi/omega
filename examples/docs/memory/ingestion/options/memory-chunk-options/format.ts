// MemoryChunkOptions: `format` declares the structure instead of detecting it, and `formatAware:
// false` sends every document through the prose chunker.
import { chunkMemoryDocumentDetailed, type MemoryDocument } from "@omega/memory";

const prices: MemoryDocument = {
  id: "prices",
  text: "plan,price\nBasic,10\nPro,30\nTeam,90\n", // no file name, so the format is sniffed
  binding: { scope: "workspace", workspaceId: "acme" },
  provenance: { sourceUri: "upload://prices", channel: "paste", actor: "ops" }
};

const small = { targetTokens: 12, maxTokens: 40, overlapTokens: 0 };
const describe = (document: MemoryDocument, options = {}) => {
  const { chunks, detection } = chunkMemoryDocumentDetailed(document, { ...small, ...options });
  return `${detection.format} (${detection.evidence}): ${chunks.length} chunk(s)`;
};

export async function main() {
  return {
    detected: describe(prices), // (1)
    declared: describe(prices, { format: "prose" }), // (2)
    prose: describe(prices, { formatAware: false }) // (3)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
