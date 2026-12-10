// The command behind the "Check that it works" block of "Scale workers elastically": it runs the
// example against the recorded responses the test uses and prints what the example prints. From
// the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { elasticExchanges } from "./elastic-workers-replies.ts";
import { main as example } from "./elastic-workers.ts";

export async function main() {
  const { result } = await withReplay({ exchanges: elasticExchanges }, example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
