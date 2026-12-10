// Measure a proposed spec change before the gate: run the current spec and the changed spec over
// the same held-out questions, check each answer, and give both sets of results to the gate.
import {
  applyAgentSpecModification,
  proposeAgentSpecModification,
  runAgent,
  type AgentSpec,
  type AgentSpecModificationProposal
} from "@omega/core";

const spec: AgentSpec = {
  id: "refund-desk",
  name: "Refund desk",
  instructions: "Answer refund questions.",
  model: "openai:gpt-4o-mini"
};
const HELD_OUT: Record<string, string> = { // (1)
  late: "My parcel came late. Can I get a refund?",
  broken: "The mug arrived broken. Refund please.",
  twice: "I was charged twice for one order."
};
const asksForOrderId = (answer: unknown) => /order id/i.test(String(answer)); // (2)

/** The changed spec, built the way the gate builds it on promote (instruction changes only). */
function candidateOf(current: AgentSpec, proposal: AgentSpecModificationProposal): AgentSpec {
  let next = current;
  for (const { detail } of proposal.changes) {
    if (detail.kind === "append_instruction") {
      next = { ...next, instructions: `${next.instructions}\n${detail.sentence}` };
    }
  }
  return next;
}

async function measure(agent: AgentSpec) {
  const results: Record<string, { passed: boolean }> = {};
  for (const [taskId, question] of Object.entries(HELD_OUT)) {
    const { content } = await runAgent(agent, question);
    results[taskId] = { passed: asksForOrderId(content) };
  }
  return results;
}

export async function main() {
  const guard = "Ask for the order id before you promise a refund.";
  const proposal = proposeAgentSpecModification(
    spec,
    { errorClasses: { "refund-without-order-id": 4 } }, // (3)
    { errorClassThreshold: 2, instructionGuards: { "refund-without-order-id": guard } }
  );
  const baseline = await measure(spec); // (4)
  const candidate = await measure(candidateOf(spec, proposal));
  const applied = applyAgentSpecModification(spec, proposal, { baseline, candidate }); // (5)

  const passed = (r: typeof baseline) => Object.values(r).filter((t) => t.passed).length;
  const lines = [
    `current spec: ${passed(baseline)} of 3 answers ask for the order id`,
    `changed spec: ${passed(candidate)} of 3`,
    `gate: ${applied.decision}, improved ${applied.gate.improved.join(" ")}`,
    `instructions now end: ${applied.spec.instructions.split("\n").at(-1)}`
  ];
  for (const line of lines) console.log(line);
  return { applied, candidateSpec: candidateOf(spec, proposal), lines };
}

if (process.argv[1] === import.meta.filename) await main();
