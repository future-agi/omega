/**
 * The stop of the run that is under way, for what Omega does beside the runtime: the check of a finished answer asks a
 * model of its own. Without it, a person who stops the answer waits until that model has spoken.
 */
import type { OmegaRuntime } from "@omega/core";
import { AsyncScope } from "./async-scope.js";

export interface WebRunSignal {
  /** The signal of the run on this async path. */
  readonly get: () => AbortSignal | undefined;
  /** Every run of `runtime` carries its own signal from now on. */
  follow(runtime: Pick<OmegaRuntime, "run">): void;
}

export function createWebRunSignal(): WebRunSignal {
  const scope = new AsyncScope<AbortSignal | undefined>();
  return {
    get: () => scope.getStore(),
    follow(runtime) {
      const run = runtime.run.bind(runtime);
      runtime.run = (agent, input, options) =>
        scope.run(input.signal ?? options?.signal, () => run(agent, input, options));
    },
  };
}
