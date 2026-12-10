import { AsyncLocalStorage } from "node:async_hooks";

/** Trusted handle authority assigned by an execution host, not by the run's input or metadata. */
export interface AskAgentServerScope {
  /** The server's partition for the recorded thread or stateless run. */
  readonly sessionId: string;
  /** The authenticated principal's partition. */
  readonly userId: string;
  /** The server's workspace partition. */
  readonly workspaceId: string;
}

const scope = new AsyncLocalStorage<() => AskAgentServerScope | undefined>();

/** Run with a host-supplied handle partition. An unresolved partition denies handle storage and collection. */
export function withAskAgentHandleScope<T>(resolve: () => AskAgentServerScope | undefined, run: () => T): T {
  return scope.run(resolve, run);
}

export function askAgentServerScope(): AskAgentServerScope | null | undefined {
  const resolve = scope.getStore();
  return resolve === undefined ? undefined : resolve() ?? null;
}

export function withChildAskAgentHandleScope<T>(askId: string, run: () => T): T {
  const root = scope.getStore();
  if (root === undefined) return run();
  return withAskAgentHandleScope(() => {
    const parent = root();
    return parent === undefined ? undefined : { ...parent, sessionId: JSON.stringify(["child", parent.sessionId, askId]) };
  }, run);
}
