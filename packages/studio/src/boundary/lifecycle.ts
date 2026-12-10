// The protected worker's terminal-dominant lifecycle (FS-04; D2 lifecycleSemantics). One instance per worker,
// assembled only with the bootstrap capability. Tickets are closure-issued frozen objects recognised by identity
// in a private WeakMap: a structurally similar object, a copied ticket or a serialized brand has no authority.
// Synchronous reservation is the load linearization point. CLOSING/CLOSED/FAILED dominate every continuation:
// state, epoch and the hook surface are rechecked before and after every await and reentrant call.

import { StudioBoundaryRefusal } from "./contracts.js";
import type {
  BootstrapBrokerControl, BootstrapCapability, BootstrapPacket, BoundaryCode, BoundaryTicket, CloseTicket, Phase, RequestId, State,
  StateView, StopCause, WorkerLifecycle
} from "./contracts.js";
import { assertCanonicalDirectory, projectRootOf } from "./policy.js";
import { bindLifecycle, seamHandoff } from "./private-runtime-bridge.js";

const TERMINAL: readonly State[] = Object.freeze(["CLOSING", "CLOSED", "FAILED"] as const);
const DISPATCH_STATES: readonly State[] = Object.freeze(["POLICY_ACTIVE", "PROJECT_LOADING", "PROJECT_READY"] as const);
const COMMIT_STATES: readonly State[] = Object.freeze(["POLICY_ACTIVE", "PROJECT_LOADING"] as const);
const DRAIN_ROUNDS: number = 64;

interface TicketRecord {
  readonly request: RequestId;
  readonly epoch: number;
}

