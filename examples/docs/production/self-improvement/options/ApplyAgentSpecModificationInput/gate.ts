// ApplyAgentSpecModificationInput: `baseline`, `candidate`, `maxRegressions` and
// `minNetImprovement`, the held-out results and thresholds the promotion gate decides on.
import {
  applyAgentSpecModification,
  proposeAgentSpecModification,
  type AgentSpec
} from "@omega/core";

const spec: AgentSpec = {
  id: "billing-bot",
  name: "Billing bot",
  instructions: "Answer billing questions from the knowledge base.",
  model: "openai:gpt-4o-mini",
  tools: ["search_kb"]
};
const proposal = proposeAgentSpecModification(
  spec,
  { toolFailures: { search_kb: 3 } },
  { toolFailureThreshold: 2, fallbackTools: { search_kb: "search_faq_cache" } }
);
const pass = { passed: true };
const fail = { passed: false };
const baseline = { q1: pass, q2: fail, q3: fail, q4: fail }; // (1)
const candidate = { q1: fail, q2: pass, q3: pass, q4: pass }; // (2)

export async function main() {
  const cases = {
    "defaults": {},
    "maxRegressions: 1": { maxRegressions: 1 }, // (3)
    "maxRegressions: 1, minNet: 3": { maxRegressions: 1, minNetImprovement: 3 },
    "extra task q5": { maxRegressions: 1, candidate: { ...candidate, q5: pass } } // (4)
  };
  const lines: string[] = [];
  for (const [label, options] of Object.entries(cases)) {
    const applied = applyAgentSpecModification(spec, proposal, { baseline, candidate, ...options });
    lines.push(`${label.padEnd(30)}${applied.decision}: ${applied.gate.reasons.join("; ")}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
