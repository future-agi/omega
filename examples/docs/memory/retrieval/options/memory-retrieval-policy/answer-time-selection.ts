// `answerTimeSelection`: run retrieval deeper, let one selector call choose the `limit` results,
// and return those. The selector here is scripted; a real one calls a model.
import { InMemoryMemoryStore, type MemorySelector } from "@omega/memory";

export async function main() {
  const shown: string[][] = [];
  const selector: MemorySelector = {
    id: "scripted",
    async select(request) { // (1)
      shown.push(request.candidates.map((candidate) => `${candidate.id} ${candidate.content}`));
      return { text: "m3\nm1" };
    }
  };
  const store = new InMemoryMemoryStore({ selector }); // (2)
  const notes = [
    "Refund approval needs a manager.",
    "Refund emails use the billing template.",
    "Refund approval over 500 USD also needs finance.",
    "Refund disputes are rare."
  ];
  for (const content of notes) {
    await store.put({ scope: "workspace", workspaceId: "acme", content,
      tags: [], importance: 0.5 });
  }
  const runs: Record<string, string[]> = {};
  for (const answerTimeSelection of [false, true]) {
    const results = await store.search({
      text: "refund approval",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", answerTimeSelection, selectionPool: 4 }, // (3)
      limit: 2
    });
    const label = `answerTimeSelection: ${answerTimeSelection}`;
    runs[label] = results.map((result) => {
      const picked = result.selection ? `  (retrieved #${result.selection.retrievedRank + 1})` : "";
      return `${result.record.content}${picked}`;
    });
    console.log(`${label}\n  ${runs[label]!.join("\n  ")}`);
  }
  return { runs, shown };
}

if (process.argv[1] === import.meta.filename) await main();
