import type { Doc, ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import {
  evaluateContextRecall, generateSyntheticQaDataset, syntheticQaToJsonl, syntheticQaToRetrievalPairs
} from "@omega/core";

/** Three chunks of a refund policy, as a chunker would hand them over. */
export const CHUNKS: Doc[] = [
  { id: "refund-window", pageContent: "Refunds are issued within 14 days of a return.", metadata: {} },
  { id: "refund-method", pageContent: "A refund goes back to the original payment method.", metadata: {} },
  { id: "refund-exclusions", pageContent: "Gift cards cannot be refunded.", metadata: {} }
];

/** A model that replies from a script, so the page runs with no key. Swap in your own provider. */
export function scriptedModel(replies: readonly string[]): ModelProvider {
  let next = 0;
  return {
    id: "scripted-writer",
    supports: ["text"],
    generate: async (_request: ModelRequest): Promise<ModelResponse> => ({ content: replies[next++] ?? "{}" })
  };
}

/** Per chunk: the question call, then a critique and an answer for its question. */
export const WRITER_REPLIES = [
  '{"questions":["How many days do refunds take?"]}',
  '{"questions":["Where does a refund go?"]}',
  '{"questions":["Can a gift card be refunded?"]}',
  '{"score":5}', '{"answer":"Refunds are issued within 14 days."}',
  '{"score":4}', '{"answer":"To the original payment method."}',
  '{"score":2}'
];

export async function main() {
  const dataset = await generateSyntheticQaDataset(CHUNKS, { // (1)
    model: scriptedModel(WRITER_REPLIES),
    questionTypes: ["simple"],
    questionsPerChunk: 1,
    concurrency: 1,
    minCritiqueScore: 3
  });
  const pairs = syntheticQaToRetrievalPairs(dataset.examples); // (1)
  const jsonl = syntheticQaToJsonl(dataset.examples);
  const [example] = dataset.examples;
  const recall = await evaluateContextRecall({ // (1)
    reference: example!.referenceAnswer!,
    contexts: example!.contexts,
    provider: scriptedModel([
      '{"statements":["Refunds are issued within 14 days"]}',
      '{"verdicts":[{"statement":0,"attributed":true,"context":0}]}'
    ])
  });
  console.log(`${dataset.examples.length} examples, ${dataset.stats.droppedByCritique} dropped by critique, ${dataset.calls} calls`);
  console.log(`${Object.keys(pairs.queries).length} queries over ${Object.keys(pairs.corpus).length} chunks`);
  console.log(`recall ${recall.score.toFixed(2)}`);
  return { dataset, pairs, jsonl, recall };
}

if (process.argv[1] === import.meta.filename) await main();
