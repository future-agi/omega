import { ownField } from "./own-fields.js";
import type { JsonValue } from "./types.js";

type EventPayload = JsonValue | undefined;

/** A typed event kind. Identity is the def object, not its name. */
export interface WorkflowEventDef<T extends EventPayload = undefined> {
  /** The label used in diagnostics: the `name` option, else `event-<n>`. */
  readonly name: string;
  /** Builds a frozen event carrying `data`. */
  with(...data: T extends undefined ? [] : [T]): WorkflowEventData<T>;
  /** True for an event this def made; narrows its data type. */
  include(value: unknown): value is WorkflowEventData<T>;
}

/** An event made by `WorkflowEventDef.with`. */
export interface WorkflowEventData<T extends EventPayload = undefined> {
  readonly type: WorkflowEventDef<T>;
  readonly data: T;
}

type AnyDef = WorkflowEventDef<EventPayload>;
type AnyEvent = WorkflowEventData<EventPayload>;
type EventOf<D> = D extends WorkflowEventDef<infer T> ? WorkflowEventData<T> : never;

/** Every code an `EventWorkflowError` carries. */
export type EventWorkflowErrorCode =
  | "invalid_handler" | "workflow_sealed" | "invalid_event" | "run_closed" | "handler_failed"
  | "invalid_handler_result" | "max_handler_runs" | "max_queued_events" | "aborted" | "timeout" | "wait_timeout";

/** A failed run or a refused call. Messages are fixed text: no event data or names. */
export class EventWorkflowError extends Error {
  readonly code: EventWorkflowErrorCode;
  constructor(code: EventWorkflowErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "EventWorkflowError";
    this.code = code;
  }
}

/** Options for `createEventWorkflow`. */
export interface EventWorkflowOptions {
  /** A label for the workflow. */
  readonly name?: string;
  /** Handler invocations per run before the run fails with `max_handler_runs`. Integer 1..100000, default 1000. */
  readonly maxHandlerRuns?: number;
  /** Unread stream events, queued invocations and collected events per run before `max_queued_events`. An unread stream counts. Integer 1..1000000, default 10000. */
  readonly maxQueuedEvents?: number;
  /** Milliseconds from `createRun` until the run fails with `timeout`. Integer 1..2147483647, no default. */
  readonly timeoutMs?: number;
}

/** Options for `handle`. */
export interface EventWorkflowHandleOptions {
  /** Invocations of this handler that may run at once. Integer 1..64, default 1. */
  readonly concurrency?: number;
}

/** The context a handler receives. */
export interface EventWorkflowContext<S extends object = Record<string, unknown>> {
  /** The run's state object. */
  readonly state: S;
  /** Fires when the run settles. */
  readonly signal: AbortSignal;
  /** Sends an event to the matching handlers and the stream. */
  sendEvent(event: AnyEvent): void;
  /** Writes an event to the stream only. */
  emit(event: AnyEvent): void;
  /** Buffers `event` if its type is in `expected`; returns one event per entry, in `expected` order, once all arrived, else `undefined`. */
  collectEvents<E extends readonly AnyDef[]>(event: AnyEvent, expected: readonly [...E]): { -readonly [K in keyof E]: EventOf<E[K]> } | undefined;
  /**
   * Waits for an event of type `def` that is sent after this call and matches `waiterId` and `requirements`.
   * An event sent earlier is not kept. An event that resolves a wait is not routed to handlers; it still reaches the stream.
   * One event resolves every open wait it matches. While more than one open wait of the event's type would accept the event (its
   * `requirements` hold) and at least one of them has a `waiterId`, an event resolves a wait only when its data object carries the
   * `waiterId` of that wait; an event that names none (or an id none of those waits has) resolves nothing, still reaches the stream,
   * and is followed there by a `waiterUnmatchedEvent`. When one wait or none would accept it, or when none of the waits that would
   * accept it has a `waiterId`, matching is unchanged.
   * The waiting invocation keeps its concurrency slot.
   * Rejects with `wait_timeout` after `timeoutMs`. When the run settles first, it rejects with `run_closed` after a success and with `aborted` after a failure or abort (the run's error is the `cause`). Called after the run settled, it rejects with `run_closed`.
   */
  waitForEvent<T extends EventPayload>(def: WorkflowEventDef<T>, options?: EventWorkflowWaitOptions): Promise<WorkflowEventData<T>>;
}

