// maxUnreservedTaskTokens, modelPriceTable and routing: the three ways the executor limits and
// records what a task spends on its model.
import { createProviderFromModel, tool } from "@omega/core";
import {
  createAgentLoopExecutor,
  type AgentLoopExecutorOptions,
  type ManagedAgentSpecInput,
  type ManagedTaskExecutionContext
} from "@omega/core/harness-os-managed-agents";

type NewContext = (spec?: Partial<ManagedAgentSpecInput>) => Promise<ManagedTaskExecutionContext>;
type Limits = Pick<
  AgentLoopExecutorOptions,
  "maxUnreservedTaskTokens" | "modelPriceTable" | "routing"
>;

const MODEL = "openai:gpt-4o-mini";
const UNPRICED_MODEL = "mistral:mistral-large-latest";
const price = { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 };
const perTask = { maxTokens: 20_000, maxCostUsd: 0.05, maxWallMs: 60_000 };

async function drive(ctx: ManagedTaskExecutionContext, limits: Limits, model = MODEL) {
  const checkStatus = tool({
    name: "check_status",
    description: "Check an order's status.",
    inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
    annotations: { readOnly: true, approval: { mode: "never" } },
    execute: () => ({ status: "packed" })
  });
  const executor = createAgentLoopExecutor({
    provider: createProviderFromModel(model),
    buildTools: () => [checkStatus],
    ...limits
  });
  const outcome = await executor.executeTask(ctx);
  if (outcome.kind === "awaiting_approval") return "awaiting approval";
  const { status, failureReason, spend, modelRoutingReceipt } = outcome.result;
  const detail = failureReason ?? `${spend.tokens} tokens, $${spend.costUsd.toFixed(6)}`;
  const route = modelRoutingReceipt === undefined
    ? ""
    : `; route receipt ${modelRoutingReceipt.provider}/${modelRoutingReceipt.model}`;
  return `${status}: ${detail}${route}`;
}

export async function main(newContext: NewContext) {
  const budget = { perTask };
  const priced = { [MODEL]: price };
  const routing = {
    backend: "openai-responses",
    provider: "openai",
    model: "gpt-4o-mini",
    providerId: MODEL,
    priceTable: priced
  };
  const runs: [string, Partial<ManagedAgentSpecInput>, Limits, string?][] = [
    ["maxUnreservedTaskTokens 100", {}, { maxUnreservedTaskTokens: 100 }], // (1)
    ["budget, no price", { budget }, {}, UNPRICED_MODEL], // (2)
    ["budget, modelPriceTable", { budget }, { modelPriceTable: priced }], // (3)
    [
      "modelRoute, routing",
      { budget, metadata: { modelRoute: "gpt-4o-mini" } }, // (4)
      { modelPriceTable: priced, routing }
    ]
  ];
  const lines: string[] = [];
  for (const [label, spec, limits, model] of runs) {
    lines.push(`${label.padEnd(27)} ${await drive(await newContext(spec), limits, model)}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}
