// The command behind the Tool forge page's first output block: smallest-example.ts against four
// recorded OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/tool-forge/smallest-example-output.ts
import { replyExchange, withReplay, type RecordedRequest } from "@omega/core/testing";
import { RuntimeToolForge, type ForgeLoopResult, type ToolForgeResult } from "@omega/core";
import { main as example } from "./smallest-example.ts";

const MODEL = "openai:gpt-4o-mini";

export const SAMPLES = [120, 95, 310, 101, 99, 250, 102, 97, 400, 110];

/** What the tool writer answers: one parameterized function, its tests and its input schema. */
export const WRITTEN_TOOL = {
  code:
    "function p95_latency(input) { const s = [...input.samples].sort((a, b) => a - b); " +
    "return { p95: s[Math.ceil(0.95 * s.length) - 1] }; }",
  description: "The 95th percentile of latency samples, by nearest rank.",
  tests: [
    { name: "ten samples", input: { samples: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }, assertion: "equals", expected: { p95: 10 } },
    { name: "one sample", input: { samples: [42] }, assertion: "equals", expected: { p95: 42 } }
  ],
  inputSchema: { samples: { type: "array", items: { type: "number" } } }
};

/** The agent asks for a tool, the writer writes it, the agent calls it, then answers. */
export const RECORDED = [
  replyExchange(
    MODEL,
    {
      id: "01",
      toolCalls: [
        {
          id: "call_01",
          name: "forge_tool",
          arguments: { capability: "p95_latency", reason: "No tool computes a percentile of samples." }
        }
      ]
    },
    { tools: ["forge_tool"] }
  ),
  replyExchange(MODEL, { id: "02", text: JSON.stringify(WRITTEN_TOOL) }, { tools: [], userIncludes: ["capability: p95_latency"] }),
  replyExchange(
    MODEL,
    { id: "03", toolCalls: [{ id: "call_02", name: "p95_latency", arguments: { samples: SAMPLES } }] },
    { tools: ["forge_tool", "p95_latency"], toolResultIncludes: ['"adopted":true'] }
  ),
  replyExchange(MODEL, { id: "04", text: "The p95 latency is 400 ms." }, { toolResultIncludes: ['{"p95":400}'] })
];

export async function main() {
  // Keep each result the runtime's call of forge.forge() returns, so the summary can read its rounds and receipt.
  const forged: ToolForgeResult[] = [];
  const forge = RuntimeToolForge.prototype.forge;
  RuntimeToolForge.prototype.forge = async function (this: RuntimeToolForge, input) {
    const outcome = await forge.call(this, input);
    forged.push(outcome);
    return outcome;
  };
  try {
    const run = await withReplay({ exchanges: RECORDED }, example);
    for (const line of summary(run, forged)) console.log(line);
    return run;
  } finally {
    RuntimeToolForge.prototype.forge = forge;
  }
}

/** Three closing lines, each read from the run: what improved, the forge's test gate, and how to undo the adoption. */
function summary(run: { readonly requests: readonly RecordedRequest[]; readonly result: Awaited<ReturnType<typeof example>> }, forged: ToolForgeResult[]): string[] {
  const outcome = forged[0]!;
  const loop = outcome.result as ForgeLoopResult;
  const name = loop.registeredName ?? "none";
  const offered = (index: number) => run.requests[index]!.view.tools.filter((tool) => tool === name).length;
  const call = run.result.result.toolResults.find((result) => result.name === name);
  const last = loop.rounds[loop.rounds.length - 1]!;
  const passed = last.tests.length - last.failedTests.length;
  const rolledBack = loop.rollback?.() ?? false;
  const held = run.result.forge.registeredTools().map((tool) => tool.name).join(", ") || "none";
  return [
    `improved: tools offered that compute ${name} ${offered(0)} -> ${offered(run.requests.length - 1)} ` +
      `(request 1 -> request ${run.requests.length}), its call ok=${call?.ok} returned ${JSON.stringify(call?.content)}`,
    `gate: forge test gate ${outcome.adopted ? "pass" : "refuse"} (round ${last.round} of ${loop.rounds.length}: ` +
      `${passed} of ${last.tests.length} tests passed, ${last.failedTests.length} failed, signature verified ${loop.receipt?.signatureVerified}, adopted ${outcome.adopted})`,
    `rollback: (forgeResult.result as ForgeLoopResult).rollback() -> unregisters forged tool ${name} (returned ${rolledBack}; ` +
      `its first version, so no prior version id) and restores the forge's prior toolset: ${held}`
  ];
}

if (process.argv[1] === import.meta.filename) await main();
