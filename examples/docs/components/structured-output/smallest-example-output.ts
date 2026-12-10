// The command behind the structured-output page's output block: runs smallest-example.ts against
// the recorded OpenAI reply and prints what it prints. From the repository root, with the snippet
// runner's loaders:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { TICKET_REPLIES } from "./replies.ts";
import { main as example } from "./smallest-example.ts";

export async function main() {
  const { result } = await withReplay({ exchanges: TICKET_REPLIES }, example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
