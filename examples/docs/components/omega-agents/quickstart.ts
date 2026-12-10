// Omega Agents, the smallest working example: an agent reads a file in its workspace and writes a
// summary next to it. The approval callback allows that one write; every other write is denied.
import { resolve } from "node:path";
import { createOmegaAgent } from "@omega/agent-harness/agents";

export async function main(workspaceRoot: string) {
  const agent = await createOmegaAgent({
    model: "openai:gpt-4o-mini",
    env: { OPENAI_API_KEY: process.env.OPENAI_API_KEY },
    workspaceRoot,
    approval: (request) =>
      request.toolName === "file_write" && request.arguments.path === "summary.md"
  });
  try {
    const result = await agent.run("Read notes.md and write a one-line summary to summary.md.");
    console.log(result.status, result.toolsUsed.join(", "));
    return result;
  } finally {
    await agent.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(resolve(process.argv[2] ?? process.cwd()));
