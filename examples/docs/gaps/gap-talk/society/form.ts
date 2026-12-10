// Orchestration "Society formation and evolution", forming a society by bids: every candidate bids
// for every role, the best bid wins each role, and a role whose bids all fail blocks the society.
// The bids come from a model you choose: here an agent that scores fit, run through runAgent.
import { formSociety, formSocietyWithModel, runAgent, type RoleBiddingModel, type RunAgentOptions } from "@omega/core";

const candidates = [
  { id: "ana", name: "Ana", capabilities: "reads stack traces and profiles services" },
  { id: "raj", name: "Raj", capabilities: "writes SQL migrations and indexes" }
];
const roles = [
  { name: "investigator", description: "find why checkout is slow" },
  { name: "fixer", description: "change the database so checkout is fast" },
  { name: "scribe", description: "write the incident summary", required: false } // (1)
];

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini",
  options: RunAgentOptions = {}) { // (2)
  const bidder: RoleBiddingModel = async ({ goal, role, candidate }) => { // (3)
    const instructions = 'Score fit 0-100. Reply with JSON {"fitScore","rationale"}.';
    const reply = await runAgent({ name: "Bidder", model, instructions },
      `Goal: ${goal}\nRole: ${role.name}: ${role.description}\n` +
      `Candidate: ${candidate.capabilities}`, options);
    const text = String(reply.content).replace(/^\s*```(?:json)?|```\s*$/g, ""); // (4)
    try {
      return JSON.parse(text) as { fitScore: number; rationale: string };
    } catch {
      return null; // (5)
    }
  };
  const goal = "Make checkout fast again";
  const byModel = await formSocietyWithModel({ goal, candidates, roles, model: bidder });
  for (const a of byModel.plan.assignments) {
    console.log(`${a.roleName}: ${a.candidateId} (${a.fitScore}) ${a.rationale}`);
  }
  const { bidsReturned, bidsRequested, plan } = byModel;
  console.log(`bids: ${bidsReturned} of ${bidsRequested}, status ${plan.status}`);

  const byWords = await formSociety({ goal, candidates, roles: roles.slice(0, 2) }); // (6)
  const failing = await formSocietyWithModel({ goal, candidates, roles, model: () => null }); // (7)
  const words = byWords.assignments.map((a) => `${a.roleName}=${a.candidateId} (${a.fitScore})`);
  console.log(`capability scorer: ${words.join(", ")}`);
  console.log(`every bid abstains: ${failing.plan.status}, ${failing.plan.blockedReason}`);
  return { byModel, byWords, failing };
}

if (process.argv[1] === import.meta.filename) await main();
