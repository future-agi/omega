// Pause a run at an approval and finish it later. When approveTool throws, onToolApprovalPending
// hands you the tool turn to save; pendingToolTurn resumes that turn without asking the model again.
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createProviderFromModel,
  tool,
  type RuntimePendingToolTurn
} from "@omega/core";

export async function main() {
  const refunds: string[] = [];
  const refundOrder = tool({
    name: "refund_order",
    description: "Refund an order.",
    inputSchema: { orderId: "string" },
    annotations: { destructive: true },
    execute: ({ orderId }: { orderId: string }) => {
      refunds.push(orderId);
      return { orderId, refunded: true };
    }
  });
  const provider = createProviderFromModel("openai:gpt-4o-mini");
  const agent = {
    id: "refunds",
    name: "Refund desk",
    instructions: "Refund the order the user names.",
    model: provider.id,
    tools: ["refund_order"]
  };
  const runtimeWith = (approveTool: () => { approved: boolean }) =>
    new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry({ validateInput: true }).register(refundOrder),
      approveTool
    });

  let saved: RuntimePendingToolTurn | undefined;
  const log: string[] = [];
  const ask = () => {
    throw new Error("Waiting for a person to approve the refund."); // (1)
  };
  await runtimeWith(ask)
    .run(agent, { input: "Refund order A-1042." }, {
      onToolApprovalPending: ({ index, messages }) => {
        saved = { index, messages }; // (2)
      }
    })
    .catch((error: Error) => log.push(`paused: ${error.message}`));
  log.push(`saved turn ${saved?.index}, refunds so far: ${refunds.length}`);

  if (saved === undefined) throw new Error("The run did not pause at the approval.");
  const approve = () => ({ approved: true }); // (3)
  const resumed = await runtimeWith(approve).run(agent, { input: "Refund order A-1042." }, {
    pendingToolTurn: saved // (4)
  });
  log.push(`resumed: ${resumed.content}`);
  log.push(`refunds: ${refunds.join(", ")}`);
  for (const line of log) console.log(line);
  return { log, resumed };
}

if (process.argv[1] === import.meta.filename) await main();
