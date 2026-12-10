// maxRetries, ported. generateText sends a failed call again, twice by default; an Omega provider
// sends each request once. Wrap the provider to retry, and name the failures that are safe to send
// again: a request that failed may still have reached the vendor.
import { createProviderFromModel, createRetryingModelProvider, modelErrorHttpStatus, runAgent } from "@omega/core";

const isOverloaded = (error: unknown) =>
  [429, 503].includes(modelErrorHttpStatus(error) ?? 0); // (1)

export async function main() {
  const model = createRetryingModelProvider(createProviderFromModel("openai:gpt-4o-mini"), {
    maxRetries: 2, // (2)
    isAdditionalReplaySafe: isOverloaded
  });
  const result = await runAgent(
    { name: "Namer", instructions: "Answer with one name.", model: model.id },
    "Name a bakery.",
    { providers: [model] } // (3)
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
