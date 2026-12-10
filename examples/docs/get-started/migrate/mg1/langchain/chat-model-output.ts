// The output block under "Chat models" on the LangChain migration page: chat-model.ts against three
// recorded OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg1/langchain/chat-model-output.ts
import { withReplay } from "@omega/core/testing";
import { main as example } from "./chat-model.ts";
import { CHAT } from "./replies.ts";

export async function main() {
  return withReplay({ exchanges: CHAT }, example);
}

if (process.argv[1] === import.meta.filename) await main();
