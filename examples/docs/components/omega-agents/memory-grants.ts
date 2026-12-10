import { createOmegaAgent, createOmegaAgentMemoryGate } from "@omega/agent-harness/agents";

export async function main(workspaceRoot: string) {
  const gate = createOmegaAgentMemoryGate([
    { sessionId: "conventions", scope: "reports", rights: ["write"] },
    { sessionId: "research", scope: "reports", rights: ["read"] }
  ]);
  const agent = await createOmegaAgent({
    model: "openai:gpt-4o-mini",
    env: { OPENAI_API_KEY: process.env.OPENAI_API_KEY },
    workspaceRoot,
    memory: { scope: "reports", gate },
    approval: (request, context) => context.sessionId === "conventions" &&
      request.toolName === "memory_remember" &&
      request.arguments.content === "End each finding with its source file."
  });
  try {
    const written = await agent.run({ sessionId: "conventions",
      task: "Use memory_remember to store: End each finding with its source file." });
    const recalled = await agent.run({ sessionId: "research",
      task: "Use memory_recall to find the finding convention." });
    gate.revoke({ sessionId: "research", scope: "reports" });
    const revoked = await agent.run({ sessionId: "research",
      task: "Try memory_recall again; access has been revoked." });
    return { written, recalled, revoked };
  } finally {
    await agent.close();
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.argv[2] ?? process.cwd()));
