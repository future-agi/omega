// browser_dom_query against the fixture's /people page: four visible people cards and one hidden
// card, each with a profile link and a team.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  const lines: string[] = [];
  try {
    await browser.open({ url: new URL("/people", site).href });
    const engines = await browser.domQuery({
      selector: "li.person", // (1)
      fields: [
        { name: "name", selector: "a.name", source: "text" }, // (2)
        { name: "profile", selector: "a.name", source: "href" }, // (3)
        { name: "team", selector: ".team", source: "text" },
        { name: "id", source: "id" } // (4)
      ],
      where: [{ field: "team", equalsAny: ["Engines"] }], // (5)
      maxRows: 1 // (6)
    });
    lines.push(
      `cards: ${engines.totalCandidates} match the selector, ${engines.visibleCandidates} visible`,
      `team Engines: ${engines.matchedRows} matched, ${engines.returnedRows} returned, ` +
        `complete ${engines.complete}`,
      `row: ${JSON.stringify(engines.rows[0])}`,
      `warning: ${engines.warnings.join(" ")}`
    );
    const team = [{ name: "team", selector: ".team", source: "text" as const }];
    const exact = await browser.domQuery({
      selector: "li.person",
      fields: team,
      where: [{ field: "team", equalsAny: ["engines"] }] // (7)
    });
    const loose = await browser.domQuery({
      selector: "li.person",
      fields: team,
      where: [{ field: "team", containsAny: ["engine", "compiler"], caseSensitive: false }]
    });
    lines.push(
      `equalsAny ["engines"]: ${exact.matchedRows} rows`,
      `containsAny ["engine", "compiler"], caseSensitive false: ${loose.matchedRows} rows`
    );
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
