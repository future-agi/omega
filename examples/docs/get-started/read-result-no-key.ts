// Run read-result.ts with no API key and no network, against the quickstart's recorded OpenAI
// replies (hello-no-key.ts).
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "./hello-no-key.ts";
import { main as readResult } from "./read-result.ts";

export async function main() {
  return withReplay({ exchanges: RECORDED }, readResult);
}

if (process.argv[1] === import.meta.filename) await main();
