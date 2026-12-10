// The command behind the cost page's "What happens" table: runs shared-ledger.ts against recorded
// OpenAI replies. Only the calls the ledger allows reach the replay. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { answerReplies } from "./replies.ts";
import { main as example } from "./shared-ledger.ts";

/** How many of the four questions reach OpenAI before the ledger refuses. */
export const ANSWERED = 3;

export async function main() {
  const { result, requests } = await withReplay({ exchanges: answerReplies(ANSWERED) }, () => example());
  return { result, requests };
}

if (process.argv[1] === import.meta.filename) await main();
