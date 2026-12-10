// The output block under the diff example: runs diff.ts (no model, no network) and prints the diff,
// the summary's fields and the stored label. Ids, fingerprints and dates change on every run, so the
// script prints field names, not their values.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./diff.ts";

export async function main(): Promise<string[]> {
  const { diff, summary, stored } = await example();
  return [
    `changed: ${diff.changed}`,
    ...diff.changes.map((change) => `  ${change.path} ${change.status}: ${JSON.stringify(change.before)} -> ${JSON.stringify(change.after)}`),
    `summary fields: ${Object.keys(summary).join(", ")}`,
    `stored label: ${stored.label}, template kept: ${typeof stored.template === "string"}`
  ];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
