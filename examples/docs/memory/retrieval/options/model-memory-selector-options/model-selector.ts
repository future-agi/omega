// `createModelMemorySelector`: answer-time selection through a model provider. The provider here is
// scripted: it records each request and replies `[m3]`, naming candidate m3, or throws when told to.
import { InMemoryMemoryStore, createModelMemorySelector } from "@omega/memory";

export async function main() {
  const requests: { temperature: number | undefined; maxOutputTokens: number | undefined }[] = [];
  let down = false;
  const provider = {
    id: "scripted-model",
    async generate(request: { temperature?: number; maxOutputTokens?: number }) { // (1)
      requests.push({ temperature: request.temperature, maxOutputTokens: request.maxOutputTokens });
      if (down) throw new Error("503 service unavailable");
      return { content: "[m3]", usage: { inputTokens: 120, outputTokens: 2 } };
    }
  };

  const selectors = {
    "defaults": createModelMemorySelector({ provider }), // (2)
    "tuned": createModelMemorySelector({
      provider,
      temperature: 0.2, // (3)
      maxOutputTokens: 32,
      id: "reranker-v2" // (4)
    })
  };
  const runs: Record<string, string> = {};
  for (const [label, selector] of [...Object.entries(selectors), ["provider down", selectors.defaults] as const]) {
    down = label === "provider down";
    const store = new InMemoryMemoryStore({ selector });
    for (const content of ["Refund approval needs a manager.", "Refund emails use the billing template.",
      "Refund approval over 500 USD also needs finance."]) {
      await store.put({ scope: "workspace", workspaceId: "acme", content, tags: [], importance: 0.5 });
    }
    const [top] = await store.search({
      text: "refund approval",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", answerTimeSelection: true, selectionPool: 3 },
      limit: 1
    });
    const request = requests.at(-1)!;
    runs[label] = `${top?.record.content}  selector=${top?.selection?.selector} ` +
      `fallback=${top?.selection?.fallback} temperature=${request.temperature} ` +
      `maxOutputTokens=${request.maxOutputTokens}` +
      (top?.selection?.error === undefined ? "" : `\n              error=${top.selection.error}`);
    console.log(`${label.padEnd(14)}${runs[label]}`);
  }
  return { runs, calls: requests.length };
}

if (process.argv[1] === import.meta.filename) await main();
