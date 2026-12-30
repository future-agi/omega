// The command behind the Checkpoint blocks of "Answer questions over your documents".
// `checkpoint.ts <step>` runs that step's file against recorded OpenAI replies (no key, no network)
// and prints what the step prints. Each run uses a new store file in a temporary directory.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RecordedRequest } from "@future-agi/omega-core/testing";
import { main as step1 } from "./01-ingest.ts";
import { main as step2 } from "./02-ask.ts";
import { main as step3 } from "./03-explain.ts";
import { main as step4 } from "./04-search-tool.ts";
import { main as step5 } from "./05-take-down.ts";
import { localEmbedder, main as step6 } from "./06-by-meaning.ts";
import { withEmbeddingsStandIn } from "./embeddings-stand-in.ts";
import {
  answerFrom,
  EXPENSE_RULE,
  KEEP_TOP_THREE,
  OSLO_ANSWER,
  OSLO_ROW,
  OUT_OF_HOURS,
  quote,
  SEARCH_TURNS,
  withTurns,
  type Turn
} from "./replies.ts";

/** Run `run` with a store file in a new temporary directory, and remove the directory afterwards. */
export async function withTempFile<T>(run: (file: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "document-qa-"));
  try {
    return await run(join(dir, "memory.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Each step's model turns and the function that runs it. Step 1 calls no model. In steps 2 and 3 the
 * question matches more chunks than `topK: 3` keeps, so the memory selection call comes before the
 * answer. Step 6 embeds on a stand-in for Ollama on 127.0.0.1, whose vectors are hand-made (see
 * `embeddings-stand-in.ts`).
 */
export const STEPS: Readonly<Record<string, readonly [readonly Turn[], (file: string) => Promise<unknown>]>> = {
  "1": [[], (file) => step1(file)],
  "2": [[KEEP_TOP_THREE, quote(EXPENSE_RULE)], (file) => step2(undefined, file)],
  "3": [[KEEP_TOP_THREE, quote(EXPENSE_RULE)], (file) => step3(undefined, file)],
  "4": [SEARCH_TURNS, (file) => step4(undefined, file)],
  "5": [[quote(OUT_OF_HOURS), quote(OUT_OF_HOURS)], (file) => step5(undefined, file)],
  "6": [
    [answerFrom(OSLO_ROW, OSLO_ANSWER)],
    (file) =>
      withEmbeddingsStandIn(async (standIn) => {
        const run = await step6(undefined, localEmbedder(`${standIn.url}/v1`), dirname(file));
        return { ...run, embeddingRequests: standIn.requests };
      })
  ]
};

export async function main(step = process.argv[2] ?? "1"): Promise<{ result: unknown; requests: readonly RecordedRequest[] }> {
  const entry = STEPS[step];
  if (entry === undefined) throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}.`);
  const [turns, run] = entry;
  return withTempFile((file) => withTurns(turns, () => run(file)));
}

if (process.argv[1] === import.meta.filename) await main();
