import {
  createLlmAsJudge, evaluateDataset,
  type DatasetEvaluationRow, type DatasetEvaluator, type DatasetExample, type EvaluationTarget,
  type ModelProvider, type ModelRequest, type ModelResponse
} from "@omega/core";

/** Three support questions, each with the answer a good reply must contain. */
export const DATA: DatasetExample[] = [
  { id: "refund-window", inputs: { question: "How long do refunds take?" }, referenceOutputs: { answer: "14 days" } },
  { id: "refund-method", inputs: { question: "Where does a refund go?" }, referenceOutputs: { answer: "original payment method" } },
  { id: "shipping", inputs: { question: "How fast do orders ship?" }, referenceOutputs: { answer: "2 business days" } }
];

/** The function under evaluation: a stand-in for your agent or chain. It gets the third question wrong. */
export const support: EvaluationTarget = (inputs) => {
  const replies: Record<string, string> = {
    "How long do refunds take?": "Refunds take 14 days.",
    "Where does a refund go?": "It goes back to the original payment method.",
    "How fast do orders ship?": "Orders ship next week."
  };
  return { answer: replies[String(inputs.question)] ?? "I do not know." };
};

/** A judge that replies from a script, so the page runs with no key. Swap in your own provider. */
export function scriptedJudge(replies: readonly string[]): ModelProvider {
  let next = 0;
  return {
    id: "scripted-judge",
    supports: ["text"],
    generate: async (_request: ModelRequest): Promise<ModelResponse> => ({ content: replies[next++] ?? "{}" })
  };
}

export async function main() {
  const contains: DatasetEvaluator = (run) => { // (1)
    const answer = String(run.outputs.answer);
    const expected = String(run.referenceOutputs?.answer);
    return { key: "contains", score: answer.includes(expected) ? 1 : 0 };
  };
  const helpful = createLlmAsJudge({ // (1)
    provider: scriptedJudge([
      '{"reasoning":"states the window","score":true}',
      '{"reasoning":"states the method","score":true}',
      '{"reasoning":"gives no date","score":false}'
    ]),
    feedbackKey: "helpful",
    prompt: "Question: {inputs}\nAnswer: {outputs}\nReference: {reference_outputs}\nDoes the answer give the customer what the reference says?" // (2)
  });
  const accuracy = (rows: readonly DatasetEvaluationRow[]) => ({ // (1)
    key: "accuracy",
    score: rows.filter((row) => row.scores.some((score) => score.key === "contains" && score.score === 1)).length / rows.length
  });

  const result = await evaluateDataset(support, {
    data: DATA,
    evaluators: [contains, helpful],
    summaryEvaluators: [accuracy],
    maxConcurrency: 1 // so the scripted replies line up with the rows
  });
  for (const row of result.rows) {
    const verdict = row.scores.find((score) => score.key === "helpful");
    console.log(`${row.exampleId}: contains ${row.scores[0]!.score}, helpful ${verdict?.value} (${verdict?.comment})`);
  }
  console.log(`accuracy ${result.summary[0]!.score!.toFixed(2)}, helpful rate ${result.aggregates.helpful!.trueRate!.toFixed(2)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
