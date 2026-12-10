// Run the worker loop (worker.ts) with no API key and no network: the model's one reply is recorded
// in OpenAI's wire format and served to the real OpenAI provider code.
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as worker } from "./worker.ts";

const MODEL = "openai:gpt-4o-mini";

/** What OpenAI answers on the worker's one model call. */
export const RECORDED = [
  replyExchange(MODEL, { id: "01", text: "Upload retries now back off exponentially." }, {
    system: "Answer with one line of release notes.",
    userIncludes: ["Upload retries now back off exponentially."]
  })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, () => worker(MODEL));
}

if (process.argv[1] === import.meta.filename) await main();
