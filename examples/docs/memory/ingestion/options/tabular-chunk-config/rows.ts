// TabularChunkConfig: calling the table chunker directly. Every field is required: the token
// budget, the delimiter of the rows, and the format label written on each chunk.
import { chunkTabularDocument, type MemoryDocument } from "@omega/memory";

const stock: MemoryDocument = {
  id: "stock",
  text: "sku;site;units\nA-1;Porto;40\nA-2;Porto;12\nA-3;Lyon;7\n",
  binding: { scope: "workspace", workspaceId: "acme" },
  provenance: { sourceUri: "file:///stock.csv", channel: "upload", actor: "ops" }
};

export async function main() {
  const oneRowEach = chunkTabularDocument(stock, {
    targetTokens: 12, // (1)
    maxTokens: 40,
    delimiter: ";", // (2)
    format: "csv" // (3)
  });
  const packed = chunkTabularDocument(stock, {
    targetTokens: 200,
    maxTokens: 400,
    delimiter: ";",
    format: "csv"
  });
  return {
    oneRowEach: oneRowEach.map((chunk) => chunk.text.split("\n").at(-1)),
    packed: packed.map((chunk) => chunk.text)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
