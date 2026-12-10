// Options example: AgentOrchestrationWorkItemInput, the fields that say what the work is and who
// owns, reviews and waits for it: id, title, objective, ownerId, reviewerId and dependsOn.
import {
  createAgentOrchestrationPlan,
  createAgentOrchestrationReceipt,
  createAgentOrchestrationTrace,
  type AgentOrchestrationWorkItemInput
} from "@omega/core";

export function divide(workItems: AgentOrchestrationWorkItemInput[]) {
  const plan = createAgentOrchestrationPlan({
    planId: "notes",
    createdAt: "2026-09-25T09:00:00.000Z",
    objective: "Ship the 2.4.0 release notes.",
    participants: [
      { endpoint: { id: "agent:writer", kind: "agent" }, role: "owner", required: true },
      { endpoint: { id: "agent:editor", kind: "agent" }, role: "reviewer", required: true }
    ],
    workItems
  });
  const trace = createAgentOrchestrationTrace(plan);
  const receipt = createAgentOrchestrationReceipt({ plan, trace });
  const divideGate = receipt.gates.find((gate) => gate.phase === "divide");
  const planning = ["unknown_owner", "unknown_reviewer", "dependency_missing"];
  const found = receipt.issues.filter((issue) => planning.includes(issue.code));
  return { plan, divide: divideGate?.status, issues: found.map((issue) => issue.message) };
}

export async function main() {
  const good = divide([
    {
      id: "draft", // (1)
      title: "Draft the notes", // (2)
      objective: "Draft the 2.4.0 release notes from the merged changes.",
      ownerId: "agent:writer",
      reviewerId: "agent:editor" // (3)
    },
    {
      id: "announce",
      title: "Write the announcement",
      objective: "Write the announcement post.",
      ownerId: "agent:writer",
      dependsOn: ["draft"] // (4)
    }
  ]);
  const typos = divide([
    { id: "draft", title: "Draft", objective: "Draft.", ownerId: "agent:writter" },
    { id: "announce", title: "Announce", objective: "Post.", ownerId: "agent:writer",
      reviewerId: "agent:edtor", dependsOn: ["drafts"] }
  ]);
  return { good, typos };
}

if (process.argv[1] === import.meta.filename) await main();
