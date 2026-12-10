// Bounded loops on the wire: one concern, the shapes. A graph's loop edge carries `loop: { until, maxPasses }` (the
// graph document projects it as declared); a step inside loops carries `loopPasses` on its record and its step events
// (`workflow.step.started` at the top level, the finished, failed and waiting events inside `step`); a run of a graph
// with loop edges, and any run that reached its step limit, carries `stopReason`; a fork plan of such a graph carries
// `loops`, each saying how many more passes may run. A run's step limit (core's `maxSupersteps`) is set per run in its
// metadata under `studioStepLimit`, which travels with the run, so a resume or Continue keeps it.
//
// Browser-safe: types, parsers and pure helpers only; `@omega/core` is imported for types.

import type { AgentWorkflowRunOutput } from "@omega/core";
import { StudioProtocolError } from "./errors.js";
import { isJsonObject, type JsonValue } from "./json.js";
import type { StudioJsonSchema } from "./conformance/json-schema.js";

/** A loop edge's declaration: the loop goes round while `until` (a condition on the edge's source output) does not hold. */
export interface StudioLoopDeclaration {
  readonly until: { readonly path?: string; readonly equals?: JsonValue; readonly exists?: boolean; readonly truthy?: boolean; readonly not?: boolean };
  /** The most passes through the loop's body, the first included. */
  readonly maxPasses: number;
}

/** A loop's pass a step ran in ("pass 2 of 3"). */
export interface StudioLoopPass {
  readonly edgeId: string;
  readonly pass: number;
  readonly maxPasses: number;
}

/** A loop not reached yet (`pending`), in a pass (`running`), or ended (`exited`). */
export type StudioLoopStatus = "pending" | "running" | "exited";

/** One loop as a run left it. */
export interface StudioLoopSummary {
  readonly edgeId: string;
  readonly source: string;
  readonly target: string;
  readonly maxPasses: number;
  readonly pass: number;
  readonly status: StudioLoopStatus;
  readonly exit?: { readonly reason: "until_met" | "max_passes"; readonly pass: number; readonly superstep: number };
  /** "exit condition met at pass 2", "hit 3 passes", "in pass 2 of 3" or "not reached". */
  readonly message: string;
}

/** How a run ended: `finished`, `step_limit`, `failed`, `waiting` or `cancelled`. */
export type StudioRunStopKind = "finished" | "step_limit" | "failed" | "waiting" | "cancelled";

/** Why a run stopped, for the run line ("Finished: loop \"revise\" exit condition met at pass 2"). */
export interface StudioRunStopReason {
  readonly kind: StudioRunStopKind;
  readonly message: string;
  /** The step limit the run reached. */
  readonly stepLimit?: number;
  readonly loops: readonly StudioLoopSummary[];
}

/** One loop as a fork or replay from a checkpoint finds it. */
export interface StudioForkLoopPlan {
  readonly edgeId: string;
  readonly source: string;
  readonly target: string;
  readonly maxPasses: number;
  readonly pass: number;
  readonly status: StudioLoopStatus;
  /**
   * At most how many more times this loop's deciding node runs from the checkpoint: the passes left in its current
   * round, plus `maxPasses` for every later pass of the innermost loop holding it, counted the same way out to the
   * outermost loop. Exact when every pass runs the whole body and no exit condition holds; 0 when nothing can run this
   * loop's body again.
   */
  readonly remainingPasses: number;
  /** Such as "in pass 2 of 3: runs at most 5 more passes (this one included)" or "ended: hit 4 passes; runs at most 12 more passes". */
  readonly message: string;
}

/** The run metadata key holding the run's step limit (a whole number of steps). A request may set it; the run keeps it. */
export const STUDIO_STEP_LIMIT_METADATA_KEY = "studioStepLimit";
/** The largest step limit a run may ask for. */
export const STUDIO_STEP_LIMIT_MAX = 10_000;

const CONDITION_KEYS = ["path", "equals", "exists", "truthy", "not"];

/** `loop` as a graph declares it: an exit condition object and a whole number of passes from 1 to 1000. */
export function isStudioLoopDeclaration(value: unknown): value is StudioLoopDeclaration {
  if (!isJsonObject(value) || Object.keys(value).some((key) => key !== "until" && key !== "maxPasses")) return false;
  const until = value.until;
  if (!isJsonObject(until) || Object.keys(until).some((key) => !CONDITION_KEYS.includes(key))) return false;
  if (until.path !== undefined && typeof until.path !== "string") return false;
  if ([until.exists, until.truthy, until.not].some((flag) => flag !== undefined && typeof flag !== "boolean")) return false;
  return typeof value.maxPasses === "number" && Number.isInteger(value.maxPasses) && value.maxPasses >= 1 && value.maxPasses <= 1000;
}

/**
 * The step limit `metadata` sets, or undefined when it sets none. A value that is not a whole number from 1 to
 * `STUDIO_STEP_LIMIT_MAX` is refused (400 invalid_run) naming the field.
 */
