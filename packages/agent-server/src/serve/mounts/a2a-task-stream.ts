import { setTimeout as delay } from "node:timers/promises";
import type { StudioRunView } from "@omega/studio-protocol";

// Internal, already formatted events, shared by every subscriber at the same observation boundary.
export type TaskStreamEvents = {
  v1: unknown[]; legacy: unknown[]; contextId: string; final: boolean; interrupted: boolean;
};
type Queued = { events: TaskStreamEvents; permission: Promise<void> };
type Subscriber = {
  check(): Promise<void>;
  enqueue(events: TaskStreamEvents, permission: Promise<void>): void;
  fail(error: unknown): void;
  close(): void;
};
const MAX_QUEUED_BATCHES = 32;

/** One producer per task. Request-local policy and backpressure never become another reader's authority or wait. */
export function createTaskStream(initial: StudioRunView, read: (signal: AbortSignal) => Promise<StudioRunView>,
  events: (previous: StudioRunView, next: StudioRunView) => TaskStreamEvents, onStop: () => void) {
  const stopped = new AbortController(), subscribers = new Set<Subscriber>();
  let current = initial, started = false;
  const stop = () => { if (!stopped.signal.aborted) { stopped.abort(); onStop(); } };
  const produce = async () => {
    try {
      while (!stopped.signal.aborted) {
        await delay(1000, undefined, { signal: stopped.signal });
        const permissions = new Map([...subscribers].map((subscriber) => [subscriber, subscriber.check()]));
        // A pending/denied hook must not hold up an independently authorized reader. Each queued batch
        // still waits for its own subscriber's check; at least one active allow precedes the shared read.
        const witness = await Promise.any([...permissions].map(async ([subscriber, permission]) => {
          await permission;
          if (!subscribers.has(subscriber)) throw new Error("Subscriber closed");
          return subscriber;
        }));
        if (stopped.signal.aborted) return;
        if (!subscribers.has(witness)) continue;
        const next = await read(stopped.signal);
        if (stopped.signal.aborted) return;
        const batch = events(current, next);
        current = next;
        for (const subscriber of [...subscribers]) {
          subscriber.enqueue(batch, permissions.get(subscriber) ?? subscriber.check());
        }
        if (batch.final) stop();
      }
    } catch (error) {
      if (!stopped.signal.aborted) {
        for (const subscriber of [...subscribers]) subscriber.fail(error);
        stop();
      }
    }
  };
  return {
    subscribe(authorize: () => Promise<void>, signal: AbortSignal, overflow: () => void) {
      const snapshot = current, closed = new AbortController(), queue: Queued[] = [];
      let checking: Promise<void> | undefined, wake: (() => void) | undefined;
      let failed = false, failure: unknown;
      const close = () => {
        if (closed.signal.aborted) return;
        closed.abort(); signal.removeEventListener("abort", close);
        subscribers.delete(subscriber); queue.length = 0;
        wake?.(); wake = undefined;
        if (subscribers.size === 0) stop();
      };
      const fail = (error: unknown) => { if (!closed.signal.aborted) { failed = true; failure = error; close(); } };
      const subscriber: Subscriber = {
        check() {
          if (!checking) {
            let onAbort!: () => void;
            const pending = new Promise<void>((resolve, reject) => {
              onAbort = () => reject(closed.signal.reason);
              closed.signal.addEventListener("abort", onAbort, { once: true });
              Promise.resolve().then(() => { closed.signal.throwIfAborted(); return authorize(); }).then(resolve, reject);
            }).finally(() => closed.signal.removeEventListener("abort", onAbort));
            checking = pending;
            // Keep at most one pending policy check per subscriber, not an unbounded promise chain.
            void pending.then(() => { if (checking === pending) checking = undefined; }, (error: unknown) => {
              if (checking === pending) checking = undefined;
              fail(error);
            });
          }
          return checking;
        },
        enqueue(batch, permission) {
          if (closed.signal.aborted) return;
          if (queue.length >= MAX_QUEUED_BATCHES) { close(); overflow(); return; }
          queue.push({ events: batch, permission });
          wake?.(); wake = undefined;
        },
        fail, close
      };
      subscribers.add(subscriber);
      signal.addEventListener("abort", close, { once: true });
      if (signal.aborted || stopped.signal.aborted) close();
      return {
        snapshot,
        start() {
          // The sole subscriber's initial snapshot must drain before starting reads. A late slow
          // snapshot is already registered and accumulates only this bounded queue, never stopping others.
          if (!started && !closed.signal.aborted && !stopped.signal.aborted) { started = true; void produce(); }
        },
        async next(): Promise<TaskStreamEvents | undefined> {
          while (!closed.signal.aborted && queue.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
          if (failed) throw failure;
          if (closed.signal.aborted) return undefined;
          const queued = queue.shift()!;
          await queued.permission;
          // Producer checks can predate backpressure or revocation. Finish any in-flight check
          // before starting a fresh, request-bounded authorization for this batch's delivery.
          if (checking) await checking;
          await subscriber.check();
          if (failed) throw failure;
          return closed.signal.aborted ? undefined : queued.events;
        },
        close
      };
    },
    close() { for (const subscriber of [...subscribers]) subscriber.close(); stop(); }
  };
}