/** Options for `ctx.waitForEvent`. */
export interface EventWorkflowWaitOptions {
  /** Written to the stream (not routed to handlers) when the wait starts, so a caller can see the request. */
  readonly waiterEvent?: AnyEvent;
  /** Names the wait. Only an event whose data object has this `waiterId` resolves it. A second wait with the same id, while the first is pending, does not write `waiterEvent` again. */
  readonly waiterId?: string;
  /** Own fields the event data object must hold, each equal (deep JSON equality) to the value given. */
  readonly requirements?: Readonly<Record<string, JsonValue>>;
  /** Milliseconds until the wait rejects with `wait_timeout`. Integer 1..2147483647, no default. */
  readonly timeoutMs?: number;
}

/** A wait that is still open, as `EventWorkflowRun.pendingWaiters` reports it. */
export interface EventWorkflowWaiter {
  readonly waiterId?: string;
  readonly type: AnyDef;
  readonly requirements: Readonly<Record<string, JsonValue>>;
}

/** The payload of `inputRequiredEvent`: what a person is asked. */
export type InputRequiredPayload = { prompt: string; waiterId?: string };
/** The payload of `humanResponseEvent`: what a person answered. */
export type HumanResponsePayload = { response: string; waiterId?: string };

/** A handler for the listed event types. */
export type EventWorkflowHandler<D extends readonly AnyDef[], S extends object> =
  (context: EventWorkflowContext<S>, event: EventOf<D[number]>) => AnyEvent | void | Promise<AnyEvent | void>;

/** An async stream of a run's events, read by one iterator at a time. */
export interface EventWorkflowStream extends AsyncIterable<AnyEvent> {
  /** Yields up to and including the first match, then settles the run as succeeded. */
  until(stop: AnyDef | ((event: AnyEvent) => boolean)): AsyncIterable<AnyEvent> & { toArray(): Promise<AnyEvent[]> };
  toArray(): Promise<AnyEvent[]>;
}

/** One run of an event workflow. */
export interface EventWorkflowRun<S extends object = Record<string, unknown>> {
  readonly state: S;
  readonly stream: EventWorkflowStream;
  /** Resolves when the run succeeds; rejects with the run error on failure. */
  readonly done: Promise<void>;
  sendEvent(event: AnyEvent): void;
  /** The waits that handlers hold open at the call, oldest first. A snapshot: it does not change after the call. */
  pendingWaiters(): readonly EventWorkflowWaiter[];
  /** Fails the run with `aborted`; `reason` becomes the cause. */
  abort(reason?: unknown): void;
}

/** An in-memory event-driven workflow. */
export interface EventWorkflow<S extends object = Record<string, unknown>> {
  readonly name: string | undefined;
  handle<const D extends readonly AnyDef[]>(events: D, handler: EventWorkflowHandler<D, S>, options?: EventWorkflowHandleOptions): EventWorkflow<S>;
  /** Seals the workflow and starts a run. */
  createRun(init?: { signal?: AbortSignal; state?: S }): EventWorkflowRun<S>;
  /** Sends `start`, reads the stream until `until` arrives, and returns its data with the final state. */
  run<R extends EventPayload>(start: AnyEvent, options: { until: WorkflowEventDef<R>; signal?: AbortSignal; state?: S }): Promise<{ data: R; state: S }>;
}

let nameCounter = 0;
const knownDefs = new WeakSet<object>();
const knownEvents = new WeakSet<object>();

