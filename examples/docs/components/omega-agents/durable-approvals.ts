import { createOmegaAgent, readOmegaAgentSession } from "@omega/agent-harness/agents";

// Both processes reconstruct the same model, instructions, tools and limits.
export function openAgent(workspaceRoot: string) {
  return createOmegaAgent({
    model: "openai:gpt-4o-mini",
    env: { OPENAI_API_KEY: process.env.OPENAI_API_KEY },
    workspaceRoot,
    durableApprovals: true,
    approval: () => "suspend"
  });
}

export async function propose(workspaceRoot: string) {
  const agent = await openAgent(workspaceRoot);
  try {
    return await agent.run({ sessionId: "review", task: "Write Ready. to summary.md." });
  } finally {
    await agent.close();
  }
}

export async function review(workspaceRoot: string) {
  const snapshot = await readOmegaAgentSession(workspaceRoot, "review");
  if (snapshot?.execution !== "suspended" || !snapshot.pendingApproval) {
    throw new Error("No suspended approval to review");
  }
  const { approvalId, requests } = snapshot.pendingApproval;
  // This host policy approves only these exact bytes, not every write to this path.
  const decisions = Object.fromEntries(requests.map((request) => [request.callId,
    request.toolName === "file_write" && request.arguments.path === "summary.md" &&
      request.arguments.content === "Ready."
  ]));
  const agent = await openAgent(workspaceRoot);
  try {
    return await agent.run({ sessionId: "review", resume: { approvalId, decisions } });
  } finally {
    await agent.close();
  }
}

if (process.argv[1] === import.meta.filename) {
  const workspaceRoot = process.argv[3] ?? process.cwd();
  if (process.argv[2] === "propose") console.log(await propose(workspaceRoot));
  else if (process.argv[2] === "review") console.log(await review(workspaceRoot));
  else throw new Error("Use propose or review, followed by an absolute workspace directory");
}
