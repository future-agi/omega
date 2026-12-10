// The command behind the page's "Check that it works" block: runs
// answer-questions-over-documents.ts against a recorded OpenAI turn that quotes the rule it was
// shown and copies its [mem:...] tag.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as answer } from "./answer-questions-over-documents.ts";
import { quoteExpenseRule, withComputedReply } from "./replies.ts";

export async function main() {
  const { result } = await withComputedReply(quoteExpenseRule, () => answer());
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
