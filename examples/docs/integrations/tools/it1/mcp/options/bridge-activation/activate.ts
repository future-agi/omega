// MCP bridge intake and activation, end to end: record the plan of an untrusted server as a
// pending intake, see which activation gates block it, accept it, activate it with evidence, and
// only then build the tools an agent can call.
import { fileURLToPath } from "node:url";
import {
  createMcpClientBridgeExecutor,
  createMcpToolBridgeActivationPlan,
  createMcpToolBridgeActivationReceipt,
  createMcpToolBridgeRuntimeTools,
  InMemoryMcpToolBridgeIntakeStore,
  McpStdioClient,
  planMcpToolBridge,
  runAgent,
  type McpToolBridgeActivationEvidence,
  type McpToolBridgeActivationPlan
} from "@omega/core";

export const NOTES_SERVER = fileURLToPath(
  new URL("../../../../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url)
);

const failing = (plan: McpToolBridgeActivationPlan) =>
  plan.gates.filter((gate) => gate.required && !gate.passed).map((gate) => gate.name).join(", ");

export async function main() {
  const client = new McpStdioClient({ command: process.execPath, args: [NOTES_SERVER] });
  try {
    const plan = await planMcpToolBridge(client, { source: "notes", namePrefix: "notes_" });
    const store = new InMemoryMcpToolBridgeIntakeStore();
    const pending = await store.save({ plan, ownerId: "platform-team" }); // (1)

    const evidence: McpToolBridgeActivationEvidence = {
      bridgeAdapterId: "notes-stdio", // (2)
      trustProviders: [{ providerId: "security-review", status: "verified" }] // (3)
    };
    const early = createMcpToolBridgeActivationPlan(pending, evidence);
    console.log(`pending intake: ${early.status} by ${failing(early)}`);

    const accepted = await store.accept(pending.id, { reviewerId: "ana" }); // (4)
    const ready = createMcpToolBridgeActivationPlan(accepted, evidence);
    const receipt = createMcpToolBridgeActivationReceipt(ready, { activatedBy: "ana" }); // (5)
    console.log(`accepted intake: ${ready.status}; receipt ${receipt.status}, ` +
      `${receipt.toolsActivated} tools`);

    const executor = createMcpClientBridgeExecutor(client); // (6)
    const tools = createMcpToolBridgeRuntimeTools(accepted, receipt, executor, {
      targets: ["server"] // (7)
    });
    const result = await runAgent(
      { name: "Note taker", instructions: "Save the note.", model: "openai:gpt-4o-mini", tools },
      "Remember that the release is on Friday.",
      { approveTool: () => ({ approved: true, reviewerId: "you" }) } // (8)
    );
    console.log(`answer: ${result.content}`);
    return { pending, accepted, early, ready, receipt, tools, result };
  } finally {
    await client.close();
  }
}

// Run directly (the page's output block), it answers from the recorded replies in replies.ts.
if (process.argv[1] === import.meta.filename) {
  const { withReplay } = await import("@omega/core/testing");
  const { SAVE_NOTE } = await import("../../replies.ts");
  await withReplay({ exchanges: SAVE_NOTE }, main);
}
