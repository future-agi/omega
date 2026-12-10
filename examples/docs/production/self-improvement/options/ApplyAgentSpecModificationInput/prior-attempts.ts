// ApplyAgentSpecModificationInput: `priorAttempts`. With learning.promoteAfter 3, a change applies on
// its third winning held-out comparison; the earlier wins are held, and a loss does not count.
import {
  applyAgentSpecModification,
  proposeAgentSpecModification,
  type AgentSpec,
  type AppliedAgentSpecModification
} from "@omega/core";

export async function main() {
  const spec: AgentSpec = {
    id: "billing-bot",
    name: "Billing bot",
    instructions: "Answer billing questions.",
    model: "openai:gpt-4o-mini",
    tools: ["search_kb"],
    learning: { mode: "automatic", promoteAfter: 3 }
  };
  const proposal = proposeAgentSpecModification(
    spec,
    { toolFailures: { search_kb: 3 } },
    { toolFailureThreshold: 2, fallbackTools: { search_kb: "search_faq_cache" } },
    { proposedAt: "2026-09-25T06:00:00.000Z" }
  );
  const wins = { baseline: { q1: { passed: false } }, candidate: { q1: { passed: true } } };
  const loses = { baseline: { q1: { passed: true } }, candidate: { q1: { passed: false } } };
  const nights = [["mon", wins], ["tue", loses], ["wed", wins], ["thu", wins]] as const;
  const attempts: AppliedAgentSpecModification[] = []; // (1)
  const lines: string[] = [];
  for (const [night, results] of nights) {
    const applied = applyAgentSpecModification(spec, proposal, { ...results, priorAttempts: attempts }); // (2)
    attempts.push(applied);
    const runs = `${applied.passingRuns?.counted} of ${applied.passingRuns?.required}`;
    lines.push(`${night}: gate ${applied.gate.decision}, ${applied.decision} (${runs}), tools ${applied.spec.tools?.join(",")}`);
  }
  for (const line of lines) console.log(line);
  return { lines, attempts };
}

if (process.argv[1] === import.meta.filename) await main();
