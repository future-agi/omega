// The output block under "Your own endpoint": runs own-endpoint.ts against a recorded Chat
// Completions reply from https://llm.internal.example/v1 (no key, no network). Prints what the
// example prints, then where the request went.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { vendorReply, withReplay } from "@omega/core/testing";
import { main as example } from "./own-endpoint.ts";

export const RECORDED = [{
  request: { url: "https://llm.internal.example/v1/chat/completions", expect: { model: "qwen2.5-7b-instruct" } },
  response: vendorReply("groq:openai/gpt-oss-120b", { text: "Lisbon is the capital of Portugal." })
}];

export async function main(): Promise<void> {
  const { requests } = await withReplay({ exchanges: RECORDED }, () => example());
  console.log(`sent to: ${requests[0]!.url}, model ${requests[0]!.view.model}`);
}

if (process.argv[1] === import.meta.filename) await main();
