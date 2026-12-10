/**
 * Preflight: one pure function, run before egress, that decides whether a request may go out as
 * written, must be trimmed, must be rerouted, or must be refused.
 *
 * The asymmetry that drives every rule here: omitting an optional parameter costs some output
 * quality; sending an unsupported one costs the whole call. So `unknown` omits. For a HARD gate the
 * asymmetry reverses — a silently text-only answer to an image question is worse than an error — so
 * `unknown` refuses.
 *
 * No I/O. No exceptions on the interactive path: a refusal is a value the chat surface can render
 * with buttons.
 */
import {
  effectiveLimits,
  type ModelCapability,
  type ModelCapabilityKey,
  type ModelCapabilitySet,
  type ModelLimits
} from "./capabilities.js";
import { formatModelRef, type ModelRef } from "./model-ref.js";
import type { ModelRequest } from "../types.js";

/** What the TASK requires, declared by the caller. Absent ⇒ only request-shaping rules apply. */
export type TaskNeeds = Partial<Readonly<Record<ModelCapabilityKey, boolean>>>;

export type DegradePolicy = "allow" | "notify" | "never";

export type AdjustmentKind =
  | "parameter_omitted"
  | "tool_choice_none_dropped"
  | "stream_drain"
  | "stream_collapse"
  | "tools_removed";

export interface Adjustment {
  readonly kind: AdjustmentKind;
  readonly capability: ModelCapabilityKey;
  /** The resolved capability that forced the adjustment — value, source and note. */
  readonly resolved: ModelCapability;
  /** True when the caller explicitly asked for the thing we removed (so it deserves a notice). */
  readonly explicit: boolean;
  readonly detail: string;
}

export type RefusalCode =
  | "capability_unsupported"
  | "capability_unproven"
  | "limit_unknown"
  | "output_cap_unenforceable"
  | "no_transport_mode";

export interface Remedy {
  readonly kind: "switch_model" | "allow_degrade" | "drop_requirement" | "connect_provider";
  readonly detail: string;
}

export interface CapabilityRefusal {
  readonly code: RefusalCode;
  readonly capability?: ModelCapabilityKey;
  readonly ref: string;
  readonly resolved: ModelCapability;
  readonly need: string;
  readonly remedies: readonly Remedy[];
}

export type TransportMode = "stream" | "generate";

export interface ExecutionPlanInput {
  readonly ref: ModelRef;
  readonly request: ModelRequest;
  readonly capabilities: ModelCapabilitySet;
  readonly limits: ModelLimits;
  readonly needs?: TaskNeeds;
  /** Managed and metered paths default to `never`; interactive defaults to `notify`. */
  readonly degrade?: DegradePolicy;
  /** Metered/managed routes refuse assumed limits outright — no authoritative limits, no meter. */
  readonly metered?: boolean;
  /** The transport call the caller made. */
  readonly mode?: TransportMode;
  /** A declared fallback exists, so a hard-gate failure can reroute instead of refusing. */
  readonly hasFallback?: boolean;
}

export type ExecutionPlan =
  | { readonly kind: "proceed"; readonly request: ModelRequest; readonly mode: TransportMode }
  | {
      readonly kind: "degraded";
      readonly request: ModelRequest;
      readonly mode: TransportMode;
      readonly adjustments: readonly Adjustment[];
    }
  | { readonly kind: "reroute"; readonly reason: CapabilityRefusal }
  | { readonly kind: "refuse"; readonly refusal: CapabilityRefusal };

/** Semantic degradations change what a task MEANS, so they need `degrade: "allow"`. */
const SEMANTIC_MODEL_CAPABILITIES: readonly ModelCapabilityKey[] = [
  "toolCalling",
  "visionInput",
  "audioInput",
  "videoInput",
  "fileInput",
  "structuredOutput",
  "interleavedThinking"
];

function describe(capability: ModelCapability): string {
  const note = capability.note !== undefined ? ` — ${capability.note}` : "";
  return `${capability.value} (${capability.source})${note}`;
}

function refusal(
  code: RefusalCode,
  ref: ModelRef,
  resolved: ModelCapability,
  need: string,
  remedies: readonly Remedy[],
  capability?: ModelCapabilityKey
): CapabilityRefusal {
  return {
    code,
    ...(capability !== undefined ? { capability } : {}),
    ref: formatModelRef(ref),
    resolved,
    need,
    remedies
  };
}

/**
 * Decide how (or whether) this request goes out. Callers that declare no `needs` still get the
 * Class-1 rules — which alone would have prevented the 2026-07-24 temperature outage.
 */
