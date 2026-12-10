// The local content lane: one concern. Core's workflow events and traces carry a model answer's LENGTH, never its
// text (`modelStreamEventToJson`), so every sink, Future AGI's included, stays redacted. Studio runs on this machine
// and may show the text: it wraps the model-stream callback a workflow agent step hands to `app.runtime.run`, keeps
// the text of each delta for the one event that reports it (keyed by the agent run and turn the event names), and
// that event's stored copy then carries `modelStream.text`. It stays in `.omega/studio` and is sent nowhere else;
// with the lane off nothing is attached. A runtime is wrapped once, however many runs share it.

import type { ModelStreamEvent, OmegaRuntime, RuntimeModelStreamEventHandler } from "@omega/core";

/** Deltas waiting for the event that reports them; anything older than this many is dropped first. */
const MAX_PENDING = 2_000;
const pending = new Map<string, string[]>();
const tapped = new WeakSet<object>();

/**
 * The lane's key for one answer: the run, the turn and, for a forwarded token (an agent-as-tool child, a team member:
 * the parent's run id with the child's turn), its namespace. A top-level token keeps the plain `run#turn` key.
 */
export function studioLaneKey(runtimeRunId: unknown, turn: unknown, ns?: unknown): string {
  const where = Array.isArray(ns) && ns.length > 0 && ns.every((part) => typeof part === "string") ? `#${ns.map((part) => `${part.length}:${part}`).join(",")}` : "";
  return `${String(runtimeRunId)}${where}#${String(turn)}`;
}

const keyOf = (runtimeRunId: string, turn: number, ns?: readonly string[]) => studioLaneKey(runtimeRunId, turn, ns);

/** Wraps `runtime.run` so every workflow agent step's model deltas reach the lane before their event is emitted. */
export function tapStudioContentLane(runtime: Pick<OmegaRuntime, "run"> | undefined): void {
  if (runtime === undefined || tapped.has(runtime)) return;
  tapped.add(runtime);
  const run = runtime.run.bind(runtime);
  (runtime as { run: OmegaRuntime["run"] }).run = (agent, input, options = {}) => {
    const inner = options.onModelStreamEvent;
    if (inner === undefined) return run(agent, input, options);
    const onModelStreamEvent: RuntimeModelStreamEventHandler = async (event, context) => {
      keep(event, context.runId, context.turn, context.ns);
      try { await inner(event, context); } finally { take(context.runId, context.turn, context.ns); }
    };
    return run(agent, input, { ...options, onModelStreamEvent });
  };
}

// A provider without stream() gives synthetic events the workflow never emits; only real text deltas are kept.
function keep(event: ModelStreamEvent, runtimeRunId: string, turn: number, ns?: readonly string[]): void {
  if (event.kind !== "model.stream.delta" || event.metadata?.synthetic === true || typeof event.content !== "string") return;
  const key = keyOf(runtimeRunId, turn, ns);
  const list = pending.get(key) ?? [];
  list.push(event.content);
  pending.delete(key);
  pending.set(key, list);
  while (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value!);
}

/**
 * The text of the delta an event for (`runtimeRunId`, `turn`, `ns`) reports, taken off the lane (each delta is reported
 * once). Undefined when the lane holds none: a delta of parts, or one whose callback already returned.
 */
export function takeStudioContent(runtimeRunId: unknown, turn: unknown, ns?: unknown): string | undefined {
  return typeof runtimeRunId === "string" && typeof turn === "number" ? take(runtimeRunId, turn, Array.isArray(ns) ? ns as string[] : undefined) : undefined;
}

function take(runtimeRunId: string, turn: number, ns?: readonly string[]): string | undefined {
  const key = keyOf(runtimeRunId, turn, ns);
  const list = pending.get(key);
  const text = list?.shift();
  if (list !== undefined && list.length === 0) pending.delete(key);
  return text;
}
