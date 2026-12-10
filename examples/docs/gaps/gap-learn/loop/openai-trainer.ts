// The learning loop with a real fine-tune: OpenAiFineTuneTrainer uploads the curated training file
// and starts a fine-tune job through the fetch client you give it. It returns at once: a new job
// has no trained model yet, so the candidate id is the job id and the result says it is pending.
import { OpenAiFineTuneTrainer, type OmegaFetchLike } from "@omega/core";

export async function main(fetchLike: OmegaFetchLike) {
  const trainer = new OpenAiFineTuneTrainer({
    fetch: fetchLike, // (1)
    apiKey: process.env.OPENAI_API_KEY ?? "",
    suffix: "billing-desk"
  });
  const jsonl = [
    { messages: [{ role: "user", content: "How fast is standard shipping?" },
      { role: "assistant", content: "2 business days" }] }
  ].map((line) => JSON.stringify(line)).join("\n");
  const result = await trainer.train({ jsonl, baseModel: "gpt-4o-mini" }); // (2)
  console.log(`candidate ${result.candidateModelId}, status ${result.metadata?.status}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main((url, init) => fetch(url, init));
