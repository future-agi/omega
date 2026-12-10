import type { JsonObject, JsonValue, TraceEvent } from "./types.js";

/**
 * TB agent telemetry (`omega-tb-agent-telemetry/v0`).
 *
 * The observability core for the Terminal-Bench strong agent. A TB run is not a single model call —
 * it is a *pipeline*: bootstrap the env, decompose the task, work subtasks through an agent loop with
 * tool calls, verify, reflect, forge tools, consult memory/curiosity, then emit a final answer. When a
 * task fails, the question that actually moves the needle is "which COMPONENT broke, and where in the
 * trajectory did it first break?" — not "did the model return an error". A raw model/tool trace cannot
 * answer that because it has no notion of TB pipeline stages.
 *
 * This module is the missing primitive: a small, structured component-event vocabulary plus a pure,
 * deterministic analyzer that turns an ordered event log into a single attribution — `failedComponent`,
 * `failedPhase`, `firstFailureStep` — so the bridge and the repair lane can route a failure to the
 * stage that owns it.
 *
 * Design constraints honored:
 *   - Pure / deterministic: `analyzeTbTrajectory` reads only its arguments, never wall-clock or env, and
 *     `toEqual`-equal inputs always produce `toEqual`-equal output.
 *   - Composes the real trace types: `tbEventsFromTrace` derives component events from the EXISTING
 *     {@link TraceEvent} shape (see `tracing.ts`); it does not reimplement tracing.
 *   - Honest residuals (see end of file): the TraceEvent→component mapping is a deliberately conservative
 *     v0 — it covers the kinds the runtime already emits and maps everything else to the catch-all
 *     `agent_loop`; richer components (`tool_forge`, `curiosity`, `decomposition` boundaries) are emitted
 *     by the strong-agent harness via {@link recordTbComponentEvent}, not inferred from generic traces.
 */

export const OMEGA_TB_AGENT_TELEMETRY_PROTOCOL = "omega-tb-agent-telemetry/v0" as const;

/**
 * The structured component vocabulary for a TB strong-agent run. Ordered roughly by pipeline stage,
 * but the analyzer never assumes a fixed order — it works off the observed trajectory.
 */
export type TbComponent =
  | "env_bootstrap"
  | "decomposition"
  | "subtask"
  | "agent_loop"
  | "tool_call"
  | "verification"
  | "reflection"
  | "tool_forge"
  | "memory"
  | "curiosity"
  | "final";

/** All components, in canonical pipeline order. Stable for snapshotting / UI ordering. */
export const TB_COMPONENTS: readonly TbComponent[] = [
  "env_bootstrap",
  "decomposition",
  "subtask",
  "agent_loop",
  "tool_call",
  "verification",
  "reflection",
  "tool_forge",
  "memory",
  "curiosity",
  "final"
] as const;

/** Outcome of a single component event. */
export type TbComponentOutcome = "ok" | "fail" | "skipped";

/**
 * A single structured observation from the TB pipeline. `phase` is free-form (`start | done | error`
 * by convention) so a component can emit multiple events; the analyzer attributes on `outcome`.
 */
export interface TbComponentEvent {
  readonly component: TbComponent;
  /** Free-form lifecycle phase, e.g. `"start" | "done" | "error"`. */
  readonly phase: string;
  readonly outcome: TbComponentOutcome;
  readonly taskId: string;
  readonly detail?: string;
  /** Monotonic-ish timestamp in milliseconds; supplied by the caller (kept out of the analyzer math). */
  readonly atMs: number;
}

/**
 * The headline diagnosis for one task's trajectory. `failedComponent` / `failedPhase` /
 * `firstFailureStep` are present only when the task did not resolve.
 */
export interface TbDiagnosis {
  readonly taskId: string;
  readonly resolved: boolean;
  /** Where the trajectory literally broke (the symptom location — may be a gate/terminal stage). */
  readonly failedComponent?: TbComponent;
  readonly failedPhase?: string;
  /**
   * The component that is actually worth FIXING. Distinct from `failedComponent` because
   * the trajectory often breaks at a *gate/terminal symptom* (`verification`, `reflection`,
   * `final`) whose root cause is upstream: the SOLVING produced a wrong/incomplete answer.
   *
   * Grounded in a hard fact about the TB bridge: the internal `OMEGA_TB_VERIFICATION` proof
   * gate only controls whether the bridge RETRIES — it never changes what the real harbor
   * grader scores (the grader inspects the container regardless). So an unresolved task whose
   * only failures are at `verification`/`final` was NOT failed by the gate; its solution was
   * genuinely wrong. Attributing such failures to `verification` sends the recursive-improvement
   * loop chasing proof-formatting forever instead of the real lever (solution quality). This
   * field re-attributes symptom-stage breaks to the deepest substantive (solving) component
   * the trajectory reached, so the histogram points at what to actually improve.
   *
   * Equals `failedComponent` when the break is already at a substantive component; undefined
   * when resolved or when no substantive component ran at all.
   */
  readonly rootCauseComponent?: TbComponent;
  /** Index (into the events array) of the attributed failure; undefined when resolved. */
  readonly firstFailureStep?: number;
  /** The ordered, de-duplicated list of components the trajectory touched. */
  readonly trajectory: TbComponent[];
  readonly summary: string;
  readonly protocol: typeof OMEGA_TB_AGENT_TELEMETRY_PROTOCOL;
}

