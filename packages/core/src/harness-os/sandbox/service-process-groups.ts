/**
 * @module harness-os/sandbox/service-process-groups
 *
 * Stops the local provider's services when this process ends (lead ruling 369 Q-4). A service is a DETACHED child that
 * leads its own process group (`service.ts`), so it does not die with the process that started it:
 * `destroyWorkspace` and `stopService` stop it, and a process that ends without either used to leave the service, its
 * children and the rest of its group running. This registry holds the group of every service that has not exited, and
 * kills each held group with SIGKILL, best effort:
 * - on `exit` (a normal end, `process.exit()`, an uncaught error), synchronously;
 * - on SIGINT, SIGTERM and SIGHUP (a closed terminal) when no other listener handles the signal, so the process was
 *   about to end by it. The listeners are then removed and the signal is raised again, so the process ends as it
 *   would have. A host with a handler of its own decides whether the process ends (a chat's SIGINT may only cancel a
 *   turn); its `exit` is covered, so such a handler ends the process with `process.exit()`.
 * A process killed by SIGKILL, or by another signal it does not handle, still leaves them. The signal listeners exist
 * only while a service is held, or something else that has to end with the process ({@link holdUntilProcessEnds}).
 * Like the temp directories' registry (`sandbox-temp-directory.ts`), it lives on `process`, so every copy of this
 * module in the process shares one set and one listener of each kind.
 */
import type { ChildProcess } from "node:child_process";

const HANDLED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
type HandledSignal = (typeof HANDLED_SIGNALS)[number];

interface HeldServiceGroups {
  /** The pid of each held service, which is its process group's id on POSIX. */
  readonly groups: Set<number>;
  /** What else is called then ({@link holdUntilProcessEnds}). */
  ends?: Set<() => void>;
  exitHookInstalled: boolean;
  signalListeners: Map<HandledSignal, () => void> | undefined;
}

const HELD_SERVICE_GROUPS_KEY = Symbol.for("@omega/core/sandbox-service-process-groups");

function heldServiceGroups(): HeldServiceGroups {
  const host = process as unknown as Record<symbol, HeldServiceGroups | undefined>;
  return (host[HELD_SERVICE_GROUPS_KEY] ??= { groups: new Set<number>(), exitHookInstalled: false, signalListeners: undefined });
}

/**
 * Holds the process group of a service just spawned (call it before the event loop turns, so its `exit` cannot have
 * fired yet) until the service exits. A spawn with no pid failed, and its `error` event says so.
 */
export function trackServiceProcessGroup(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) {
    return;
  }
  const registry = heldServiceGroups();
  registry.groups.add(pid);
  // Released once Node has reaped the leader: until then its pid, and so its group id, cannot be reused.
  child.once("exit", () => {
    registry.groups.delete(pid);
    removeSignalListeners(registry);
  });
  installHooks(registry);
}

/**
 * Calls `end` once, synchronously, when this process ends in one of the ways above, unless the function it returns was
 * called before.
 */
export function holdUntilProcessEnds(end: () => void): () => void {
  const registry = heldServiceGroups();
  const ends = (registry.ends ??= new Set());
  ends.add(end);
  installHooks(registry);
  return () => {
    ends.delete(end);
    removeSignalListeners(registry);
  };
}

function installHooks(registry: HeldServiceGroups): void {
  if (!registry.exitHookInstalled) {
    registry.exitHookInstalled = true;
    process.once("exit", () => {
      stopHeldServiceProcessGroups();
    });
  }
  if (registry.signalListeners === undefined && process.platform !== "win32") {
    const listeners = new Map<HandledSignal, () => void>();
    for (const signal of HANDLED_SIGNALS) {
      const listener = (): void => {
        onSignal(signal, listener);
      };
      listeners.set(signal, listener);
      // The first one: it counts the others before any of them is called.
      process.prependListener(signal, listener);
    }
    registry.signalListeners = listeners;
  }
}

/** Kills every held service's process group (its pid alone on win32) with SIGKILL, ends what else is held, synchronously, and forgets them. */
export function stopHeldServiceProcessGroups(): void {
  const registry = heldServiceGroups();
  for (const pid of [...registry.groups]) {
    try {
      process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL");
    } catch {
      // The group is already gone.
    }
    registry.groups.delete(pid);
  }
  const ends = [...(registry.ends ?? [])];
  // An end can take a while. A second signal does not end the process by itself meanwhile.
  const stay = (): void => {};
  if (ends.length > 0) for (const signal of HANDLED_SIGNALS) process.on(signal, stay);
  for (const end of ends) {
    registry.ends?.delete(end);
    try {
      end();
    } catch {
      // The others are ended all the same.
    }
  }
  for (const signal of HANDLED_SIGNALS) process.removeListener(signal, stay);
  removeSignalListeners(registry);
}

/** A listener that ends the process when it is the only one for its signal, and does nothing otherwise, carries this field. */
const ENDS_WHEN_ALONE = Symbol.for("omega.signal.ends-when-alone");

/** How many listeners of that kind the library `signal-exit` (versions 3 and 4) has for a signal, as it counts them itself. */
function signalExitListeners(): number {
  const third = (process as { __signal_exit_emitter__?: { readonly count?: unknown } }).__signal_exit_emitter__?.count;
  const fourth = (globalThis as Record<symbol, { readonly count?: unknown } | undefined>)[Symbol.for("signal-exit emitter")]?.count;
  return (typeof third === "number" ? third : 0) + (typeof fourth === "number" ? fourth : 0);
}

function onSignal(signal: HandledSignal, own: () => void): void {
  const others = process.listeners(signal).filter((other) => other !== own);
  const endWhenAlone = others.filter((other) => (other as { [ENDS_WHEN_ALONE]?: true })[ENDS_WHEN_ALONE] === true).length;
  if (others.length > endWhenAlone + signalExitListeners()) {
    // Another listener handles the signal, so the default action (ending the process) does not happen: leave it to the host.
    // It is called next, and may look whether it is alone, so this one is not in the list then.
    process.removeListener(signal, own);
    queueMicrotask(() => {
      if (heldServiceGroups().signalListeners?.get(signal) === own) process.prependListener(signal, own);
    });
    return;
  }
  stopHeldServiceProcessGroups();
  // No listener of this module is left. With no other one the default action applies again and the process ends by the
  // signal; one that ends the process when it is alone is called next, and does that.
  if (others.length === 0) process.kill(process.pid, signal);
}

/** Nothing while something is held. */
function removeSignalListeners(registry: HeldServiceGroups): void {
  const listeners = registry.signalListeners;
  if (listeners === undefined || registry.groups.size > 0 || (registry.ends?.size ?? 0) > 0) {
    return;
  }
  registry.signalListeners = undefined;
  for (const [signal, listener] of listeners) {
    process.removeListener(signal, listener);
  }
}
