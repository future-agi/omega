// A run's subagent model, where the entry's code runs: one concern. A run started with `subagentModelPolicy` or
// `subagentModelId` carries them in `metadata.studioSubagentModel` (threads/run-model.ts writes it, the server only,
// after checking it before admission). Here the attempt's runtime has its `run` wrapped once, and each agent run made
// inside an attempt that carries one gets the policy and the id as its run options, unless the run already carries
// its own (a subagent's child run does: it follows its parent's model). Core then checks them again, before any model
// call, and an agent exposed as a tool runs its child on the chosen model. An attempt without one changes nothing.

import { AsyncLocalStorage } from "node:async_hooks";
import type { JsonObject, OmegaRuntime, SubagentModelPolicy } from "@omega/core";
import { studioSubagentModelOf } from "@omega/studio-protocol";

interface SubagentRunOptions {
  readonly subagentModelPolicy: SubagentModelPolicy;
  readonly subagentModelId?: string;
}

const choices = new AsyncLocalStorage<SubagentRunOptions>();
const tapped = new WeakSet<object>();

/** Wraps `runtime.run` so an agent run inside an attempt with a subagent model runs with it. A runtime is wrapped once. */
export function tapStudioRunSubagentModel(runtime: Pick<OmegaRuntime, "run"> | undefined): void {
  if (runtime === undefined || tapped.has(runtime)) return;
  tapped.add(runtime);
  const run = runtime.run.bind(runtime);
  (runtime as { run: OmegaRuntime["run"] }).run = (agent, input, options = {}) => {
    const choice = choices.getStore();
    if (choice === undefined || Object.hasOwn(options, "subagentModelPolicy") || Object.hasOwn(options, "subagentModelId")) {
      return run(agent, input, options);
    }
    return run(agent, input, { ...options, ...choice });
  };
}

/** Runs `body` with the subagent model the run's metadata carries, if any, for every agent run it makes. */
export function withStudioRunSubagentModel<T>(metadata: JsonObject | undefined, body: () => T): T {
  const frozen = studioSubagentModelOf(metadata);
  if (frozen === undefined) return body();
  const choice: SubagentRunOptions = {
    subagentModelPolicy: frozen.policy.mode === "allowed-list" ? { mode: "allowed-list", modelIds: [...frozen.policy.modelIds] } : { mode: frozen.policy.mode },
    // An allowed-list the server checked against the run's own model passes that model on as the id, so an agent run
    // of the attempt on another model (a handoff target, another node) is not checked against the list again.
    ...(frozen.requested !== undefined ? { subagentModelId: frozen.requested }
      : frozen.policy.mode === "allowed-list" && frozen.effective !== undefined ? { subagentModelId: frozen.effective } : {})
  };
  return choices.run(choice, body);
}
