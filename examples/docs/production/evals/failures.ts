// What an eval does when something is wrong: an invalid suite is refused before any case runs, a
// judge missing a parameter throws after its case ran, a tool that throws fails a judge, and a model
// call that throws fails only its case. Prints one line per situation.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { agent, createOmega, tool, type DefineEvalSuiteOptions, type ModelProvider } from "@omega/core";

/** A stand-in model: calls `lookup_order` once per case, then answers; call 4 fails like an outage. */
function flakyModel(): ModelProvider {
  let calls = 0;
  return {
    id: "flaky",
    supports: ["text"],
    async generate(request) {
      calls += 1;
      if (calls === 4) throw new Error("upstream returned 503");
      const toolTurn = request.tools.length > 0 && !request.messages.some((m) => m.role === "tool");
      return toolTurn ? { content: "", toolCalls: [{ id: `call_${calls}`, name: "lookup_order", arguments: {} }] } : { content: "Done." };
    }
  };
}

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look an order up.",
  inputSchema: {},
  execute: () => {
    throw new Error("orders database is down");
  }
});

async function outcome(suite: DefineEvalSuiteOptions): Promise<string> {
  const app = createOmega({
    providers: [flakyModel()],
    agents: [agent({ name: "Desk", instructions: "Look the order up.", model: "flaky", tools: [lookupOrder] })]
  });
  try {
    const result = await app.evaluate(suite);
    return result.caseResults
      .map((c) => `${c.id} ${c.passed ? "passed" : "failed"}: ${c.error ?? c.judgeResults.map((j) => j.reason).join(" ")}`)
      .join("; ");
  } catch (error) {
    return `throws: ${(error as Error).message}`;
  }
}

export const SITUATIONS: readonly (readonly [string, DefineEvalSuiteOptions])[] = [
  ["no cases", { id: "orders", cases: [] }],
  ["unknown judge kind", { id: "orders", cases: [{ id: "a", input: "A-1", judges: [{ kind: "output.fuzzy" as "output.exact" }] }] }],
  ["mis-cased sequence mode", {
    id: "orders",
    cases: [{ id: "a", input: "A-1", judges: [{ kind: "tool.sequence", params: { names: ["lookup_order"], mode: "Exact" } }] }]
  }],
  ["judge missing a parameter", { id: "orders", cases: [{ id: "a", input: "A-1", judges: [{ kind: "output.exact" }] }] }],
  ["tool throws", { id: "orders", cases: [{ id: "a", input: "A-1", judges: [{ kind: "tool.success_rate" }] }] }],
  ["model call throws in case b", {
    id: "orders",
    judges: [{ kind: "output.contains", params: { text: "Done" } }],
    cases: [{ id: "a", input: "A-1" }, { id: "b", input: "B-2" }]
  }]
];

export async function main(): Promise<string[]> {
  const lines: string[] = [];
  for (const [label, suite] of SITUATIONS) lines.push(`${label}: ${await outcome(suite)}`);
  return lines;
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
