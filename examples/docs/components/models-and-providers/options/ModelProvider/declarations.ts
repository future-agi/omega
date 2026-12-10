// A provider you write runs under a hard spend budget only when it declares what the budget needs:
// that it enforces the output cap it is sent, an upper bound on its input tokens, and whether it
// bills. `limits` tells the budget how long an answer the model can write.
import {
  estimateSerializedInputTokensUpperBound,
  messageToText,
  runAgent,
  type ModelProvider
} from "@omega/core";

export function rulesModel(seen: number[] = []): ModelProvider {
  return {
    id: "rules",
    supports: ["text"],
    billing: "free", // (1)
    honorsMaxOutputTokens: true, // (2)
    hardBudget: {
      estimateInputTokens: (request) =>
        estimateSerializedInputTokensUpperBound({ messages: request.messages }, 64) // (3)
    },
    limits: { outputTokens: { value: 2048, source: "user" } }, // (4)
    async generate(request) {
      seen.push(request.maxOutputTokens ?? 0);
      const words = `You asked: ${messageToText(request.messages.at(-1))}`.split(" ");
      return { content: words.slice(0, request.maxOutputTokens).join(" ") }; // (5)
    }
  };
}

export async function main(seen: number[] = []) {
  const model = rulesModel(seen);
  return runAgent(
    { name: "Helper", instructions: "Answer.", model: model.id },
    "What is the capital of Portugal?",
    { providers: [model], spendBudget: { maxRunTokens: 10_000 } } // (6)
  );
}

if (process.argv[1] === import.meta.filename) await main();