/** Creates the worker's one lifecycle. Refuses (NO_WORKER_AUTHORITY) before anything else for a forged capability. */
export function createLifecycle(capability: BootstrapCapability): WorkerLifecycle {
  const { packet, broker }: { readonly packet: BootstrapPacket; readonly broker: BootstrapBrokerControl } = seamHandoff(capability);
  const tickets: WeakMap<object, TicketRecord> = new WeakMap<object, TicketRecord>();
  const tracked: Set<Promise<unknown>> = new Set<Promise<unknown>>();
  let state: State = "BOOTSTRAP_FENCED";
  let epoch: number = 1;
  let reserved: boolean = false;
  let readyPublished: boolean = false;
  let closeTicket: CloseTicket | undefined;
  let drained: boolean = false;

  function phase(): Phase {
    return state === "POLICY_ACTIVE" || state === "PROJECT_LOADING" || state === "PROJECT_READY" ? "project" :
      TERMINAL.includes(state) ? "cleanup" : "bootstrap";
  }
  function refusal(code: BoundaryCode, message: string): StudioBoundaryRefusal {
    return new StudioBoundaryRefusal(code, broker.generationId, phase(), message);
  }
  function terminal(): boolean {
    return TERMINAL.includes(state);
  }
  function deny(cause: StopCause): void {
    if (broker.denied() === undefined) broker.deny(cause);
  }
  function fail(cause: StopCause): void {
    if (state === "CLOSED" || state === "FAILED") return;
    state = "FAILED";
    epoch += 1;
    deny(cause);
  }
  function checkHookSurface(): void {
    const changed: string | undefined = broker.hookSurfaceChange();
    if (changed !== undefined) broker.yieldBoundary(changed);
    if (broker.boundaryStatus() === "BOUNDARY_YIELDED") {
      throw refusal("BOUNDARY_YIELDED", "User code changed the module loading surface; this run is marked BOUNDARY_YIELDED and Studio loads no further module.");
    }
  }
  function record(ticket: BoundaryTicket): TicketRecord {
    const found: TicketRecord | undefined = tickets.get(ticket as unknown as object);
    if (found === undefined) throw refusal("NO_WORKER_AUTHORITY", "Studio refused a load ticket this worker did not issue.");
    return found;
  }
  function assertLive(ticket: BoundaryTicket, states: readonly State[]): void {
    const issued: TicketRecord = record(ticket);
    if (terminal()) throw refusal("STALE_GENERATION", "This worker generation is closing; the operation was revoked.");
    checkHookSurface();
    if (issued.epoch !== epoch) throw refusal("STALE_GENERATION", "The load ticket belongs to a revoked epoch.");
    if (!states.includes(state)) throw refusal("POLICY_INVALID", `The worker is ${state}, not ready for this step.`);
  }
  function track<T>(pending: Promise<T>): Promise<T> {
    const settled: Promise<unknown> = pending.then((): undefined => undefined, (): undefined => undefined);
    tracked.add(settled);
    void settled.then((): void => { tracked.delete(settled); });
    return pending;
  }

  const lifecycle: WorkerLifecycle = Object.freeze({
    view(): StateView {
      const view: StateView = {
        generationId: broker.generationId, epoch, state, boundaryStatus: broker.boundaryStatus(),
        executionDomainClosed: state === "CLOSED" || state === "FAILED"
      };
      return Object.freeze(view);
    },
    startPending(observed: boolean): void {
      if (state !== "BOOTSTRAP_FENCED") throw refusal("POLICY_INVALID", "The start barrier was already entered.");
      void observed;
      state = "START_PENDING_IF_OBSERVED";
    },
    startReturned(): void {
      if (state !== "START_PENDING_IF_OBSERVED") throw refusal("POLICY_INVALID", "The start barrier has not been entered.");
      state = "READY_NO_PROJECT";
    },
    publishReady(): void {
      if (state !== "READY_NO_PROJECT" || readyPublished) throw refusal("POLICY_INVALID", "Ready is published once, before the project load.");
      readyPublished = true;
    },
    reserveLoad(request: RequestId): BoundaryTicket {
      if (terminal()) throw refusal("STALE_GENERATION", "This worker generation is closing; no project is loaded.");
      checkHookSurface();
      if (reserved) throw refusal("DUPLICATE_LOAD", "This worker already loaded its project; the parent starts a new worker to reload.");
      if (state !== "READY_NO_PROJECT") throw refusal("POLICY_INVALID", `The worker is ${state}, not ready to load a project.`);
      reserved = true;
      state = "POLICY_PREPARING";
      const ticket: BoundaryTicket = Object.freeze(Object.create(null) as object) as BoundaryTicket;
      tickets.set(ticket as unknown as object, Object.freeze({ request, epoch }));
      return ticket;
    },
    assertLive,
    afterAwait<T>(ticket: BoundaryTicket, states: readonly State[], pending: Promise<T>): Promise<T> {
      assertLive(ticket, states);
      return track((async (): Promise<T> => {
        let value: T;
        try {
          value = await pending;
        } catch (error: unknown) {
          // Revocation dominates the rejection too: a stale failure never surfaces as an ordinary error.
          assertLive(ticket, states);
          throw error;
        }
        assertLive(ticket, states);
        return value;
      })());
    },
    activate(ticket: BoundaryTicket, candidate: BootstrapPacket): void {
      assertLive(ticket, ["POLICY_PREPARING"]);
      // Synchronous, all-or-nothing: on any failure nothing is admitted and the worker fails closed.
      try {
        if (candidate !== packet) throw refusal("POLICY_INVALID", "Only this worker's own bootstrap packet can activate its project root.");
        const root: string = projectRootOf(packet);
        assertCanonicalDirectory(root);
        broker.activateProject(root);
      } catch (error: unknown) {
        fail("failure");
        if (error instanceof StudioBoundaryRefusal && error.code === "POLICY_INVALID") throw refusal("POLICY_INVALID", error.message);
        throw refusal("POLICY_INVALID", "The project root could not be activated.");
      }
      state = "POLICY_ACTIVE";
    },
    beginProjectLoad(ticket: BoundaryTicket): void {
      assertLive(ticket, ["POLICY_ACTIVE"]);
      state = "PROJECT_LOADING";
    },
    dispatch<T>(ticket: BoundaryTicket, action: () => T): T {
      assertLive(ticket, DISPATCH_STATES);
      let result: T;
      try {
        result = action();
      } catch (error: unknown) {
        assertLive(ticket, DISPATCH_STATES);
        throw error;
      }
      assertLive(ticket, DISPATCH_STATES);
      return result;
    },
    commitLoaded<T>(ticket: BoundaryTicket, candidate: T): T {
      assertLive(ticket, COMMIT_STATES);
      state = "PROJECT_READY";
      return candidate;
    },
    failLoad(ticket: BoundaryTicket): void {
      record(ticket);
      fail("failure");
    },
    assertServing(): void {
      if (terminal()) throw refusal("STALE_GENERATION", "This worker generation is closing; nothing more is served.");
      checkHookSurface();
      if (state !== "PROJECT_READY") throw refusal("POLICY_DENIED", "The worker has no loaded project to serve.");
    },
    assertOpen(): void {
      if (terminal()) throw refusal("STALE_GENERATION", "This worker generation is closing.");
    },
    assertDrained(ticket: CloseTicket): void {
      if (closeTicket === undefined || ticket !== closeTicket) throw refusal("NO_WORKER_AUTHORITY", "Studio refused a close ticket this worker did not issue.");
      if (!drained) throw refusal("STALE_GENERATION", "The worker has not drained its pending work.");
    },
    checkHookSurface,
    ticketRequest(ticket: BoundaryTicket): RequestId {
      return record(ticket).request;
    },
    beginClose(cause: StopCause): CloseTicket {
      if (closeTicket !== undefined) return closeTicket;
      // Synchronous: the broker denies every later file load, all tickets are revoked, before any await.
      deny(cause);
      if (state !== "FAILED" && state !== "CLOSED") state = "CLOSING";
      epoch += 1;
      closeTicket = Object.freeze(Object.create(null) as object) as CloseTicket;
      return closeTicket;
    },
    async drain(ticket: CloseTicket): Promise<void> {
      if (closeTicket === undefined || ticket !== closeTicket) throw refusal("NO_WORKER_AUTHORITY", "Studio refused a close ticket this worker did not issue.");
      // Wait for every checked continuation to settle (each one fails closed). Bounded rounds: new work cannot start.
      for (let round: number = 0; round < DRAIN_ROUNDS && tracked.size > 0; round += 1) await Promise.allSettled([...tracked]);
      drained = true;
    },
    yieldBoundary(surface: string): void {
      broker.yieldBoundary(surface);
    },
    confirmExit(clean: boolean): void {
      if (state === "CLOSED" || state === "FAILED") return;
      state = clean && state === "CLOSING" && drained ? "CLOSED" : "FAILED";
      deny(clean ? "shutdown" : "failure");
    }
  });
  bindLifecycle(capability, lifecycle);
  return lifecycle;
}
