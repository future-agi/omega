// Tutorial "Extract structured data from a pile of documents", step 5: score every field the
// extractor returns against labels a person checked. A wrong value that fits the schema passes
// every check before this one; only the labels catch it.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createProviderFromModel, type ModelProvider } from "@future-agi/omega-core";
import { createExtractor, DOCUMENTS, INSTRUCTIONS, type Invoice } from "./01-one-invoice.ts";
import { extractFolder } from "./03-extract-a-folder.ts";
import { textAndScans } from "./04-scanned-invoices.ts";

export const FIELDS = [
  "vendor", "invoiceNumber", "issueDate", "currency", "lineItems", "total"
] as const;

type Report = Awaited<ReturnType<typeof extractFolder>>;

export function scoreFields(report: Report, labels: Readonly<Record<string, Invoice>>) {
  const files = Object.keys(labels);
  const rows = FIELDS.map((field) => ({ field, right: 0, misses: [] as string[] }));
  for (const file of files) {
    const invoice = report.results.find((result) => result.item === file)?.output?.invoice; // (1)
    for (const row of rows) {
      const [got, label] = [invoice?.[row.field], labels[file]![row.field]];
      if (isDeepStrictEqual(got, label)) row.right += 1; // (2)
      else row.misses.push(`${file}: ${JSON.stringify(got)}, label ${JSON.stringify(label)}`);
    }
  }
  const right = rows.reduce((sum, row) => sum + row.right, 0);
  return { rows, files: files.length, score: right / (rows.length * files.length) };
}

/** The score a run needs to pass: 1 means every field of every labelled file. */
export const BAR = 1; // (1)

export const DATE_RULE = "Read a date such as 03/04/2026 day first unless the vendor is in the US.";

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  instructions = INSTRUCTIONS,
  folder = DOCUMENTS
) {
  const labels = JSON.parse(await readFile(join(folder, "labels.json"), "utf8"));
  const report = await extractFolder(createExtractor(provider, instructions), folder, textAndScans);
  const { rows, files, score } = scoreFields(report, labels);
  for (const row of rows) {
    const misses = row.misses.join("; ");
    console.log(`${row.field.padEnd(14)} ${row.right}/${files}  ${misses}`.trimEnd());
  }
  const passed = score >= BAR;
  console.log(`score ${score.toFixed(3)}, bar ${BAR}: ${passed ? "pass" : "fail"}`);
  return { rows, score, passed };
}

if (process.argv[1] === import.meta.filename) {
  const { pathFromCommandLine, providerFromCommandLine } = await import("./model.ts");
  const provider = providerFromCommandLine(); // run it on a real model
  const folder = pathFromCommandLine(); // a folder with its own labels.json, or the samples
  const { passed } = await main(provider, INSTRUCTIONS, folder);
  if (!passed) process.exitCode = 1; // (1)
}
