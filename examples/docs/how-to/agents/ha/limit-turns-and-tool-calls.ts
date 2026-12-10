// How-to: cap how many turns may call tools and how many tool calls a run may make, then read which
// limit ended the run. Each `### Step` of the page includes one range of this file, in order.
// Step 1, with the imports: a tool the model may call again and again.
import {
  InMemoryTraceSink,
  OmegaFinalResponseRequiredError,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createProviderFromModel,
  runAgent,
  tool,
  type RunOutput,
  type TraceEvent
} from "@omega/core";

export const searchDocs = tool({
  name: "search_docs",
  description: "Search the product docs for a phrase.",
  inputSchema: { query: "string" },
  execute: ({ query }: { query: string }) => ({ query, hits: ["Settings > API keys > Rotate"] })
});

// Step 2: a runtime with a turn cap, and a trace you can read back.
export function createDocsRuntime(trace: InMemoryTraceSink) {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(createProviderFromModel("openai:gpt-4o-mini")),
    tools: new ToolRegistry({ validateInput: true }).register(searchDocs),
    trace, // (1)
    maxTurns: 3 // (2)
  });
}

// Step 3: run with a tool-call cap.
export async function main(question = "How do I rotate an API key?") {
  const trace = new InMemoryTraceSink();
  const runtime = createDocsRuntime(trace);
  try {
    const result = await runtime.run(
      {
        id: "docs-helper",
        name: "Docs helper",
        instructions: "Search the docs, then answer in one sentence.",
        model: "openai:gpt-4o-mini",
        tools: ["search_docs"]
      },
      { input: question },
      { maxToolCalls: 4 } // (1)
    );
    const stop = howItStopped(result, await trace.list(result.traceId));
    console.log(`tool turns: ${stop.toolTurns}, calls run: ${stop.ran}, skipped: ${stop.skipped}`);
    console.log(`answer forced: ${stop.forced ? "yes" : "no"}; answer: ${result.content}`);
    return { result, stop };
  } catch (error) {
    if (!(error instanceof OmegaFinalResponseRequiredError)) throw error;
    console.log(`no answer: ${error.code} (${error.reason})`); // (2)
    return { error };
  }
}

// Step 4: read which limit ended the run.
export function howItStopped(result: RunOutput, events: readonly TraceEvent[]) {
  const toolTurns = result.messages.filter(
    (message) => message.role === "assistant" && (message.toolCalls?.length ?? 0) > 0
  ).length;
  const skipped = result.toolResults.filter(
    (call) => call.metadata?.runtimeToolCallBudgetDenied === true // (1)
  ).length;
  const forced = events.some(
    (event) => event.kind === "model.requested" && event.data.finalization === true // (2)
  );
  return { toolTurns, ran: result.toolResults.length - skipped, skipped, forced };
}

// Variation: a turn cap on runAgent, which cannot take maxToolCalls.
export async function turnCapOnly(question = "How do I rotate an API key?") {
  const agent = {
    name: "Docs helper",
    instructions: "Search the docs, then answer in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: [searchDocs]
  };
  return runAgent(agent, question, { maxTurns: 3 });
}

if (process.argv[1] === import.meta.filename) await main();
