// The command behind the attribution output block: runs attribution.ts against two recorded OpenAI
// replies. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./attribution.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: "Noted." }),
  replyExchange(MODELS.openai, { id: "02", text: "You live in Lisbon." })
];

export async function main() {
  const { result, requests } = await withReplay({ exchanges: RECORDED }, example);
  return { ...result, requests };
}

if (process.argv[1] === import.meta.filename) await main();
