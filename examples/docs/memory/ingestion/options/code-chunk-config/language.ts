// CodeChunkConfig: the code chunker's token budget and `language`. "python" follows indentation;
// any other value, or none, follows braces.
import { chunkCodeDocument, type MemoryDocument } from "@omega/memory";

const source = (fileName: string, text: string): MemoryDocument => ({
  id: fileName,
  fileName,
  text,
  binding: { scope: "workspace", workspaceId: "acme" },
  provenance: { sourceUri: `file:///${fileName}`, channel: "upload", actor: "ops" }
});

const python = source(
  "fees.py",
  "def fee(total):\n    return total * 0.02\n\ndef tax(total):\n    return total * 0.2\n"
);
const budget = { targetTokens: 50, maxTokens: 100 };

export async function main() {
  const texts = (doc: MemoryDocument, language?: string) =>
    chunkCodeDocument(doc, { ...budget, ...(language ? { language } : {}) }).map((chunk) =>
      chunk.text.replaceAll("\n", " | ")
    );
  return {
    asPython: texts(python, "python"), // (1)
    asBraces: texts(python) // (2)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
