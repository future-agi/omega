/**
 * Promoted model-route policies on `omega run`.
 *
 * `omega model route-policy promote` records a promoted policy in `.omega/model-route-policies.json`.
 * `omega run` hands that file to the runtime as its `routePolicyStore` when it exists, so the
 * runtime sends an agent whose `model` is the policy's router to the highest-priority registered
 * provider the policy names. `--model-route-policy-store <file>` names another file (the flag
 * `omega serve` uses), and `--no-route-policy` runs the agent's `model` as given. Every policy that
 * changed a run is named on stderr, so a promotion never reroutes a run silently.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { FileModelRoutePolicyStore, type ModelRoutePolicyStore, type TraceEvent } from "@omega/core";

/** Where `omega model route-policy` commands keep their records unless given `--store`. */
export const DEFAULT_RUN_ROUTE_POLICY_STORE = ".omega/model-route-policies.json";

/** The store a run uses, and the path to name in its disclosure. */
export interface RunRoutePolicySelection {
  readonly store: ModelRoutePolicyStore;
  readonly path: string;
}

/** Thrown when `--model-route-policy-store` names a file that does not exist. */
export class RunRoutePolicyStoreMissingError extends Error {
  constructor(readonly storePath: string) {
    super(`Route policy store not found: ${storePath}`);
    this.name = "RunRoutePolicyStoreMissingError";
  }
}

/**
 * The route-policy store for one `omega run`: none when `disabled`; the explicit path when given (it
 * must exist); otherwise the default store under `cwd`, only when that file exists.
 */
export function resolveRunRoutePolicyStore(input: {
  readonly explicitPath?: string | undefined;
  readonly disabled: boolean;
  readonly cwd?: string | undefined;
}): RunRoutePolicySelection | undefined {
  if (input.disabled) {
    return undefined;
  }
  if (input.explicitPath !== undefined) {
    if (!existsSync(input.explicitPath)) {
      throw new RunRoutePolicyStoreMissingError(input.explicitPath);
    }
    return { store: new FileModelRoutePolicyStore(input.explicitPath), path: input.explicitPath };
  }
  const defaultPath = path.join(input.cwd ?? process.cwd(), DEFAULT_RUN_ROUTE_POLICY_STORE);
  return existsSync(defaultPath)
    ? { store: new FileModelRoutePolicyStore(defaultPath), path: DEFAULT_RUN_ROUTE_POLICY_STORE }
    : undefined;
}

/** One stderr line per `model.route.policy_applied` event: which policy sent which router where. */
export function routePolicyDisclosures(events: readonly TraceEvent[], storePath: string): string[] {
  return events
    .filter((event) => event.kind === "model.route.policy_applied")
    .map((event) => {
      const { policyId, policyVersion, routerId, providerId } = event.data;
      return `Route policy ${String(policyId)} v${String(policyVersion)} (${storePath}): ${String(routerId)} -> ${String(providerId)}. ` +
        "Pass --no-route-policy to run the agent's model as given.";
    });
}
