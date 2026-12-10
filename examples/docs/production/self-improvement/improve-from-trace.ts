// Self-improvement, smallest example: from the trace of real runs to a gated change of the agent's
// spec, and back. Nothing changes unless the held-out results say the change wins.
import {
  InMemoryTraceSink,
  deriveAgentSpecModificationSignalsFromTrace,
  rollbackAgentSpecModification,
  runAgent,
  selfImproveAgentSpec,
  tool,
  type AgentSpec
} from "@omega/core";

const searchKb = tool({
  name: "search_kb",
  description: "Look up a help-center article by topic.",
  inputSchema: { topic: "string" },
  execute: () => {
    throw new Error("knowledge base timed out");
  }
});

const PASS = { passed: true };
const FAIL = { passed: false };

const spec: AgentSpec = {
  id: "billing-bot",
  name: "Billing bot",
  instructions: "Answer billing questions from the knowledge base.",
  model: "openai:gpt-4o-mini",
  tools: ["search_kb"]
};

export async function main() {
  const trace = new InMemoryTraceSink();
  for (const question of ["Can I get a refund?", "How do I cancel?"]) {
    await runAgent({ spec, tools: [searchKb] }, question, { trace }); // (1)
  }
  const signals = deriveAgentSpecModificationSignalsFromTrace(trace.events); // (2)
  const heldOut = {
    baseline: { refund: FAIL, cancel: FAIL, reset: PASS },
    candidate: { refund: PASS, cancel: PASS, reset: PASS } // (4)
  };
  const outcome = selfImproveAgentSpec({
    spec,
    signals,
    criteria: { toolFailureThreshold: 2, fallbackTools: { search_kb: "search_faq_cache" } }, // (3)
    gateInput: heldOut
  });

  const changes = outcome.proposal.changes.map((c) => `${c.kind} on ${c.field}`);
  console.log(`signals: ${JSON.stringify(signals)}`);
  console.log(`proposal: ${changes.join(", ")}`);
  const tools = outcome.improvedSpec?.tools?.join(" + ");
  console.log(`decision: ${outcome.applied?.decision}, tools ${tools}`);
  const { gate, rollback } = outcome.applied!;
  const restored = rollbackAgentSpecModification(outcome.applied!); // (5)
  const rate = (side: Record<string, { passed: boolean }>) =>
    (Object.values(side).filter((r) => r.passed).length / Object.keys(side).length).toFixed(2);
  const pass = gate.decision === "promote";
  const rates = `held-out pass rate ${rate(heldOut.baseline)} -> ${rate(heldOut.candidate)}`;
  const regressions = `regressions ${gate.regressed.length} ${gate.regressed.length <= gate.maxRegressions ? "<=" : ">"} maxRegressions ${gate.maxRegressions}`;
  const net = `net ${gate.netImprovement >= 0 ? "+" : ""}${gate.netImprovement} ${gate.netImprovement >= gate.minNetImprovement ? ">=" : "<"} minNetImprovement ${gate.minNetImprovement}`;
  console.log(`improved: ${pass ? "" : "none, "}${rates} (${gate.comparedTasks} tasks; now passing: ${gate.improved.join(", ") || "none"})${pass ? "" : ", refused"}`);
  console.log(`gate: held-out promotion gate ${pass ? "pass" : "refuse"} (${regressions}, ${net})`);
  console.log(`rollback: rollbackAgentSpecModification(outcome.applied) -> restores ${restored.id} spec fingerprint ${rollback.priorSpecFingerprint.slice(0, 12)} (tools ${restored.tools?.join(" + ")}), prior to ${rollback.resultSpecFingerprint.slice(0, 12)}`);
  return { signals, outcome, restored };
}

if (process.argv[1] === import.meta.filename) await main();
