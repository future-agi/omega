import { AsyncLocalStorage } from "node:async_hooks";

// A decision belongs to one live control, never to work that outlives it.
const dispatchAuthority = new AsyncLocalStorage<() => boolean>();
const permitAll = (): boolean => true;

export function runWithDispatchAuthority<T>(check: () => boolean, fn: () => T): T {
  let live = true;
  const decision = (): boolean => !live || check();
  return dispatchAuthority.run(decision, () => {
    let asynchronous = false;
    try {
      const result = fn();
      if (result !== null && (typeof result === "object" || typeof result === "function")
        && typeof (result as unknown as { then?: unknown }).then === "function") {
        // Assimilation must also occur inside this store: a thenable's then
        // implementation can itself launch the control's asynchronous work.
        const pending = Promise.resolve(result).finally(() => { live = false; });
        asynchronous = true;
        return pending as unknown as T;
      }
      return result;
    } finally {
      // Synchronous returns and throws expire immediately; a thenable keeps the
      // decision live through settlement, including rejection/assimilation errors.
      if (!asynchronous) live = false;
    }
  });
}

/** Caller assertions and ordinary scope execution must not seed a control store. */
export function runOutsideDispatchAuthority<T>(fn: () => T): T {
  return dispatchAuthority.exit(fn);
}

/** Independent controls replace any inherited decision, even while it is live. */
export function runUnguarded<T>(fn: () => T): T {
  return dispatchAuthority.run(permitAll, fn);
}

/** Called synchronously by the process primitive, after all asynchronous preparation. */
export function dispatchAuthorityPermits(): boolean {
  const check = dispatchAuthority.getStore();
  return check === undefined || check();
}

/**
 * Internal task-control dispatch witness, NOT an execution cleanup policy.
 * Adapters wrap only their final control spawn/plumb, after any inspection.
 * The primitive's decision must allow dispatch before the scope records active
 * execs. An adapter gate alone cannot witness dispatch: a subsequent primitive
 * check may refuse. Inspection commands never receive this acknowledgement.
 */
export function runWithDispatchAcknowledgement<T>(onDispatch: (() => void) | undefined, fn: () => T): T {
  if (!onDispatch) return fn();
  const inherited = dispatchAuthority.getStore();
  return runWithDispatchAuthority(() => {
    if (inherited && !inherited()) return false;
    onDispatch();
    return true;
  }, fn);
}
