// The command behind the smallest example's output block: it runs the example against the same
// recorded reply the test uses and prints what the example prints. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { orderReplyExchanges } from "./replies.ts";
import { main as example } from "./smallest-example.ts";

export async function main() {
  const { result } = await withReplay({ exchanges: orderReplyExchanges }, example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
