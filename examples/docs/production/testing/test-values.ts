// The test-values table on the testing page: what to script to get each outcome or error, and what
// the run does with it. Each row runs the same order-desk agent; the scripted rows swap in a scripted
// model, the vendor rows replay a recorded HTTP error. Prints one line per row.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { runAgent, tool, type JsonObject, type ModelResponse, type RunAgentOptions } from "@omega/core";
import { scriptedModel, withReplay, type ReplayExchange, type ScriptedTurn } from "@omega/core/testing";

const MODEL = "openai:gpt-4o-mini";
const quote = tool({
  name: "quote",
  description: "Price a number of seats.",
  inputSchema: { seats: "integer" },
  execute: ({ seats }: { seats: number }) => ({ totalUsd: seats * 12 })
});
const lookupOrder = tool({
  name: "lookup_order",
  description: "Look an order up.",
  inputSchema: {},
  execute: () => {
    throw new Error("orders database is down");
  }
});
const desk = { name: "Desk", instructions: "Help the customer.", model: MODEL, tools: [quote, lookupOrder] };
const call = (name: string, args: JsonObject = {}): ModelResponse => ({
  content: "",
  toolCalls: [{ id: `call_${name}`, name, arguments: args }]
});

async function outcome(run: () => Promise<Awaited<ReturnType<typeof runAgent>>>): Promise<string> {
  try {
    const result = await run();
    const failed = result.toolResults.filter((r) => !r.ok);
    if (failed.length > 0) return `failed tool result "${failed[0]!.error}", then the answer "${String(result.content)}"`;
    return `answers "${String(result.content)}"`;
  } catch (error) {
    const { name, message } = error as Error;
    return `throws ${name}: ${message.split(" {")[0]}`; // A vendor error's JSON body follows " {".
  }
}

function scripted(turns: readonly ScriptedTurn[], options: RunAgentOptions = {}) {
  const model = scriptedModel({ id: MODEL, turns });
  return () => runAgent(desk, "Help me.", { providerFromModel: () => model, ...options });
}

function vendorError(status: number, message: string) {
  const exchange: ReplayExchange = {
    request: { method: "POST", url: "https://api.openai.com/v1/responses" },
    response: { status, json: { error: { message } } }
  };
  return async () => (await withReplay({ exchanges: [exchange] }, () => runAgent(desk, "Help me."))).result;
}

const aborted = new AbortController();
aborted.abort();

export const ROWS: readonly (readonly [string, () => Promise<Awaited<ReturnType<typeof runAgent>>>])[] = [
  ["tool arguments that break the schema", scripted([call("quote", { seats: "three" }), { content: "Sorry." }])],
  ["a tool the agent was not given", scripted([call("refund_order"), { content: "Sorry." }])],
  ["a tool body that throws", scripted([call("lookup_order"), { content: "Sorry." }])],
  ["an empty answer, twice", scripted([{ content: "" }, { content: "" }])],
  ["a tool call on every turn, maxTurns 2", scripted([1, 2, 3, 4].map((n) => call("quote", { seats: n })), { maxTurns: 2 })],
  ["a model call that throws", scripted([new Error("upstream returned 503")])],
  ["fewer replies than the run needs", scripted([call("quote", { seats: 3 })])],
  ["the vendor answers 401", vendorError(401, "Incorrect API key provided.")],
  ["the vendor answers 429", vendorError(429, "Rate limit reached.")],
  ["a run whose signal is already aborted", scripted([{ content: "Hi." }], { run: { signal: aborted.signal } })]
];

export async function main(): Promise<string[]> {
  const lines: string[] = [];
  for (const [label, run] of ROWS) lines.push(`${label} -> ${await outcome(run)}`);
  return lines;
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
