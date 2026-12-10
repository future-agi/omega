import { createProviderFromModel, runAgent } from "@omega/core";

// A vendor:model provider already resends a rate-limited 429 (not a spent quota), 408, 409, 502, 503, 504 and 529.
// When its retries run out, give it more of them and a longer Retry-After to wait for.
export async function main(model = "openai:gpt-4o-mini") {
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model },
    "What is the capital of Portugal?",
    {
      providerFromModel: (id) =>
        createProviderFromModel(id, {
          retry: { maxRetries: 6, maxRetryAfterMs: 120_000 } // (1)
        })
    }
  );
  return result.content;
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.argv[2]));
