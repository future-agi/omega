// MemoryConnectorSource: the content (`text` or `bytes`) plus what the transport knows about it.
// The hints decide which connector reads it; a source no connector accepts is refused.
import { resolveMemoryConnector, type MemoryConnectorSource } from "@omega/memory";

const csv = "vendor,terms\nKestrel,net 30\nEbro,net 60\nAcme,net 10";
const uri = "https://erp.example.com/export?id=7"; // no extension in the path

export async function main() {
  const read = (source: MemoryConnectorSource) => {
    try {
      const connector = resolveMemoryConnector(source);
      const parse = connector.parse(source);
      const first = parse.segments[0]?.text.split("\n")[0];
      return `${connector.id} "${parse.title}": ${first}`;
    } catch (error) {
      return (error as { code: string }).code;
    }
  };
  const bytes = new TextEncoder().encode("Original upload.");
  return {
    uriOnly: read({ uri, text: csv }), // (1)
    mediaType: read({ uri, text: csv, mediaType: "text/csv" }), // (2)
    filename: read({ uri, text: csv, filename: "vendors.csv" }), // (3)
    textFirst: read({ uri: "file:///notes.txt", text: "Edited copy.", bytes }), // (4)
    bytesOnly: read({ uri: "file:///notes.txt", bytes }),
    neither: read({ uri: "file:///notes.txt" }), // (5)
    pdfAsText: read({ uri: "file:///terms.pdf", text: "%PDF-1.4 ..." }) // (6)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
