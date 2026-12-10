import { AsyncLocalStorage } from "node:async_hooks";

const tracePayloadRedaction = new AsyncLocalStorage<<T>(value: T) => T>();

/**
 * Applies a host's redaction to trace data and attached trace details created inside `run`.
 * The redactor must return a separate value when changing data; it must not modify the source or throw.
 * It does not change workflow execution values or a caller's durable run state.
 */
export function withTracePayloadRedaction<T>(redact: <V>(value: V) => V, run: () => T): T {
  return tracePayloadRedaction.run(redact, run);
}

export function redactTracePayload<T>(value: T): T {
  return tracePayloadRedaction.getStore()?.(value) ?? value;
}
