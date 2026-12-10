// The command behind the Tool forge page's team example output: team-builds-tools.ts against nine
// recorded OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/tool-forge/team-builds-tools-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { WRITTEN_TOOL } from "./smallest-example-output.ts";
import { main as example } from "./team-builds-tools.ts";

const MODEL = "openai:gpt-4o-mini";
const CHECKOUT = [120, 95, 310, 101, 99, 250, 102, 97, 400, 110];
const SEARCH = [80, 85, 90, 300, 82];
const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, name, arguments: args });

/** The analyst: a wrong service name, the right one, two forge requests, the new tool, the answer. */
export const ANALYST = [
  replyExchange(MODEL, { id: "a1", toolCalls: [call("a_1", "fetch_latency", { service: "checkout-api" })] }, {
    tools: ["fetch_latency", "forge_tool"]
  }),
  replyExchange(MODEL, { id: "a2", toolCalls: [call("a_2", "fetch_latency", { service: "checkout" })] }, {
    toolResultIncludes: ["Unknown service checkout-api. Known: checkout, search."]
  }),
  replyExchange(MODEL, {
    id: "a3",
    toolCalls: [
      call("a_3", "forge_tool", { capability: "p95_latency", reason: "No tool computes a percentile." }),
      call("a_4", "forge_tool", { capability: "page_oncall", reason: "No tool pages the on-call." })
    ]
  }),
  replyExchange(MODEL, { id: "a4", text: JSON.stringify(WRITTEN_TOOL) }, { tools: [] }),
  replyExchange(MODEL, { id: "a5", toolCalls: [call("a_5", "p95_latency", { samples: CHECKOUT })] }, {
    tools: ["fetch_latency", "forge_tool", "p95_latency"],
    toolResultIncludes: ['"adopted":true', "Only read-only analysis tools may be forged."]
  }),
  replyExchange(MODEL, {
    id: "a6",
    text: "Checkout p95 is 400 ms, over the 300 ms target. I could not page the on-call: a paging tool was refused."
  }, { toolResultIncludes: ['{"p95":400}'] })
];

/** The reviewer: the team's tools from turn 1, then the answer. */
export const REVIEWER = [
  replyExchange(MODEL, { id: "r1", toolCalls: [call("r_1", "fetch_latency", { service: "search" })] }, {
    tools: ["fetch_latency", "p95_latency"]
  }),
  replyExchange(MODEL, { id: "r2", toolCalls: [call("r_2", "p95_latency", { samples: SEARCH })] }),
  replyExchange(MODEL, { id: "r3", text: "Search p95 is 300 ms." }, { toolResultIncludes: ['{"p95":300}'] })
];

export const RECORDED = [...ANALYST, ...REVIEWER];

export async function main() {
  return withReplay({ exchanges: RECORDED }, () => example("openai:gpt-4o-mini"));
}

if (process.argv[1] === import.meta.filename) await main();
