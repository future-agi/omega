// The command behind the Approvals page's first output block: smallest-example.ts against two
// recorded OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/approvals-and-hitl/smallest-example-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./smallest-example.ts";

const MODEL = "openai:gpt-4o-mini";

/** The model asks for both deploys in one turn, then reports. */
export const RECORDED = [
  replyExchange(MODEL, {
    id: "01",
    toolCalls: [
      { id: "call_01", name: "deploy", arguments: { version: "2.4.0", environment: "staging" } },
      { id: "call_02", name: "deploy", arguments: { version: "2.4.0", environment: "prod" } }
    ]
  }),
  replyExchange(MODEL, {
    id: "02",
    text: "2.4.0 is on staging. Prod was not deployed: prod is frozen until Thursday."
  })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
