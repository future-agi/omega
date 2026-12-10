// What the runtime does with each field of a ModelResponse. A scripted provider returns the replies
// of one case in order; running this file prints what the run did with them.
import {
  runAgent,
  tool,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RunOutput
} from "@omega/core";

export function scriptedModel(replies: ModelResponse[], seen: ModelRequest[] = []): ModelProvider {
  const queue = [...replies];
  return {
    id: "scripted",
    supports: ["text"],
    async generate(request) {
      seen.push({ ...request, messages: [...request.messages] });
      const reply = queue.shift();
      if (reply === undefined) throw new Error("scripted model: no reply left");
      return reply; // (1)
    }
  };
}

const capitalOf = tool({
  name: "capital_of",
  description: "The capital of a country.",
  inputSchema: { country: "string" },
  execute: ({ country }: { country: string }) => ({ country, capital: "Lisbon" })
});

export async function main(
  replies: ModelResponse[],
  seen: ModelRequest[] = []
): Promise<RunOutput> {
  const helper = {
    name: "Helper",
    instructions: "Answer in one sentence.",
    model: "scripted",
    tools: [capitalOf]
  };
  return runAgent(helper, "What is the capital of Portugal?", {
    providers: [scriptedModel(replies, seen)]
  });
}

const lisbon = { content: "Lisbon.", usage: { inputTokens: 40, outputTokens: 3 } };
const call = { id: "call_1", name: "capital_of", arguments: { country: "Portugal" } };

export const CASES: readonly (readonly [string, ModelResponse[]])[] = [
  ["content and usage", [lisbon]],
  [
    "toolCalls, then an answer",
    [{ content: "", toolCalls: [call], usage: { inputTokens: 30, outputTokens: 5 } }, lisbon]
  ],
  ["blank, then an answer", [{ content: "" }, lisbon]],
  ["blank twice", [{ content: "" }, { content: " " }]],
  [
    "decline: classifier_refusal",
    [{
      content: "I can't help with that.",
      decline: { kind: "classifier_refusal", providerReason: "refusal" }
    }]
  ],
  [
    "decline: content_blocked",
    [{ content: "", decline: { kind: "content_blocked", providerReason: "SAFETY" } }]
  ],
  [
    "decline beside toolCalls",
    [{ content: "", toolCalls: [call], decline: { kind: "content_blocked", providerReason: "SAFETY" } }, lisbon]
  ],
  [
    "toolCalls at the output limit, then an answer",
    [{ content: "", toolCalls: [call], raw: { finishReason: "length" } }, lisbon]
  ],
  ["handoff", [{ content: "", handoff: { toAgentId: "billing", reason: "A refund question." } }]],
  [
    "learningSignals",
    [{
      ...lisbon,
      learningSignals: [{ kind: "preference", content: "Answer in one word.", confidence: 0.9 }]
    }]
  ]
];

/** One line per case: how many calls the run made, and what it returned or threw. */
export async function whatHappens(): Promise<string[]> {
  const lines: string[] = [];
  for (const [label, replies] of CASES) {
    const seen: ModelRequest[] = [];
    let outcome: string;
    try {
      const result = await main(replies, seen);
      const parts = [`content ${JSON.stringify(result.content)}`];
      if (result.usage !== undefined) parts.push(`usage ${JSON.stringify(result.usage)}`);
      const { decline, handoff } = result;
      if (decline !== undefined) parts.push(`decline ${decline.kind}/${decline.providerReason}`);
      if (handoff !== undefined) parts.push(`handoff to ${handoff.toAgentId}`);
      for (const failed of result.toolResults.filter((toolResult) => !toolResult.ok)) {
        parts.push(`${failed.name} ${JSON.stringify(failed.error)}`);
      }
      for (const item of result.learningItems) parts.push(`learning item "${item.content}"`);
      outcome = parts.join(", ");
    } catch (error) {
      const { name, code } = error as Error & { code?: string };
      outcome = `threw ${name} (${code})`;
    }
    const retry = seen[1];
    const effort = JSON.stringify(retry?.reasoningEffort);
    const retried = retry === undefined || retry.toolChoice === undefined
      ? ""
      : ` (call 2: toolChoice ${retry.toolChoice}, reasoningEffort ${effort})`;
    lines.push(`${label}`, `  calls: ${seen.length}${retried}`, `  ${outcome}`);
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) {
  for (const line of await whatHappens()) console.log(line);
}