/**
 * Gate / meta / terminal components. A failure *attributed to one of these* when the real
 * grader scored the task 0 is a SYMPTOM, not a root cause: the bridge's proof gate
 * (`verification`), the retry mechanism (`reflection`), and the terminal answer stage
 * (`final`) cannot themselves make a correct solution score wrong. Used to re-attribute to
 * the upstream solving component. Everything NOT in this set is "substantive" (solving).
 */
export const TB_SYMPTOM_COMPONENTS: ReadonlySet<TbComponent> = new Set<TbComponent>([
  "verification",
  "reflection",
  "final"
]);

/** The deepest substantive (non-symptom) component the trajectory reached, or undefined. */
function deepestSubstantiveComponent(trajectory: readonly TbComponent[]): TbComponent | undefined {
  let deepest: TbComponent | undefined;
  for (const component of trajectory) {
    if (!TB_SYMPTOM_COMPONENTS.has(component)) {
      deepest = component;
    }
  }
  return deepest;
}

/** A minimal append-only sink for component events (injected; in-memory by default). */
export interface TbComponentEventSink {
  readonly events: TbComponentEvent[];
}

/** Construct an empty in-memory sink. */
export function createTbComponentEventSink(): TbComponentEventSink {
  return { events: [] };
}

/**
 * Append a component event to an injected in-memory sink. Returns the same sink for chaining.
 * Pure with respect to its inputs (mutates only the provided sink).
 */
export function recordTbComponentEvent(
  sink: TbComponentEventSink,
  event: TbComponentEvent
): TbComponentEventSink {
  sink.events.push(event);
  return sink;
}

/**
 * Analyze an ordered trajectory of component events into a single diagnosis.
 *
 * Attribution rule:
 *   - If `finalResolved` is true → `failedComponent` is undefined (a resolved task has no blame).
 *   - If `finalResolved` is false → the failed component is the component of the FIRST event whose
 *     `outcome` is `"fail"`. If there is no explicit `"fail"`, the task stalled: blame the LAST component
 *     reached (the deepest point the trajectory got to before stopping), with `firstFailureStep` at that
 *     last event's index.
 *
 * Pure & deterministic: depends only on the arguments; never reads the clock or environment.
 */
export function analyzeTbTrajectory(
  events: readonly TbComponentEvent[],
  finalResolved: boolean
): TbDiagnosis {
  const taskId = events.length > 0 ? events[events.length - 1]!.taskId : "";
  const trajectory = orderedTrajectory(events);

  if (finalResolved) {
    return {
      taskId,
      resolved: true,
      trajectory,
      summary: summarize(taskId, true, undefined, undefined, trajectory),
      protocol: OMEGA_TB_AGENT_TELEMETRY_PROTOCOL
    };
  }

  // Not resolved: attribute to the first explicit failure, else to the last component reached.
  let failureIndex = -1;
  for (let i = 0; i < events.length; i += 1) {
    if (events[i]!.outcome === "fail") {
      failureIndex = i;
      break;
    }
  }

  if (failureIndex === -1 && events.length > 0) {
    failureIndex = events.length - 1; // stalled at the deepest point reached
  }

  if (failureIndex === -1) {
    // Unresolved with no events at all: nothing to attribute, but be honest about it.
    return {
      taskId,
      resolved: false,
      trajectory,
      summary: summarize(taskId, false, undefined, undefined, trajectory),
      protocol: OMEGA_TB_AGENT_TELEMETRY_PROTOCOL
    };
  }

  const failed = events[failureIndex]!;
  // Root cause: if the break is at a substantive (solving) component, that IS the root.
  // If it is at a gate/terminal symptom (verification/reflection/final), re-attribute to
  // the deepest solving component the trajectory reached — the proof gate never changes the
  // real grade, so an unresolved task that only "failed verification" actually has a wrong
  // solution upstream. Falls back to the symptom when no solving component ran at all.
  const rootCauseComponent = TB_SYMPTOM_COMPONENTS.has(failed.component)
    ? (deepestSubstantiveComponent(trajectory) ?? failed.component)
    : failed.component;
  return {
    taskId,
    resolved: false,
    failedComponent: failed.component,
    failedPhase: failed.phase,
    rootCauseComponent,
    firstFailureStep: failureIndex,
    trajectory,
    summary: summarize(taskId, false, failed.component, failed.phase, trajectory, rootCauseComponent),
    protocol: OMEGA_TB_AGENT_TELEMETRY_PROTOCOL
  };
}