export function studioStepLimitOf(metadata: unknown): number | undefined {
  if (!isJsonObject(metadata) || !Object.hasOwn(metadata, STUDIO_STEP_LIMIT_METADATA_KEY)) return undefined;
  const value = metadata[STUDIO_STEP_LIMIT_METADATA_KEY];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > STUDIO_STEP_LIMIT_MAX) {
    throw new StudioProtocolError("invalid_run", `metadata.${STUDIO_STEP_LIMIT_METADATA_KEY} must be a whole number of steps from 1 to ${STUDIO_STEP_LIMIT_MAX}`, 400,
      { field: `metadata.${STUDIO_STEP_LIMIT_METADATA_KEY}` });
  }
  return value;
}

/** A run's stop reason as the protocol carries it, or undefined when the run has none. */
export function studioRunStopReason(run: Pick<AgentWorkflowRunOutput, "stopReason">): StudioRunStopReason | undefined {
  const reason = run.stopReason;
  if (reason === undefined) return undefined;
  return {
    kind: reason.kind, message: reason.message, ...(reason.stepLimit === undefined ? {} : { stepLimit: reason.stepLimit }),
    loops: reason.loops.map((loop) => ({
      edgeId: loop.edgeId, source: loop.source, target: loop.target, maxPasses: loop.maxPasses, pass: loop.pass, status: loop.status,
      ...(loop.exit === undefined ? {} : { exit: { reason: loop.exit.reason, pass: loop.exit.pass, superstep: loop.exit.superstep } }),
      message: loop.message
    }))
  };
}

/** The loop passes a stored step record or a step event carries (`loopPasses`, or `step.loopPasses`), or undefined. */
export function studioLoopPassesOf(value: unknown): StudioLoopPass[] | undefined {
  if (!isJsonObject(value)) return undefined;
  const raw = Array.isArray(value.loopPasses) ? value.loopPasses : isJsonObject(value.step) && Array.isArray(value.step.loopPasses) ? value.step.loopPasses : undefined;
  if (raw === undefined) return undefined;
  const passes = raw.flatMap((item) => isJsonObject(item) && typeof item.edgeId === "string" && Number.isInteger(item.pass) && Number.isInteger(item.maxPasses)
    ? [{ edgeId: item.edgeId, pass: item.pass as number, maxPasses: item.maxPasses as number }] : []);
  return passes.length === 0 ? undefined : passes;
}

/** "pass 2 of 3" for the innermost loop a step ran in, or undefined outside loops. */
export function studioPassLabel(passes: readonly StudioLoopPass[] | undefined): string | undefined {
  const inner = passes?.at(-1);
  return inner === undefined ? undefined : `pass ${inner.pass} of ${inner.maxPasses}`;
}

/** "until approved · max 3" style label for a loop edge: its own label, else its exit condition, and its ceiling. */
export function studioLoopEdgeLabel(edge: { readonly label?: string | null; readonly loop?: StudioLoopDeclaration }): string | undefined {
  if (edge.loop === undefined) return undefined;
  const until = edge.loop.until;
  const test = until.path === undefined ? "the output" : until.path.replace(/^output\./, "");
  const condition = edge.label ?? ("equals" in until ? `until ${test} = ${JSON.stringify(until.equals)}`
    : until.exists !== undefined ? `until ${test} ${until.exists ? "exists" : "is absent"}` : `until ${test}`);
  return `${condition} · max ${edge.loop.maxPasses}`;
}

// JSON Schemas of these shapes, merged into the OpenAPI components (strict like the others).
type Schema = StudioJsonSchema;
const text: Schema = { type: "string", minLength: 1 };
const position: Schema = { type: "integer", minimum: 1 };
const count: Schema = { type: "integer", minimum: 0 };
const status: Schema = { enum: ["pending", "running", "exited"] };
function object(properties: Record<string, Schema>, optional: readonly string[] = []): Schema {
  return { type: "object", properties, required: Object.keys(properties).filter((key) => !optional.includes(key)), additionalProperties: false };
}

/** The JSON Schemas of the loop shapes (loop declaration, loop summary, stop reason, fork loop plan) for the OpenAPI document. */
export const STUDIO_LOOP_COMPONENT_SCHEMAS: Readonly<Record<string, Schema>> = {
  // maxPasses is at most 1000 too: core's validation refuses more, so a graph document never carries more.
  StudioLoopDeclaration: object({ until: { $ref: "#/components/schemas/StudioGraphCondition" }, maxPasses: position }),
  StudioLoopSummary: object({
    edgeId: text, source: text, target: text, maxPasses: position, pass: position, status,
    exit: object({ reason: { enum: ["until_met", "max_passes"] }, pass: position, superstep: count }), message: text
  }, ["exit"]),
  StudioRunStopReason: object({
    kind: { enum: ["finished", "step_limit", "failed", "waiting", "cancelled"] }, message: text, stepLimit: position,
    loops: { type: "array", items: { $ref: "#/components/schemas/StudioLoopSummary" } }
  }, ["stepLimit"]),
  StudioForkLoopPlan: object({ edgeId: text, source: text, target: text, maxPasses: position, pass: position, status, remainingPasses: count, message: text })
};
