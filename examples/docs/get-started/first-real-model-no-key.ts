// Run first-real-model.ts with no API key and no network, against the same recorded OpenAI replies
// as hello-no-key.ts. The budget, the price table and the usage report all run for real.
import { withReplay } from "@omega/core/testing";
import { main as firstRealModel } from "./first-real-model.ts";
import { RECORDED } from "./hello-no-key.ts";

export async function main() {
  return withReplay({ exchanges: RECORDED }, () => firstRealModel("openai:gpt-4o-mini"));
}

if (process.argv[1] === import.meta.filename) await main();