export function planExecution(input: ExecutionPlanInput): ExecutionPlan {
  const caps = input.capabilities;
  const degrade = input.degrade ?? (input.metered === true ? "never" : "notify");
  const mode = input.mode ?? "generate";
  const adjustments: Adjustment[] = [];
  let request: ModelRequest = input.request;

  // ── Hard gates the task DECLARED it needs. Unknown fails closed. ────────────────────────────
  for (const [key, required] of Object.entries(input.needs ?? {})) {
    if (required !== true) continue;
    const capability = key as ModelCapabilityKey;
    const resolved = caps[capability];
    if (resolved.value === "yes") continue;
    const code: RefusalCode = resolved.value === "no" ? "capability_unsupported" : "capability_unproven";
    const reason = refusal(
      code,
      input.ref,
      resolved,
      `the task requires ${capability}`,
      [
        { kind: "switch_model", detail: `pick a model whose ${capability} is proven` },
        { kind: "drop_requirement", detail: `run the task without requiring ${capability}` }
      ],
      capability
    );
    return input.hasFallback === true && degrade !== "never"
      ? { kind: "reroute", reason }
      : { kind: "refuse", refusal: reason };
  }

  // ── The cap gate that already exists in the transports, preserved exactly. ───────────────────
  if (request.maxOutputTokens !== undefined && caps.honorsMaxOutputTokens.value !== "yes") {
    return {
      kind: "refuse",
      refusal: refusal(
        "output_cap_unenforceable",
        input.ref,
        caps.honorsMaxOutputTokens,
        "the caller set maxOutputTokens, which this route cannot enforce",
        [
          { kind: "switch_model", detail: "pick a route that enforces max output tokens" },
          { kind: "drop_requirement", detail: "send the request without a hard output cap" }
        ],
        "honorsMaxOutputTokens"
      )
    };
  }

  // ── Metered routes refuse to run against guessed limits. ────────────────────────────────────
  if (input.metered === true && effectiveLimits(input.limits).assumed) {
    return {
      kind: "refuse",
      refusal: refusal(
        "limit_unknown",
        input.ref,
        { value: "unknown", source: "inferred", note: "no authoritative context/input/output limits" },
        "a metered route needs authoritative limits to budget against",
        [{ kind: "switch_model", detail: "pick a catalogued model" }]
      )
    };
  }

  // ── Class 1: optional parameters. Unknown OMITS. ────────────────────────────────────────────
  if (request.temperature !== undefined && caps.temperature.value !== "yes") {
    const { temperature: _dropped, ...rest } = request;
    request = rest;
    adjustments.push({
      kind: "parameter_omitted",
      capability: "temperature",
      resolved: caps.temperature,
      explicit: true,
      detail: `temperature omitted: ${describe(caps.temperature)}`
    });
  }
  if (request.reasoningEffort !== undefined && caps.reasoningEffort.value !== "yes") {
    const { reasoningEffort: _dropped, ...rest } = request;
    request = rest;
    adjustments.push({
      kind: "parameter_omitted",
      capability: "reasoningEffort",
      resolved: caps.reasoningEffort,
      explicit: true,
      detail: `reasoningEffort omitted: ${describe(caps.reasoningEffort)}`
    });
  }
  if (request.toolChoice === "none" && caps.toolChoiceNone.value !== "yes") {
    const { toolChoice: _dropped, ...rest } = request;
    request = rest;
    adjustments.push({
      kind: "tool_choice_none_dropped",
      capability: "toolChoiceNone",
      resolved: caps.toolChoiceNone,
      explicit: true,
      detail: `tool_choice:"none" dropped, schemas retained for replay: ${describe(caps.toolChoiceNone)}`
    });
  }

  // ── Semantic: tools declared against a route that cannot call them. ─────────────────────────
  if (request.tools.length > 0 && caps.toolCalling.value === "no") {
    const reason = refusal(
      "capability_unsupported",
      input.ref,
      caps.toolCalling,
      "the request declares tools",
      [
        { kind: "switch_model", detail: "pick a tool-calling model" },
        { kind: "allow_degrade", detail: "allow degradation to run without tools" }
      ],
      "toolCalling"
    );
    if (degrade !== "allow") {
      return input.hasFallback === true && degrade === "notify"
        ? { kind: "reroute", reason }
        : { kind: "refuse", refusal: reason };
    }
    request = { ...request, tools: [] };
    adjustments.push({
      kind: "tools_removed",
      capability: "toolCalling",
      resolved: caps.toolCalling,
      explicit: true,
      detail: `tools removed: ${describe(caps.toolCalling)}`
    });
  }

  // ── Transport mode. Mechanical and semantics-preserving, so it never asks permission. ───────
  let effectiveMode = mode;
  if (mode === "generate" && caps.nonStreaming.value === "no") {
    if (caps.streaming.value !== "yes") {
      return {
        kind: "refuse",
        refusal: refusal(
          "no_transport_mode",
          input.ref,
          caps.nonStreaming,
          "the route accepts neither a streaming nor a non-streaming request",
          [{ kind: "switch_model", detail: "pick another route" }],
          "nonStreaming"
        )
      };
    }
    effectiveMode = "stream";
    adjustments.push({
      kind: "stream_drain",
      capability: "nonStreaming",
      resolved: caps.nonStreaming,
      explicit: false,
      detail: `generate() drains stream(): ${describe(caps.nonStreaming)}`
    });
  } else if (mode === "stream" && caps.streaming.value === "no") {
    if (caps.nonStreaming.value !== "yes") {
      return {
        kind: "refuse",
        refusal: refusal(
          "no_transport_mode",
          input.ref,
          caps.streaming,
          "the route accepts neither a streaming nor a non-streaming request",
          [{ kind: "switch_model", detail: "pick another route" }],
          "streaming"
        )
      };
    }
    effectiveMode = "generate";
    adjustments.push({
      kind: "stream_collapse",
      capability: "streaming",
      resolved: caps.streaming,
      explicit: true,
      detail: `stream() collapses to generate(): ${describe(caps.streaming)}`
    });
  }

  if (adjustments.length === 0) {
    return { kind: "proceed", request, mode: effectiveMode };
  }
  return { kind: "degraded", request, mode: effectiveMode, adjustments };
}

/** True when this capability's loss changes what the task MEANS (so it needs explicit opt-in). */
export function isSemanticCapability(key: ModelCapabilityKey): boolean {
  return SEMANTIC_MODEL_CAPABILITIES.includes(key);
}

/** Render a refusal the way a human should read it: what, why, and what to do. */
export function renderCapabilityRefusal(refusalValue: CapabilityRefusal): string {
  const lines = [`${refusalValue.need}. ${refusalValue.ref} cannot satisfy it.`];
  lines.push(`  why:  ${describe(refusalValue.resolved)}`);
  for (const remedy of refusalValue.remedies) lines.push(`  fix:  ${remedy.detail}`);
  return lines.join("\n");
}
