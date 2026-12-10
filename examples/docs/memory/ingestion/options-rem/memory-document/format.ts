// MemoryDocument: `format` declares the structure and is trusted; `fileName` is a hint that is
// checked against the body. With neither, the content is sniffed.
import { InMemoryMemoryStore, ingestMemoryDocument, type MemoryDocument } from "@omega/memory";

const text = "vendor,terms\nKestrel,net 30\nEbro,net 60\nAcme,net 10";
const binding = { scope: "workspace", workspaceId: "ops" } as const;
const provenance = { sourceUri: "upload://7f3a", channel: "upload", actor: "ops" };

export async function main() {
  const detect = async (hints: Partial<MemoryDocument>) => {
    try {
      const store = new InMemoryMemoryStore();
      const receipt = await ingestMemoryDocument(
        { id: "vendors", text, binding, provenance, ...hints },
        { store }
      );
      return `${receipt.format} (${receipt.formatEvidence})`;
    } catch (error) {
      return (error as { code: string }).code;
    }
  };
  return {
    sniffed: await detect({}), // (1)
    declared: await detect({ format: "prose" }), // (2)
    fileName: await detect({ fileName: "vendors.txt" }), // (3)
    wrongHint: await detect({ fileName: "vendors.json" }), // (4)
    wrongFormat: await detect({ format: "json" }) // (5)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
