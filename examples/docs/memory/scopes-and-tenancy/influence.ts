// Influence is a read too: another tenant's records in the same store change neither what a query
// returns nor the scores of what it returns, on the BM25 leg or the graph leg.
import { InMemoryMemoryStore, type MemorySearchResult } from "@omega/memory";

const ACME = [
  "Ada Lovelace leads Project Falcon.",
  "Project Falcon launches in March.",
  "The deploy runbook is in the wiki.",
  "Production resets every night.",
  "Production alerts page the on-call engineer.",
  "Production and staging share one database."
];
const GLOBEX = ["Deploy on Mondays.", "Deploy after standup.", "Project Falcon is cancelled."];

async function searchAsAcme(neighbour: string[]) {
  const store = new InMemoryMemoryStore({ lexical: true, graph: true }); // (1)
  const put = (workspaceId: string, content: string) =>
    store.put({ scope: "workspace", workspaceId, content, tags: [], importance: 0.5 });
  for (const content of ACME) await put("acme", content);
  for (const content of neighbour) await put("globex", content); // (2)
  return store.search({
    text: "Ada Lovelace deploy production",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { includeDiagnostics: true } // (3)
  });
}

function describe(hits: MemorySearchResult[]): string[] {
  return hits.map((hit) => {
    const corpus = hit.signals?.bm25CorpusSize ?? "-";
    const via = hit.signals?.graphViaEntity ?? "-";
    return `${hit.score.toFixed(6)} bm25-corpus=${corpus} via=${via} ${hit.record.content}`;
  });
}

export async function main() {
  const isolated = describe(await searchAsAcme([]));
  const shared = describe(await searchAsAcme(GLOBEX));
  console.log(shared.join("\n"));
  const identical = JSON.stringify(shared) === JSON.stringify(isolated);
  console.log(`identical to an acme-only store: ${identical}`); // (4)
  return { isolated, shared };
}

if (process.argv[1] === import.meta.filename) await main();
