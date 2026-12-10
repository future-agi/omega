// Variation of "Run an orchestration plan": each work item is run by its owner's agent, the answer is
// saved where the item expects its evidence, and how the run ended is recorded as progress. A cycle
// then gates on that trace exactly as it does on a trace recorded by hand.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  createAgentOrchestrationProgressEvents,
  createAgentOrchestrationTrace,
  runAgent,
  type AgentOrchestrationPlan,
  type DefineAgentOptions,
  type InteractionTrace
} from "@omega/core";

export const agents: Record<string, DefineAgentOptions> = {
  "agent:writer": {
    id: "writer",
    name: "Writer",
    instructions: "Write the requested release text in Markdown.",
    model: "openai:gpt-4o-mini",
    tools: []
  }
};

export async function runWorkItems(
  plan: AgentOrchestrationPlan,
  outDir: string,
  at = new Date().toISOString()
): Promise<InteractionTrace> {
  const trace = createAgentOrchestrationTrace(plan);
  const events = [...trace.events];
  for (const item of plan.workItems) { // (1)
    const written: string[] = [];
    let status: "merged" | "failed" = "merged";
    try {
      const run = await runAgent(agents[item.owner.id]!, item.objective, { maxTurns: 1 });
      for (const ref of item.expectedEvidence) {
        mkdirSync(dirname(join(outDir, ref)), { recursive: true });
        writeFileSync(join(outDir, ref), String(run.content));
        written.push(ref); // (2)
      }
    } catch {
      status = "failed"; // (3)
    }
    events.push(...createAgentOrchestrationProgressEvents({
      plan,
      workItemId: item.id,
      status,
      evidenceRefs: written,
      timestamp: at
    }));
  }
  return { ...trace, events };
}