function invalidHandler(message: string): TypeError {
  return Object.defineProperty(new TypeError(message), "code", { value: "invalid_handler", enumerable: true });
}

/** Creates an event kind. */
export function workflowEvent<T extends EventPayload = undefined>(options?: { name?: string }): WorkflowEventDef<T> {
  const given = options === undefined ? undefined : ownField(options, "name");
  if (given !== undefined && typeof given !== "string") throw new TypeError("workflowEvent: name must be a string.");
  const def: WorkflowEventDef<T> = Object.freeze({
    name: given ?? `event-${++nameCounter}`,
    with: (...data: unknown[]): WorkflowEventData<T> => {
      const event = Object.freeze({ type: def, data: data[0] as T });
      knownEvents.add(event);
      return event;
    },
    include: (value: unknown): value is WorkflowEventData<T> =>
      typeof value === "object" && value !== null && knownEvents.has(value) && ownField(value, "type") === def
  });
  knownDefs.add(def);
  return def;
}

/** True for any event made by `WorkflowEventDef.with`. */
export function isWorkflowEvent(value: unknown): value is AnyEvent {
  return typeof value === "object" && value !== null && knownEvents.has(value);
}

/** The built-in request event for a person's input. Use it as `waiterEvent`. */
export const inputRequiredEvent: WorkflowEventDef<InputRequiredPayload> = workflowEvent<InputRequiredPayload>({ name: "inputRequired" });
/** The built-in answer event for a person's input. Wait for it, and send it with the same `waiterId`. */
export const humanResponseEvent: WorkflowEventDef<HumanResponsePayload> = workflowEvent<HumanResponsePayload>({ name: "humanResponse" });

/** The payload of `waiterUnmatchedEvent`: why a response resolved none of the several open waits that would have accepted it. */
export type WaiterUnmatchedPayload = {
  /** The name of the event type that was sent. */
  eventName: string;
  /** The `waiterId` the response carried, when it carried a string one. */
  waiterId?: string;
  /**
   * `waiter_id_required`: the response named no wait. `unknown_waiter_id`: it named an id no open wait of that event type has.
   * `requirements_unmet`: it named an open wait of that event type, but the event does not meet that wait's requirements.
   */
  reason: "waiter_id_required" | "unknown_waiter_id" | "requirements_unmet";
  /** The `waiterId` of each open wait that would have accepted the event and has one. */
  openWaiterIds: string[];
};

/**
 * The built-in report that a response resolved no wait because several open waits would have accepted it and it did not
 * name one. It is written to the stream only, after the response itself, and is not routed to handlers.
 */
export const waiterUnmatchedEvent: WorkflowEventDef<WaiterUnmatchedPayload> = workflowEvent<WaiterUnmatchedPayload>({ name: "waiterUnmatched" });

function boundedInteger(value: unknown, fallback: number | undefined, min: number, max: number, option: string, rule: string): number | undefined {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new TypeError(`createEventWorkflow: ${option} must be ${rule}.`);
  return value;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, at) => jsonEqual(item, b[at]));
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && jsonEqual(ownField(a, key as never), ownField(b, key as never)));
}

