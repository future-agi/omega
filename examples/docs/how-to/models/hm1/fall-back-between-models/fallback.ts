// How-to "Fall back between models": a support agent that keeps answering when OpenAI fails, by
// sending the same request to Anthropic. Each `### Step` of the page
// (docs/public-docs/how-to/models/fall-back-between-models.md) includes one range, in page order.
import {
  InMemoryTraceSink,
  chatCompletionsModel,
  createProviderFromModel,
  createRetryingModelProvider,
  modelErrorHttpStatus,
  modelRouter,
  runAgent
} from "@omega/core";

const isRateLimited = (error: unknown) => {
  const message = String((error as Error)?.message);
  return modelErrorHttpStatus(error) === 429 && !message.includes("insufficient_quota");
};

// Step 1: build the routes, the one you prefer first.
export function supportRoutes() {
  const primary = createRetryingModelProvider(createProviderFromModel("openai:gpt-4o-mini"), {
    isAdditionalReplaySafe: isRateLimited // (1)
  });
  const backup = createProviderFromModel("anthropic:claude-sonnet-4-6"); // (2)
  return [primary, backup];
}

// Step 2: put the routes behind one provider id.
export function supportModel() {
  return modelRouter({ id: "support-model", providers: supportRoutes() });
}

// Step 3: run the agent on the router's id, with a trace.
export async function main() {
  const router = supportModel();
  const trace = new InMemoryTraceSink();
  const result = await runAgent(
    { name: "Support", instructions: "Answer in one sentence.", model: router.id }, // (1)
    "How do I reset my password?",
    { providers: [router], trace } // (2)
  );
  console.log(`answer: ${result.content}`);
  report(trace);
  return { result, trace };
}

// Step 4: read which route answered, and what failed before it.
interface RouteRecord {
  providerId: string;
  attempt: number;
  rankedProviderIds: string[];
  fallbackFailures?: string[];
}

export function report(trace: InMemoryTraceSink) {
  for (const event of trace.events) {
    if (event.kind !== "model.responded") continue; // (1)
    const route = event.data.modelRouter as unknown as RouteRecord;
    const of = route.rankedProviderIds.length;
    console.log(`answered by: ${route.providerId} (route ${route.attempt} of ${of})`);
    for (const failure of route.fallbackFailures ?? []) console.log(`fell back from: ${failure}`);
  }
}

// Variation: a backup on your own OpenAI-compatible server, such as vLLM.
export function selfHostedBackup() {
  const backup = chatCompletionsModel({
    id: "self-hosted",
    baseUrl: "https://llm.internal.example/v1",
    model: "qwen2.5-7b-instruct"
  });
  return modelRouter({
    id: "support-model",
    providers: [createProviderFromModel("openai:gpt-4o-mini"), backup]
  });
}

// Variation: stop at the first failure instead of falling back.
export function primaryOnly() {
  return modelRouter({ id: "support-model", providers: supportRoutes(), fallbackOnError: false });
}

// Variation: try the cheapest route first.
export function cheapestFirst() {
  return modelRouter({
    id: "support-model",
    providers: [
      { provider: createProviderFromModel("openai:gpt-4o-mini"), cost: 3 }, // (1)
      { provider: createProviderFromModel("anthropic:claude-sonnet-4-6"), cost: 1 }
    ],
    policy: "prefer-low-cost" // (2)
  });
}

if (process.argv[1] === import.meta.filename) await main();
