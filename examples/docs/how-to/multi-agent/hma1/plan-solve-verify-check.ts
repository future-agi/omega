// The command behind "Check that it works" on "Plan, solve and verify": the team prices one order
// twice against recorded OpenAI replies (no key, no network). In the second run the solver reports
// the subtotal as the total, and the verifier's own tool catches it. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/plan-solve-verify-check.ts
import { type RecordedRequest, type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as team, planner, solver, verifier } from "./plan-solve-verify.ts";

const MODEL = "openai:gpt-4o-mini";
export const QUESTION = "What do a widget and two gadgets cost with 8% sales tax?";
export const PLAN = "Plan: price widget x1 and gadget x2, then add 8% sales tax.";
const LINES = [{ item: "widget", quantity: 1 }, { item: "gadget", quantity: 2 }];

/** Five turns: planner once, solver twice (tool call, quote), verifier twice (tool call, verdict). */
export function recorded(claimedUsd: number, verdict: string, toolResult: string): ReplayExchange[] {
  const quote = `QUOTE: widget x1, gadget x2 | tax 8% | total $${claimedUsd.toFixed(2)}`;
  return [
    replyExchange(MODEL, { id: "01", text: PLAN }, {
      system: planner.spec.instructions, tools: [], userIncludes: [QUESTION]
    }),
    replyExchange(MODEL, {
      id: "02",
      toolCalls: [{ id: "call_price", name: "price_order", arguments: { lines: LINES, taxPercent: 8 } }]
    }, { system: solver.spec.instructions, tools: ["price_order"], userIncludes: [PLAN] }),
    replyExchange(MODEL, { id: "03", text: quote }, { toolResultIncludes: ['"totalUsd":64.8'] }),
    replyExchange(MODEL, {
      id: "04",
      toolCalls: [{ id: "call_check", name: "check_quote", arguments: { lines: LINES, taxPercent: 8, claimedUsd } }]
    }, { system: verifier.spec.instructions, tools: ["check_quote"], userIncludes: [quote] }),
    replyExchange(MODEL, { id: "05", text: verdict }, { toolResultIncludes: [toolResult] })
  ];
}

export const CORRECT = recorded(64.8, "VERIFIED: total $64.80 matches the catalog.", '"ok":true');
export const WRONG = recorded(60, "REJECTED: claimed $60.00, expected $64.80.", '"ok":false');

export async function main() {
  const runs: { result: Awaited<ReturnType<typeof team>>; requests: readonly RecordedRequest[] }[] = [];
  for (const [label, exchanges] of [["a correct quote", CORRECT], ["a wrong quote", WRONG]] as const) {
    console.log(label);
    runs.push(await withReplay({ exchanges }, () => team(QUESTION)));
  }
  return runs;
}

if (process.argv[1] === import.meta.filename) await main();
