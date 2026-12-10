// PdfConnectorOptions: three budgets that bound the work one PDF may cost. Each can only be
// lowered: a value above the built-in ceiling is clamped to it.
import { readFile } from "node:fs/promises";
import { MemoryIngestError, pdfConnector } from "@omega/memory";

export async function main() {
  const file = new URL("../../fixtures/supplier-terms.pdf", import.meta.url);
  const bytes = new Uint8Array(await readFile(file));
  const source = { uri: "file:///contracts/supplier-terms.pdf", bytes }; // 1,303 bytes, 2 pages
  const attempt = (options: Parameters<typeof pdfConnector>[0]) => {
    try {
      return `${pdfConnector(options).parse(source).segments.length} page(s)`;
    } catch (error) {
      return (error as MemoryIngestError).message.split(". ")[0]; // (1)
    }
  };
  return {
    defaults: attempt({}),
    maxSourceBytes: attempt({ maxSourceBytes: 1_000 }), // (2)
    maxDecompressedBytes: attempt({ maxDecompressedBytes: 50 }), // (3)
    maxExtractedChars: attempt({ maxExtractedChars: 40 }), // (4)
    aboveTheCeiling: attempt({ maxSourceBytes: 1e12 }) // (5)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
