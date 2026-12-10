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
 * only while a service is held. Like the temp directories' registry (`sandbox-temp-directory.ts`), it lives on
 * `process`, so every copy of this module in the process shares one set and one listener of each kind.
 */
import type { ChildProcess } from "node:child_process";

const HANDLED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
type HandledSignal = (typeof HANDLED_SIGNALS)[number];

interface HeldServiceGroups {
  /** The pid of each held service, which is its process group's id on POSIX. */
  readonly groups: Set<number>;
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
    if (registry.groups.size === 0) {
      removeSignalListeners(registry);
    }
  });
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
        onSignal(signal);
      };
      listeners.set(signal, listener);
      process.on(signal, listener);
    }
    registry.signalListeners = listeners;
  }
}

/** Kills every held service's process group (its pid alone on win32) with SIGKILL, synchronously, and forgets them. */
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
  removeSignalListeners(registry);
}

function onSignal(signal: HandledSignal): void {
  // Another listener handles the signal, so the default action (ending the process) does not happen: leave it to the host.
  if (process.listenerCount(signal) > 1) {
    return;
  }
  stopHeldServiceProcessGroups();
  // No listener of this module is left, so the signal's default action applies again: the process ends by it.
  process.kill(process.pid, signal);
}

function removeSignalListeners(registry: HeldServiceGroups): void {
  const listeners = registry.signalListeners;
  if (listeners === undefined) {
    return;
  }
  registry.signalListeners = undefined;
  for (const [signal, listener] of listeners) {
    process.removeListener(signal, listener);
  }
}
