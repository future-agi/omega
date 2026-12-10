// The command behind the self-improvement page's first output block: runs improve-from-trace.ts
// against recorded OpenAI replies. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { main as example } from "./improve-from-trace.ts";
import { kbReplies } from "./replies.ts";

export async function main() {
  const { result } = await withReplay({ exchanges: [...kbReplies("refund"), ...kbReplies("cancel")] }, example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
