import type { ModelRequest, ModelResponse } from "@omega/core";

/** Script the coordinator's current wire contract from the dependency receipts it actually receives. */
export function directDecisionFixture(request: ModelRequest): ModelResponse {
  const prompt = request.messages.find((message) => message.role === "user")?.content;
  if (typeof prompt !== "string") throw new Error("Coordinator fixture requires its actual text prompt.");
  const dependencies = prompt.split("Completed dependency evidence:\n")[1]?.split("\nInstructions:")[0];
  if (dependencies === undefined) throw new Error("Coordinator dependency evidence is absent.");
  const evidenceUsed = [...dependencies.matchAll(/^- (\S+) via ([^\n]+)\n([\s\S]*?)(?=^- |$(?![\s\S]))/gm)].map((entry) => ({
    nodeId: entry[1]!,
    summary: `${entry[2]}: ${entry[3]?.trim()}`,
  }));
  if (evidenceUsed.length === 0) throw new Error("This acceptance fixture expects completed dependency receipts.");
  return { content: JSON.stringify({
    protocol: "omega-chat-direct-decision/v1",
    status: "complete",
    decision: "The dependency artifacts support the integration review; coder publication remains subject to governed merge review.",
    evidenceUsed,
    remainingRisks: ["These deterministic fixture artifacts establish no real-model or merged-code release acceptance."],
    nextActions: ["Inspect the existing coder artifacts and obtain governed merge receipts before publication."],
  }) };
}
