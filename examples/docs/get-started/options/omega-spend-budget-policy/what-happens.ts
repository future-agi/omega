// What each spendBudget option does to the quickstart agent's two calls to openai:gpt-4o-mini.
// Every case replays OpenAI's recorded replies (../../hello-no-key.ts): no key, no network.
import {
  InMemoryTraceSink,
  OmegaSpendBudgetExceededError,
  runAgent,
  type OmegaSpendBudgetPolicy
} from "@omega/core";
import { installReplayFetch } from "@omega/core/testing";
import { RECORDED } from "../../hello-no-key.ts";
import { getWeather } from "../../hello.ts";

const priceTable = { "openai:gpt-4o-mini": { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } };

export const CASES: readonly (readonly [string, OmegaSpendBudgetPolicy])[] = [
  ["maxRunUsd: 0.05, priceTable", { maxRunUsd: 0.05, priceTable }],
  ["maxRunUsd: 0.01, priceTable", { maxRunUsd: 0.01, priceTable }],
  ["maxRunUsd: 0.004, priceTable", { maxRunUsd: 0.004, priceTable }],
  ["maxRunUsd: 0.05", { maxRunUsd: 0.05 }],
  ["maxRunTokens: 5000", { maxRunTokens: 5000 }],
  ["maxRunTokens: 1300, priceTable", { maxRunTokens: 1300, priceTable }],
  ["maxRunTokens: 800, priceTable", { maxRunTokens: 800, priceTable }],
  [
    "maxRunUsd: 0.05, reserveOutputTokens: 256, priceTable",
    { maxRunUsd: 0.05, reserveOutputTokens: 256, priceTable }
  ],
  ['maxRunTokens: 100, mode: "warn"', { maxRunTokens: 100, mode: "warn" }]
];

export interface Outcome {
  readonly answered: boolean;
  /** Requests sent to the vendor. */
  readonly calls: number;
  /** `max_output_tokens` of each request, when the budget set one. */
  readonly outputCaps: readonly (number | undefined)[];
  readonly refused?: OmegaSpendBudgetExceededError;
  readonly warnings: number;
  readonly costUsd?: number;
}

export async function outcome(spendBudget: OmegaSpendBudgetPolicy): Promise<Outcome> {
  const replay = installReplayFetch({ exchanges: RECORDED });
  const trace = new InMemoryTraceSink();
  const agent = {
    name: "Weather helper",
    instructions: "Call get_weather, then answer in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: [getWeather]
  };
  let answered = false;
  let refused: OmegaSpendBudgetExceededError | undefined;
  let costUsd: number | undefined;
  try {
    const result = await runAgent(agent, "What's the weather in Lisbon today?", { spendBudget, trace });
    answered = true;
    costUsd = result.usage?.costUsd;
  } catch (error) {
    if (!(error instanceof OmegaSpendBudgetExceededError)) throw error;
    refused = error;
  } finally {
    replay.restore();
  }
  if (replay.failures.length > 0) throw new Error(replay.failures.join("; "));
  return {
    answered,
    calls: replay.requests.length,
    outputCaps: replay.requests.map((request) => request.body.max_output_tokens as number | undefined),
    ...(refused !== undefined ? { refused } : {}),
    warnings: trace.events.filter((event) => event.kind === "model.spend_budget.warned").length,
    ...(costUsd !== undefined ? { costUsd } : {})
  };
}

function describe(result: Outcome): string {
  if (result.refused !== undefined) {
    return `refused before call ${result.calls + 1} (${result.refused.dimension})`;
  }
  const capped = result.outputCaps.some((cap) => cap !== undefined);
  const parts = [`answered in ${result.calls} calls`];
  parts.push(capped ? `output caps ${result.outputCaps.join(", ")}` : "no output cap");
  if (result.costUsd !== undefined) parts.push(`cost $${result.costUsd.toFixed(6)}`);
  if (result.warnings > 0) parts.push(`${result.warnings} warnings`);
  return parts.join("; ");
}

export async function main() {
  const results: Outcome[] = [];
  for (const [label, budget] of CASES) {
    const result = await outcome(budget);
    results.push(result);
    console.log(`{ ${label} }`);
    console.log(`  ${describe(result)}`);
  }
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
