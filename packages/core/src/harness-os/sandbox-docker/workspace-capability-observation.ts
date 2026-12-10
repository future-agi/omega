import { AsyncLocalStorage } from "node:async_hooks";

/** Internal test-only observation, deliberately absent from the public barrels and provider config.
 * Every resolver enters here BEFORE filesystem work. Only a fixed policy label is disclosed; the
 * observer cannot return a capability, change its mode, or supply paths/identity/authority. Tests
 * may suspend an entry to order real filesystem observations. This store NEVER selects policy.
 */
export type WorkspaceCapabilityResolutionMode = "provisioning" | "existing-only";
type ResolutionObserver = (mode: WorkspaceCapabilityResolutionMode) => void | Promise<void>;
const observations = new AsyncLocalStorage<ResolutionObserver>();

export function withWorkspaceCapabilityResolutionObserver<T>(observer: ResolutionObserver, operation: () => T): T {
  return observations.run(observer, operation);
}

export function observeWorkspaceCapabilityResolution(mode: WorkspaceCapabilityResolutionMode): void | Promise<void> {
  return observations.getStore()?.(mode);
}
