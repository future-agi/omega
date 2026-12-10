import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import {
  evaluateAnswerRelevancy, evaluateContextPrecision, evaluateContextRecall, evaluateFaithfulness,
  type RagEmbedder
} from "@omega/core";

/** What the retriever returned for the question, best-ranked first. */
export const CONTEXTS = [
  "Refunds are issued within 14 days of a return.",
  "Orders ship within two business days.",
  "A refund goes back to the original payment method."
];
export const QUESTION = "How long do refunds take, and where does the money go?";
export const ANSWER = "Refunds take 14 days and go to the original payment method. Refunds are paid in cash.";
export const REFERENCE = "Refunds take 14 days. The money returns to the original payment method.";

/** A judge that replies from a script, so the page runs with no key. Swap in your own provider. */
export function scriptedJudge(replies: readonly string[]): ModelProvider {
  let next = 0;
  return {
    id: "scripted-judge",
    supports: ["text"],
    generate: async (_request: ModelRequest): Promise<ModelResponse> => ({ content: replies[next++] ?? "{}" })
  };
}

/** A stand-in embedder with fixed vectors; use a real one, such as createVertexEmbedder, in your app. */
const VECTORS: Record<string, number[]> = {
  [QUESTION]: [1, 0],
  "How long do refunds take?": [1, 0],
  "How are refunds paid?": [1, 1]
};
export const embedder: RagEmbedder = async (texts) => texts.map((text) => VECTORS[text] ?? [0, 1]);

export async function main() {
  const faithfulness = await evaluateFaithfulness({ // (1)
    answer: ANSWER,
    contexts: CONTEXTS,
    provider: scriptedJudge([
      '{"claims":["Refunds take 14 days","The money goes to the original payment method","Refunds are paid in cash"]}',
      '{"verdicts":[{"claim":0,"supported":true,"context":0},{"claim":1,"supported":true,"context":2},{"claim":2,"supported":false,"context":null}]}'
    ])
  });
  const precision = await evaluateContextPrecision({ // (1)
    question: QUESTION,
    contexts: CONTEXTS,
    provider: scriptedJudge(['{"verdicts":[{"context":0,"relevant":true},{"context":1,"relevant":false},{"context":2,"relevant":true}]}'])
  });
  const recall = await evaluateContextRecall({ // (2)
    reference: REFERENCE,
    contexts: CONTEXTS,
    provider: scriptedJudge([
      '{"statements":["Refunds take 14 days","The money returns to the original payment method"]}',
      '{"verdicts":[{"statement":0,"attributed":true,"context":0},{"statement":1,"attributed":true,"context":2}]}'
    ])
  });
  const relevancy = await evaluateAnswerRelevancy({ // (1)
    question: QUESTION,
    answer: ANSWER,
    embedder,
    provider: scriptedJudge(['{"questions":["How long do refunds take?","How are refunds paid?"]}'])
  });
  console.log(`faithfulness ${faithfulness.score.toFixed(2)} (${faithfulness.details.claims.filter((c) => c.supported).length} of ${faithfulness.details.claims.length} claims supported)`);
  console.log(`context precision ${precision.score.toFixed(2)}`);
  console.log(`context recall ${recall.score.toFixed(2)}`);
  console.log(`answer relevancy ${relevancy.score.toFixed(2)} (${relevancy.details.method})`);
  return { faithfulness, precision, recall, relevancy };
}

if (process.argv[1] === import.meta.filename) await main();
