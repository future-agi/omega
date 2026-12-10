// The command behind the "Long conversations" output block: runs long-conversation.ts against the
// recorded replies and prints what it prints. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { main as example } from "./long-conversation.ts";
import { LONG_CONVERSATION } from "./replies.ts";

export async function main() {
  const { result } = await withReplay({ exchanges: LONG_CONVERSATION }, example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
