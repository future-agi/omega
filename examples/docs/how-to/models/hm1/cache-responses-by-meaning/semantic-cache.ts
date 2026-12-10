// How-to "Cache responses by meaning" (docs/public-docs/how-to/models/cache-responses-by-meaning.md).
// Each `### Step` of the page includes one range, in page order.
import { AsyncLocalStorage } from "node:async_hooks";
import { fileURLToPath } from "node:url";
import {
  InMemorySemanticResponseCache,
  withSemanticResponseCache,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "@omega/core";

// Step 1: a stand-in for an embedding model. Words that mean the same share one dimension.
const MEANING = ["reset change update", "password passcode", "refund money", "invoice bill"];
export const embedder = {
  embed: (text: string) => MEANING.map((words) => // (1)
    text.toLowerCase().split(/\W+/).filter((word) => words.split(" ").includes(word)).length)
};

// Step 2: wrap the provider. The first question is answered by the model; a reworded one is not.
// Your server sets the signed-in user for each request it handles: currentUser.run(userId, handler).
export const currentUser = new AsyncLocalStorage<string>();
export function cachedSupport(model: ModelProvider) {
  return withSemanticResponseCache(model, new InMemorySemanticResponseCache({ maxEntries: 500 }), {
    embedder,
    namespace: "tenant-a", // (1)
    scope: () => currentUser.getStore() ?? "", // (3)
    threshold: 0.95 // (2)
  });
}

// Step 3: ask the same thing twice in different words, then change the tools.
export function ask(text: string, tools: ModelRequest["tools"] = []): ModelRequest {
  return {
    agent: { id: "support", name: "Support", instructions: "Answer in one sentence.", model: "support" },
    messages: [{ role: "user", content: text }],
    modalities: ["text"],
    tools
  };
}

export async function main(model: ModelProvider) {
  const support = cachedSupport(model);
  return currentUser.run("user-1", async () => {
    const first = await support.generate(ask("How do I reset my password?"));
    const reworded = await support.generate(ask("how can i change my passcode"));
    const otherTools = await support.generate(ask("how do i reset my password", [
      { name: "lookup", description: "Look up an account.", inputSchema: { type: "object" } }
    ]));
    console.log(`first: ${first.content}`);
    console.log(`reworded: ${reworded.content}`);
    console.log(`other tools: ${otherTools.content}`);
    return { first, reworded, otherTools };
  });
}

/** A stand-in model that numbers its answers, so the output shows which calls reached it. */
export function countingModel(): ModelProvider & { calls: number } {
  const model = {
    id: "support",
    calls: 0,
    async generate(): Promise<ModelResponse> {
      model.calls += 1;
      return { content: `answer ${model.calls} from the model` };
    }
  };
  return model as unknown as ModelProvider & { calls: number };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const model = countingModel();
  await main(model);
  console.log(`model calls: ${model.calls}`);
}
