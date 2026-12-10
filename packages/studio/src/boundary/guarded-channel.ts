// The actual-send gate of the protected worker (D2 GuardedPublication: "Actual IPC send gated, not outer answer
// only"). StudioIpc runs over this channel instead of `process`. Every reply leaving the worker is checked at the
// moment it is sent: a success reply to load/run/store/tryCall needs a loaded, PROTECTED, non-terminal worker; the
// shutdown acknowledgement needs a drained close; worker-initiated calls and notices need an open worker. A refused
// success becomes a typed error reply; a refused call or notice is not sent and its caller is told why.
// Assembled only with the bootstrap capability; `raw.send/on/off` are captured before any user code runs.

import { STUDIO_IPC_PROTOCOL, toIpcError, type StudioIpcChannel } from "../worker/ipc.js";
import { StudioBoundaryRefusal } from "./contracts.js";
import type { BootstrapCapability, BoundaryTicket, CloseTicket, GuardedPublication, RequestId, StopCause, WorkerLifecycle } from "./contracts.js";
import { lifecycleFor } from "./private-runtime-bridge.js";

export interface GuardedChannel extends StudioIpcChannel {
  send(message: unknown, callback?: (error: Error | null) => void): boolean;
  readonly publication: GuardedPublication;
}

type Listener = (message: unknown) => void;
const SERVED_METHODS: readonly string[] = Object.freeze(["load", "run", "store", "tryCall", "copyBridgeThread", "forkBridgeThread", "forgetBridgeThread", "listMemory", "readBridgeHistory", "readBridgeSubgraphs", "readBridgeSubgraphCheckpoints", "readBridgePendingInterrupts", "readBridgeStore", "seedBridgeThread", "bridgeStore"]);

function ownField(value: object, key: string): unknown {
  const descriptor: PropertyDescriptor | undefined = Reflect.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

export function createGuardedChannel(capability: BootstrapCapability, raw: StudioIpcChannel): GuardedChannel {
  const lifecycle: WorkerLifecycle = lifecycleFor(capability);
  const rawSend: ((message: unknown, callback?: (error: Error | null) => void) => boolean) | undefined =
    typeof raw.send === "function" ? raw.send.bind(raw) : undefined;
  const rawOn: (event: "message", listener: Listener) => unknown = raw.on.bind(raw);
  const rawOff: (event: "message", listener: Listener) => unknown = raw.off.bind(raw);
  const calls: Map<number, string> = new Map<number, string>();
  const wrapped: WeakMap<Listener, Listener> = new WeakMap<Listener, Listener>();
  let shutdownReleased: boolean = false;
  let rejected: StopCause | undefined;

  function record(message: unknown): void {
    if (message === null || typeof message !== "object") return;
    if (ownField(message, "p") !== STUDIO_IPC_PROTOCOL || ownField(message, "t") !== "call") return;
    const id: unknown = ownField(message, "id");
    const method: unknown = ownField(message, "m");
    if (typeof id === "number" && typeof method === "string") calls.set(id, method);
  }
  function gateSuccess(method: string | undefined): void {
    if (method === "shutdown") {
      if (!shutdownReleased) throw new StudioBoundaryRefusal("STALE_GENERATION", lifecycle.view().generationId, "cleanup", "The worker acknowledges shutdown only after it drained.");
      return;
    }
    if (rejected !== undefined) throw new StudioBoundaryRefusal("STALE_GENERATION", lifecycle.view().generationId, "cleanup", "This worker generation is closing.");
    if (method !== undefined && SERVED_METHODS.includes(method)) lifecycle.assertServing();
    else lifecycle.assertOpen();
  }
  function deliver(message: unknown, callback: ((error: Error | null) => void) | undefined): boolean {
    if (rawSend === undefined) {
      callback?.(new Error("This process has no IPC channel"));
      return false;
    }
    return rawSend(message, callback);
  }

  const publication: GuardedPublication = Object.freeze({
    beforeSuccess(request: RequestId, ticket: BoundaryTicket): void {
      lifecycle.assertLive(ticket, ["PROJECT_READY"]);
      if (lifecycle.ticketRequest(ticket) !== request) {
        throw new StudioBoundaryRefusal("NO_WORKER_AUTHORITY", lifecycle.view().generationId, "project", "The success does not belong to this load.");
      }
    },
    beforeShutdownAck(ticket: CloseTicket): void {
      lifecycle.assertDrained(ticket);
      shutdownReleased = true;
    },
    rejectPending(cause: StopCause): void {
      if (rejected === undefined) rejected = cause;
    }
  });

  const channel: GuardedChannel = Object.freeze({
    publication,
    send(message: unknown, callback?: (error: Error | null) => void): boolean {
      if (message !== null && typeof message === "object" && ownField(message, "p") === STUDIO_IPC_PROTOCOL) {
        const type: unknown = ownField(message, "t");
        const id: unknown = ownField(message, "id");
        if (type === "ok" && typeof id === "number") {
          const method: string | undefined = calls.get(id);
          calls.delete(id);
          try {
            gateSuccess(method);
          } catch (error: unknown) {
            return deliver({ p: STUDIO_IPC_PROTOCOL, t: "err", id, e: toIpcError(error) }, callback);
          }
        } else if (type === "err" && typeof id === "number") {
          calls.delete(id);
        } else if (type === "call" || type === "note") {
          try {
            lifecycle.assertOpen();
          } catch (error: unknown) {
            callback?.(error instanceof Error ? error : new Error(String(error)));
            return false;
          }
        }
      }
      return deliver(message, callback);
    },
    on(event: "message", listener: Listener): unknown {
      const guarded: Listener = (message: unknown): void => {
        record(message);
        listener(message);
      };
      wrapped.set(listener, guarded);
      return rawOn(event, guarded);
    },
    off(event: "message", listener: Listener): unknown {
      return rawOff(event, wrapped.get(listener) ?? listener);
    }
  });
  return channel;
}
