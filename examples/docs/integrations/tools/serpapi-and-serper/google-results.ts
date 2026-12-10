// Serper and SerpApi: Google results for web_search. A key alone selects each provider. A stand-in
// fetch answers in each vendor's own JSON format and records the request, so nothing leaves the process.
import { createDefaultWebSearchTool, type SearchFetch, type ToolExecutionContext } from "@omega/core";

const ANSWER = { title: "Node.js test runner", link: "https://nodejs.org/api/test.html", snippet: "node:test is stable since Node.js 20." };
const NEXT = { title: "Node.js 18 is now available", link: "https://nodejs.org/en/blog/announcements/v18-release-announce", snippet: "Adds an experimental test runner." };

// Each vendor's reply, in its own format. The answer box comes with the organic results.
const REPLIES: Record<string, unknown> = {
  "google.serper.dev": { answerBox: ANSWER, organic: [{ ...ANSWER, date: "3 days ago" }, NEXT] },
  "serpapi.com": {
    search_metadata: { status: "Success" },
    answer_box: { title: ANSWER.title, link: ANSWER.link, answer: "node:test, stable since Node.js 20" },
    organic_results: [{ ...ANSWER, date: "3 days ago" }, NEXT]
  }
};

export async function main() {
  const lines: string[] = [];
  const context = {} as ToolExecutionContext;
  for (const env of [{ SERPER_API_KEY: "placeholder-key" }, { SERPAPI_API_KEY: "placeholder-key" }]) {
    const requests: string[] = [];
    const fetchImpl: SearchFetch = async (url, init) => {
      const host = new URL(url).host;
      const shown = url.replace(/api_key=[^&]*/, "api_key=<key>");
      requests.push(`${init?.method ?? "GET"} ${shown}${init?.body ? ` ${init.body}` : ""}`); // (1)
      const text = JSON.stringify(REPLIES[host]);
      return { ok: true, status: 200, json: async () => JSON.parse(text) as unknown, text: async () => text };
    };
    const tool = createDefaultWebSearchTool({ env, fetchImpl }); // (2)
    const found = (await tool.execute({ query: "node test runner", count: 3 }, context)) as { backend: string; results: Array<{ title: string; url: string; snippet: string }> };
    lines.push(`${Object.keys(env)[0]} -> ${found.backend}`);
    lines.push(`  ${requests[0]}`);
    lines.push(`  ${found.results.length} results; first: ${found.results[0]?.title} (${found.results[0]?.url})`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
