// The four built-in connectors, each parsing a file into segments. A connector does no I/O: you
// read the bytes, it decides what they mean. Nothing here writes to a store.
import { readFile } from "node:fs/promises";
import { htmlConnector, pdfConnector, tabularConnector, textConnector } from "@omega/memory";

const fixture = (name: string) => readFile(new URL(`./fixtures/${name}`, import.meta.url));

export async function tabular() {
  const bytes = await fixture("vendors.csv");
  const parse = tabularConnector().parse({ uri: "file:///vendors.csv", bytes }); // (1)
  return parse.segments.map((segment) => `${segment.unit.label} ${JSON.stringify(segment.text)}`);
}

export async function html() {
  const text = (await fixture("refund-policy.html")).toString("utf8");
  const parse = htmlConnector().parse({ uri: "https://acme.test/refunds", text }); // (2)
  return {
    sections: parse.segments.map((segment) => segment.headingPath?.join(" > ")),
    dropped: parse.dropped.map((drop) => drop.reason)
  };
}

export async function pdf() {
  const bytes = new Uint8Array(await fixture("supplier-terms.pdf"));
  const parse = pdfConnector().parse({ uri: "file:///supplier-terms.pdf", bytes }); // (3)
  return {
    pages: parse.segments.map((segment) => segment.unit.label),
    dropped: parse.dropped.map((drop) => `${drop.sample}: ${drop.reason}`)
  };
}

export async function text() {
  const bytes = await fixture("handbook.md");
  const parse = textConnector().parse({ uri: "file:///handbook.md", bytes }); // (4)
  return parse.segments.map((segment) => ({ ...segment.unit, format: parse.sourceFormat }));
}

export async function main() {
  return { tabular: await tabular(), html: await html(), pdf: await pdf(), text: await text() };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
