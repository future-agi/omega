// The how-to "Use an open model on Vertex AI": check that the agent harness sees the key, then run an agent on
// GLM 5 (Z.ai), served by Vertex AI model-as-a-service in us-central1, under a dollar cap priced by you.
import { listModelVendors, resolveModelProvider } from "@omega/agent-harness";
import { runAgent, tool } from "@omega/core";

export function maasStatus(env: NodeJS.ProcessEnv = process.env): string {
  const status = listModelVendors(env).find((vendor) => vendor.vendor === "vertex-maas")!; // (1)
  return `${status.vendor}: ${status.ready ? "ready" : "not ready"} (${status.detail})`;
}

const convertToEur = tool({
  name: "convert_to_eur",
  description: "Convert an amount of US dollars to euros at today's rate.",
  inputSchema: { amount: "number" },
  execute: ({ amount }: { amount: number }) => ({ amount, rate: 0.92, eur: amount * 0.92 })
});

// US dollars per million tokens. Example numbers: copy the prices from the model's Model Garden card.
export const GLM_PRICE = { inputPerMillionUsd: 1, outputPerMillionUsd: 3 }; // (1)

export async function main(spec = "vertex-maas:zai-org/glm-5-maas@us-central1") {
  console.log(maasStatus());
  const glm = resolveModelProvider(spec); // (2)
  const result = await runAgent(
    {
      name: "Currency converter",
      instructions: "Convert with convert_to_eur, then answer in one sentence.",
      model: glm.id,
      tools: [convertToEur]
    },
    "What is 250 USD in euros?",
    { providers: [glm], spendBudget: { maxRunUsd: 0.05, reserveOutputTokens: 4096, priceTable: { [glm.id]: GLM_PRICE } } } // (3)
  );
  console.log(`answer: ${result.content}`);
  console.log(`cost: $${result.usage?.costUsd?.toFixed(6)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
