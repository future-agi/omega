// The declarations createOmegaModelProviderAdapter passes through, on
// integrations/models/bring-your-own-provider: an adapter that wraps another provider to log each
// call, and still runs under a spend budget.
import {
  chatCompletionsModel,
  modelProviderDeclaration,
  runAgent,
  type ModelProvider
} from "@omega/core";
import { createOmegaModelProviderAdapter } from "@omega/model-provider-adapter";

export function logged(inner: ModelProvider, log: (line: string) => void) {
  const { honorsMaxOutputTokens, hardBudget, billing } = inner;
  return createOmegaModelProviderAdapter({
    id: `${inner.id}+log`,
    supports: inner.supports,
    ...(honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens } : {}), // (1)
    ...(hardBudget !== undefined ? { hardBudget } : {}), // (2)
    ...(billing !== undefined ? { billing } : {}), // (3)
    ...modelProviderDeclaration(inner), // (4)
    async generate({ request }) {
      log(`${inner.id}: ${request.messages.length} messages, cap ${request.maxOutputTokens}`);
      return inner.generate(request);
    }
  });
}

export async function main(log: (line: string) => void) {
  const gateway = chatCompletionsModel({
    id: "gateway",
    baseUrl: "https://llm.internal.example/v1",
    model: "qwen2.5-7b-instruct"
  });
  const model = logged(gateway, log);
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: model.id },
    "What is the capital of Portugal?",
    {
      providers: [model],
      spendBudget: {
        maxRunUsd: 0.05,
        priceTable: { [model.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 4 } } // (5)
      }
    }
  );
}
