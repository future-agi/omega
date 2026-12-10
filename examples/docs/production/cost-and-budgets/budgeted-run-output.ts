// The command behind the cost page's first output block: runs budgeted-run.ts against recorded
// OpenAI replies and prints what it prints. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { main as example } from "./budgeted-run.ts";
import { orderReplies } from "./replies.ts";

export async function main() {
  const { result, requests } = await withReplay({ exchanges: orderReplies() }, example);
  return { result, requests };
}

if (process.argv[1] === import.meta.filename) await main();
