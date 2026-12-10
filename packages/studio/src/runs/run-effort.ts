// A run's reasoning effort, where the entry's code runs: one concern. A run started with `reasoningEffort` carries it
// in `metadata.studioReasoningEffort` (threads/run-model.ts writes it, the server only). Here the attempt's runtime
// has its `run` wrapped once, and each agent run made inside an attempt that carries an effort gets it as its
// `modelSettings.reasoningEffort`, merged into any model settings the run already has. Core then sends it over the
// agent's and the provider's own effort. An attempt without one changes nothing.

import { AsyncLocalStorage } from "node:async_hooks";
import type { JsonObject, OmegaRuntime } from "@omega/core";
import { studioReasoningEffortOf, type StudioReasoningEffort } from "@omega/studio-protocol";

const efforts = new AsyncLocalStorage<StudioReasoningEffort>();
const tapped = new WeakSet<object>();

/** Wraps `runtime.run` so an agent run inside an attempt with an effort runs with it. A runtime is wrapped once. */
export function tapStudioRunEffort(runtime: Pick<OmegaRuntime, "run"> | undefined): void {
  if (runtime === undefined || tapped.has(runtime)) return;
  tapped.add(runtime);
  const run = runtime.run.bind(runtime);
  (runtime as { run: OmegaRuntime["run"] }).run = (agent, input, options = {}) => {
    const reasoningEffort = efforts.getStore();
    if (reasoningEffort === undefined) return run(agent, input, options);
    const own = Object.hasOwn(options, "modelSettings") ? options.modelSettings : undefined;
    return run(agent, input, { ...options, modelSettings: { ...own, reasoningEffort } });
  };
}

/** Runs `body` with the effort the run's metadata carries, if any, for every agent run it makes. */
export function withStudioRunEffort<T>(metadata: JsonObject | undefined, body: () => T): T {
  const effort = studioReasoningEffortOf(metadata);
  return effort === undefined ? body() : efforts.run(effort, body);
}
