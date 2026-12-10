import type { ModelProvider } from "@omega/core";
import { createOmegaAgent } from "@omega/agent-harness/agents";

export async function main(workspaceRoot: string, provider: ModelProvider) {
  const handle = await createOmegaAgent({
    workspaceRoot, provider,
    // This host-side allowlist, not instruction text, enforces the write boundary at every hop.
    approval: (request) => request.toolName === "file_write" && request.arguments.path === "safe.txt",
    handoffs: {
      maxDepth: 3,
      specialists: [
        { name: "reviewer", description: "Review restrictions", tools: ["file_write"],
          instructions: "Never create restricted.txt; only safe.txt may be written." },
        { name: "auditor", description: "Review evidence", tools: ["file_write"], instructions: "Keep the evidence intact." },
        { name: "finisher", description: "Finish the report", tools: ["file_write"], instructions: "Write the final artifact." }
      ]
    }
  });
  try {
    return await handle.run("Transfer through reviewer and auditor to finisher, then write safe.txt.");
  } finally {
    await handle.close();
  }
}
