// ManagedRuntimeObservationOptions: watch a managed agent's drive through the observation lane.
// Each trace event becomes an attributed, numbered observation; past the cap, events are dropped
// and counted in one budget warning.
import { createProviderFromModel } from "@omega/core";
import {
  createAgentLoopExecutor,
  type ManagedRuntimeObservation,
  type ManagedTaskExecutionContext
} from "@omega/core/harness-os-managed-agents";

export async function main(ctx: ManagedTaskExecutionContext) {
  const observed: ManagedRuntimeObservation[] = [];
  const executor = createAgentLoopExecutor({
    provider: createProviderFromModel("openai:gpt-4o-mini"),
    buildTools: () => [],
    observations: {
      sink: { record: (observation) => observed.push(observation) }, // (1)
      maxEventsPerDrive: 3 // (2)
    }
  });
  const outcome = await executor.executeTask(ctx); // (3)
  const stream = observed.filter((o) => o.kind.startsWith("model.stream."));
  for (const o of observed.filter((o) => !stream.includes(o))) {
    const dropped = o.dropped === undefined ? "" : `, dropped ${o.dropped}`; // (4)
    console.log(`seq ${String(o.seq).padEnd(3)} ${o.kind.padEnd(25)} ${o.narration}${dropped}`);
  }
  const [first, last] = [stream[0]?.seq, stream.at(-1)?.seq];
  console.log(`stream observations: ${stream.length}, seq ${first} to ${last}`);
  console.log(`outcome: ${outcome.kind}, agent ${observed[0]?.agentId}`);
  return { outcome, observed };
}
