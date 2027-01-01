// Tutorial "Extract structured data from a pile of documents", step 4: scanned invoices in the same
// folder. An image file is sent as an image part next to a line of text; the rest is unchanged.
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { createProviderFromModel, type ModelProvider } from "@future-agi/omega-core";
import { createExtractor, DOCUMENTS } from "./01-one-invoice.ts";
import { extractFolder, textFiles, type DocumentReader } from "./03-extract-a-folder.ts";

const IMAGE_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg"
};

export const textAndScans: DocumentReader = {
  accepts: (file) => textFiles.accepts(file) || extname(file).toLowerCase() in IMAGE_TYPES,
  read: async (path) => {
    const mimeType = IMAGE_TYPES[extname(path).toLowerCase()];
    if (mimeType === undefined) return textFiles.read(path);
    const data = (await readFile(path)).toString("base64"); // (1)
    return [
      { type: "text", text: "Extract the invoice in this image." },
      { type: "image", mimeType, data } // (2)
    ];
  }
};

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  folder = DOCUMENTS
) {
  const app = createExtractor(provider);
  const report = await extractFolder(app, folder, textAndScans); // (1)
  for (const { item, ok, output, error } of report.results) {
    const invoice = output?.invoice;
    const got = ok ? `${invoice!.invoiceNumber} ${invoice!.total} ${invoice!.currency}` : error;
    console.log(`${item.padEnd(24)} ${got}`);
  }
  return report;
}

if (process.argv[1] === import.meta.filename) {
  const { pathFromCommandLine, providerFromCommandLine } = await import("./model.ts");
  await main(providerFromCommandLine(), pathFromCommandLine()); // run it on a real model
}
