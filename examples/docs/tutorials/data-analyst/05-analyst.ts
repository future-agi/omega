// Step 5: the finished analyst, run from the command line. It loads a CSV, answers the question,
// keeps only charts whose figures match the data, and writes each chart as SVG and HTML.
//   node --import tsx examples/docs/tutorials/data-analyst/05-analyst.ts "<question>" [file.csv] [vendor:model]
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAgent, type ModelProvider } from "@future-agi/omega-core";
import { importCsv, SALES_CSV } from "./01-load-the-csv.ts";
import { analystInstructions, describeTable, printRun, runQuery } from "./02-ask-questions.ts";
import { chartStore } from "./03-draw-a-chart.ts";
import { drawChart, printChecks } from "./04-check-the-figures.ts";
import { isModelId, providerFromCommandLine } from "./model.ts";

export async function main(
  question = "How did each region do from January to June? Chart it.",
  csv = SALES_CSV,
  provider: ModelProvider = providerFromCommandLine(), // (1)
  out = ".omega/data-analyst"
) {
  const data = importCsv(csv, join(out, "data.sqlite"));
  const store = chartStore(provider, join(out, "charts"));
  const result = await runAgent(
    {
      name: "Data analyst",
      instructions: `${analystInstructions(data.table)} Draw charts with draw_chart.`,
      model: provider.id,
      tools: [describeTable(data), runQuery(data), drawChart(data, store, provider)]
    },
    question,
    { providers: [provider], maxTurns: 8 }
  );
  printRun(result);
  printChecks(result);
  const written = new Set<string>(); // two charts can share a title, so one file name must not be written twice
  for (const { id } of await store.list()) {
    for (const format of ["svg", "html"]) {
      const file = await store.export(id, format); // (2)
      const name = written.has(file.filename) ? `${id.slice(-6)}-${file.filename}` : file.filename;
      written.add(name);
      writeFileSync(join(out, name), file.bytes);
      console.log(`wrote ${name} (${file.mime})`);
    }
  }
  return { result, store };
}

/** The question, then the CSV file: the one argument after the question that is not a model id. */
export function commandLine(argv: readonly string[] = process.argv) {
  const [question, ...rest] = argv.slice(2);
  const files = rest.filter((arg) => !isModelId(arg));
  if (files.length > 1) throw new Error(`Pass one CSV file, not ${files.join(", ")}.`);
  const [csv] = files;
  if (csv !== undefined && !existsSync(csv)) throw new Error(`No CSV file at ${csv}.`);
  return { question, csv };
}

if (process.argv[1] === import.meta.filename) {
  const { question, csv } = commandLine();
  await main(question, csv);
}
