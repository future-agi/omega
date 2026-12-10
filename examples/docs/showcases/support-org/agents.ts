// The agents of the support org. Triage routes; billing and shipping act, each with its own tools
// and the memory they share; security is a route that needs a person, so the org never runs it;
// the refund review team prepares a brief for the manager.
import { agent, type MemoryPolicy } from "@omega/core";
import { issueRefund, lookupOrder, saveCaseNote, trackParcel } from "./tools.ts";

const SHARED_MEMORY: MemoryPolicy = {
  enabled: true,
  scopes: ["workspace", "user"], // (1)
  topK: 6
};

export const BILLING_INSTRUCTIONS =
  "You are billing. Follow the handbook in memory. Look the order up with lookup_order before " +
  "you act. Ask for every refund the customer wants with issue_refund, even one the handbook " +
  "says a manager must approve: the refund desk pays it or queues it for a manager, so never " +
  "hold one back yourself. After a refund decision, save one case note with save_case_note. " +
  "Answer in at most two sentences. Never say a refund is paid unless issue_refund succeeded.";

export function supportAgents(model: string, billingInstructions = BILLING_INSTRUCTIONS) {
  const triage = agent({
    id: "triage",
    name: "Triage",
    instructions:
      "You are the front desk of an online shop. Never answer yourself. Hand charges and refunds " +
      "to billing, parcels to shipping and account takeovers to security with omega_handoff. " +
      "Put the order ids and the customer's request in the reason.",
    model,
    tools: [], // (2)
    handoffs: ["billing", "shipping", "security"],
    handoffPolicies: [{ toAgentId: "security", requireApproval: true }] // (3)
  });
  const billing = agent({
    id: "billing",
    name: "Billing",
    instructions: billingInstructions,
    model,
    tools: [lookupOrder, issueRefund, saveCaseNote],
    memory: SHARED_MEMORY
  });
  const shipping = agent({
    id: "shipping",
    name: "Shipping",
    instructions:
      "You are shipping. Follow the handbook in memory and read the case notes in it. Track the " +
      "parcel with track_parcel, save one case note with save_case_note, and answer in at most " +
      "two sentences.",
    model,
    tools: [trackParcel, saveCaseNote],
    memory: SHARED_MEMORY
  });
  const security = agent({
    id: "security",
    name: "Security",
    instructions: "You handle hacked accounts. Lock the account and tell the customer so.",
    model,
    tools: []
  });
  const investigator = agent({
    id: "investigator",
    name: "Investigator",
    instructions:
      "List the facts a manager needs to decide a refund: look the order up with lookup_order " +
      "and read the case notes in memory. One fact per line.",
    model,
    tools: [lookupOrder],
    memory: SHARED_MEMORY
  });
  const briefWriter = agent({
    id: "brief-writer",
    name: "Brief writer",
    instructions:
      "Write the manager's brief from the facts you are given: one line that starts with " +
      "RECOMMEND APPROVE or RECOMMEND DECLINE, then the reason.",
    model,
    tools: []
  });
  return { triage, billing, shipping, security, investigator, briefWriter };
}
