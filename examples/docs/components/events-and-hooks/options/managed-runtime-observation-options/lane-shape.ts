// ManagedRuntimeObservationOptions: narrow the lane with `kinds`, cap each payload with
// `maxDataBytes`, and take the sink off the agent's path with `dispatch: "deferred"`.
import { createProviderFromModel } from "@omega/core";
import {
  createAgentLoopExecutor,
  type ManagedRuntimeObservation,
  type ManagedRuntimeObservationOptions,
  type ManagedTaskExecutionContext
} from "@omega/core/harness-os-managed-agents";

type LaneOptions = Omit<ManagedRuntimeObservationOptions, "sink">;

async function drive(ctx: ManagedTaskExecutionContext, options: LaneOptions) {
  const observed: ManagedRuntimeObservation[] = [];
  const executor = createAgentLoopExecutor({
    provider: createProviderFromModel("openai:gpt-4o-mini"),
    buildTools: () => [],
    observations: { sink: { record: (o) => observed.push(o) }, ...options }
  });
  await executor.executeTask(ctx);
  return observed;
}

export async function main(ctx: ManagedTaskExecutionContext) {
  const only = await drive(ctx, { kinds: ["run.started", "run.finished"] }); // (1)
  const small = await drive(ctx, { maxDataBytes: 96 }); // (2)
  const deferred = await drive(ctx, { dispatch: "deferred", maxQueued: 8 }); // (3)

  console.log(`kinds:        ${only.map((o) => o.kind).join(", ")}`);
  for (const kind of ["run.started", "agent.contract.evaluated"]) {
    const o = small.find((candidate) => candidate.kind === kind);
    const omitted = o?.truncated ? `truncated, omitted ${JSON.stringify(o.data["omittedKeys"])}` : "whole";
    console.log(`maxDataBytes: ${kind} ${omitted}`); // (4)
  }
  const warning = deferred.at(-1)!;
  const { droppedBulk, droppedSemantic, droppedQueued } = warning.data;
  console.log(`deferred:     seq ${deferred.map((o) => o.seq).join(" ")}`); // (5)
  console.log(`              ${warning.kind}: bulk ${droppedBulk}, other ${droppedSemantic}, queued ${droppedQueued}`);
  return { only, small, deferred };
}
