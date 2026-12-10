// The command behind the prompts page's output block: runs smallest-example.ts against a recorded
// OpenAI reply and prints what it prints.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { reply } from "./replies.ts";
import { main as example } from "./smallest-example.ts";

export async function main() {
  const { result } = await withReplay({ exchanges: [reply("billing")] }, example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
