// The command behind the "Check that it works" block of "Verify a task tree": it runs the example
// against the recorded replies the test uses and prints what the example prints. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { wrongTwice } from "./verified-tree-replies.ts";
import { main as example } from "./verified-tree.ts";

export async function main() {
  const { result } = await withReplay({ exchanges: wrongTwice }, example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
