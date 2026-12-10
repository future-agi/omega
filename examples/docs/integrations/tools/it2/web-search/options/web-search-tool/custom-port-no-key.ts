// Run custom-port.ts with no API key and no network: each of its two runs gets two recorded model
// replies in OpenAI's wire format. The model searches once, reads the tool result, and answers.
import { MODELS } from "../../../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./custom-port.ts";

const search = (id: string) =>
  replyExchange(
    MODELS.openai,
    { id, toolCalls: [{ id: `call_${id}`, name: "web_search", arguments: { query: "submit receipts", count: 3 } }] },
    { tools: ["web_search"] }
  );

export const RECORDED: readonly ReplayExchange[] = [
  search("01"),
  replyExchange(MODELS.openai, { id: "02", text: "Submit receipts within 30 days." }, { toolResultIncludes: ["handbook-search"] }),
  search("03"),
  replyExchange(
    MODELS.openai,
    { id: "04", text: "The handbook search did not answer in time, so I cannot say." },
    { toolResultIncludes: ["timed out after 200ms"] }
  )
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
