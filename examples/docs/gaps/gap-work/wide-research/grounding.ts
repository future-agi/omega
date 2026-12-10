// Orchestration "Wide research", citation grounding: a citation may only point at a page the sweep fetched.
// The fetch port is a plain function here, so nothing touches the network.
import { createFetchLedger, recordingWebFetchPort, runWideResearch, type WebFetchPort } from "@omega/core";

const PAGES: Record<string, string> = {
  "https://qdrant.example/licence": "Qdrant is released under the Apache 2.0 licence. The managed cloud has a free tier of 1 GB."
};
const pages: WebFetchPort = {
  id: "pages",
  fetchPage: async (url) => ({ url, title: "page", text: PAGES[url] ?? "", truncated: false })
};

export async function main() {
  const ledger = createFetchLedger(); // (1)
  const fetcher = recordingWebFetchPort(pages, ledger); // (2)
  const report = await runWideResearch({
    items: ["qdrant", "milvus"],
    grounding: { ledger, onUnfetched: "flag" }, // (3)
    worker: async (item) => {
      if (item === "qdrant") {
        await fetcher.fetchPage("https://qdrant.example/licence");
        return "Qdrant is released under the Apache 2.0 licence [https://qdrant.example/licence].";
      }
      return "Milvus is released under the Apache 2.0 licence [https://milvus.example/licence].";
    }
  });
  for (const result of report.results) console.log(`${result.item}: ${result.output}`);
  const g = report.citationGrounding!; // (4)
  console.log(`citations ${g.citations}, fetched ${g.fetchedRate}, supported ${g.supportRate}`);
  console.log(`never fetched: ${g.unfetchedUrls.join(", ")}`);
  return report;
}

if (process.argv[1] === import.meta.filename) await main();
