// The output block under "Retry": runs retry.ts against two recorded 429 replies and then an answer
// (no key, no network). Prints what the example prints: each retry, then the answer.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { failure } from "./recorded-failures.ts";
import { main as example } from "./retry.ts";

export const RECORDED = [failure(429), failure(429), replyExchange(MODELS.openai, { text: "Lisbon is the capital of Portugal." })];

export async function main(): Promise<void> {
  const { requests } = await withReplay({ exchanges: RECORDED }, example);
  console.log(`requests sent: ${requests.length}`);
}

if (process.argv[1] === import.meta.filename) await main();
