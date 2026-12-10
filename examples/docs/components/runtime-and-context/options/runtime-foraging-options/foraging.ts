// RuntimeForagingOptions: when the agent searches, how results are ranked, and where findings go.
// The runtime calls forageIfNeeded once per tool turn; here it is called directly, with ports that
// stand in for a search API, a page reader, a relevance judge and a confidence check.
import { RuntimeForaging, type ForageFinding, type ForageInput, type RuntimeForagingOptions } from "@omega/core";

const RESULTS = [
  { title: "Status page", url: "https://status.example.com", snippet: "Payments API degraded since 09:12" },
  { title: "Forum thread", url: "https://forum.example.com/t/1", snippet: "Is the API down for anyone?" },
  { title: "Ad", url: "https://ads.example.com", snippet: "Buy uptime monitoring" }
];

export const searches: string[] = [];
const ports: Pick<RuntimeForagingOptions, "searchPort" | "fetchPort" | "relevanceJudge"> = {
  searchPort: {
    id: "search",
    search: async (query, opts) => { // (1)
      searches.push(`${query} (count ${opts?.count})`);
      return RESULTS.slice(0, opts?.count);
    }
  },
  fetchPort: {
    id: "reader",
    fetchPage: async (url) => ({ url, title: "Status", text: "Payments API: degraded. ETA 10:00.", truncated: false }) // (2)
  },
  relevanceJudge: {
    id: "judge",
    judge: async (_goal, item) => // (3)
      item.id.includes("ads.")
        ? { similarity: 0.1, informationValue: 0, reliability: 0.2, recommendation: "reject" }
        : { similarity: 0.9, informationValue: 0.8, reliability: item.id.includes("status.") ? 0.9 : 0.5, recommendation: "admit-full" }
  }
};

const unsure: ForageInput = { turn: 1, goal: "Is the payments API up?", fok: 0.2, query: "payments API status" };

export async function main() {
  const lines: string[] = [];
  const saved: ForageFinding[] = [];
  const foraging = new RuntimeForaging({
    ...ports,
    persist: (finding) => { saved.push(finding); }, // (4)
    forageBelowFok: 0.4, // (5)
    maxResults: 3,
    maxForagesPerRun: 1 // (6)
  });
  const confident = await foraging.forageIfNeeded({ ...unsure, fok: 0.7 });
  lines.push(`fok 0.7:  ${confident.reason}`);
  const first = await foraging.forageIfNeeded(unsure);
  lines.push(`fok 0.2:  ${first.reason}, ${first.findings.map((f) => `${f.title} ${f.scent.toFixed(2)}`).join("; ")}`);
  lines.push(`          saved ${saved.length}, page read: ${first.topPageText}`);
  const second = await foraging.forageIfNeeded({ ...unsure, turn: 2 });
  lines.push(`again:    ${second.reason}`);

  const asked = new RuntimeForaging({
    ...ports,
    metacognition: { id: "meta", assessConfidence: async () => ({ confidence: 0.9, rationale: "the status page was read" }) } // (7)
  });
  lines.push(`metacognition: ${(await asked.forageIfNeeded(unsure)).reason}`);
  lines.push(`searches: ${searches.join(" | ")}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
