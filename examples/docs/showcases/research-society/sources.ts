// The web the research society reads: five pages about a city that does not exist, and two
// read-only tools over them. Nothing here touches the network. In your app, back the same two
// tools with your search provider and your page fetcher.
import { tool } from "@omega/core";

export interface Source {
  readonly url: string;
  readonly title: string;
  readonly publisher: string;
  readonly text: string;
}

export const SOURCES: readonly Source[] = [
  {
    url: "https://transit.norhaven.test/annual-report-2025",
    title: "Annual report 2025",
    publisher: "Norhaven Transit",
    text: "Norhaven Transit owns the Harbour depot and runs 120 diesel buses. " +
      "In 2025 a diesel bus cost 1.31 EUR per km to run. The six battery buses on trial " +
      "cost 0.92 EUR per km to run, energy and maintenance included."
  },
  {
    url: "https://voltbus.test/e12",
    title: "VoltBus E12: the battery bus built for winter",
    publisher: "VoltBus, a bus maker",
    text: "The VoltBus E12 keeps 95% of its range at -15 °C, so a battery bus no longer fears " +
      "winter. Heated battery packs come as standard. Order the E12 for your fleet today."
  },
  {
    url: "https://nordic-bus-trial.test/winter-2024",
    title: "Battery buses in winter: 2024 trial results",
    publisher: "Nordic Transport Research Institute",
    text: "Across 14 cities, battery buses lost 31% of their range at -15 °C. Cab heating used " +
      "most of the extra energy. Buses with a diesel cab heater lost 12%."
  },
  {
    url: "https://council.norhaven.test/depot-plan",
    title: "Harbour depot electrification plan",
    publisher: "Norhaven City Council",
    text: "A full battery fleet needs 40 overnight chargers at the Harbour depot. " +
      "The Harbour depot depends on the Eastside substation for power. " +
      "Building work takes 18 months."
  },
  {
    url: "https://grid.norhaven.test/eastside-2025",
    title: "Eastside substation capacity statement 2025",
    publisher: "Norhaven Grid",
    text: "Norhaven Grid owns the Eastside substation. The Eastside substation has 8 MW of spare " +
      "capacity. 40 overnight chargers draw about 6 MW."
  }
];

const words = (text: string) => text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];

/** The pages that share the most words with the query, best first: at most three. */
export function search(query: string) {
  const asked = new Set(words(query));
  return SOURCES.map((source) => ({
    source,
    score: words(`${source.title} ${source.text}`).filter((word) => asked.has(word)).length
  }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(({ source }) => ({
      url: source.url,
      title: source.title,
      publisher: source.publisher,
      snippet: `${source.text.slice(0, 80)}...`
    }));
}

export const webSearch = tool({
  name: "web_search",
  description: "Search the web. Returns up to three results: url, title, publisher and a snippet.",
  inputSchema: { query: "string" },
  annotations: { readOnly: true, risk: "low" }, // (1)
  execute: ({ query }: { query: string }) => ({ results: search(query) })
});

export const readSource = tool({
  name: "read_source",
  description: "Read the full text of a page, by the url a search result gave.",
  inputSchema: { url: "string" },
  annotations: { readOnly: true, risk: "low" },
  execute: ({ url }: { url: string }) => {
    const source = SOURCES.find((page) => page.url === url);
    if (source === undefined) throw new Error(`No page at ${url}.`); // (2)
    return { ...source };
  }
});
