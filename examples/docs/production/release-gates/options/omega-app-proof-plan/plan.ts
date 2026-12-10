// OmegaAppProofPlan: what `app.prove` runs, in which order, for which agent, and whether the first
// failure stops it. Every agent runs on the echo model, which repeats the input.
import {
  agent,
  agentStep,
  createOmega,
  defineWorkflow,
  echoModel,
  inputStep,
  outputStep,
  type OmegaAppProofPlan,
  type OmegaAppProofResult,
  type WorkflowEvalSuite
} from "@omega/core";

const summarizer = agent({ name: "Summarizer", instructions: "Summarize it.", model: "echo" });
const triage = agent({ name: "Triage", instructions: "Route the ticket.", model: "echo" });
const reply = defineWorkflow({
  name: "Reply",
  steps: [inputStep("ticket"), agentStep("draft", summarizer), outputStep("done")]
});
const replySuite: WorkflowEvalSuite = {
  id: "reply",
  judges: [{ kind: "workflow.status" }],
  cases: [{ id: "a", input: "Ticket A-100" }]
};
const followUp = {
  name: "Follow-up",
  turns: [{ input: "Still no A-100?", expectedOutputContains: "A-100" }]
};
const suite = (name: string, expected: string) => ({
  name,
  cases: [{ input: "Ticket A-100: login fails", expectedOutputContains: expected }]
});

export async function main() {
  const app = createOmega({ providers: [echoModel()], agents: [summarizer, triage] });
  const plan: OmegaAppProofPlan = {
    evals: [suite("Offers a fix", "clear the cache"), suite("Names it", "A-100")], // (1)
    workflowEvals: [{ workflow: reply, suite: replySuite }], // (2)
    simulations: [followUp],
    metadata: { release: "2.1.0" } // (3)
  };
  const results = {
    everything: await app.prove(plan),
    failFast: await app.prove({ ...plan, failFast: true }), // (4)
    triage: await app.prove({ agentId: "triage", evals: [suite("Names it", "A-100")] }) // (5)
  };
  for (const [label, proof] of Object.entries(results)) {
    console.log(`${label}: ${describe(proof)}`);
  }
  return results;
}

function describe(proof: OmegaAppProofResult): string {
  const { evalSuites, workflowEvalSuites, simulations } = proof.summary;
  const ran = `${evalSuites} eval, ${workflowEvalSuites} workflow, ${simulations} simulation`;
  return `passed ${proof.passed}, stoppedEarly ${proof.stoppedEarly}; ran ${ran}`;
}

if (process.argv[1] === import.meta.filename) await main();
