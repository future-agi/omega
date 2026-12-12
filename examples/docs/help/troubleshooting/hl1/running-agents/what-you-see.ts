// The command behind the SDK "What you see" blocks on the running-agents page: it runs the page's
// agent against recorded OpenAI replies, or with no request at all, and prints the error.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
import { runAgent } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { installReplayFetch, type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main as runCancel } from "./cancel.ts";
import { main as runTurns } from "./turns.ts";
import { atlasApp } from "./typed-reply.ts";

/** budget.ts's run with a budget that has no price for the model: refused before any request. */
export function runUnpriced() {
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: "openai:gpt-4o-mini" },
    "What is the capital of Portugal?",
    { spendBudget: { maxRunUsd: 0.05, priceTable: {} } }
  );
}

/** A reply that is JSON but leaves out a key the schema requires, and the same reply on the repair turn. */
export const missingCapital: ReplayFixture = {
  exchanges: ["01", "02"].map((id) => replyExchange(MODELS.openai, { text: '{"country":"Portugal"}', id }))
};

const search = (id: string) => ({ id, name: "search_docs", arguments: { query: "install" } });

/** Two turns with no text and no tool call: the first and the retry the runtime allows. */
export const emptyTwice: ReplayFixture = {
  exchanges: [replyExchange(MODELS.openai, { text: "", id: "01" }), replyExchange(MODELS.openai, { text: "", id: "02" })]
};

/** A model that only ever calls the tool: two tool turns, then two tool calls on the final turns. */
export const toolsOnly: ReplayFixture = {
  exchanges: ["01", "02", "03", "04"].map((id) => replyExchange(MODELS.openai, { toolCalls: [search(`call_${id}`)], id }))
};

export const CASES = ["empty-response", "final-turn-tool", "json-invalid", "unpriced-budget", "aborted"] as const;

/** Run the agent against a fixture, and say how many model calls the run made before it failed. */
async function replayed(fixture: ReplayFixture, run: () => Promise<unknown>, calls: number[]) {
  const replay = installReplayFetch(fixture);
  try {
    await run();
  } finally {
    replay.restore();
    calls.push(replay.requests.length);
    replay.assertDone();
  }
}

export async function failureOf(name: string, calls: number[] = []): Promise<unknown> {
  const quiet = console.error;
  console.error = () => {};
  try {
    if (name === "empty-response") await replayed(emptyTwice, () => runTurns(), calls);
    else if (name === "final-turn-tool") await replayed(toolsOnly, () => runTurns(2), calls);
    else if (name === "json-invalid") await withReplay(missingCapital, () => atlasApp().runJson("What is the capital of Portugal?"));
    else if (name === "unpriced-budget") await runUnpriced();
    else if (name === "aborted") {
      const controller = new AbortController();
      controller.abort();
      await runCancel(controller.signal);
    } else throw new RangeError(`Unknown case ${name}. Cases: ${CASES.join(", ")}.`);
  } catch (error) {
    if (error instanceof RangeError) throw error;
    return error;
  } finally {
    console.error = quiet;
  }
  throw new Error(`The ${name} run did not fail.`);
}

export async function main(name = "empty-response"): Promise<string> {
  const calls: number[] = [];
  const error = (await failureOf(name, calls)) as Error & { code?: unknown; reason?: unknown; dimension?: unknown };
  const fields = [
    typeof error.code === "string" ? `code: ${error.code}` : "",
    typeof error.reason === "string" ? `reason: ${error.reason}` : "",
    typeof error.dimension === "string" ? `dimension: ${error.dimension}` : ""
  ].filter((field) => field !== "");
  const made = calls.length > 0 ? [`model calls: ${calls[0]}`] : [];
  return [`${error.name}: ${error.message}`, ...(fields.length > 0 ? [fields.join("   ")] : []), ...made].join("\n");
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.argv[2]));
