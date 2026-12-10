// browser_table_aggregate against the fixture's /sales page: a Region, Rep and Amount table paged
// in the page (three pages of four rows, with Previous and Next buttons and "Page n of 3"), and a
// second table of targets.
import {
  createOmegaPlaywrightBrowserToolsProvider,
  type OmegaBrowserTableAggregateResult
} from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  const lines: string[] = [];
  const report = (label: string, result: OmegaBrowserTableAggregateResult) => {
    const groups = result.groups.map((group) => `${group.key} ${group.value}`).join(", ");
    lines.push(`${label}: ${groups} (${result.pagesScanned} pages, complete ${result.complete})`);
  };
  try {
    await browser.open({ url: new URL("/sales", site).href });
    await browser.click({ text: "Next" }); // (1)
    report("sum Amount by Region", await browser.aggregateTable({
      groupByColumn: "Region",
      valueColumn: "Amount" // (2)
    }));
    report("current_page, by column index", await browser.aggregateTable({
      groupByColumn: 0,
      valueColumn: 2,
      scope: "current_page" // (3)
    }));
    const capped = await browser.aggregateTable({
      groupByColumn: "Region",
      valueColumn: "Amount",
      maxPages: 2 // (4)
    });
    report("maxPages 2", capped);
    lines.push(`  warning: ${capped.warnings.at(-1)}`);
    const east = await browser.aggregateTable({
      groupByColumn: "Region",
      operation: "count", // (5)
      rowQuery: {
        where: [{ column: "Region", equalsAny: ["east"], caseSensitive: false }], // (6)
        select: ["Rep", "Amount"],
        maxRows: 2
      }
    });
    report("count, rowQuery Region east", east);
    const rows = east.rowQuery!;
    lines.push(`  rows: ${JSON.stringify(rows.rows)}, ${rows.matchedRows} matched, ` +
      `${rows.returnedRows} returned, truncated ${rows.truncated}`);
    const targets = await browser.aggregateTable({
      tableIndex: 1, // (7)
      groupByColumn: "Region",
      valueColumn: "Target",
      scope: "current_page"
    });
    lines.push(`tableIndex 1: ${targets.columns.join(", ")}: ` +
      targets.groups.map((group) => `${group.key} ${group.value}`).join(", "));
    const noValue = await browser
      .aggregateTable({ groupByColumn: "Region" }) // (8)
      .then(() => "aggregated", (error: Error) => error.message);
    lines.push(`groupByColumn only: ${noValue}`);
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
