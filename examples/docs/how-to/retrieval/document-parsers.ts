import {
  azureDocumentIntelligenceParser, llamaParseParser, parseDocumentFile, visionOcrParser,
  type DocumentParser, type LoadedDocument, type ModelProvider,
} from "@omega/core";

/** Read scans with a vision model; a PDF that already has text on every page skips the model. */
export function ocrParser(model: ModelProvider): DocumentParser {
  return visionOcrParser({ model, maxPages: 50, textFirst: true }); // (1)
}

/** Read scans with the LlamaParse hosted API; the key comes from your environment. */
export function hostedParser(apiKey: string, fetch?: typeof globalThis.fetch): DocumentParser {
  return llamaParseParser({ apiKey, ...(fetch === undefined ? {} : { fetch }), maxPolls: 60 }); // (2)
}

/** The same task on Azure AI Document Intelligence. */
export function azureParser(endpoint: string, apiKey: string): DocumentParser {
  return azureDocumentIntelligenceParser({ endpoint, apiKey, outputContentFormat: "markdown" });
}

/** Parse one scanned file and print the first line of each page. */
export async function main(path: string, parser: DocumentParser): Promise<LoadedDocument[]> {
  const docs = await parseDocumentFile(path, parser); // (3)
  for (const doc of docs) console.log(`p${doc.metadata.page}: ${doc.pageContent.split("\n")[0]}`);
  return docs;
}

if (process.argv[1] === import.meta.filename) {
  await main(process.argv[2] ?? "scan.pdf", hostedParser(process.env.LLAMA_CLOUD_API_KEY ?? ""));
}
