import type { allocateRuntimeToolJournalTurn } from "./runtime-tool-journal-checkpoint.js";
import type { Message } from "./types.js";

/** The allocator's actual pre-turn state, shared by identity with an approval checkpoint. */
export type RuntimeToolJournalCheckpoint = Readonly<ReturnType<typeof allocateRuntimeToolJournalTurn>["checkpoint"]>;

interface RuntimeSelectedToolPlanBase {
  /** Exact selected transcript after assistant append, detached and recursively frozen. */
  readonly transcript: readonly Message[];
  /** Restored pending turn, app-routed agent handoff, or fresh provider response (including dual-process). */
  readonly frame: "fresh" | "restored" | "routed";
}

/** Immutable selected plan; only an actual journal allocation can carry a checkpoint. */
export type RuntimeSelectedToolPlan = RuntimeSelectedToolPlanBase & (
  | { readonly allocating: true; readonly checkpoint: RuntimeToolJournalCheckpoint }
  | { readonly allocating: false; readonly checkpoint?: never }
);

/** A refusal aborts the run before dispatch, using the same failure path as `onToolPlan`. */
export type RuntimeSelectedToolPlanHandler = (envelope: RuntimeSelectedToolPlan) => Promise<void> | void;

/** Called only when the optional observer is present. Never reconstruct journal state from history. */
export function createRuntimeSelectedToolPlan(
  transcript: readonly Message[],
  checkpoint: RuntimeToolJournalCheckpoint | undefined,
  frame: RuntimeSelectedToolPlan["frame"]
): RuntimeSelectedToolPlan {
  const envelope = Object.create(null) as Record<string, unknown>;
  envelope.transcript = frozenTranscriptCopy(transcript);
  envelope.frame = frame;
  envelope.allocating = checkpoint !== undefined;
  if (checkpoint !== undefined) {
    // Freeze the allocator's object in place, not a clone: pending-approval metadata uses this identity.
    freezeCheckpoint(checkpoint);
    envelope.checkpoint = checkpoint;
  }
  return Object.freeze(envelope) as unknown as RuntimeSelectedToolPlan;
}

/** Message content and tool arguments are JSON data; copy own fields without prototype setters. */
function frozenTranscriptCopy<T>(value: T, copies = new WeakMap<object, object>()): T {
  if (typeof value !== "object" || value === null) return value;
  const prior = copies.get(value);
  if (prior !== undefined) return prior as T;
  const copy = (Array.isArray(value) ? new Array(value.length) : Object.create(Object.getPrototypeOf(value) === null ? null : Object.prototype)) as Record<string, unknown>;
  copies.set(value, copy);
  for (const key of Object.keys(value)) {
    Object.defineProperty(copy, key, {
      value: frozenTranscriptCopy((value as Record<string, unknown>)[key], copies),
      enumerable: true, configurable: true, writable: true
    });
  }
  return Object.freeze(copy) as T;
}

/** Allocation checkpoints are runtime-owned JSON; freezing must preserve their object identity. */
function freezeCheckpoint(value: object, seen = new WeakSet<object>()): void {
  if (seen.has(value)) return;
  seen.add(value);
  for (const child of Object.values(value)) {
    if (typeof child === "object" && child !== null) freezeCheckpoint(child, seen);
  }
  Object.freeze(value);
}

/** The app's admitted handoff loop supplies provenance; caller metadata cannot label a routed frame. */
export function routedRuntimeSelectedToolPlanOptions<T extends { readonly onSelectedToolPlan?: RuntimeSelectedToolPlanHandler }>(options: T): T {
  const handler = options.onSelectedToolPlan;
  if (handler === undefined) return options;
  return {
    ...options,
    onSelectedToolPlan: (envelope: RuntimeSelectedToolPlan) => handler.call(options,
      Object.freeze(Object.assign(Object.create(null), envelope, { frame: "routed" })) as RuntimeSelectedToolPlan)
  };
}
