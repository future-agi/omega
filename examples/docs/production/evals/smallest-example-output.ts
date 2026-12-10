// The command behind the evals page's first output block: runs smallest-example.ts against the
// recorded OpenAI replies and prints what it prints.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { ORDER_DESK_REPLIES } from "./replies.ts";
import { main as example } from "./smallest-example.ts";

export async function main() {
  const { result } = await withReplay({ exchanges: ORDER_DESK_REPLIES }, example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
