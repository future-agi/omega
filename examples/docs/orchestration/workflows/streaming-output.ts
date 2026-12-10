// The command behind the streaming example's output block: the example under the same recorded
// reply its test uses. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { streamingExchanges } from "./replies.ts";
import { main as example } from "./streaming.ts";

export async function main() {
  const { result } = await withReplay({ exchanges: streamingExchanges }, example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
