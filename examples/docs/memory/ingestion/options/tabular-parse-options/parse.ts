// TabularParseOptions: `delimiter` forces the field separator instead of sniffing it, and
// `tableName` names the table in each row's label and heading path.
import { tabularConnector } from "@omega/memory";

const text = "region|revenue\nEU|4,100\nUS|5,200\n";
const source = { uri: "file:///exports/q3-export.csv", text };

export async function main() {
  const sniffed = tabularConnector().parse(source); // (1)
  const named = tabularConnector({ delimiter: "|", tableName: "revenue by region" }).parse(source);
  const wrong = tabularConnector({ delimiter: "," }).parse(source); // (2)
  return {
    sniffed: sniffed.segments.map((segment) => segment.unit.label),
    sniffedFormat: sniffed.sourceFormat,
    named: named.segments.map((segment) => `${segment.unit.label}: ${segment.text}`), // (3)
    wrong: wrong.segments[0]?.text
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
