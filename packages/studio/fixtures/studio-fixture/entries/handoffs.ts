// Omega Studio fixture entry `handoffs` (one file per entry in the Studio fixture project): a team whose agents declare
// where they may hand work off to.
//
//   input -> triage -> researcher -> writer -> final   (defineTeam: each agent is given the original input and the previous agent's answer)
//
// The routes their specs declare (`handoffs` and `handoffPolicies`):
//   triage -> researcher       handoffs; a team edge, so a run delegates along it
//   triage -> writer           a policy with requireApproval: locked; not a team edge, so it never holds up a run
//   researcher -> writer       handoffs and a policy (purpose, expected evidence); a team edge
//   writer -> triage           a policy with requireApproval: locked; not a team edge
//   writer -> auditor          a policy to an agent this team does not run
//
// All three agents use one function model from @omega/core/testing (scripted, deterministic): keyless, never leaves
// the machine. Each answer takes ANSWER_MS, so each delegation arrives on its own while the run executes.
import { agent, createOmega, defineTeam, InMemoryTraceSink } from "@omega/core";
import { functionModel } from "@omega/core/testing";

export const MODEL_ID = "handoffs-function-scripted";
export const ANSWER_MS = 400;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Scripted (deterministic): each agent answers with a fixed line naming its part. */
const model = functionModel({
  id: MODEL_ID,
  respond: async (request) => {
    await sleep(ANSWER_MS);
    const system = JSON.stringify(request.messages.filter((message) => message.role === "system"));
    if (system.includes("Sort the request")) return "Triage: a refund question for order A-1001.";
    if (system.includes("Look up the order")) return "Notes: order A-1001 shipped on 2026-10-01 and qualifies for a refund.";
    return "Answer: your refund for order A-1001 is on its way.";
  }
});

export const triage = agent({
  id: "triage", name: "Triage", model: MODEL_ID, memory: false,
  instructions: "Sort the request and pass it on. Hand it to the researcher when facts are needed.",
  handoffs: ["researcher"],
  handoffPolicies: [{ toAgentId: "writer", requireApproval: true, purpose: "Answer at once without research, only with approval" }]
});

export const researcher = agent({
  id: "researcher", name: "Researcher", model: MODEL_ID, memory: false,
  instructions: "Look up the order and write short notes for the writer.",
  handoffs: ["writer"],
  handoffPolicies: [{ toAgentId: "writer", purpose: "Hand the notes to the writer", trustLevel: "trusted", expectedEvidence: ["notes"] }]
});

export const writer = agent({
  id: "writer", name: "Writer", model: MODEL_ID, memory: false,
  instructions: "Write the customer's answer from the notes. Send it back to triage if the notes do not answer the question.",
  handoffPolicies: [
    { toAgentId: "triage", requireApproval: true, purpose: "Send the request back for another look" },
    { toAgentId: "auditor", purpose: "Ask an auditor to review a refund over the limit" }
  ]
});

export const handoffs = defineTeam({ id: "handoffs", name: "Support handoffs", agents: [triage, researcher, writer] });

export const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
