// Tutorial "Extract structured data from a pile of documents", step 3: every file in a folder, a
// few at a time. A file that fails does not stop the others, and the good ones become a CSV table.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  createProviderFromModel,
  runWideResearch,
  type ModelProvider,
  type WideResearchItemResult
} from "@future-agi/omega-core";
import { createExtractor, DOCUMENTS, type CheckedInvoice } from "./01-one-invoice.ts";
import { extractWithRepair, type DocumentInput, type Extractor } from "./02-repair.ts";

/** Which files in a folder are documents, and what each one is sent to the model as. */
export interface DocumentReader {
  accepts(file: string): boolean;
  read(path: string): Promise<DocumentInput>;
}

export const textFiles: DocumentReader = {
  accepts: (file) => file.endsWith(".txt"),
  read: (path) => readFile(path, "utf8")
};

/** The PDFs in a folder that a reader does not accept: they are named, not dropped without a word. */
export async function skippedFiles(folder: string, reader: DocumentReader): Promise<string[]> {
  return (await readdir(folder)).filter((file) => /\.pdf$/i.test(file) && !reader.accepts(file)).sort();
}

export async function extractFolder(app: Extractor, folder: string, reader = textFiles) {
  for (const file of await skippedFiles(folder, reader)) {
    console.log(`skipped ${file}: this reader takes text and images; convert the PDF with pdftotext or pdftoppm`);
  }
  const files = (await readdir(folder)).filter((file) => reader.accepts(file)).sort();
  return runWideResearch({
    items: files,
    concurrency: 4, // (1)
    worker: async (file) => extractWithRepair(app, await reader.read(join(folder, file))) // (2)
  });
}

type Extracted = WideResearchItemResult<string, { invoice: CheckedInvoice; repairs: number }>;

const COLUMNS = [
  "vendor", "invoiceNumber", "issueDate", "currency", "total", "totalMatches"
] as const;
const cell = (value: unknown) =>
  /[",\n]/.test(String(value)) ? `"${String(value).replaceAll('"', '""')}"` : String(value);

/** One CSV row per extracted invoice, in file order. Failed files have no row. */
export function toCsv(results: readonly Extracted[]): string {
  const rows = results.flatMap((result) =>
    result.ok ? [[result.item, ...COLUMNS.map((column) => result.output!.invoice[column])]] : []);
  return [["file", ...COLUMNS], ...rows].map((row) => row.map(cell).join(",")).join("\n") + "\n";
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  folder = DOCUMENTS,
  table = ".omega/extract-documents/invoices.csv"
) {
  const app = createExtractor(provider);
  const report = await extractFolder(app, folder);
  console.log(`${report.total} files: ${report.succeeded} extracted, ${report.failed} failed`);
  for (const { item, ok, output, error } of report.results) { // (1)
    if (!ok) console.log(`failed: ${item}: ${error}`);
    else if (output!.repairs > 0) console.log(`extracted after a repair: ${item}`);
    else if (!output!.invoice.totalMatches) console.log(`total differs from its lines: ${item}`);
  }
  await mkdir(dirname(table), { recursive: true });
  await writeFile(table, toCsv(report.results)); // (2)
  console.log(`wrote ${report.succeeded} rows to ${basename(table)}`);
  return report;
}

if (process.argv[1] === import.meta.filename) {
  const { pathFromCommandLine, providerFromCommandLine } = await import("./model.ts");
  await main(providerFromCommandLine(), pathFromCommandLine()); // run it on a real model
}
