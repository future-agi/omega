// The skill library: an append-only archive of tools, found again by what they do, with a lineage
// between versions and an optional bias toward the ones that work.
import { createSkillLibrary, type MemoryEmbedder } from "@omega/core";

// A keyword embedder: one dimension per word it knows. Any MemoryEmbedder works here.
const WORDS = ["csv", "parse", "rows", "comma", "pdf", "text", "extract", "pages"];
const keywords: MemoryEmbedder = {
  embed: (text) => WORDS.map((word) => (text.toLowerCase().includes(word) ? 1 : 0))
};

export async function main(): Promise<string[]> {
  const lines: string[] = [];
  const library = createSkillLibrary(keywords, { applyPerfBias: true }); // (1)
  const base = { inputSchema: { type: "object" }, createdAtRef: "2026-10-01T00:00:00Z" };

  await library.append({ ...base, libraryKey: "parse_csv:v1", toolName: "parse_csv",
    description: "Parse comma separated CSV text into rows", implementationRef: "forge:parse_csv@1" });
  await library.append({ ...base, libraryKey: "pdf_text:v1", toolName: "pdf_text",
    description: "Extract the text of PDF pages", implementationRef: "forge:pdf_text@1" });
  const again = await library.append({ ...base, libraryKey: "parse_csv:v1", toolName: "parse_csv",
    description: "A second try under the same key", implementationRef: "forge:parse_csv@2" }); // (2)
  lines.push(`same key again: ${again.ok ? "appended" : again.reason}`);

  await library.append({ ...base, libraryKey: "parse_csv:v2", toolName: "parse_csv",
    description: "Parse comma separated CSV text into rows, quoted fields too",
    implementationRef: "forge:parse_csv@2", lineageParentKey: "parse_csv:v1" }); // (3)
  lines.push(`lineage: ${library.lineageOf("parse_csv:v2").map((entry) => entry.libraryKey).join(" -> ")}`);

  const ranked = async () => (await library.retrieveTopK("parse CSV rows", 2)) // (4)
    .map((hit) => `${hit.entry.libraryKey} ${hit.score.toFixed(2)}`).join(", ");
  lines.push(`before outcomes: ${await ranked()}`);
  library.recordPerf("parse_csv:v2", "failure", "run-1"); // (5)
  library.recordPerf("parse_csv:v2", "success", "run-2");
  library.recordPerf("parse_csv:v1", "success", "run-3");
  lines.push(`after outcomes: ${await ranked()}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