interface Waiter {
  readonly waiterId: string | undefined;
  readonly type: AnyDef;
  readonly requirements: Readonly<Record<string, JsonValue>>;
  readonly resolve: (event: AnyEvent) => void;
  readonly reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** The event has the wait's type and holds each of its requirements (the `waiterId` is not looked at). */
function requirementsMet(waiter: Waiter, event: AnyEvent): boolean {
  if (!waiter.type.include(event)) return false;
  const keys = Object.keys(waiter.requirements);
  if (keys.length === 0) return true;
  const data: unknown = event.data;
  if (typeof data !== "object" || data === null || Array.isArray(data)) return false;
  return keys.every((key) => Object.hasOwn(data, key) && jsonEqual(ownField(data, key as never), waiter.requirements[key]));
}

function waiterMatches(waiter: Waiter, event: AnyEvent): boolean {
  if (!requirementsMet(waiter, event)) return false;
  if (waiter.waiterId === undefined) return true;
  const data: unknown = event.data;
  return typeof data === "object" && data !== null && !Array.isArray(data) && ownField(data, "waiterId" as never) === waiter.waiterId;
}

/** The string `waiterId` in an event's data object, if it has one. */
function namedWaiter(event: AnyEvent): string | undefined {
  const data: unknown = event.data;
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const id = ownField(data, "waiterId" as never) as unknown;
  return typeof id === "string" ? id : undefined;
}

interface Registration {
  readonly defs: readonly AnyDef[];
  readonly handler: (context: EventWorkflowContext<object>, event: AnyEvent) => unknown;
  readonly concurrency: number;
}

/** Creates an in-memory event-driven workflow. */
export function createEventWorkflow<S extends object = Record<string, unknown>>(options?: EventWorkflowOptions): EventWorkflow<S> {
  const read = (key: string): unknown => (options === undefined ? undefined : ownField(options, key as keyof EventWorkflowOptions));
  const name = read("name");
  if (name !== undefined && typeof name !== "string") throw new TypeError("createEventWorkflow: name must be a string.");
  const maxHandlerRuns = boundedInteger(read("maxHandlerRuns"), 1000, 1, 100000, "maxHandlerRuns", "an integer from 1 to 100000")!;
  const maxQueuedEvents = boundedInteger(read("maxQueuedEvents"), 10000, 1, 1000000, "maxQueuedEvents", "an integer from 1 to 1000000")!;
  const timeoutMs = boundedInteger(read("timeoutMs"), undefined, 1, 2147483647, "timeoutMs", "an integer from 1 to 2147483647");
  const registrations: Registration[] = [];
  let sealed = false;

  const createRun = (init?: { signal?: AbortSignal; state?: S }): EventWorkflowRun<S> => {
    sealed = true;
    const state = (init === undefined ? undefined : ownField(init, "state")) ?? ({} as S);
    const outer = init === undefined ? undefined : ownField(init, "signal");
    const controller = new AbortController();
    const waiters: Waiter[] = [];
    const slots = registrations.map(() => ({ queue: [] as AnyEvent[], active: 0, collected: [] as AnyEvent[] }));
    const stream: AnyEvent[] = [];
    let status: "open" | "succeeded" | "failed" = "open";
    let runError: unknown;
    let handlerRuns = 0;
    let wake: (() => void) | undefined;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let finish: (error?: unknown) => void = () => {};
    const done = new Promise<void>((resolve, reject) => { finish = (error) => (error === undefined ? resolve() : reject(error)); });
    done.catch(() => {});

    const onOuterAbort = (): void => fail(new EventWorkflowError("aborted", "The run was aborted.", { cause: outer?.reason }));
    const settle = (error?: unknown): void => {
      controller.abort(error);
      if (timer !== undefined) clearTimeout(timer);
      outer?.removeEventListener("abort", onOuterAbort);
      for (const waiter of waiters.splice(0)) {
        if (waiter.timer !== undefined) clearTimeout(waiter.timer);
        waiter.reject(error === undefined
          ? new EventWorkflowError("run_closed", "The run settled before the awaited event arrived.")
          : new EventWorkflowError("aborted", "The run settled before the awaited event arrived.", { cause: error }));
      }
      finish(error);
      wake?.();
    };
    const fail = (error: unknown): void => {
      if (status !== "open") return;
      status = "failed";
      runError = error;
      settle(error);
    };
    const succeed = (): void => {
      if (status !== "open") return;
      status = "succeeded";
      settle();
    };
    const queuedTotal = (): number => slots.reduce((sum, slot) => sum + slot.queue.length + slot.collected.length, stream.length);
    const checkQueued = (): void => {
      if (queuedTotal() <= maxQueuedEvents) return;
      const error = new EventWorkflowError("max_queued_events", "The run exceeded maxQueuedEvents.");
      fail(error);
      throw error;
    };
    const pump = (index: number): void => {
      const slot = slots[index]!;
      while (status === "open" && slot.active < registrations[index]!.concurrency && slot.queue.length > 0) {
        if (handlerRuns >= maxHandlerRuns) return fail(new EventWorkflowError("max_handler_runs", "The run exceeded maxHandlerRuns."));
        handlerRuns += 1;
        slot.active += 1;
        void invoke(index, slot.queue.shift()!);
      }
    };
    const closedGuard = (event: unknown): void => {
      if (status !== "open") throw new EventWorkflowError("run_closed", "The run has settled.");
      if (!isWorkflowEvent(event)) throw new EventWorkflowError("invalid_event", "Not an event made by workflowEvent.");
    };
    const send = (event: unknown): void => {
      closedGuard(event);
      const sent = event as AnyEvent;
      stream.push(sent);
      // One wait that the event fits is matched as before, and so are several when none has a `waiterId`.
      // When several fit and any has a `waiterId`, the event must name one of them.
      const fits = waiters.filter((waiter) => requirementsMet(waiter, sent));
      const ambiguous = fits.length > 1 && fits.some((waiter) => waiter.waiterId !== undefined);
      const named = ambiguous ? namedWaiter(sent) : undefined;
      const answered = ambiguous
        ? fits.filter((waiter) => named !== undefined && waiter.waiterId === named)
        : waiters.filter((waiter) => waiterMatches(waiter, sent));
      if (ambiguous && answered.length === 0) {
        const openWaiterIds = [...new Set(fits.flatMap((waiter) => (waiter.waiterId === undefined ? [] : [waiter.waiterId])))];
        const reason = named === undefined ? "waiter_id_required"
          : waiters.some((waiter) => waiter.waiterId === named && waiter.type.include(sent)) ? "requirements_unmet" : "unknown_waiter_id";
        emit(waiterUnmatchedEvent.with({ eventName: sent.type.name, ...(named === undefined ? {} : { waiterId: named }),
          reason, openWaiterIds }));
      }
      if (answered.length > 0) {
        for (const waiter of answered) {
          waiters.splice(waiters.indexOf(waiter), 1);
          if (waiter.timer !== undefined) clearTimeout(waiter.timer);
          waiter.resolve(sent);
        }
        checkQueued();
        wake?.();
        return;
      }
      const matched: number[] = [];
      registrations.forEach((registration, index) => {
        if (registration.defs.some((def) => def.include(sent))) {
          slots[index]!.queue.push(sent);
          matched.push(index);
        }
      });
      checkQueued();
      wake?.();
      matched.forEach(pump);
    };
    const emit = (event: unknown): void => {
      closedGuard(event);
      stream.push(event as AnyEvent);
      checkQueued();
      wake?.();
    };
    const startWait = async (def: AnyDef, waitOptions?: EventWorkflowWaitOptions): Promise<AnyEvent> => {
      if (!knownDefs.has(def)) throw invalidHandler("waitForEvent: expected an event def.");
      const given = (key: keyof EventWorkflowWaitOptions): unknown => (waitOptions === undefined ? undefined : ownField(waitOptions, key));
      if (waitOptions !== undefined && (typeof waitOptions !== "object" || waitOptions === null)) throw invalidHandler("waitForEvent: options must be an object.");
      const waiterEvent = given("waiterEvent");
      const waiterId = given("waiterId");
      const requirements = given("requirements");
      const waitMs = given("timeoutMs");
      if (waiterEvent !== undefined && !isWorkflowEvent(waiterEvent)) throw invalidHandler("waitForEvent: waiterEvent must be an event made by workflowEvent.");
      if (waiterId !== undefined && typeof waiterId !== "string") throw invalidHandler("waitForEvent: waiterId must be a string.");
      if (requirements !== undefined && (typeof requirements !== "object" || requirements === null || Array.isArray(requirements))) throw invalidHandler("waitForEvent: requirements must be an object.");
      if (waitMs !== undefined && (typeof waitMs !== "number" || !Number.isInteger(waitMs) || waitMs < 1 || waitMs > 2147483647)) throw invalidHandler("waitForEvent: timeoutMs must be an integer from 1 to 2147483647.");
      if (status !== "open") throw new EventWorkflowError("run_closed", "The run has settled.");
      const duplicate = waiterId !== undefined && waiters.some((waiter) => waiter.waiterId === waiterId);
      let resolve!: (event: AnyEvent) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<AnyEvent>((res, rej) => { resolve = res; reject = rej; });
      promise.catch(() => {});
      let copied: Record<string, JsonValue> = {};
      try {
        copied = deepFreeze(structuredClone(requirements ?? {}) as Record<string, JsonValue>);
      } catch {
        throw invalidHandler("waitForEvent: requirements must hold JSON values.");
      }
      const waiter: Waiter = { waiterId, type: def, requirements: copied, resolve, reject, timer: undefined };
      waiters.push(waiter);
      if (waitMs !== undefined) {
        waiter.timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new EventWorkflowError("wait_timeout", "A wait for an event timed out."));
        }, waitMs);
      }
      if (waiterEvent !== undefined && !duplicate) {
        try {
          emit(waiterEvent);
        } catch (error) {
          const at = waiters.indexOf(waiter);
          if (at >= 0) waiters.splice(at, 1);
          if (waiter.timer !== undefined) clearTimeout(waiter.timer);
          throw error;
        }
      }
      return promise;
    };
    const waitFor = (def: AnyDef, waitOptions?: EventWorkflowWaitOptions): Promise<AnyEvent> => {
      const pending = startWait(def, waitOptions);
      pending.catch(() => {});
      return pending;
    };
    const invoke = async (index: number, event: AnyEvent): Promise<void> => {
      const slot = slots[index]!;
      const context: EventWorkflowContext<object> = {
        state,
        signal: controller.signal,
        sendEvent: send,
        emit,
        waitForEvent: waitFor as EventWorkflowContext<object>["waitForEvent"],
        collectEvents: ((incoming: AnyEvent, expected: readonly AnyDef[]) => {
          if (!Array.isArray(expected) || !expected.every((def) => knownDefs.has(def))) throw invalidHandler("collectEvents: expected must list event defs.");
          if (!expected.some((def) => def.include(incoming))) return undefined;
          slot.collected.push(incoming);
          checkQueued();
          const used = new Set<number>();
          const picked: number[] = [];
          for (const def of expected) {
            const found = slot.collected.findIndex((candidate, at) => !used.has(at) && def.include(candidate));
            if (found < 0) return undefined;
            used.add(found);
            picked.push(found);
          }
          const events = picked.map((at) => slot.collected[at]!);
          slot.collected = slot.collected.filter((_, at) => !used.has(at));
          return events;
        }) as EventWorkflowContext<object>["collectEvents"]
      };
      let result: unknown;
      try {
        result = await registrations[index]!.handler(context, event);
      } catch (error) {
        slot.active -= 1;
        fail(error instanceof EventWorkflowError ? error : new EventWorkflowError("handler_failed", "A handler threw.", { cause: error }));
        return;
      }
      slot.active -= 1;
      if (status !== "open") return;
      if (result !== undefined) {
        if (!isWorkflowEvent(result)) return fail(new EventWorkflowError("invalid_handler_result", "A handler returned a value that is not an event."));
        try {
          send(result);
        } catch (error) {
          return fail(error);
        }
      }
      pump(index);
    };

    const readStream = (stop?: AnyDef | ((event: AnyEvent) => boolean)): AsyncIterable<AnyEvent> & { toArray(): Promise<AnyEvent[]> } => {
      if (stop !== undefined && typeof stop !== "function" && !knownDefs.has(stop)) throw new TypeError("until: expected an event def or a predicate.");
      const matches = (event: AnyEvent): boolean => (typeof stop === "function" ? stop(event) : stop?.include(event) === true);
      async function* iterate(): AsyncGenerator<AnyEvent> {
        if (reading) throw new TypeError("The run stream has one reader at a time.");
        reading = true;
        try {
          for (;;) {
            const next = stream.shift();
            if (next !== undefined) {
              let stopHere = false;
              try {
                stopHere = stop !== undefined && matches(next);
              } catch (error) {
                fail(new EventWorkflowError("handler_failed", "The until predicate threw.", { cause: error }));
                continue;
              }
              if (stopHere) succeed();
              yield next;
              if (stopHere) {
                if (status === "failed") throw runError;
                return;
              }
              continue;
            }
            if (status === "succeeded") return;
            if (status === "failed") throw runError;
            await new Promise<void>((resolve) => { wake = resolve; });
            wake = undefined;
          }
        } finally {
          reading = false;
        }
      }
      return {
        [Symbol.asyncIterator]: iterate,
        async toArray() {
          const events: AnyEvent[] = [];
          for await (const event of iterate()) events.push(event);
          return events;
        }
      };
    };

    if (outer !== undefined) {
      if (outer.aborted) onOuterAbort();
      else outer.addEventListener("abort", onOuterAbort, { once: true });
    }
    if (timeoutMs !== undefined && status === "open") timer = setTimeout(() => fail(new EventWorkflowError("timeout", "The run timed out.")), timeoutMs);

    return {
      state,
      done,
      sendEvent: send,
      pendingWaiters: () => Object.freeze(waiters.map((waiter) => Object.freeze({
        ...(waiter.waiterId === undefined ? {} : { waiterId: waiter.waiterId }),
        type: waiter.type,
        requirements: waiter.requirements
      }))),
      abort: (reason?: unknown) => fail(new EventWorkflowError("aborted", "The run was aborted.", { cause: reason })),
      stream: Object.assign(readStream(), { until: readStream })
    };
  };

  const workflow: EventWorkflow<S> = {
    name,
    handle(events, handler, handleOptions) {
      if (sealed) throw new EventWorkflowError("workflow_sealed", "The workflow already started a run.");
      if (!Array.isArray(events) || events.length === 0 || !events.every((def) => knownDefs.has(def))) throw invalidHandler("handle: events must list one or more event defs.");
      if (typeof handler !== "function") throw invalidHandler("handle: handler must be a function.");
      const concurrency = handleOptions === undefined ? undefined : ownField(handleOptions, "concurrency");
      if (concurrency !== undefined && (typeof concurrency !== "number" || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64)) throw invalidHandler("handle: concurrency must be an integer from 1 to 64.");
      registrations.push({ defs: Object.freeze([...events]), handler: handler as Registration["handler"], concurrency: concurrency ?? 1 });
      return workflow;
    },
    createRun,
    async run(start, runOptions) {
      const until = ownField(runOptions, "until") as WorkflowEventDef<EventPayload>;
      if (!knownDefs.has(until)) throw new TypeError("run: until must be an event def.");
      const signal = ownField(runOptions, "signal");
      const state = ownField(runOptions, "state");
      const run = createRun({ ...(signal === undefined ? {} : { signal }), ...(state === undefined ? {} : { state }) });
      try {
        run.sendEvent(start);
      } catch (error) {
        run.abort(error);
        if (error instanceof EventWorkflowError && error.code === "run_closed") await run.done;
        throw error;
      }
      const events = await run.stream.until(until).toArray();
      return { data: events[events.length - 1]!.data as never, state: run.state };
    }
  };
  return workflow;
}
