// The chunker picks itself from the document's structure: headings for prose, rows for a table,
// elements for JSON, definitions for code. The same call handles all four.
import { chunkMemoryDocument, type MemoryDocument } from "@omega/memory";

const doc = (fileName: string, text: string): MemoryDocument => ({
  id: fileName,
  fileName, // (1)
  text,
  binding: { scope: "workspace", workspaceId: "acme" },
  provenance: { sourceUri: `file:///${fileName}`, channel: "upload", actor: "ops" }
});

export function chunks(document: MemoryDocument) {
  return chunkMemoryDocument(document, { targetTokens: 12, maxTokens: 40, overlapTokens: 0 }).map(
    (chunk) => `${chunk.id} ${chunk.format}/${chunk.boundary} [${chunk.headingPath.join(" > ")}]`
  );
}

export const prose = () =>
  chunks(doc("notes.md", "# Pricing\n\nPlans cost 10 EUR.\n\n## Discounts\n\nSchools pay half."));

export const table = () =>
  chunks(doc("plans.csv", "plan,price\nBasic,10\nPro,30\nTeam,90\n"));

export const json = () =>
  chunks(doc("plans.json", '[{"plan":"Basic","price":10},{"plan":"Pro","price":30}]'));

export const code = () =>
  chunks(doc("price.ts", "export function price(plan: string) {\n  return plan ? 30 : 10;\n}\n"));

export async function main() {
  return { prose: prose(), table: table(), json: json(), code: code() };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
