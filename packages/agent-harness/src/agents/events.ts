import type { OmegaAgentEvent, OmegaAgentInput, OmegaAgentRunResult } from "./types.js";

/** Wait for async work until abort while continuing to observe its original completion. */
export function observeUntilAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
    work.then((value) => { signal.removeEventListener("abort", abort); resolve(value); }, (error: unknown) => {
      signal.removeEventListener("abort", abort); reject(error);
    });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

/** Single-consumer event buffer. Overflow fails closed rather than silently losing run evidence. */
export function agentEventQueue() {
  const buffered: OmegaAgentEvent[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let failure: unknown;
  return {
    push(event: OmegaAgentEvent) {
      if (ended) return;
      if (buffered.length >= 512) throw new Error("Omega Agents event consumer exceeded 512 buffered events");
      buffered.push(event); wake?.(); wake = undefined;
    },
    end(error?: unknown) { failure = error; ended = true; wake?.(); wake = undefined; },
    async *read(): AsyncGenerator<OmegaAgentEvent> {
      while (!ended || buffered.length) {
        if (buffered.length) yield buffered.shift()!;
        else await new Promise<void>((resolve) => { wake = resolve; });
      }
      if (failure !== undefined) throw failure;
    }
  };
}

/**
 * The handle's `stream`: one consumer; stopping consumption (return/break) cancels the invocation and waits
 * for it to settle.
 */
export function streamOf(input: OmegaAgentInput, execute: (input: OmegaAgentInput, emit: (event: OmegaAgentEvent) => void, signal: AbortSignal) => Promise<OmegaAgentRunResult>): AsyncIterable<OmegaAgentEvent> {
  let consumed = false;
  return { [Symbol.asyncIterator]() {
    if (consumed) throw new Error("A run stream has one consumer");
    consumed = true;
    const stop = new AbortController();
    const events = agentEventQueue();
    const running = execute(input, (event) => {
      try { events.push(event); } catch (error) { stop.abort(error); throw error; }
    }, stop.signal).then(() => events.end(), (error: unknown) => events.end(error));
    const reader = events.read();
    return {
      next: () => reader.next(),
      async return() {
        // A plain async-generator return waits behind a pending next(). Abort first,
        // independently of that queue, even when the provider is currently silent.
        stop.abort(new Error("Event consumer closed")); events.end();
        await running; await reader.return(undefined);
        return { done: true as const, value: undefined };
      }
    };
  } };
}
