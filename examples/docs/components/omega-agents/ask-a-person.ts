import { createOmegaAgent, readOmegaAgentSession } from "@omega/agent-harness/agents";

// Both processes reconstruct the same model, instructions, tools and questions.
export function openAgent(workspaceRoot: string) {
  return createOmegaAgent({
    model: "openai:gpt-4o-mini",
    env: { OPENAI_API_KEY: process.env.OPENAI_API_KEY },
    workspaceRoot,
    durableApprovals: true,
    ask: [
      {
        name: "region",
        description: "Ask a person which region the report covers.",
        question: "Which region should the report cover?",
        answerSchema: {
          type: "object",
          properties: { region: { type: "string", enum: ["east", "west"] } },
          required: ["region"],
          additionalProperties: false
        },
        run: (answer) => `The person chose ${(answer as { region: string }).region}.`
      }
    ]
  });
}

export async function ask(workspaceRoot: string) {
  const agent = await openAgent(workspaceRoot);
  try {
    return await agent.run({ sessionId: "report", task: "Ask which region to report on, then write it to region.txt." });
  } finally {
    await agent.close();
  }
}

export async function answer(workspaceRoot: string) {
  const snapshot = await readOmegaAgentSession(workspaceRoot, "report");
  if (snapshot?.execution !== "suspended" || !snapshot.pendingApproval) throw new Error("No question is waiting");
  const { approvalId, requests } = snapshot.pendingApproval;
  // A question takes an answer under its callId; every other request takes a boolean decision.
  const answers = Object.fromEntries(requests.filter((request) => request.ask).map((request) => [request.callId, { region: "east" }]));
  const decisions = Object.fromEntries(requests.filter((request) => !request.ask).map((request) => [request.callId, false]));
  const agent = await openAgent(workspaceRoot);
  try {
    return await agent.run({ sessionId: "report", resume: { approvalId, decisions, answers } });
  } finally {
    await agent.close();
  }
}