/** Ordered, de-duplicated list of components in the sequence they were first touched. */
function orderedTrajectory(events: readonly TbComponentEvent[]): TbComponent[] {
  const seen = new Set<TbComponent>();
  const out: TbComponent[] = [];
  for (const event of events) {
    if (!seen.has(event.component)) {
      seen.add(event.component);
      out.push(event.component);
    }
  }
  return out;
}

function summarize(
  taskId: string,
  resolved: boolean,
  failedComponent: TbComponent | undefined,
  failedPhase: string | undefined,
  trajectory: readonly TbComponent[],
  rootCauseComponent?: TbComponent
): string {
  const path = trajectory.length > 0 ? trajectory.join(" -> ") : "(no events)";
  if (resolved) {
    return `task ${taskId} resolved via ${path}`;
  }
  if (failedComponent) {
    // When the break is a downstream symptom of a wrong solution, name the real root cause
    // so the reader does not chase the gate (e.g. "broke at verification, root cause agent_loop").
    const rootNote =
      rootCauseComponent !== undefined && rootCauseComponent !== failedComponent
        ? ` [root cause: ${rootCauseComponent} — solution quality; the gate is a symptom]`
        : "";
    return `task ${taskId} failed at ${failedComponent}${failedPhase ? `:${failedPhase}` : ""} (trajectory ${path})${rootNote}`;
  }
  return `task ${taskId} unresolved with no recorded component events`;
}

/**
 * Map an existing {@link TraceEvent} kind to a TB component. Conservative v0: covers the kinds the
 * runtime already emits; everything that is "the agent doing work in its loop" maps to `agent_loop`.
 * Unmappable / unknown kinds return undefined so the adapter can skip them.
 */
export function tbComponentForTraceKind(kind: string): TbComponent | undefined {
  if (kind === "run.started" || kind === "run.queued" || kind === "run.dispatching") {
    return "env_bootstrap";
  }
  if (kind === "run.finished" || kind === "run.failed") {
    return "final";
  }
  if (kind === "tool.started" || kind === "tool.finished") {
    return "tool_call";
  }
  if (kind.startsWith("memory.")) {
    return "memory";
  }
  if (kind.startsWith("eval.") || kind.startsWith("simulation.")) {
    return "verification";
  }
  if (kind === "learning.captured") {
    return "reflection";
  }
  if (kind.startsWith("subagent.")) {
    return "subtask";
  }
  if (kind.startsWith("model.") || kind.startsWith("agent.") || kind.startsWith("workflow.")) {
    return "agent_loop";
  }
  return undefined;
}

/**
 * Classify the outcome of a TraceEvent from its kind/data. `*.failed`, an explicit `ok === false`, or an
 * `error` payload → `"fail"`; everything else → `"ok"`. Conservative: only blames on clear failure signal.
 */
function outcomeForTraceEvent(event: TraceEvent): TbComponentOutcome {
  if (event.kind.endsWith(".failed") || event.kind.endsWith(".timed_out")) {
    return "fail";
  }
  if (boolField(event.data, "ok") === false) {
    return "fail";
  }
  if (stringField(event.data, "error")) {
    return "fail";
  }
  return "ok";
}

/** The lifecycle phase derived from a TraceEvent kind suffix (e.g. `tool.started` -> `started`). */
function phaseForTraceKind(kind: string): string {
  const dot = kind.lastIndexOf(".");
  return dot >= 0 ? kind.slice(dot + 1) : kind;
}

/**
 * Derive {@link TbComponentEvent}s from existing trace events so the bridge can feed real traces into the
 * analyzer. Preserves the order of the input trace, skips kinds with no component mapping, and uses each
 * event's data (`taskId`/`task_id`, `error`/`detail`) where available.
 *
 * `atMs` is derived deterministically from the event's index (0, 1, 2, …) rather than parsing timestamps,
 * because the analyzer attributes on ORDER, not wall-clock — this keeps the adapter pure and avoids
 * timezone/precision flakiness. Callers that need real millisecond stamps should emit
 * {@link TbComponentEvent}s directly.
 */
export function tbEventsFromTrace(traceEvents: readonly TraceEvent[]): TbComponentEvent[] {
  const out: TbComponentEvent[] = [];
  let index = 0;
  for (const event of traceEvents) {
    const component = tbComponentForTraceKind(event.kind);
    if (!component) {
      index += 1;
      continue;
    }
    const taskId =
      stringField(event.data, "taskId") ??
      stringField(event.data, "task_id") ??
      event.runId;
    const detail = stringField(event.data, "error") ?? stringField(event.data, "detail");
    out.push({
      component,
      phase: phaseForTraceKind(event.kind),
      outcome: outcomeForTraceEvent(event),
      taskId,
      ...(detail !== undefined ? { detail } : {}),
      atMs: index
    });
    index += 1;
  }
  return out;
}

function fieldValue(data: JsonObject, key: string): JsonValue | undefined {
  return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : undefined;
}

function stringField(data: JsonObject, key: string): string | undefined {
  const value = fieldValue(data, key);
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function boolField(data: JsonObject, key: string): boolean | undefined {
  const value = fieldValue(data, key);
  return typeof value === "boolean" ? value : undefined;
}
