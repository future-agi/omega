// Which tool calls reach the approval handler, for each combination of annotations, at the default
// approvalRiskThreshold ("high") and at "medium". Every tool is called once in one turn against
// recorded OpenAI replies: no key, no network.
import { runAgent, tool, type ToolAnnotations, type ToolRiskLevel } from "@omega/core";
import { installReplayFetch, replyExchange } from "@omega/core/testing";

export const CASES: readonly (readonly [string, ToolAnnotations | undefined])[] = [
  ["no_annotations", undefined],
  ["mode_never", { risk: "critical", approval: { mode: "never" } }],
  ["mode_always", { risk: "low", approval: { mode: "always" } }],
  ["on_risk_high", { risk: "high", approval: { mode: "on-risk" } }],
  ["on_risk_medium", { risk: "medium", approval: { mode: "on-risk" } }],
  ["on_risk_no_risk", { approval: { mode: "on-risk" } }],
  ["risk_high", { risk: "high" }],
  ["risk_medium", { risk: "medium" }],
  ["destructive", { destructive: true }],
  ["destructive_mode_never", { destructive: true, approval: { mode: "never" } }]
];

const TOOLS = CASES.map(([name, annotations]) =>
  tool({
    name,
    description: `Test tool ${name}.`,
    ...(annotations !== undefined ? { annotations } : {}),
    execute: () => ({ ran: true })
  })
);

const MODEL = "openai:gpt-4o-mini";
const RECORDED = [
  replyExchange(MODEL, {
    id: "01",
    toolCalls: CASES.map(([name], index) => ({ id: `call_${index + 1}`, name, arguments: {} }))
  }),
  replyExchange(MODEL, { id: "02", text: "Done." })
];

/** The names of the tools whose call reached the handler, at this threshold. */
export async function asked(approvalRiskThreshold: ToolRiskLevel): Promise<string[]> {
  const names: string[] = [];
  const replay = installReplayFetch({ exchanges: RECORDED });
  try {
    await runAgent(
      { name: "Probe", instructions: "Call every tool.", model: MODEL, tools: TOOLS },
      "Go.",
      {
        approvalRiskThreshold,
        approveTool: (request) => {
          names.push(request.toolName);
          return { approved: true };
        }
      }
    );
  } finally {
    replay.restore();
  }
  replay.assertDone();
  return names;
}

export async function main(): Promise<string[]> {
  const high = await asked("high");
  const medium = await asked("medium");
  const width = Math.max(...CASES.map(([name]) => name.length));
  const lines = [`${"tool".padEnd(width)}  "high" (default)  "medium"`];
  for (const [name] of CASES) {
    const cell = (list: string[]) => (list.includes(name) ? "asked" : "runs").padEnd(16);
    lines.push(`${name.padEnd(width)}  ${cell(high)}  ${cell(medium)}`.trimEnd());
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
